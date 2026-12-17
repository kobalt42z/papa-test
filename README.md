# Web phone for call center agents

Agents make and receive calls in Chrome with nothing installed. This server sits between the browsers and your VoIP provider:

```
Chrome (WebRTC, WSS) <-> Caddy (HTTPS) <-> login guard <-> Asterisk 22 <-> provider (SIP/UDP) <-> customer
```

- `web/` is the phone page (Svelte). See `web/README.md`.
- `asterisk/` builds Asterisk 22.12.0 from the official source and generates its configuration from your files when it starts.
- `caddy/` serves the phone over HTTPS with an automatic Let's Encrypt certificate and forwards `/ws` to Asterisk.
- `guard/` is the login guard. It bans an address after repeated failed logins (the fail2ban equivalent, see "Security").
- `check.sh` checks the whole installation.

You only fill in two files (`.env` and `agents.conf`) and run `docker compose up -d`.

> **Not tested with the real provider.** Everything was built against a fake provider (Asterisk imitating the one in your softphone log). Before you give it to agents, follow "First test with one extension" below.

---

## 1. What you need

- A Linux server (Ubuntu 22.04/24.04 or Debian 12 are fine) with a **public IPv4 address**, 2 CPU and 2 GB RAM are plenty for 50 agents.
- Docker Engine 24 or newer with the Compose plugin (`docker compose version` must work).
- A domain name you control, for example `phone.mycompany.com`.
- For each agent: their provider extension (like `1234*101`) and its password.

## 2. DNS (or no DNS)

**Without a domain name:** set `PHONE_DOMAIN` to the server's IP address and `TLS_MODE=internal` in `.env`. Caddy makes its own certificate. The first time on each computer, Chrome shows "Your connection is not private": click **Advanced**, then **Proceed**. The microphone and calls then work. This is fine for testing or an office network. For agents outside the office, a domain avoids the warning.

- Inside the office, use the server's local IP (for example `192.168.0.20`).
- From outside, use the public IP. The router must forward the ports listed under "Firewall" to the server.

**With a domain name** (recommended), create an **A record** for your phone address pointing to the server's public IP:

```
phone.mycompany.com.   A   203.0.113.25
```

Wait until `getent hosts phone.mycompany.com` on the server shows that IP. Caddy needs it to get the HTTPS certificate.

## 3. Firewall

