#!/usr/bin/env node
'use strict';

/**
 * Prometheus exporter + command relay for baresip's ctrl_tcp module.
 *
 * This process is the SOLE owner of each phone's ctrl_tcp TCP
 * connection - confirmed against baresip source that ctrl_tcp accepts
 * only ONE client at a time (modules/ctrl_tcp/ctrl_tcp.c
 * tcp_conn_handler(): "only one connection allowed", and a new
 * connection destroys whatever was previously attached). Anything else
 * that wants to send a ctrl_tcp command (dial/accept/hangup/...) must
 * go through this process's POST /command endpoint instead of opening
 * its own socket, or it will evict this exporter's connection and
 * event tracking breaks.
 *
 * Responsibilities:
 *  - Maintain one persistent, auto-reconnecting ctrl_tcp connection per
 *    configured phone.
 *  - Watch CALL_INCOMING -> CALL_ESTABLISHED event pairs (matched by
 *    call id) and count each pair as one answered call.
 *  - GET /metrics - hand-rolled Prometheus text exposition of
 *    calls_answered_total{phone=...}.
 *  - POST /command - dumb relay: forwards a JSON command to the named
 *    phone's existing open socket (never opens a new one) and returns
 *    baresip's raw response. The command/params values are not
 *    validated or interpreted, only relayed.
 *
 * Wire format note, confirmed against modules/ctrl_tcp/tcp_netstring.c
 * and by capturing real ctrl_tcp traffic: messages are netstring-framed
 * ("<decimal length>:<payload bytes>,"), not newline-delimited JSON.
 */

const net = require('net');
const http = require('http');
const crypto = require('crypto');

// ---------------------------------------------------------------------
// Configuration - all overridable via env vars, nothing hardcoded.
// ---------------------------------------------------------------------

// Comma-separated "name@host:port" entries, one per phone.
//
// Defaults match this project's current docker-compose.yml, which
// publishes each baresip's ctrl_tcp port to the host (4444/4445) -
// i.e. these defaults assume the exporter runs on the host, outside
// the compose network. Once this exporter itself gets containerized
// onto the same compose network, point PHONES at the container
// hostnames and their *native* ctrl_tcp ports instead, e.g.:
//   PHONES=messi@baresip-a:4444,lionel@baresip-b:4445
const PHONES_SPEC =
	process.env.PHONES || 'messi@localhost:4444,lionel@localhost:4445';

const METRICS_HOST = process.env.METRICS_HOST || '0.0.0.0';
const METRICS_PORT = parseInt(process.env.METRICS_PORT || '9101', 10);
const RECONNECT_DELAY_MS = parseInt(process.env.RECONNECT_DELAY_MS || '2000', 10);
const COMMAND_TIMEOUT_MS = parseInt(process.env.COMMAND_TIMEOUT_MS || '5000', 10);

function parsePhones(spec) {
	const entries = spec
		.split(',')
		.map((e) => e.trim())
		.filter(Boolean);

	if (entries.length === 0) {
		throw new Error('PHONES is empty - need at least one name@host:port entry');
	}

	return entries.map((entry) => {
		const m = entry.match(/^([^@]+)@([^:]+):(\d+)$/);
		if (!m) {
			throw new Error(`invalid PHONES entry "${entry}" - expected name@host:port`);
		}
		return { name: m[1], host: m[2], port: parseInt(m[3], 10) };
	});
}

const phones = parsePhones(PHONES_SPEC);

// ---------------------------------------------------------------------
// Per-phone state: connection, in-flight command relay bookkeeping,
// and the answered-call tracking set/counter.
// ---------------------------------------------------------------------

const counters = new Map(); // phone name -> answered-call count
const states = new Map(); // phone name -> mutable state (see connectPhone)

for (const phone of phones) counters.set(phone.name, 0);

// ---------------------------------------------------------------------
// Netstring encode/decode
//
// Format: "<ascii decimal length>:<payload bytes>,"
// ---------------------------------------------------------------------

function netstringEncode(payload) {
	const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
	return Buffer.concat([Buffer.from(`${buf.length}:`, 'ascii'), buf, Buffer.from(',', 'ascii')]);
}

