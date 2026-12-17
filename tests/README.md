# Tests

## Status

The person asked to skip the automated tests for now. **The Playwright suite (tests 1-7 of the brief)
was not written or run**, including the stress test (200 transfers and 200 normal calls).

What was checked by hand while building, on one Linux machine with the real Compose stack and a
second Asterisk as the fake provider (`tests/provider/`):

| Check | Result |
|---|---|
| Asterisk 22.12.0 builds from the pinned, checksummed source | done |
| Config generator: 3 test agents, a provider password containing `;` | config generated, all 3 registered with the fake provider (realm = server name, extensions `1234*101`...) |
| Config generator refuses placeholders, a short password, an invalid username | clear messages naming the line, no password printed |
| `PROVIDER REGISTRATION OK/FAILED` lines in `docker compose logs asterisk` | OK lines seen |
| Caddy serves the phone, `config.json` with `no-cache`, CSP header | yes (local certificate for `localhost`) |
| `wss://localhost/ws` through Caddy and the login guard to Asterisk | WebSocket upgrade 101 |
| Ports 8088 and 8089 not reachable on the public address | not reachable |
| Dialplan and PJSIP load with no errors | yes |

**Not tested:**
- Any call: login from a browser, outgoing and incoming calls, audio both ways, hold, mute, keypad
  tones, transfers (successful and refused), busy, declined and missed calls, reconnecting after
  Asterisk restarts.
- The call log CSV and the packet loss and jitter columns (written by the dialplan, never exercised).
- The login guard's ban after failed logins.
- The transfer bug fix (see `docs/transfer-silent-call.md`).
- The three languages at 390x800 and on desktop (the web phone thread has its own smoke test, see `web/README.md`).
- coturn, a real Let's Encrypt certificate, NAT on a cloud server, and the real provider.

## Running the stack for tests

```bash
docker network create --subnet 172.30.0.0/24 provnet
docker run -d --name fakeprov --network provnet --ip 172.30.0.10 \
  -v "$PWD/tests/provider:/etc/asterisk:ro" --entrypoint asterisk webphone-asterisk:22.12.0 -f -vvv
ENV_FILE=tests/env/test.env AGENTS_FILE=./tests/env/agents.conf \
  docker compose --env-file tests/env/test.env -f docker-compose.yml -f tests/compose.test.yml up -d --build
```

`tests/compose.test.yml` builds from local base image tags. The test machine couldn't pull from Docker
Hub by digest (rate limits) and needed its proxy's CA (`devbase/node:22`). Production uses the
digests pinned in the Dockerfiles.

Fake provider numbers (`tests/provider/extensions.conf`): `0500000001` echo, `0500000002` busy,
`0500000003` rings without answer, `0500000004` logs keypad digits until `#`, `0500000005` answers then
hangs up. A call from the provider to an agent:
`docker exec fakeprov asterisk -rx "channel originate Local/1234*101@to-agent application Echo"`.
