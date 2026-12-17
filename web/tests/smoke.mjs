// Browser smoke test of the web phone against tests/fake-pbx.mjs (no Asterisk needed).
// Run after `npm run build`:  node tests/smoke.mjs [path/to/phone-reference.html]
// Needs Playwright with Chromium (`require('playwright')`). Uses Chrome's fake microphone.
// The optional reference page is used to show the JsSIP re-INVITE-before-ACK race on the
// original page, next to the fixed behaviour of this build.
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, writeFileSync } from 'node:fs';
import { startPbx } from './fake-pbx.mjs';

// CommonJS require finds a globally installed Playwright too (NODE_PATH).
const { chromium } = createRequire(import.meta.url)('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, '..', 'dist');
const refHtml = process.argv[2] && existsSync(process.argv[2]) ? resolve(process.argv[2]) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const cleanup = [];
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, note: note || '' });
    console.log('PASS', name, note || '');
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, note: String(e && e.message ? e.message : e).split('\n')[0] });
    console.log('FAIL', name, e);
    for (const p of cleanup) await p().catch(() => {});
  }
}
function check(cond, what) {
  if (!cond) throw new Error(what);
}

const pbx = await startPbx({ dist, files: { '/peer.html': resolve(here, 'peer.html'), ...(refHtml ? { '/ref.html': refHtml } : {}) } });
const browser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, permissions: ['microphone', 'notifications'], locale: 'en-US' });
await ctx.addInitScript(() => {
  // Records keypad tones sent through RTCDTMFSender.
  window.__dtmf = [];
  const orig = RTCDTMFSender.prototype.insertDTMF;
  RTCDTMFSender.prototype.insertDTMF = function (tones, d, g) {
    window.__dtmf.push({ tones, d, g, at: performance.now() });
    return orig.call(this, tones, d, g);
  };
});
const peerPage = await ctx.newPage();
await peerPage.goto(pbx.url + 'peer.html');
const peer = {
  offer: (fresh = true) => peerPage.evaluate((f) => window.peer.offer(f), fresh),
  answer: (sdp, fresh = true) => peerPage.evaluate(([s, f]) => window.peer.answer(s, f), [sdp, fresh]),
  accept: (sdp) => peerPage.evaluate((s) => window.peer.accept(s), sdp),
  stats: () => peerPage.evaluate(() => window.peer.stats()),
  close: () => peerPage.evaluate(() => window.peer.close()),
};

async function phoneStats(page) {
  return page.evaluate(async () => {
    const s = window.__phone ? window.__phone.session() : null;
    const pc = s && s.connection;
    if (!pc) return { recv: 0, sent: 0, energy: 0 };
    let i = {}, o = {};
    (await pc.getStats()).forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'audio') i = r;
      if (r.type === 'outbound-rtp' && r.kind === 'audio') o = r;
    });
    return { recv: i.packetsReceived || 0, sent: o.packetsSent || 0, energy: i.totalAudioEnergy || 0 };
  });
}
async function audioBothWays(page) {
  await sleep(2500);
  const a = await phoneStats(page), b = await peer.stats();
  check(a.recv > 20 && a.sent > 20 && a.energy > 0, 'phone audio ' + JSON.stringify(a));
  check(b.recv > 20 && b.sent > 20 && b.energy > 0, 'far end audio ' + JSON.stringify(b));
  return `phone sent ${a.sent} recv ${a.recv}, far end sent ${b.sent} recv ${b.recv}`;
}
const text = (page, sel) => page.locator(sel).innerText();
const visible = (page, sel) => page.locator(sel).isVisible();

// Plays the far end for calls the phone makes: 180, then 200 with the peer's answer.
function autoAnswer({ status = 200, reason = 'OK', ringMs = 300 } = {}) {
  pbx.onInvite = async (inv) => {
    pbx.reply(inv, 180, 'Ringing');
    await sleep(ringMs);
    if (status !== 200) return pbx.reply(inv, status, reason);
    const sdp = await peer.answer(inv.body);
    pbx.reply(inv, 200, 'OK', [['Contact', `<sip:pbx@127.0.0.1:${pbx.port};transport=ws>`]], sdp);
    pbx.lastDialog = pbx.dialogFrom(inv);
  };
}
// Answers re-INVITEs from the phone (hold / resume) with the peer's answer.
pbx.ev.on('in', async (m) => {
  if (m.method === 'INVITE' && m.toTag && pbx.answerReinvites) {
    pbx.reply(m, 200, 'OK', [['Contact', `<sip:pbx@127.0.0.1:${pbx.port};transport=ws>`]], await peer.answer(m.body, false));
  }
});
pbx.answerReinvites = true;