class NetstringDecoder {
	constructor(onFrame) {
		this.buf = Buffer.alloc(0);
		this.onFrame = onFrame;
	}

	push(chunk) {
		this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;

		for (;;) {
			const colon = this.buf.indexOf(0x3a); // ':'
			if (colon === -1) return; // length prefix not fully arrived yet

			const lenStr = this.buf.slice(0, colon).toString('ascii');
			if (!/^\d+$/.test(lenStr)) {
				throw new Error(`bad netstring length prefix: ${JSON.stringify(lenStr)}`);
			}
			const len = Number(lenStr);

			const frameEnd = colon + 1 + len + 1; // ':' + payload + trailing ','
			if (this.buf.length < frameEnd) return; // payload not fully arrived yet

			if (this.buf[frameEnd - 1] !== 0x2c) { // ','
				throw new Error('bad netstring trailer (expected ",")');
			}

			const payload = this.buf.slice(colon + 1, colon + 1 + len);
			this.buf = this.buf.slice(frameEnd);
			this.onFrame(payload);
		}
	}
}

// ---------------------------------------------------------------------
// Per-phone ctrl_tcp connection, with auto-reconnect. This exporter is
// the only client that ever connects to these ports.
// ---------------------------------------------------------------------

function connectPhone(phone) {
	const state = {
		phone,
		socket: null, // set once connected; null while disconnected/reconnecting
		incoming: new Set(), // call-ids seen via CALL_INCOMING, awaiting CALL_ESTABLISHED
		pending: new Map(), // token -> { resolve, reject, timer }
	};
	states.set(phone.name, state);

	const socket = new net.Socket();
	const decoder = new NetstringDecoder((payload) => {
		let msg;
		try {
			msg = JSON.parse(payload.toString('utf8'));
		} catch (err) {
			console.error(`[${phone.name}] failed to parse JSON frame: ${err.message}`);
			return;
		}

		if (msg && msg.response === true) {
			handleResponse(state, msg, payload);
		} else {
			handleEvent(phone, msg, state.incoming);
		}
	});

	socket.on('connect', () => {
		state.socket = socket;
		console.log(`[${phone.name}] connected to ctrl_tcp at ${phone.host}:${phone.port}`);
	});

	socket.on('data', (chunk) => {
		try {
			decoder.push(chunk);
		} catch (err) {
			console.error(`[${phone.name}] netstring decode error: ${err.message} - reconnecting`);
			socket.destroy();
		}
	});

	socket.on('error', (err) => {
		console.error(`[${phone.name}] socket error: ${err.message}`);
	});

	socket.on('close', () => {
		state.socket = null;

		// Any in-flight /command relays can never get an answer now.
		for (const { reject, timer } of state.pending.values()) {
			clearTimeout(timer);
			reject(new Error('ctrl_tcp connection closed before a response arrived'));
		}
		state.pending.clear();

		console.warn(
			`[${phone.name}] disconnected from ${phone.host}:${phone.port} - reconnecting in ${RECONNECT_DELAY_MS}ms`
		);
		setTimeout(() => connectPhone(phone), RECONNECT_DELAY_MS);
	});

	socket.connect(phone.port, phone.host);
}

function handleEvent(phone, msg, incoming) {
	if (!msg || msg.event !== true || msg.class !== 'call' || !msg.id) return;

	switch (msg.type) {
		case 'CALL_INCOMING':
			incoming.add(msg.id);
			break;

		case 'CALL_ESTABLISHED':
			if (incoming.has(msg.id)) {
				incoming.delete(msg.id);
				const next = (counters.get(phone.name) || 0) + 1;
				counters.set(phone.name, next);
				console.log(`[${phone.name}] call ${msg.id} answered (total=${next})`);
			}
			break;

		default:
			break;
	}
}

// Matches a ctrl_tcp command response back to the /command HTTP request
// that triggered it, via the token we generated and attached ourselves.
function handleResponse(state, msg, rawPayload) {
	const token = msg.token;
	if (!token || !state.pending.has(token)) {
		// No in-flight relay is waiting on this (unexpected/unmatched
		// response) - nothing to do.
		return;
	}
	const { resolve, timer } = state.pending.get(token);
	clearTimeout(timer);
	state.pending.delete(token);
	resolve(rawPayload);
}

