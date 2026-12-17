# Web phone

The browser phone for agents: Svelte 5, Vite, TypeScript and JsSIP 3.15.1. It's a port of
`phone-reference.html`, with the same look, texts and behavior. No backend.

## Build

```
npm ci
npm run check   # svelte-check, fails on warnings
npm run build   # output in dist/
```

Serve `dist/` as static files. All package versions are pinned exactly (`.npmrc` save-exact).
`dist/THIRD-PARTY-LICENSES.txt` holds the licenses of every bundled package, and each JS file
starts with the JsSIP MIT notice.

## Runtime config (no rebuild)

The phone reads `config.json` next to `index.html` when the page loads (copy `config.example.json`):

| key | default | meaning |
|---|---|---|
| `wss` | `wss://<page host>/ws` | Asterisk WebSocket |
| `domain` | host of `wss` | SIP domain: the agent's address is `sip:<username>@<domain>` |
| `iceServers` | `[]` | STUN/TURN for the browser |
| `mediaCheckSeconds` | `5` | delay after answer before the no-audio check |

If `config.json` is missing, the login form shows the server fields, like the reference does.
For `npm run dev`, put a copy in `public/config.json` (gitignored).

## Differences from the reference (all deliberate)

- **No-audio check:** `mediaCheckSeconds` after answer, the phone checks that RTP packets flow both ways.
  If they don't, it shows "No audio is flowing on this call…". It also logs `console.error('[webphone] no-media', …)`
  and sends a JSON report of at most 3500 characters as a SIP MESSAGE to `sip:webphone-diag@<domain>`.
  The report has the ICE, DTLS and role states, the selected pair, the candidates, the packet counts, the remote
  track state and the last 40 timed events, including the SIP first lines. It never includes headers or bodies.
  The message clears once audio arrives. The last 20 reports are kept in localStorage `phone.diag`.
- **re-INVITE or UPDATE before ACK:** JsSIP 3.15.1 answers 403 to an in-dialog INVITE or UPDATE that arrives
  after our 200 OK but before the ACK. For a re-INVITE, its dialog then drops the real ACK, so the call never
  confirms and JsSIP hangs up 32 s later. The phone now holds such a request until the ACK is processed.
  `tests/smoke.mjs` reproduces the 403 on the reference page and checks the fix. This is a candidate cause of
  the silent calls after transfer, but it isn't proven against Asterisk.
- An outgoing call answered with 403 shows "This number is not allowed." (new text in all 3 languages).
- The language buttons are 44px high instead of 40px, to meet the 44px touch target.
- Test hook: `window.__phone.session()`, `.diag` and `.lastReport()`. It holds no credentials.

## Tests

`node tests/smoke.mjs [path/to/phone-reference.html]` (after a build; needs Playwright with Chromium). It runs the
built phone against `tests/fake-pbx.mjs`, a small SIP-over-WebSocket server, with Chrome's fake microphone.
Last run: 23 of 23 passed (`tests/smoke-results.json`). It covers login, wrong password, calls both ways with
audio measured on both ends, ringback, busy, blocked, declined, missed, second call 486, keypad tones via
insertDTMF, mute, hold, failed and successful transfer, the before-ACK race, the no-audio report, recent calls,
`?number=`, the close-tab warning, and reconnecting after a server restart.

**Not tested here:** real Asterisk or the provider; Firefox and Safari; the three languages at 390x800 and on
desktop (no screenshot or overflow check run); contrast ratios; the desktop notification; headset selection on
real devices.