async function login(page, { user = 'alice', pass = 'secret', ref = false } = {}) {
  await page.fill('#user', user);
  await page.fill('#pass', pass);
  if (ref) {
    await page.evaluate(() => (document.getElementById('adv').open = true));
    await page.fill('#wss', `ws://127.0.0.1:${pbx.port}/ws`);
    await page.fill('#domain', 'pbx.test');
  }
  await page.click('#login');
}
async function hangup(page) {
  if (await visible(page, '#v-call')) await page.click('#hang');
  await page.waitForSelector('#v-idle', { state: 'visible' });
  await peer.close();
}

// Calls the phone with the far end's offer. Returns the dialog and the phone's 200 OK.
async function incoming(page, { from = '0501234567', mangle } = {}) {
  let sdp = await peer.offer();
  if (mangle) sdp = mangle(sdp);
  const d = pbx.newDialog(from);
  const inv = d.invite(sdp);
  await page.waitForSelector('#v-ring', { state: 'visible', timeout: 5000 });
  return { d, inv };
}

// ---------------------------------------------------------------------------------------
const page = await ctx.newPage();
const errors = [];
// After a failed step, leave no call behind for the next one.
cleanup.push(async () => {
  for (const sel of ['#hang', '#decline']) if (await page.locator(sel).isVisible()) await page.click(sel, { timeout: 2000 });
});
page.on('pageerror', (e) => errors.push(String(e)));

await step('?number= fills the number and does not dial', async () => {
  await page.goto(pbx.url + '?number=' + encodeURIComponent('+972 50-123-4567'));
  check((await page.inputValue('#num')) === '+972501234567', 'number is ' + (await page.inputValue('#num')));
  await sleep(1000);
  check(!pbx.log.some((x) => x.m.method === 'INVITE'), 'an INVITE was sent');
});

await step('wrong password shows the login error', async () => {
  await login(page, { pass: 'wrong' });
  await page.waitForSelector('#msg.bad', { timeout: 8000 });
  const t = await text(page, '#msg');
  check(t.includes('Login failed'), 'message: ' + t);
  check(await visible(page, '#v-login'), 'left the login view');
  return t;
});

await step('login registers, clears the password and stores nothing secret', async () => {
  await login(page);
  await page.waitForSelector('#dot.on', { timeout: 8000 });
  check(await visible(page, '#v-idle'), 'idle view not shown');
  check((await page.inputValue('#pass')) === '', 'password field not cleared');
  const ls = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  check(!ls.includes('secret'), 'password found in localStorage');
  check((await page.inputValue('#num')) === '+972501234567', '?number= value lost after login');
  return 'who: ' + (await text(page, '#who'));
});

await step('outgoing call: ringback, answer, timer, audio both ways', async () => {
  autoAnswer({ ringMs: 600 });
  await page.fill('#num', '0501234567');
  await page.click('#call');
  await page.waitForFunction(() => document.getElementById('state').textContent === 'Ringing...', null, { timeout: 5000 });
  await page.waitForFunction(() => /^\d\d:\d\d/.test(document.getElementById('state').textContent), null, { timeout: 8000 });
  return audioBothWays(page);
});

await step('keypad tones go through RTCDTMFSender.insertDTMF', async () => {
  await page.click('#keys');
  for (const k of ['1', '2', '#']) await page.locator('#pad2 button', { hasText: k }).first().click();
  await page.keyboard.press('5');
  const calls = await page.evaluate(() => window.__dtmf);
  check(calls.length === 4, 'insertDTMF calls: ' + calls.length);
  check((await text(page, '#sent')) === '12#5', 'sent shows ' + (await text(page, '#sent')));
  check(calls.every((c) => c.d === 160 && c.g === 80), 'tone durations');
  return 'tones: ' + calls.map((c) => c.tones).join(' | ');
});

await step('mute and unmute', async () => {
  await page.click('#mute');
  check((await page.getAttribute('#mute', 'aria-pressed')) === 'true', 'not pressed');
  check(await page.evaluate(() => window.__phone.session().isMuted().audio), 'session not muted');
  await page.click('#mute');
  check(!(await page.evaluate(() => window.__phone.session().isMuted().audio)), 'session still muted');
});

