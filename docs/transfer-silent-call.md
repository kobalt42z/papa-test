# Silent call after a blind transfer: analysis and fix

**Symptom (reference page, Asterisk 20.6):** a call answered after a blind transfer sometimes
connects with no audio. The browser sends 0 packets and its remote track stays muted.
It happened 2 times in about 85 transfers, never in 20 normal calls, and never in 44 transfers
with SIP logging on.

**Status:** the most likely cause was found by reading the code of Asterisk 22.12.0, Asterisk 20.6.0
and JsSIP 3.15.1. Two independent fixes are in place, one on the server and one in the phone.
**It wasn't reproduced or verified against a real failing call**: the Playwright tests and the
200-transfer run were skipped on request. The diagnostics below will capture the next failure if
the cause is something else.

## The most likely cause: an UPDATE that arrives before the ACK

1. After a blind transfer, the transferee (the customer's channel) dials the target agent. When the
   target's browser answers (200 OK), Asterisk updates the *connected line* of the target's channel
   to the transferee's identity. In a normal incoming call, that identity is already the one in the
   INVITE, so there's nothing to update. After a transfer, it changes, which explains why only
   transfers are affected.
2. `channels/chan_pjsip.c`, `update_connected_line_information()`: Asterisk sends that update as an
   **UPDATE** when the browser advertises UPDATE in `Allow` (JsSIP does), otherwise as a re-INVITE
   (`send_connected_line=yes` is the default).
3. `res/res_pjsip_session.c`, `ast_sip_session_refresh()`: for an UPDATE, the only condition is that the
   dialog is *established*. A UAC dialog is established as soon as the 2xx arrives, **before** the ACK
   is sent. The checks for "outstanding INVITE transaction" and "CONFIRMED" apply only to re-INVITEs.
   So the UPDATE, queued from the channel thread, can go out on the WebSocket before the ACK that the
   PJSIP thread sends for the same 200 OK. That's a race. Anything that slows the channel thread, such
   as SIP logging, makes the ACK win, which matches "never with SIP logging on". Asterisk 20.6 has the
   same logic.
4. JsSIP 3.15.1 (`lib/RTCSession.js`, `receiveRequest`): an in-dialog UPDATE or INVITE that arrives
   while the session waits for the ACK is answered **403 Wrong Status**. The web phone thread also found
   that `lib/Dialog.js` has already recorded the request's CSeq, so the real ACK, which has a lower CSeq, is
   dropped. The session then never reaches *confirmed*. The phone never starts the call timer or the
   tools, and JsSIP hangs up after 32 s for lack of an ACK.

What this explains: only transfers, rare, timing related, hidden by logging, and a call that looks
connected but isn't. What it doesn't fully explain: "the browser sends 0 packets". Chrome sends RTP
once ICE and DTLS complete, whatever JsSIP's SIP state. If the next report shows `dtlsState` other than
`connected`, the cause is in DTLS (see "Other candidates").

## Fixes

- **Server (this repository):** every agent endpoint has `send_connected_line=no`, so Asterisk never
  sends a connected-line UPDATE or re-INVITE to a browser, and the race can't happen. The phone shows the
  number from the INVITE, so nothing visible is lost.
- **Phone (`web/`):** an in-dialog INVITE or UPDATE that arrives before the ACK is held until the ACK is
  processed, then handed to JsSIP. This protects against any other source of early requests.
  See `web/README.md`.

These two fixes don't hide the problem with a longer timeout. They remove the out-of-order request.

## Diagnostics if it happens again

- The phone checks, `mediaCheckSeconds` (5) after answer, that packets flow both ways. If they don't,
  it shows "No audio is flowing on this call" and sends a report to the server. The server writes it to
  `/var/log/asterisk/webphone/media-diag.log` and logs a warning. The report holds the ICE and DTLS
  states, the DTLS role, the selected candidate pair, the local and remote candidates, packets sent and
  received, the remote track state, and timed events, including the SIP first lines (INVITE / 200 / ACK /
  UPDATE). It never includes headers or bodies.
- On the server, `SIP_TRACE=yes` shows whether any UPDATE or INVITE still reaches a browser before its ACK.

## Other candidates checked

- `res_rtp_asterisk.c` changes since 20.6 that touch DTLS: "Don't send RTP before DTLS has negotiated"
  (22.6.0, #1260), "Use rtp->dtls in __rtp_sendto when rtcp mux is used" (22.6.0, #1474), and "Fix dtls
  timer issues causing FRACKs and SEGVs" (22.1.0, #487). Running 22.12.0 instead of 20.6 includes them.
  None of them matches "only after transfer" as well as the UPDATE race does.
- `dtls_perform_setup()` at ICE completion (an `SSL_clear` race that could leave DTLS unfinished) is not
  called in 20.6 or 22.12, so it isn't the cause.
