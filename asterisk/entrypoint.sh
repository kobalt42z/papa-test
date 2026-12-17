#!/bin/bash
# Starts Asterisk for the web phone bridge.
#  1. generates the configuration (stops here with a clear message if it is wrong)
#  2. starts Asterisk in the foreground; its console goes to `docker compose logs`
#     with Authorization headers redacted
#  3. reports provider registration problems and rotates the logs once a day
set -euo pipefail

/usr/local/bin/gen-config.sh

LOGDIR=/var/log/asterisk/webphone
KEEP_DAYS=${LOG_KEEP_DAYS:-90}
HEADER='time,agent,direction,number,duration_s,result,note,rx_packets,rx_lost,rx_jitter_ms,tx_packets,tx_lost,tx_jitter_ms,rtt_ms,call_id'
mkdir -p "$LOGDIR" /var/run/asterisk /var/lib/asterisk/moh /var/lib/asterisk/db
[[ -s $LOGDIR/calls.csv ]] || echo "$HEADER" >"$LOGDIR/calls.csv"
touch "$LOGDIR/media-diag.log"
chown -R asterisk:asterisk /var/log/asterisk /var/run/asterisk /var/lib/asterisk/db /var/spool/asterisk

cli() { asterisk -rx "$1" 2>/dev/null; }

# Provider registration watcher: prints one clear line whenever a registration changes state.
watch_registrations() {
  declare -A last=()
  sleep 20
  while true; do
    while read -r name state; do
      [[ -z $name ]] && continue
      if [[ ${last[$name]:-} != "$state" ]]; then
        agent=${name#prov-}; agent=${agent%-reg}
        if [[ $state == Registered ]]; then
          echo "PROVIDER REGISTRATION OK: agent $agent is registered with the provider."
        else
          echo "PROVIDER REGISTRATION FAILED: agent $agent is not registered with the provider (state: $state). Check the extension and password in agents.conf, and PROVIDER_HOST in .env."
        fi
        last[$name]=$state
      fi
    done < <(cli 'pjsip show registrations' | awk '$1 ~ /^prov-.*-reg\// {split($1,a,"/"); print a[1], $(NF-1)=="(exp." ? $(NF-2) : $NF}')
    sleep 30
  done
}

# Daily rotation: calls.csv and media-diag.log are renamed with the date, Asterisk's own
# logs are rotated, and files older than LOG_KEEP_DAYS are deleted.
rotate_daily() {
  local today
  today=$(date +%F)
  while sleep 300; do
    [[ $(date +%F) == "$today" ]] && continue
    for f in calls.csv media-diag.log; do
      [[ -s $LOGDIR/$f ]] && mv "$LOGDIR/$f" "$LOGDIR/${f%.*}-$today.${f##*.}"
    done
    echo "$HEADER" >"$LOGDIR/calls.csv"
    touch "$LOGDIR/media-diag.log"
    chown asterisk:asterisk "$LOGDIR/calls.csv" "$LOGDIR/media-diag.log"
    cli 'logger rotate' >/dev/null
    find /var/log/asterisk -type f -mtime +"$KEEP_DAYS" -delete
    today=$(date +%F)
  done
}

enable_trace() {
  sleep 8
  if [[ ${SIP_TRACE:-no} == yes ]]; then
    cli 'pjsip set logger on' >/dev/null && echo "SIP trace is ON (SIP_TRACE=yes). Authorization headers are redacted. Turn it off when done."
  fi
}

fifo=/tmp/asterisk-console
rm -f "$fifo"; mkfifo "$fifo"
# Redact credentials from anything printed, including the SIP trace.
sed -u -E 's/^([[:space:]]*(Proxy-)?Authorization[[:space:]]*:).*/\1 [redacted]/I' <"$fifo" &

asterisk -f -g -U asterisk -G asterisk -vvv >"$fifo" 2>&1 &
ast_pid=$!
trap 'cli "core stop gracefully" >/dev/null; wait $ast_pid' TERM INT

watch_registrations &
rotate_daily &
enable_trace &

set +e
wait $ast_pid
code=$?
kill %2 %3 %4 2>/dev/null
exit $code