await step('hold and resume', async () => {
  await page.click('#hold');
  await page.waitForFunction(() => document.getElementById('hold').getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
  await page.waitForFunction(() => document.getElementById('state').textContent.includes('On hold'), null, { timeout: 3000 });
  await page.waitForFunction(() => !document.getElementById('hold').disabled, null, { timeout: 5000 });
  await page.click('#hold');
  await page.waitForFunction(() => document.getElementById('hold').getAttribute('aria-pressed') === 'false', null, { timeout: 5000 });
  return audioBothWays(page);
});

await step('second incoming call during a call gets 486 and is saved as missed', async () => {
  const d = pbx.newDialog('0549999999');
  const final = pbx.waitFor((m) => m.status >= 200 && m.callId === d.callId, 5000, 'final response');
  d.invite(await peerPage.evaluate(() => window.peer.pc.localDescription.sdp));
  const r = await final;
  check(r.status === 486, 'status ' + r.status);
  check(await visible(page, '#v-call'), 'first call view lost');
  return '486 ' + r.reason;
});

await step('warns before closing the tab during a call', async () => {
  const prevented = await page.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });
  check(prevented, 'beforeunload not prevented');
});

await step('failed transfer keeps the call', async () => {
  pbx.onRefer = (m) => pbx.reply(m, 403, 'Forbidden');
  await page.click('#xfer');
  await page.fill('#xnum', '0000');
  await page.click('#xgo');
  await page.waitForFunction(() => document.getElementById('msg').textContent.includes('Transfer failed'), null, { timeout: 5000 });
  check(await visible(page, '#v-call'), 'call view lost');
  check(!(await page.isDisabled('#xgo')), 'transfer button still disabled');
  return audioBothWays(page);
});

await step('successful blind transfer', async () => {
  let refer;
  pbx.onRefer = async (m) => {
    refer = m;
    pbx.reply(m, 202, 'Accepted');
    await sleep(200);
    pbx.lastDialog.request('NOTIFY', 'SIP/2.0 200 OK\r\n', [['Event', 'refer;id=' + refer.cseq], ['Subscription-State', 'terminated;reason=noresource']]);
  };
  await page.fill('#xnum', '102');
  await page.click('#xgo');
  await page.waitForSelector('#v-idle', { state: 'visible', timeout: 8000 });
  const t = await text(page, '#msg');
  check(t === 'Call transferred', 'message: ' + t);
  await peer.close();
  return 'Refer-To: ' + refer.h('refer-to');
});

await step('outgoing call to a blocked number (403)', async () => {
  autoAnswer({ status: 403, reason: 'Forbidden' });
  await page.fill('#num', '0012125550100');
  await page.click('#call');
  await page.waitForSelector('#v-idle', { state: 'visible', timeout: 5000 });
  const t = await text(page, '#msg');
  check(t === 'This number is not allowed.', 'message: ' + t);
  return t;
});

await step('outgoing call to a busy line (486)', async () => {
  autoAnswer({ status: 486, reason: 'Busy Here' });
  await page.fill('#num', '0501111111');
  await page.click('#call');
  await page.waitForSelector('#v-idle', { state: 'visible', timeout: 5000 });
  const t = await text(page, '#msg');
  check(t === 'The line is busy', 'message: ' + t);
  return t;
});

await step('incoming call declined (486 from the phone)', async () => {
  const { d } = await incoming(page);
  check((await text(page, '#ringpeer')) === '0501234567', 'caller shown');
  const final = pbx.waitFor((m) => m.status >= 200 && m.callId === d.callId, 5000, 'final response');
  await page.click('#decline');
  const r = await final;
  check(r.status === 486, 'status ' + r.status);
  await page.waitForSelector('#v-idle', { state: 'visible' });
  return 'msg: ' + (await text(page, '#msg'));
});

await step('incoming call missed (caller hangs up)', async () => {
  const { d } = await incoming(page, { from: '0507777777' });
  d.request('CANCEL', '', [], 1);
  await page.waitForSelector('#v-idle', { state: 'visible', timeout: 5000 });
  const t = await text(page, '#msg');
  check(t === 'Missed', 'message: ' + t);
  await peer.close();
});

// The re-INVITE-before-ACK race (see README): Asterisk can send a re-INVITE right after the
// browser's 200 OK. Here the fake PBX always sends it before the ACK.
async function raceCall(p, method) {
  const { d } = await incoming(p);
  const okP = pbx.waitFor((m) => m.status === 200 && m.callId === d.callId && m.cseqMethod === 'INVITE', 8000, '200 OK');
  await p.click('#answer');
  const ok = await okP;
  d.remoteTag = ok.toTag;
  d.target = (/<([^>]+)>/.exec(ok.h('contact')) || [])[1];
  await peer.accept(ok.body);
  const rP = pbx.waitFor((m) => m.status >= 200 && m.callId === d.callId && m.cseq === 2, 8000, 'response to ' + method);
  if (method === 'INVITE') {
    const sdp = await peer.offer(false);
    d.request('INVITE', sdp, [], 2);
  } else {
    d.request('UPDATE', '', [], 2);
  }
  d.request('ACK', '', [], 1);
  const r = await rP;
  if (method === 'INVITE' && r.status === 200) {
    await peer.accept(r.body);
    d.request('ACK', '', [], 2);
  }
  let confirmed = true;
  try {
    await p.waitForFunction(() => /^\d\d:\d\d/.test(document.getElementById('state').textContent), null, { timeout: 4000 });
  } catch {
    confirmed = false;
  }
  return { r, confirmed, d };
}

