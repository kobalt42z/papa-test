#!/bin/bash
# Checks the installation: config files, DNS, HTTPS, the WebSocket, and provider registration.
# Run from this folder on the server:  ./check.sh
set -uo pipefail
cd "$(dirname "$0")"

ok=0; bad=0; warn=0
pass() { echo "  OK    $1"; ok=$((ok + 1)); }
fail() { echo "  FAIL  $1"; bad=$((bad + 1)); }
note() { echo "  WARN  $1"; warn=$((warn + 1)); }
section() { echo; echo "== $1"; }
compose() { docker compose "$@"; }

section "Files"
if [[ -f .env ]]; then pass ".env exists"; else fail ".env is missing: cp .env.example .env and fill it in"; fi
if [[ -f agents.conf ]]; then pass "agents.conf exists"; else fail "agents.conf is missing: cp agents.example agents.conf and fill it in"; fi
for f in .env agents.conf; do
  [[ -f $f ]] || continue
  perm=$(stat -c %a "$f")
  [[ $perm =~ ^[0-7][0-4]0$ ]] && pass "$f is not readable by other users ($perm)" || note "$f can be read by other users ($perm): chmod 600 $f"
done
[[ -f .env && -f agents.conf ]] || { echo; echo "Fix the files first."; exit 1; }
# Read KEY=VALUE lines without running the file as a script (values may contain spaces).
while IFS='=' read -r k v; do
  [[ $k =~ ^[A-Z_][A-Z0-9_]*$ ]] && printf -v "$k" '%s' "$v"
done < <(grep -E '^[A-Z_][A-Z0-9_]*=' .env)

section "Configuration (same checks Asterisk runs at start)"
if out=$(compose run --rm --no-deps -T --entrypoint /bin/bash asterisk -c 'sed -i "s/^ *sleep 60.*//" /usr/local/bin/gen-config.sh; /usr/local/bin/gen-config.sh' 2>&1); then
  pass "$(echo "$out" | tail -1)"
else
  echo "$out" | grep -E '^\s+- ' | sed 's/^ */        /'
  fail "configuration has errors (listed above)"
fi

section "DNS"
dns=$(getent ahostsv4 "${PHONE_DOMAIN:-}" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
if [[ -z $dns ]]; then fail "$PHONE_DOMAIN does not resolve. Create a DNS A record pointing to $PUBLIC_IP"
elif [[ " $dns " == *" $PUBLIC_IP "* ]]; then pass "$PHONE_DOMAIN -> $dns"
else fail "$PHONE_DOMAIN points to $dns, not to PUBLIC_IP=$PUBLIC_IP"; fi
real=$(curl -4 -s --max-time 5 https://ifconfig.me 2>/dev/null || true)
if [[ -n $real && $real != "$PUBLIC_IP" ]]; then note "this server's outgoing address is $real but PUBLIC_IP is $PUBLIC_IP (fine only if outgoing traffic uses another address)"; fi
prov=$(getent ahostsv4 "$PROVIDER_HOST" | awk '{print $1}' | sort -u | tr '\n' ' ')
[[ -n $prov ]] && pass "provider $PROVIDER_HOST -> $prov" || fail "provider $PROVIDER_HOST does not resolve"

section "Services"
for s in asterisk guard caddy; do
  st=$(compose ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null | awk -v s=$s '$1==s {print $2, $3}')
  [[ $st == running* ]] && pass "$s is $st" || fail "$s is not running (${st:-not started}). See: docker compose logs $s"
done

section "HTTPS"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$PHONE_DOMAIN/" || true)
[[ $code == 200 ]] && pass "https://$PHONE_DOMAIN/ answers with a valid certificate" || fail "https://$PHONE_DOMAIN/ answered '$code' (certificate not issued yet? ports 80/443 open? see docker compose logs caddy)"
cfg=$(curl -s --max-time 10 "https://$PHONE_DOMAIN/config.json" || true)
if echo "$cfg" | grep -q '"iceServers"'; then pass "config.json is served"; else fail "config.json is not served correctly"; fi
ws=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Sec-WebSocket-Protocol: sip' "https://$PHONE_DOMAIN/ws" || true)
[[ $ws == 101 ]] && pass "WebSocket /ws reaches Asterisk" || fail "WebSocket /ws answered '$ws' instead of 101 (see docker compose logs guard asterisk)"

section "Ports that must stay private"
for p in 8088 8089; do
  if timeout 3 bash -c "echo > /dev/tcp/$PUBLIC_IP/$p" 2>/dev/null; then fail "port $p answers on $PUBLIC_IP: it must only listen on 127.0.0.1"; else pass "port $p is not reachable on $PUBLIC_IP"; fi
done

section "Provider registration"
regs=$(compose exec -T asterisk asterisk -rx 'pjsip show registrations' 2>/dev/null | awk '$1 ~ /^prov-.*-reg\//')
if [[ -z $regs ]]; then fail "no registrations found (is Asterisk running?)"; fi
while read -r line; do
  [[ -z $line ]] && continue
  name=$(echo "$line" | awk '{split($1,a,"/"); print a[1]}'); agent=${name#prov-}; agent=${agent%-reg}
  if echo "$line" | grep -q ' Registered'; then pass "agent $agent is registered with the provider"
  else fail "agent $agent is NOT registered: $(echo "$line" | awk '{print $3, $4}') (check the extension and password in agents.conf)"; fi
done <<<"$regs"

echo
echo "Result: $ok OK, $warn warnings, $bad failed."
[[ $bad == 0 ]]
