#!/bin/bash
# Generates the Asterisk configuration from:
#   /config/agents.conf   one line per agent (see agents.example)
#   environment           settings from .env (see .env.example)
# Static files come from /usr/share/webphone/conf. Output goes to /etc/asterisk.
# Exits with a clear message (and without printing any password) if something is wrong.
set -euo pipefail

AGENTS_FILE=${AGENTS_FILE:-/config/agents.conf}
SRC=${CONF_SRC:-/usr/share/webphone/conf}
OUT=${CONF_OUT:-/etc/asterisk}
LOGDIR=/var/log/asterisk/webphone

errors=()
fail() { errors+=("$1"); }
die_if_errors() {
  if ((${#errors[@]})); then
    echo "==================================================================" >&2
    echo " CONFIGURATION ERROR: Asterisk was not started." >&2
    for e in "${errors[@]}"; do echo "  - $e" >&2; done
    echo " Fix the file(s) above, then run: docker compose up -d" >&2
    echo "==================================================================" >&2
    sleep 60 # avoid a fast restart loop that floods the logs
    exit 64
  fi
}

# Words that mean a value was copied from an example and never filled in.
is_placeholder() {
  local v=${1,,}
  [[ -z $v || $v == *change_me* || $v == *changeme* || $v == *example* || $v == *placeholder* \
     || $v == *your_* || $v == *xxxx* || $v == "password" || $v == "secret" || $v == "1234" || $v == "123456" ]]
}

# ---------------------------------------------------------------- settings
PHONE_DOMAIN=${PHONE_DOMAIN:-}
PUBLIC_IP=${PUBLIC_IP:-}
PROVIDER_HOST=${PROVIDER_HOST:-}
PROVIDER_PORT=${PROVIDER_PORT:-5060}
PROVIDER_CODECS=${PROVIDER_CODECS:-alaw,ulaw}
PROVIDER_DTMF=${PROVIDER_DTMF:-rfc4733}
PROVIDER_EXPIRY=${PROVIDER_EXPIRY:-300}
PROVIDER_EXTRA_IPS=${PROVIDER_EXTRA_IPS:-}
SIP_PORT=${SIP_PORT:-5060}
RTP_START=${RTP_START:-10000}
RTP_END=${RTP_END:-10999}
STUN_SERVER=${STUN_SERVER:-}
DIAL_PATTERNS=${DIAL_PATTERNS:-}
ALLOW_INTERNATIONAL=${ALLOW_INTERNATIONAL:-no}
INTERNATIONAL_PREFIXES=${INTERNATIONAL_PREFIXES:-00 +}
RING_TIMEOUT=${RING_TIMEOUT:-45}
DIAL_TIMEOUT=${DIAL_TIMEOUT:-60}

is_placeholder "$PHONE_DOMAIN" && fail ".env: PHONE_DOMAIN is not set (the web address agents open, for example phone.mycompany.com)."
if [[ ! $PUBLIC_IP =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || is_placeholder "$PUBLIC_IP" || [[ $PUBLIC_IP == 203.0.113.* ]]; then
  fail ".env: PUBLIC_IP must be this server's public IPv4 address (run: curl -4 ifconfig.me)."
fi
is_placeholder "$PROVIDER_HOST" && fail ".env: PROVIDER_HOST is not set."
[[ $PROVIDER_HOST =~ ^[A-Za-z0-9.-]+$ ]] || fail ".env: PROVIDER_HOST must be a host name or IP address."
for v in PROVIDER_PORT SIP_PORT RTP_START RTP_END RING_TIMEOUT DIAL_TIMEOUT PROVIDER_EXPIRY; do
  [[ ${!v} =~ ^[0-9]+$ ]] || fail ".env: $v must be a number."
done
if [[ $RTP_START =~ ^[0-9]+$ && $RTP_END =~ ^[0-9]+$ ]]; then
  ((RTP_START >= 1024 && RTP_END <= 65535 && RTP_END > RTP_START + 10)) || fail ".env: RTP_START and RTP_END must be a range between 1024 and 65535."
fi
[[ $PROVIDER_CODECS =~ ^(alaw|ulaw)(,(alaw|ulaw))?$ ]] || fail ".env: PROVIDER_CODECS must be alaw,ulaw or ulaw,alaw (G.711 only, so no transcoding)."
[[ $PROVIDER_DTMF =~ ^(rfc4733|info|inband|auto)$ ]] || fail ".env: PROVIDER_DTMF must be rfc4733, info, inband or auto."
[[ $ALLOW_INTERNATIONAL =~ ^(yes|no)$ ]] || fail ".env: ALLOW_INTERNATIONAL must be yes or no."
[[ -z $DIAL_PATTERNS ]] && fail ".env: DIAL_PATTERNS is empty, so agents could not call any number."
for p in $DIAL_PATTERNS; do
  [[ $p =~ ^_[]0-9XZN.!+*#[-]+$ ]] || fail ".env: DIAL_PATTERNS entry '$p' is not a valid Asterisk pattern (it must start with _ and use digits, X, Z, N, [...], . or !)."
done
for p in $INTERNATIONAL_PREFIXES; do
  [[ $p =~ ^\+?[0-9]*$ && -n $p ]] || fail ".env: INTERNATIONAL_PREFIXES entry '$p' must be digits or +."
done
for ip in $PROVIDER_EXTRA_IPS; do
  [[ $ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$ ]] || fail ".env: PROVIDER_EXTRA_IPS entry '$ip' is not an IPv4 address or range."
done

# ---------------------------------------------------------------- agents
users=(); webpw=(); provext=(); provpw=()
declare -A seen_user=() seen_ext=()
if [[ ! -f $AGENTS_FILE ]]; then
  fail "agents.conf was not found. Copy agents.example to agents.conf and fill it in."
else
  n=0
  while IFS= read -r line || [[ -n $line ]]; do
    n=$((n + 1))
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*(#|$) ]] && continue
    read -r -a f <<<"$line"
    where="agents.conf line $n"
    if ((${#f[@]} != 4)); then
      fail "$where: expected 4 values separated by spaces (web username, web password, provider extension, provider password), found ${#f[@]}."
      continue
    fi
    u=${f[0]} wp=${f[1]} pe=${f[2]} pp=${f[3]}
    if [[ ! $u =~ ^[a-z0-9][a-z0-9_.]{1,31}$ ]]; then
      fail "$where: web username '$u' must be 2-32 characters: lowercase letters, digits, '.' or '_' (no spaces, no '-', no '*')."
    elif [[ $u =~ ^(s|h|i|t|o|a|e|prov|webphone|diag|provider)$ ]]; then
      fail "$where: web username '$u' is reserved, choose another one."
    elif [[ -n ${seen_user[$u]:-} ]]; then
      fail "$where: web username '$u' is already used on line ${seen_user[$u]}."
    fi
    seen_user[$u]=$n
    if is_placeholder "$wp"; then
      fail "$where: the web password for '$u' is still a placeholder."
    elif ((${#wp} < 10)); then
      fail "$where: the web password for '$u' is too short (at least 10 characters)."
    elif [[ $wp == "$u" ]]; then
      fail "$where: the web password for '$u' must not be the username."
    fi
    if [[ ! $pe =~ ^[A-Za-z0-9*#+._-]{1,64}$ ]]; then
      fail "$where: provider extension '$pe' has characters that are not allowed (use digits, letters, * # + . _ -)."
    elif [[ -n ${seen_ext[$pe]:-} ]]; then
      fail "$where: provider extension '$pe' is already used on line ${seen_ext[$pe]}."
    elif is_placeholder "$pe"; then
      fail "$where: provider extension is still a placeholder."
    fi
    seen_ext[$pe]=$n
    is_placeholder "$pp" && fail "$where: the provider password for '$u' is still a placeholder."
    [[ $wp == *'"'* || $pp == *'"'* ]] && fail "$where: passwords must not contain the \" character."
    users+=("$u"); webpw+=("$wp"); provext+=("$pe"); provpw+=("$pp")
  done <"$AGENTS_FILE"
  ((${#users[@]})) || fail "agents.conf has no agents. Add one line per agent."
fi
die_if_errors

# Escapes a value for Asterisk's config parser (';' starts a comment).
esc() { local v=${1//\\/\\\\}; printf '%s' "${v//;/\\;}"; }

# ---------------------------------------------------------------- network
LOCAL_IPS=$(ip -o -4 addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | tr '\n' ' ')
LOCAL_NETS=$(ip -o -4 addr show scope global 2>/dev/null | awk '{print $4}' | tr '\n' ' ')
# Docker bridge networks: never offer them to browsers as ICE candidates.
BRIDGE_NETS=$(ip -o -4 addr show 2>/dev/null | awk '$2 ~ /^(docker|br-|veth|virbr)/ {print $4}' | tr '\n' ' ')
PRIMARY_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')
PROVIDER_IPS=$(getent ahostsv4 "$PROVIDER_HOST" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)
if [[ -z $PROVIDER_IPS ]]; then
  echo "WARNING: could not resolve PROVIDER_HOST=$PROVIDER_HOST. Calls from the provider will be refused until it resolves (restart then)." >&2
fi

mkdir -p "$OUT" "$LOGDIR"
cp "$SRC"/*.conf "$OUT"/

# ---------------------------------------------------------------- rtp.conf
{
  echo "; generated by gen-config.sh - edit .env instead"
  echo "[general]"
  echo "rtpstart=$RTP_START"
  echo "rtpend=$RTP_END"
  echo "strictrtp=yes"
  echo "icesupport=yes"
  [[ -n $STUN_SERVER ]] && echo "stunaddr=$STUN_SERVER"
  # Behind 1:1 NAT (cloud servers): advertise the public address in ICE.
  if [[ -n $PRIMARY_IP && $PRIMARY_IP != "$PUBLIC_IP" ]]; then
    echo "ice_host_candidate_0 = $PRIMARY_IP => $PUBLIC_IP"
  fi
  for net in $BRIDGE_NETS; do echo "ice_deny = $net"; done
} >"$OUT/rtp.conf"

# ---------------------------------------------------------------- pjsip.conf
codecs_web=$PROVIDER_CODECS
{
  cat <<EOF
; generated by gen-config.sh from .env and agents.conf - do not edit, changes are overwritten
[global]
type=global
user_agent=WebPhone PBX
endpoint_identifier_order=ip,username
default_realm=webphone
max_initial_qualify_time=4
ignore_uri_user_options=yes
mwi_disable_initial_unsolicited=yes

[system]
type=system
disable_tcp_switch=yes

; Only the provider and the local WebSocket proxy may send SIP to this server.
[sip-acl]
type=acl
deny=0.0.0.0/0.0.0.0
deny=::/0
permit=127.0.0.1/32
EOF
  for ip in $PROVIDER_IPS $PROVIDER_EXTRA_IPS; do echo "permit=$ip"; done
  cat <<EOF

[transport-udp]
type=transport
protocol=udp
bind=0.0.0.0:$SIP_PORT
external_media_address=$PUBLIC_IP
external_signaling_address=$PUBLIC_IP
local_net=127.0.0.0/8
EOF
  for net in $LOCAL_NETS; do [[ $net == "$PUBLIC_IP/"* ]] || echo "local_net=$net"; done
  cat <<EOF

; Browsers connect through Caddy (HTTPS) -> login guard -> 127.0.0.1:8088/ws
[transport-ws]
type=transport
protocol=ws
bind=127.0.0.1
external_media_address=$PUBLIC_IP

[agent-endpoint](!)
type=endpoint
transport=transport-ws
context=from-agents
message_context=agent-messages
disallow=all
allow=$codecs_web
webrtc=yes
dtls_auto_generate_cert=yes
direct_media=no
dtmf_mode=rfc4733
allow_subscribe=no
allow_transfer=yes
send_pai=no
trust_id_inbound=no
; No connected-line UPDATE/re-INVITE to browsers: after a transfer Asterisk could send
; it before its ACK, which the browser rejects and then drops the ACK (silent call bug).
send_connected_line=no
rtp_timeout=0
deny=0.0.0.0/0.0.0.0
permit=127.0.0.1/32
device_state_busy_at=1
set_var=TRANSFER_CONTEXT=agent-targets

[agent-aor](!)
type=aor
max_contacts=1
remove_existing=yes
remove_unavailable=yes
qualify_frequency=0
default_expiration=120
minimum_expiration=60
maximum_expiration=600

[provider-endpoint](!)
type=endpoint
transport=transport-udp
context=from-provider
disallow=all
allow=$PROVIDER_CODECS
direct_media=no
rtp_symmetric=yes
force_rport=yes
rewrite_contact=yes
dtmf_mode=$PROVIDER_DTMF
from_domain=$PROVIDER_HOST
send_rpid=no
send_pai=no
trust_id_inbound=yes
allow_transfer=no
allow_subscribe=no
media_address=$PUBLIC_IP

[provider-aor](!)
type=aor
contact=sip:$PROVIDER_HOST:$PROVIDER_PORT
qualify_frequency=60
qualify_timeout=5

; Calls from the provider that are not matched by a registration "line" are
; identified by the provider's IP address and routed by the called user.
[provider-in](provider-endpoint)
aors=provider-in

[provider-in](provider-aor)
qualify_frequency=0

[provider-in]
type=identify
endpoint=provider-in
match=$PROVIDER_HOST
EOF
  for ip in $PROVIDER_EXTRA_IPS; do echo "match=$ip"; done
  echo

  for i in "${!users[@]}"; do
    u=${users[$i]} pe=${provext[$i]}
    cat <<EOF
; ---------------- agent $u (provider extension $pe)
[$u](agent-endpoint)
auth=$u-auth
aors=$u
callerid="$u" <$u>
set_var=AGENT=$u

[$u](agent-aor)

[$u-auth]
type=auth
auth_type=userpass
username=$u
password=$(esc "${webpw[$i]}")

[prov-$u](provider-endpoint)
aors=prov-$u
outbound_auth=prov-$u-auth
from_user=$(esc "$pe")
set_var=AGENT=$u

[prov-$u](provider-aor)

[prov-$u-auth]
type=auth
auth_type=userpass
username=$(esc "$pe")
password=$(esc "${provpw[$i]}")

[prov-$u-reg]
type=registration
transport=transport-udp
outbound_auth=prov-$u-auth
server_uri=sip:$PROVIDER_HOST:$PROVIDER_PORT
client_uri=sip:$(esc "$pe")@$PROVIDER_HOST
contact_user=$u
line=yes
endpoint=prov-$u
expiration=$PROVIDER_EXPIRY
retry_interval=60
forbidden_retry_interval=300
fatal_retry_interval=300
auth_rejection_permanent=no
max_retries=1000000

EOF
  done
} >"$OUT/pjsip.conf"

# ---------------------------------------------------------------- extensions.conf
intl_regex=$(for p in $INTERNATIONAL_PREFIXES; do printf '%s|' "${p//+/\\+}"; done)
intl_regex="^(${intl_regex%|})"
{
  cat <<EOF
; generated by gen-config.sh from .env and agents.conf - do not edit, changes are overwritten
[globals]
RING_TIMEOUT=$RING_TIMEOUT
DIAL_TIMEOUT=$DIAL_TIMEOUT
ALLOW_INTL=$ALLOW_INTERNATIONAL
INTL_REGEX=$intl_regex
CALLLOG=$LOGDIR/calls.csv
DIAGLOG=$LOGDIR/media-diag.log

#include extensions-base.conf

; Targets an agent may call or transfer to. Anything else is refused:
; a call gets 403, a transfer is rejected and the agent keeps the call.
[agent-targets]
EOF
  for u in "${users[@]}"; do
    printf 'exten => %s,1,Set(TARGET=%s)\n same => n,Goto(call-agent,s,1)\n' "$u" "$u"
  done
  for p in $DIAL_PATTERNS; do
    printf 'exten => %s,1,Set(TARGET=${EXTEN})\n same => n,Goto(call-out,s,1)\n' "$p"
  done
  if [[ $ALLOW_INTERNATIONAL == yes ]]; then
    for p in $INTERNATIONAL_PREFIXES; do
      printf 'exten => _%sX.,1,Set(TARGET=${EXTEN})\n same => n,Goto(call-out,s,1)\n' "$p"
    done
  fi
  echo
  echo "; Calls from the provider: the called user is the agent's registration contact."
  echo "[from-provider]"
  for i in "${!users[@]}"; do
    u=${users[$i]} pe=${provext[$i]}
    printf 'exten => %s,1,Set(AGENT=%s)\n same => n,Goto(ring-agent,s,1)\n' "$u" "$u"
    # The provider may also address the extension itself (with '*'), matched literally.
    if [[ $pe != "$u" && $pe != _* ]]; then
      printf 'exten => %s,1,Set(AGENT=%s)\n same => n,Goto(ring-agent,s,1)\n' "$pe" "$u"
    fi
  done
  echo "include => from-provider-other"
} >"$OUT/extensions.conf"

chown -R asterisk:asterisk "$OUT" "$LOGDIR" 2>/dev/null || true
chmod 640 "$OUT"/pjsip.conf

echo "Configuration generated: ${#users[@]} agent(s), provider $PROVIDER_HOST:$PROVIDER_PORT (resolves to: ${PROVIDER_IPS:-nothing}), public IP $PUBLIC_IP, RTP $RTP_START-$RTP_END, international calls: $ALLOW_INTERNATIONAL."