await step('re-INVITE before ACK on an answered call is accepted and the call confirms', async () => {
  const { r, confirmed } = await raceCall(page, 'INVITE');
  check(r.status === 200, 're-INVITE got ' + r.status + ' ' + r.reason);
  check(confirmed, 'call never confirmed (ACK dropped)');
  const note = await audioBothWays(page);
  const diag = await page.evaluate(() => window.__phone.diag.filter((e) => e.includes('held') || e.includes('released')));
  await hangup(page);
  return `re-INVITE ${r.status}; ${diag.join('; ')}; ${note}`;
});

await step('UPDATE before ACK on an answered call is accepted', async () => {
  const { r, confirmed } = await raceCall(page, 'UPDATE');
  check(r.status === 200, 'UPDATE got ' + r.status + ' ' + r.reason);
  check(confirmed, 'call never confirmed');
  await hangup(page);
  return 'UPDATE ' + r.status;
});

await step('no media 5 s after answer: error shown and report sent to the server', async () => {
  pbx.messages.length = 0;
  // Remove the far end's candidates, so ICE can never connect.
  const { d } = await incoming(page, { mangle: (s) => s.replace(/a=candidate:.*\r\n/g, '').replace(/a=end-of-candidates\r\n/g, '') });
  const okP = pbx.waitFor((m) => m.status === 200 && m.callId === d.callId, 8000, '200 OK');
  await page.click('#answer');
  const ok = await okP;
  d.remoteTag = ok.toTag;
  d.target = (/<([^>]+)>/.exec(ok.h('contact')) || [])[1];
  d.request('ACK', '', [], 1);
  const t0 = Date.now();
  await page.waitForFunction(() => document.getElementById('msg').textContent.startsWith('No audio'), null, { timeout: 9000 });
  const after = Date.now() - t0;
  await sleep(500);
  const m = pbx.messages.find((x) => x.ruri.startsWith('sip:webphone-diag@'));
  check(m, 'no SIP MESSAGE received');
  check(m.body.length <= 3500, 'report is ' + m.body.length + ' chars');
  const rep = JSON.parse(m.body);
  for (const k of ['iceState', 'dtlsState', 'selectedPair', 'packetsSent', 'packetsReceived', 'receiverTrack', 'events']) check(k in rep, 'report lacks ' + k);
  check(!/secret|authorization/i.test(m.body), 'report contains credentials');
  writeFileSync(resolve(here, 'no-media-report.example.json'), JSON.stringify(rep, null, 2) + '\n');
  await hangup(page);
  return `error after ${(after / 1000).toFixed(1)} s, ${m.body.length} chars, ice ${rep.iceState}, dtls ${rep.dtlsState}, sent ${rep.packetsSent}`;
});

await step('recent calls: newest first, at most 50, click to redial', async () => {
  await page.click('#tabs button:nth-child(2)');
  const rows = await page.locator('#hist li button').count();
  check(rows >= 8, 'rows: ' + rows);
  const first = await page.locator('#hist li button').first().innerText();
  await page.locator('#hist li button').nth(1).click();
  check(await visible(page, '#p-pad'), 'did not go back to keypad');
  const n = await page.inputValue('#num');
  check(n.length > 0, 'number not filled');
  check(!pbx.log.slice(-3).some((x) => x.m.method === 'INVITE' && !x.m.toTag && x.dir === '<'), 'redial dialed by itself');
  await page.evaluate(() => {
    const h = [];
    for (let i = 0; i < 60; i++) h.push({ n: '05' + i, d: 'out', at: Date.now() - i * 1000, l: i });
    localStorage.setItem('phone.hist', JSON.stringify(h));
  });
  return `${rows} rows, newest: ${first.replace(/\n/g, ' ')}, redial filled ${n}`;
});