for (const phone of phones) connectPhone(phone);

// ---------------------------------------------------------------------
// POST /command - dumb relay onto the phone's already-open socket.
// Never opens a new connection; the command/params values are relayed
// verbatim, not validated or interpreted.
// ---------------------------------------------------------------------

function relayCommand(phoneName, command, params) {
	const state = states.get(phoneName);
	if (!state) {
		return Promise.reject(Object.assign(new Error(`unknown phone "${phoneName}"`), { status: 404 }));
	}
	if (!state.socket) {
		return Promise.reject(
			Object.assign(new Error(`no open ctrl_tcp connection for "${phoneName}"`), { status: 503 })
		);
	}

	const token = crypto.randomUUID();
	const out = { command };
	if (params !== undefined && params !== null && params !== '') {
		out.params = params;
	}
	out.token = token;

	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			state.pending.delete(token);
			reject(Object.assign(new Error('timed out waiting for ctrl_tcp response'), { status: 504 }));
		}, COMMAND_TIMEOUT_MS);

		state.pending.set(token, { resolve, reject, timer });

		state.socket.write(netstringEncode(JSON.stringify(out)), (err) => {
			if (err) {
				clearTimeout(timer);
				state.pending.delete(token);
				reject(err);
			}
		});
	});
}

function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (c) => {
			size += c.length;
			if (size > 1 << 20) { // 1MB guard
				reject(Object.assign(new Error('body too large'), { status: 413 }));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on('end', () => {
			if (chunks.length === 0) {
				resolve({});
				return;
			}
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			} catch (err) {
				reject(Object.assign(new Error(`invalid JSON body: ${err.message}`), { status: 400 }));
			}
		});
		req.on('error', reject);
	});
}

async function handleCommandRequest(req, res) {
	let body;
	try {
		body = await readJsonBody(req);
	} catch (err) {
		res.writeHead(err.status || 400, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ error: err.message }));
		return;
	}

	const { phone, command, params } = body || {};
	if (typeof phone !== 'string' || !phone) {
		res.writeHead(400, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ error: '"phone" is required' }));
		return;
	}
	if (typeof command !== 'string' || !command) {
		res.writeHead(400, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ error: '"command" is required' }));
		return;
	}

	try {
		const rawResponse = await relayCommand(phone, command, params);
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(rawResponse); // baresip's raw response, passed through as-is
	} catch (err) {
		res.writeHead(err.status || 502, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ error: err.message }));
	}
}

// ---------------------------------------------------------------------
// GET /metrics - hand-rolled Prometheus text exposition format.
// ---------------------------------------------------------------------

function escapeLabelValue(v) {
	return String(v)
		.replace(/\\/g, '\\\\')
		.replace(/"/g, '\\"')
		.replace(/\n/g, '\\n');
}

function renderMetrics() {
	const lines = [];
	lines.push('# HELP calls_answered_total Total number of calls answered per phone.');
	lines.push('# TYPE calls_answered_total counter');
	for (const phone of phones) {
		const value = counters.get(phone.name) || 0;
		lines.push(`calls_answered_total{phone="${escapeLabelValue(phone.name)}"} ${value}`);
	}
	return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------

const server = http.createServer((req, res) => {
	if (req.method === 'GET' && req.url === '/metrics') {
		res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
		res.end(renderMetrics());
		return;
	}

	if (req.method === 'POST' && req.url === '/command') {
		handleCommandRequest(req, res);
		return;
	}

	res.writeHead(404, { 'Content-Type': 'text/plain' });
	res.end('not found\n');
});

server.listen(METRICS_PORT, METRICS_HOST, () => {
	console.log(`exporter listening on http://${METRICS_HOST}:${METRICS_PORT} (GET /metrics, POST /command)`);
	console.log(`tracking phones: ${phones.map((p) => `${p.name}@${p.host}:${p.port}`).join(', ')}`);
});
