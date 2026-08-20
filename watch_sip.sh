#!/bin/bash
echo "Watching SIP signaling (Ctrl+C to stop)..."
echo ""
docker compose logs -f --tail=0 --no-log-prefix 2>&1 | grep --line-buffered --color=always -E "^INVITE sip|^BYE sip|^ACK sip|SIP/2\.0 [0-9]|Record-Route|Call established|terminated \(duration|call: connecting to|Incoming call from"