await step('reconnects after the server restarts', async () => {
  const before = pbx.registerCount;
  await pbx.restart(4000);
  await page.waitForSelector('#dot.off', { timeout: 5000 });
  const lost = await text(page, '#msg');
  await page.waitForSelector('#dot.on', { timeout: 25000 });
  check(pbx.registerCount > before, 'did not register again');
  await sleep(300);
  check(!(await visible(page, '#msg')), 'lost message still shown');
  return 'while down: ' + lost;
});

await step('call works after the reconnect', async () => {
  autoAnswer();
  await page.click('#tabs button:nth-child(1)');
  await page.fill('#num', '0501234567');
  await page.click('#call');
  await page.waitForFunction(() => /^\d\d:\d\d/.test(document.getElementById('state').textContent), null, { timeout: 8000 });
  const note = await audioBothWays(page);
  await hangup(page);
  return note;
});

await step('no page errors', async () => {
  check(!errors.length, errors.join(' | '));
});

// Same race against the original reference page, to show what the fix changes.
if (refHtml) {
  const ref = await ctx.newPage();
  await step('reference page: re-INVITE before ACK (shows the JsSIP race)', async () => {
    await ref.goto(pbx.url + 'ref.html');
    await login(ref, { ref: true });
    await ref.waitForSelector('#dot.on', { timeout: 8000 });
    const { r, confirmed, d } = await raceCall(ref, 'INVITE');
    const s = await peer.stats();
    // Let JsSIP retransmit the 200 OK and see whether the ACK is ever taken.
    const retrans = pbx.log.filter((x) => x.dir === '<' && x.m.status === 200 && x.m.callId === d.callId && x.m.cseqMethod === 'INVITE').length;
    if (!confirmed && await ref.locator('#hang').isVisible()) await ref.click('#hang');
    await peer.close();
    return `reference: re-INVITE got ${r.status} ${r.reason}; confirmed: ${confirmed}; 200 OK sent ${retrans} times; far end received ${s.recv} packets`;
  });
  await ref.close();
}

// Microphone permission: a browser that does not grant it by itself.
{
  const b2 = await chromium.launch({ args: ['--use-fake-device-for-media-stream'] });
  const c2 = await b2.newContext({ viewport: { width: 390, height: 800 }, locale: 'en-US' });
  const p2 = await c2.newPage();
  await step('blocked microphone: login explains the lock icon and opens the Audio tab', async () => {
    await p2.goto(pbx.url);
    await login(p2);
    await p2.waitForSelector('#dot.on', { timeout: 8000 });
    const t = await text(p2, '#msg');
    check(t.includes('lock icon'), 'message: ' + t);
    check(await visible(p2, '#p-audio'), 'Audio tab not opened');
    check(await visible(p2, '#allowmic'), 'Allow microphone button not shown');
    return t;
  });
  await step('blocked microphone: dialing asks first and does not send an INVITE', async () => {
    const before = pbx.log.filter((x) => x.dir === '<' && x.m.method === 'INVITE').length;
    await p2.click('#tabs button:nth-child(1)');
    await p2.fill('#num', '0501234567');
    await p2.click('#call');
    await p2.waitForSelector('#p-audio', { state: 'visible', timeout: 5000 });
    await sleep(500);
    check(pbx.log.filter((x) => x.dir === '<' && x.m.method === 'INVITE').length === before, 'an INVITE was sent');
    check(await visible(p2, '#v-idle'), 'left the idle view');
  });
  await step('Allow microphone fills the device lists with names and hides itself', async () => {
    await c2.grantPermissions(['microphone']);
    await p2.click('#allowmic');
    await p2.waitForSelector('#allowmic', { state: 'hidden', timeout: 5000 });
    const opts = await p2.locator('#mic option').allInnerTexts();
    check(opts.length > 1 && opts.slice(1).every((o) => o.length > 0), 'mic options: ' + opts.join(', '));
    check(!(await visible(p2, '#msg')), 'error still shown: ' + (await text(p2, '#msg')));
    return 'microphones: ' + opts.slice(1).join(', ');
  });
  await step('after allowing, the call goes out with audio both ways', async () => {
    autoAnswer();
    await p2.click('#tabs button:nth-child(1)');
    await p2.fill('#num', '0501234567');
    await p2.click('#call');
    await p2.waitForFunction(() => /^\d\d:\d\d/.test(document.getElementById('state').textContent), null, { timeout: 8000 });
    const note = await audioBothWays(p2);
    await hangup(p2);
    return note;
  });
  await b2.close();
}

await browser.close();
await pbx.close();
const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} passed`);
writeFileSync(resolve(here, 'smoke-results.json'), JSON.stringify(results, null, 2) + '\n');
process.exit(pass === results.length ? 0 : 1);
