#!/bin/sh
# Healthy when Asterisk answers on its control socket and the WebSocket server is up.
asterisk -rx 'core show uptime' >/dev/null 2>&1 || exit 1
asterisk -rx 'http show status' 2>/dev/null | grep -q '/ws' || exit 1