Open only these ports on the server (and in the cloud provider's firewall, if any):

| Port | Protocol | From | Why |
|---|---|---|---|
| 80 | TCP | anywhere | HTTPS certificate (Let's Encrypt) and redirect to HTTPS |
| 443 | TCP | anywhere | the phone page and its WebSocket |
| 10000-10999 | UDP | anywhere | call audio (RTP_START-RTP_END in `.env`) |
| 5060 | UDP | **the provider only** | calls from the provider (SIP_PORT in `.env`) |

Example with ufw (replace the provider address with what `getent hosts srv1.menytel.com` shows):

```bash
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 10000:10999/udp
sudo ufw allow from PROVIDER_IP to any port 5060 proto udp
sudo ufw enable
```

Asterisk also refuses SIP from any address that is not the provider, so 5060 stays protected even if the firewall is open. AMI, ARI and Asterisk's web port (8088) are disabled or only listen on 127.0.0.1, and so does the login guard (8089). `check.sh` verifies this.

**About the audio range:** each call uses 4 UDP ports (2 for the agent's browser, 2 for the provider), so 10000-10999 covers about 250 calls at the same time. A smaller range is fine for a small team, for example 10000-10199 for 50 calls. If you change it in `.env`, change the firewall too.

## 4. Fill in the two files

```bash
git clone https://github.com/kobalt42z/papa-test.git webphone
cd webphone
cp .env.example .env
cp agents.example agents.conf
chmod 600 .env agents.conf
nano .env
nano agents.conf
```

**`.env`**: at least `PHONE_DOMAIN` and `PUBLIC_IP` (find it with `curl -4 ifconfig.me`). Check `DIAL_PATTERNS`, which are the numbers agents may call. The defaults are Israeli landlines, mobiles, 07x, 1-800/1-700/1-599 and `*` codes. International calls are refused unless `ALLOW_INTERNATIONAL=yes`.

**`agents.conf`**: one line per agent, four values separated by spaces:

```
# web_username   web_password       provider_extension   provider_password
dana             Blue-River-2025    1234*101             (provider password of 1234*101)
yossi            Green-Hill-4471    1234*102             (provider password of 1234*102)
```

- The **web username and password** are what the agent types in the phone. Other agents call or transfer to them by web username (for example `dana`).
- The **provider extension and password** stay on the server. The browser never sees them. Asterisk registers every extension with the provider, and each agent calls out only through their own extension.
- Asterisk refuses to start while a value is still a placeholder, a web password is shorter than 10 characters, or a line is malformed. It names the line and the problem in `docker compose logs asterisk`, without printing any password.

**`phone-config.json`** (optional) holds the phone's server settings. The defaults work: the phone connects to `wss://<the page's address>/ws`. You can change it on the server at any time. Agents get the change when they reload the page, with no rebuild.

## 5. Start

```bash
docker compose up -d --build      # first build of Asterisk takes 5-10 minutes
docker compose logs -f asterisk   # wait for "PROVIDER REGISTRATION OK" lines, then Ctrl+C
./check.sh
```

Agents open `https://phone.mycompany.com` in Chrome, log in with their web username and password, and allow the microphone. A link like `https://phone.mycompany.com/?number=0501234567` fills in the number but never dials by itself.

## 6. First test with one extension

Do this before adding everyone:

1. Put **one** agent in `agents.conf` (your own extension), then `docker compose up -d`.
2. `docker compose logs asterisk | grep PROVIDER`. You must see `PROVIDER REGISTRATION OK: agent <name>`. If not, see "Can't register" below.
3. `./check.sh`. Everything should be OK.
4. Log in on a computer with a headset. Call your mobile phone. Check that you hear each other in both directions.
5. From your mobile, call the agent's extension (the number your provider routes to `1234*101`). The browser must ring, and you must hear each other.
6. During a call, press keypad keys while calling an IVR (for example your voicemail) and check that the keys are recognized. Try mute, hold and resume.
7. Transfer a call to a second agent by web username, and to a mobile number. Then try transferring to a number that isn't allowed: the transfer must fail and you must keep the call.
8. Look at the call log: `docker compose exec asterisk cat /var/log/asterisk/webphone/calls.csv`.

If the provider sends incoming calls in a way this setup doesn't expect, you'll see `Call from the provider for unknown user` in the Asterisk log. Send that line to me.

## 7. Everyday tasks

**Add, remove or change an agent:** edit `agents.conf`, then `docker compose up -d --force-recreate asterisk`. Calls in progress are cut, so do it outside working hours.

**Update** (new version of this repository):
```bash
git pull
docker compose up -d --build
```

**Logs**
- `docker compose logs asterisk`: everything, including clear `PROVIDER REGISTRATION FAILED` lines.
- Call log (CSV): `docker compose exec asterisk cat /var/log/asterisk/webphone/calls.csv`
  Columns: `time, agent, direction, number, duration_s, result, note, rx_packets, rx_lost, rx_jitter_ms, tx_packets, tx_lost, tx_jitter_ms, rtt_ms, call_id`. There's one line per agent leg. Packet loss and jitter are measured on the agent's side (browser to server). Results are `answered`, `transferred`, `missed`, `declined`, `busy`, `no answer`, `cancelled`, `unavailable`, `failed` and `refused`.
- Calls with no audio, as reported by the phone: `/var/log/asterisk/webphone/media-diag.log` (ICE, DTLS and candidate states).
- Failed logins and bans: `docker compose logs guard`
- Copy the logs out: `docker compose cp asterisk:/var/log/asterisk/webphone ./call-logs`

Logs live in Docker volumes and survive restarts and updates. They're rotated daily and deleted after `LOG_KEEP_DAYS` (90 by default). Docker's own logs are limited to 5 × 10 MB per service. Calls are never recorded.

**SIP trace** (for troubleshooting): set `SIP_TRACE=yes` in `.env`, run `docker compose up -d asterisk`, reproduce the problem, read `docker compose logs asterisk`, then set it back to `no`. Authorization lines are replaced by `[redacted]`, and the trace never goes to log files.

**Backup**: keep a copy of `.env`, `agents.conf` and `phone-config.json` somewhere safe (they contain passwords). To also save the logs and the HTTPS certificate:
```bash
docker run --rm -v webphone_asterisk_logs:/a -v webphone_caddy_data:/c -v "$PWD":/out alpine \
  tar czf /out/webphone-backup-$(date +%F).tgz /a /c
```

**Music on hold**: put 8 kHz mono `.wav` files in `asterisk/moh/` and restart Asterisk. With no files, customers hear silence while on hold.

## 8. Troubleshooting

### "Can't register" (PROVIDER REGISTRATION FAILED)
1. `docker compose logs asterisk | grep -E "PROVIDER|Registration"` shows the provider's answer.
   - **401/403 or "Rejected"**: wrong provider extension or password in `agents.conf`. The `*` must be included (`1234*101`). Fix, then `docker compose up -d --force-recreate asterisk`.
   - **timeout / no response**: the server can't reach `PROVIDER_HOST` on UDP `PROVIDER_PORT`. Check that outgoing UDP isn't blocked, and that the provider hasn't blocked your IP (ask them to allow `PUBLIC_IP`).
2. Some providers allow only one registration per extension. Close the old softphone (MicroSIP, Zoiper and so on) on that extension, because it fights with Asterisk for the registration.

### Agent can't log in to the phone
- "Login failed": wrong web username or password (from `agents.conf`, not the provider ones).
- After 5 failures within 10 minutes, the address is banned for 30 minutes (`docker compose logs guard` shows `BAN`). Wait, or restart the guard: `docker compose restart guard`. Add your office address to `LOGIN_IGNORE_IPS` if many agents share it.
- "Cannot reach the server": run `./check.sh` and look at the HTTPS and WebSocket lines.

### One-way audio or no audio
1. `PUBLIC_IP` in `.env` must be the server's real public address.
2. The UDP range `RTP_START`-`RTP_END` must be open in **every** firewall (ufw *and* the cloud provider's security group).
3. If the agent hears the customer but the customer doesn't hear the agent (or the opposite) only on calls to or from the provider, ask the provider whether they need a different DTMF/codec setting, and try `PROVIDER_CODECS=ulaw,alaw`.
4. Agents in very strict networks (some hotels or corporate Wi-Fi) may need the TURN relay (see below).
5. The phone shows "No audio is flowing on this call" when nothing flows 5 seconds after answer, and sends a report to `media-diag.log`. Send that file to support.

### "No microphone"
- The browser shows "No microphone found" when no headset is plugged in, and "The microphone is blocked" when permission was refused. Click the lock icon in Chrome's address bar, set Microphone to Allow, and reload.
- The page must be opened with `https://`. Chrome blocks the microphone on plain http.
- The Audio tab in the phone lets the agent pick the microphone and the headset.

## 9. TURN relay (optional, off by default)

Only for agents whose network blocks UDP. Set `TURN_PASSWORD` in `.env`, open UDP/TCP `3478` and UDP `TURN_MIN_PORT`-`TURN_MAX_PORT` (49160-49200) in the firewall, then start it with:

```bash
docker compose --profile turn up -d
```

and add it to `phone-config.json`:

```json
"iceServers": [
  { "urls": "stun:stun.l.google.com:19302" },
  { "urls": "turn:phone.mycompany.com:3478", "username": "webphone", "credential": "YOUR_TURN_PASSWORD" }
]
```

The TURN password is visible to anyone who opens the page. That's acceptable because the relay is locked to this server: it can only relay to `PUBLIC_IP`, so it can't be abused to reach other hosts.

## 10. Security summary

- No default passwords: Asterisk refuses to start with placeholder values or short web passwords.
- No anonymous or guest calls. Every call needs a logged-in agent, and SIP is accepted only from the provider (by address) and from the local WebSocket proxy.
- Agents may only dial `DIAL_PATTERNS` and other agents. International calls are refused unless enabled. A transfer to a number that isn't allowed is refused, and the agent keeps the call.
- One call at a time per agent. A second outgoing call is refused. A second incoming call gets "busy" from the phone and is listed as missed (Asterisk refuses a third outright).
- Failed logins: the login guard bans an address after `LOGIN_MAX_FAILURES` failures in `LOGIN_FIND_TIME` seconds, for `LOGIN_BAN_TIME` seconds. This replaces fail2ban, because Asterisk only sees the proxy's 127.0.0.1 address and can't tell attackers apart.
- The browser never stores the password. Only the username, server address, language, devices and recent calls are kept in the browser.
- Secrets live only in `.env` and `agents.conf`, which git ignores.

## 11. Choices made (and why)

- **Asterisk 22.12.0 LTS built from source**, pinned by version and sha256. It's the current LTS with the newest WebRTC/DTLS fixes, and no well-maintained official image exists.
- **Host networking** for all services. Asterisk needs it for audio through NAT without mapping thousands of ports, and the other services reach it on 127.0.0.1.
- **Ubuntu 24.04 base image**, pinned by digest, for Asterisk. **node:22.24.0-alpine**, **caddy:2.11.9-alpine** and **coturn/coturn:4.7.0** are pinned by digest too. Web packages are pinned exactly in `web/package-lock.json`.
- **G.711 only** (alaw preferred, then ulaw) on both sides, so there's no transcoding. Chrome supports both.
- **Incoming calls** are matched to the agent by the registration's `line` parameter, then by the called user (the web username, or the extension like `1234*101`), then by the provider's address.
- **Blocked numbers** get SIP 403 and the phone shows "This number is not allowed".
- **Connected-line updates to browsers are off** (`send_connected_line=no`). This is the server-side fix for the transfer bug, see `docs/transfer-silent-call.md`.
- **Call log written by the dialplan** instead of Asterisk CDR, so that there's one simple CSV line per agent with the columns you asked for.
- **Default dial patterns are Israeli** because the provider is Israeli. Change `DIAL_PATTERNS` for other countries.

See `tests/README.md` for what was tested and what was not.
