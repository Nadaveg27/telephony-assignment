# Docker Telephony Assignment

A controlled Docker environment demonstrating SIP registration, real
audio calling between two softphones, and live call-metrics monitoring
via a custom Prometheus exporter and Grafana dashboard.

## Architecture

Six containers on a shared Docker Compose network:

**Signaling & Media**
- **Kamailio** — SIP registrar and proxy. Handles REGISTER (phone
  presence) and routes INVITE/ACK/BYE between phones. No authentication
  (deliberate scope decision for this controlled demo environment — see
  Limitations). In-memory user location (usrloc), not persisted.
- **baresip-a ("messi") / baresip-b ("lionel")** — SIP softphones. Each
  registers to Kamailio, can dial the other, and exchanges real RTP
  audio (PCMU/PCMA codec, synthetic tone source) directly with its peer
  once a call is established — media flows phone-to-phone, not through
  Kamailio.

**Observability**
- **exporter** (custom Node.js, own code, no dependencies) — the sole
  client of each baresip's `ctrl_tcp` control interface (baresip only
  allows one client per instance). It:
  - Watches `CALL_INCOMING` → `CALL_ESTABLISHED` event pairs per
    call-id to detect which phone *answered* a given call (as opposed
    to which one dialed).
  - Exposes `GET /metrics` — hand-rolled Prometheus text format,
    `calls_answered_total{phone="messi"|"lionel"}`.
  - Exposes `POST /command` — an unvalidated passthrough so external
    callers (e.g. test scripts) can send ctrl_tcp commands
    (dial/accept/hangup) through the exporter's existing socket,
    instead of opening a second connection that would evict the
    exporter's (ctrl_tcp's single-connection limit).
- **Prometheus** — scrapes `exporter:9101/metrics` every 5s.
- **Grafana** — queries Prometheus, renders two live panels (one per
  phone) showing answered-call counts.

## Data flow

1. `messi` REGISTERs → Kamailio (SIP/UDP)
2. `lionel` REGISTERs → Kamailio (SIP/UDP)
3. `messi` INVITEs `lionel` via Kamailio → `lionel` sends 180/200 →
   Kamailio relays to `messi` → `messi` ACKs → RTP flows directly
   between the two phones.
4. baresip emits `CALL_INCOMING` (on the callee) and `CALL_ESTABLISHED`
   (on both) over `ctrl_tcp` (TCP/JSON, netstring-framed).
5. exporter matches these per call-id, increments the answering phone's
   counter.
6. Prometheus scrapes exporter → Grafana queries Prometheus → dashboard
   updates live.

## Prerequisites

- Docker + Docker Compose installed
- ~2GB free disk space for images (large image pulls for Prometheus/
  Grafana will fail partway if the disk is nearly full — check `df -h`
  first)
- Ports 5060/udp, 4444/tcp, 4445/tcp, 9101/tcp, 9090/tcp, 3000/tcp
  must be free on the host (not just listed as "available" — nothing
  else should already be bound to them, or the affected container will
  fail to start)

## Setup

```
git clone <this-repo-url>
cd telephony-assignment
docker compose up -d --build
```

First run pulls/builds images — may take a few minutes depending on
connection speed. Subsequent runs are near-instant.

Confirm all six containers are healthy:

```
docker compose ps
```

All should show `Up`.

## Verifying it's working

**1. Confirm phones registered to Kamailio:**

Log verbosity varies by config, so grepping Kamailio's logs for
`REGISTER` isn't reliable — query the registrar's actual internal
state (usrloc table) instead:

```
docker exec kamailio kamcmd ul.dump
```

You should see both `messi` and `lionel` listed as active bindings. If
`kamcmd` isn't available in the image, `kamctl ul show` is the
higher-level equivalent.

**2. Confirm Prometheus is scraping the exporter successfully:**

Open http://localhost:9090/targets — the `exporter` job should show
green/`UP`, no error.

**3. Confirm Grafana can reach Prometheus:**

Open http://localhost:3000 (login: admin/admin), go to
Connections → Data sources → Prometheus → "Test". Should return
success.

**4. Trigger a real call and watch the dashboard update live:**

```
./a_calls_b_hangup_b.sh
```

This has messi dial lionel, lionel accept, then messi hang up. Open the
"Calls Answered" dashboard in Grafana — the Lionel panel should
increment within ~5-10 seconds (one Prometheus scrape interval).

Reverse direction:

```
./b_calls_a_hangup_a.sh
```

Watch the Messi panel increment this time.

**5. (Optional) Inspect raw metrics directly:**

```
curl http://localhost:9101/metrics
```

## Key design decisions

- **Kamailio over OpenSIPS** — Both are architecturally comparable SIP
  servers (they share common ancestry via OpenSER), and either would
  satisfy this assignment's requirements. Kamailio was chosen for
  practical reasons suited to a tight timeline with no prior SIP
  experience: it's the more common reference point in
  beginner-oriented SIP tutorials and documentation, and its official
  Docker image (`ghcr.io/kamailio/kamailio`) is actively maintained
  with clear setup docs — reducing the risk of losing time to unclear
  configuration or a poorly-documented image. The performance/scripting
  differences between the two tools only become meaningful at
  production call volumes, which is well outside this assignment's
  scope.
- **No SIP authentication** — deliberate scope reduction for this
  controlled demo; REGISTER/INVITE are trusted since only two known
  phones exist on an isolated network. A production deployment would
  require digest auth.
- **In-memory usrloc** — registrations don't survive a Kamailio
  restart; acceptable for a demo, would use a persistent backend (DB)
  in production.
- **Custom Node.js exporter over an off-the-shelf tool** — no existing
  Prometheus exporter understands baresip's `ctrl_tcp` protocol; this
  also serves as the assignment's optional "bring your own dev
  background" bonus.
- **Exporter owns the sole ctrl_tcp connection to each phone** —
  baresip's `ctrl_tcp` module allows exactly one client at a time.
  Since the exporter needs a persistent connection to watch events, it
  also exposes `POST /command` as an unvalidated passthrough so test
  scripts can send dial/accept/hangup commands through the exporter's
  existing socket instead of opening a competing one.
- **Hand-rolled Prometheus text format, no `prom-client`** — the
  output is one counter with one label; a dependency wasn't justified
  for something this small.
- **Pinned image versions, not `:latest`** — reproducibility; a fresh
  clone of this repo builds the same stack today or a year from now.

## Known limitations

- No SIP authentication (see above)
- No TLS/SRTP — signaling and media are unencrypted
- Prometheus has no persistent volume — metrics history resets on
  container recreate (acceptable for a demo environment)
- `ctrl_tcp`'s single-connection limit means anything other than the
  exporter's own `/command` relay that tries to connect directly to a
  baresip's ctrl_tcp port will evict the exporter's connection