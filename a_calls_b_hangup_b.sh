#!/bin/bash
banner() {
    echo ""
    echo -e "\033[1;36m========================================\033[0m"
    echo -e "\033[1;36m>>> $1\033[0m"
    echo -e "\033[1;36m========================================\033[0m"
    echo ""
}

# Commands go through the exporter's /command relay, not a direct nc
# connection - ctrl_tcp only allows one client per port, and the
# exporter is the sole owner of both. A second direct connection here
# would evict the exporter's and break call tracking.
EXPORTER=${EXPORTER:-localhost:9101}

banner "A DIALING B..."
curl -s -X POST "http://$EXPORTER/command" \
    -H 'Content-Type: application/json' \
    -d '{"phone":"messi","command":"dial","params":"sip:lionel@kamailio"}'
sleep 3

banner "B ACCEPTING..."
curl -s -X POST "http://$EXPORTER/command" \
    -H 'Content-Type: application/json' \
    -d '{"phone":"lionel","command":"accept"}'
sleep 5

banner "B HANGING UP..."
curl -s -X POST "http://$EXPORTER/command" \
    -H 'Content-Type: application/json' \
    -d '{"phone":"lionel","command":"hangup"}'
