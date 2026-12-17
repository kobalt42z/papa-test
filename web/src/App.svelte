<script lang="ts">
  // Port of phone-reference.html to Svelte 5. Markup, texts, classes and behavior follow the
  // reference line by line; differences are marked "added" and listed in README.md.
  import { onMount, tick } from 'svelte';
  import * as JsSIP from 'jssip';
  import { T, type Key, type Lang } from './lib/i18n';
  import { store } from './lib/store';
  import { CONFIG, serverFixed } from './lib/config';
  import { tone, unlockAudio } from './lib/tones';
  import { clean, dur, target } from './lib/numbers';
  import { MediaDiag, compactReport, saveDiag, sipTap } from './lib/diag';
  import { Status as SessionStatus } from 'jssip/lib/RTCSession';
  import type { IncomingRequest } from 'jssip/lib/SIPMessage';

  type Dir = 'miss' | 'in' | 'out';
  interface Rec { n: string; d: Dir; at: number; l: number }
  type Online = true | 'lost' | 'connecting' | '';
  type Session = JsSIP.RTCSession & { micError?: { name: string } };

  // ---------- language ----------
  let initial = store.get<string>('lang', (navigator.language || 'en').slice(0, 2));
  let lang = $state<Lang>(initial in T ? (initial as Lang) : 'en');
  const t = (k: Key): string => T[lang][k];
  function setLang(l: Lang) {
    lang = l;
    store.set('lang', l);
  }
  $effect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'he' ? 'rtl' : 'ltr';
  });

  // ---------- view state ----------
  let view = $state<'login' | 'idle' | 'ring' | 'call'>('login');
  let panelName = $state<'pad' | 'recent' | 'audio'>('pad');
  let msgKey = $state<[Key, boolean, string] | null>(null);
  let stateKey = $state<Key | ''>('');
  let onlineK = $state<Online>('');
  let loggedUser = $state('');

  let user = $state(store.get('user', ''));
  let pass = $state('');
  let wss = $state(CONFIG.wss || store.get('wss', ''));
  let domain = $state(CONFIG.domain || store.get('domain', ''));
  let advHidden = serverFixed;
  let advOpen = $state(!serverFixed && !(CONFIG.wss || store.get('wss', '')));
  let loginDisabled = $state(false);

  let num = $state(clean(new URLSearchParams(location.search).get('number') || ''));
  let callDisabled = $state(false);
  let logoutHidden = $state(true);
  let ringPeer = $state('');
  let peer = $state('');

  let toolsOn = $state(false);
  let mutePressed = $state(false);
  let holdPressed = $state(false);
  let holdBusy = $state(false);
  let keysOpen = $state(false);
  let xferOpen = $state(false);
  let sent = $state('');
  let xnum = $state('');
  let xgoDisabled = $state(false);
  let qual = $state('');
  let qualWarn = $state(false);

  let hist = $state<Rec[]>(store.get<Rec[]>('hist', []));
  let mics = $state<MediaDeviceInfo[]>([]);
  let spks = $state<MediaDeviceInfo[]>([]);
  let mic = $state(store.get('mic', ''));
  // added: microphone permission, so the Audio tab can ask for it and show real device names.
  let micState = $state<PermissionState | 'unknown'>('unknown');
  let micAsking = $state(false);
  let spk = $state(store.get('spk', ''));

  // ---------- element refs ----------
  let audioEl: HTMLAudioElement;
  let numEl: HTMLInputElement;
  let answerEl: HTMLButtonElement;
  let xnumEl: HTMLInputElement | undefined = $state();

  // ---------- phone state (not rendered) ----------
  let ua: JsSIP.UA | null = null;
  let s: Session | null = null;
  let rec: Rec = { n: '', d: 'out', at: 0, l: 0 };
  let startAt = $state(0);
  let now = $state(Date.now());
  let tickT: ReturnType<typeof setInterval> | undefined;
  let statT: ReturnType<typeof setInterval> | undefined;
  let watchT: ReturnType<typeof setTimeout> | undefined;
  let last: { r: number; l: number } | null = null;
  let registered = false;
  let everOn = false;
  let transferring = false;
  let diag: MediaDiag | null = null;
  let lastReport: unknown = null;
  let sipDomain = '';

  const msg = (k: Key | '', bad = false, extra = '') => (msgKey = k ? [k, bad, extra] : null);
  const setState = (k: Key | '') => (stateKey = k);
  const online = (k: Online) => (onlineK = k);
  const who = $derived(onlineK === true ? loggedUser : t(onlineK || 'offline'));
  const clockText = $derived(startAt ? dur(Math.floor((now - startAt) / 1000)) + (holdPressed ? ' · ' + t('onhold') : '') : '');
  const delHidden = $derived(!num);

  function focusNum() {
    void tick().then(() => numEl?.focus());
  }
  function tab(p: 'pad' | 'recent' | 'audio') {
    panelName = p;
  }

  // ---------- audio devices ----------
  async function devices() {
    let l: MediaDeviceInfo[] = [];
    try {
      l = await navigator.mediaDevices.enumerateDevices();
    } catch {
      /* not allowed yet */
    }
    const ok = (d: MediaDeviceInfo, kind: string) =>
      d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications';
    mics = l.filter((d) => ok(d, 'audioinput'));
    spks = l.filter((d) => ok(d, 'audiooutput'));
    const keepMic = store.get('mic', '');
    const keepSpk = store.get('spk', '');
    mic = mics.some((d) => d.deviceId === keepMic) ? keepMic : '';
    spk = spks.some((d) => d.deviceId === keepSpk) ? keepSpk : '';
  }
  function micChange() {
    store.set('mic', mic);
  }
  function spkChange() {
    store.set('spk', spk);
    sink();
  }
  function sink() {
    const a = audioEl as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
    if (a.setSinkId) a.setSinkId(spk || '').catch(() => {});
  }
  // On a microphone problem, show why and open the Audio tab, where the agent can fix it.
  function micErr(e: { name?: string } | null | undefined) {
    const missing = !!e && (e.name === 'NotFoundError' || e.name === 'OverconstrainedError');
    if (!missing) micState = 'denied';
    msg(missing ? 'nomic' : 'micblocked', true);
    tab('audio');
  }
  const audioC = (): MediaTrackConstraints => ({
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...(mic ? { deviceId: { ideal: mic } } : {}),
  });
  async function checkMic(): Promise<boolean> {
    try {
      const m = await navigator.mediaDevices.getUserMedia({ audio: audioC() });
      m.getTracks().forEach((x) => x.stop());
      micState = 'granted';
      await devices();
      return true;
    } catch (e) {
      micErr(e as { name?: string });
      return false;
    }
  }
  // added: "Allow microphone" button. Asks the browser (or explains the lock icon when blocked).
  async function allowMic() {
    micAsking = true;
    if (await checkMic()) {
      if (msgKey && (msgKey[0] === 'micblocked' || msgKey[0] === 'nomic')) msg('');
      if (!mics.length) msg('nomic', true);
    }
    micAsking = false;
  }
  const opts = () => ({
    mediaConstraints: { audio: audioC(), video: false },
    pcConfig: { iceServers: CONFIG.iceServers },
  });

  // ---------- SIP trace for diagnostics (first line and CSeq only, never headers or bodies) ----------
  function tapSocket(sock: JsSIP.WebSocketInterface) {
    const x = sock as unknown as { send: (m: string) => boolean; ondata?: (d: unknown) => void };
    const send = x.send.bind(x);
    x.send = (m: string) => {
      sipTap('>', m);
      return send(m);
    };
    let od: ((d: unknown) => void) | undefined;
    Object.defineProperty(x, 'ondata', {
      configurable: true,
      get: () => od,
      set: (f) => {
        od = f
          ? (d: unknown) => {
              sipTap('<', d);
              f(d);
            }
          : f;
      },
    });
  }

  // ---------- login ----------
  async function login(e: SubmitEvent) {
    e.preventDefault();
    if (ua) return;
    const u = user.trim(),
      password = pass,
      w = wss.trim();
    let host: string;
    try {
      const x = new URL(w);
      if (!/^wss?:$/.test(x.protocol)) throw 0;
      host = x.hostname;
    } catch {
      advOpen = true;
      msg('needwss', true);
      return;
    }
    sipDomain = domain.trim() || host;
    unlockAudio();
    try {
      if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
    } catch {
      /* no notifications */
    }
    loginDisabled = true;
    msg('connecting');
    const micOk = await checkMic();
    let me: JsSIP.UA;
    try {
      const sock = new JsSIP.WebSocketInterface(w);
      tapSocket(sock);
      me = new JsSIP.UA({
        sockets: [sock],
        uri: 'sip:' + u + '@' + sipDomain,
        authorization_user: u,
        password,
        register_expires: 120,
        session_timers: false,
        connection_recovery_min_interval: 2,
        connection_recovery_max_interval: 15,
        user_agent: 'WebPhone',
      });
    } catch {
      loginDisabled = false;
      msg('badlogin', true);
      return;
    }
    holdUntilAck(me);
    ua = me;
    registered = everOn = false;
    loggedUser = u;
    online('connecting');
    store.set('user', u);
    store.set('wss', w);
    store.set('domain', domain.trim());
    me.on('registered', () => {
      if (ua !== me) return;
      const first = !everOn;
      registered = everOn = true;
      online(true);
      pass = '';
      callDisabled = false;
      logoutHidden = false;
      if (first) {
        if (micOk) msg('');
        if (!s) {
          view = 'idle';
          focusNum();
        }
      } else if (msgKey && msgKey[0] === 'lost') msg('');
    });
    me.on('registrationFailed', (r: any) => {
      if (ua !== me) return;
      registered = false;
      const c = r.response && r.response.status_code;
      if (everOn && !c) {
        online('lost');
        return;
      }
      if (s) return;
      quit();
      if (c === 401 || c === 403 || c === 404) msg('badlogin', true);
      else msg(c ? 'nologin' : 'noserver', true, c ? c + ' ' + r.response.reason_phrase : '');
    });
    me.on('disconnected', () => {
      if (ua !== me) return;
      registered = false;
      if (!everOn) {
        quit();
        msg('noserver', true);
        return;
      }
      online('lost');
      if (!s) msg('lost', true);
      callDisabled = true;
    });
    me.on('newRTCSession', (n: any) => {
      if (n.originator !== 'remote') return;
      const from: string = n.session.remote_identity.uri.user || '';
      if (s) {
        add({ n: from, d: 'miss', at: Date.now(), l: 0 });
        n.session.terminate({ status_code: 486 });
        return;
      }
      rec = { n: from, d: 'miss', at: Date.now(), l: 0 };
      attach(n.session);
      logoutHidden = true;
      ringPeer = from || t('unknown');
      msg('');
      view = 'ring';
      tone('ring');
      void tick().then(() => answerEl?.focus());
      try {
        if (document.hidden && Notification.permission === 'granted') {
          const x = new Notification(t('incoming'), { body: from, tag: 'call', requireInteraction: true });
          x.onclick = () => {
            window.focus();
            x.close();
          };
          n.session.on('ended', () => x.close());
          n.session.on('failed', () => x.close());
          n.session.on('accepted', () => x.close());
        }
      } catch {
        /* no notifications */
      }
    });
    me.start();
  }
  // added: JsSIP answers 403 to a re-INVITE or UPDATE that arrives after our 200 OK but before
  // the ACK, and its dialog then drops that ACK (the re-INVITE raised the expected ACK CSeq).
  // Asterisk can send such a request right after a transferred call is answered. Keep it
  // until the ACK has been processed, then hand it to JsSIP as if it had just arrived.
  function holdUntilAck(me: JsSIP.UA) {
    const pass = me.receiveRequest.bind(me);
    me.receiveRequest = (req: IncomingRequest) => {
      const x = s;
      if (
        x &&
        (req.method === 'INVITE' || req.method === 'UPDATE') &&
        req.to_tag &&
        x.status === SessionStatus.WAITING_FOR_ACK &&
        x.id === (req.call_id ?? '') + (req.from_tag ?? '')
      ) {
        diag?.log('held ' + req.method + ' cseq ' + req.cseq + ' until ACK');
        let done = false;
        const release = () => {
          if (done) return;
          done = true;
          diag?.log('released ' + req.method + ' cseq ' + req.cseq);
          pass(req);
        };
        x.once('confirmed', release);
        x.once('ended', release);
        x.once('failed', release);
        return;
      }
      pass(req);
    };
  }
  function quit() {
    const u = ua;
    ua = null;
    registered = everOn = false;
    if (u) u.stop();
    loginDisabled = false;
    logoutHidden = true;
    online('');
    view = 'login';
  }
  function logout() {
    if (s) return;
    msg('');
    tab('pad');
    quit();
  }

  // ---------- calls ----------
  async function dial(raw: string) {
    const n = clean(raw),
      to = target(n);
    if (!to) {
      msg('badnum', true);
      numEl?.focus();
      return;
    }
    if (s || !registered || !ua) return;
    // added: ask for the microphone first, instead of a call that fails with "User Denied Media Access".
    if (micState !== 'granted' && !(await checkMic())) return;
    if (s || !registered || !ua) return;
    msg('');
    rec = { n, d: 'out', at: Date.now(), l: 0 };
    num = '';
    peer = n;
    setState('calling');
    view = 'call';
    try {
      attach(ua.call(to, opts()) as Session);
      tools(false);
    } catch (e) {
      s = null;
      view = 'idle';
      tools(false);
      msg('failed', true, (e as Error).message);
    }
  }
  function answer() {
    tone();
    peer = ringPeer;
    setState('connecting');
    view = 'call';
    tools(false);
    s?.answer(opts());
  }
  const decline = () => s && s.terminate({ status_code: 486 });
  const hang = () => s && s.terminate();

  function tools(on: boolean) {
    logoutHidden = !!s || !registered;
    toolsOn = on;
    holdBusy = false;
    if (!on) {
      keysOpen = xferOpen = false;
      mutePressed = holdPressed = false;
      sent = '';
      xnum = '';
      xgoDisabled = false;
      qual = '';
    }
  }

  function attach(x: Session) {
    s = x;
    transferring = false;
    diag = new MediaDiag();
    const d = diag;
    let ice: ReturnType<typeof setTimeout> | undefined;
    x.on('icecandidate', (e: any) => {
      clearTimeout(ice);
      ice = setTimeout(() => e.ready(), 1000);
    });
    const hook = (pc: RTCPeerConnection) => {
      d.watch(pc);
      pc.addEventListener('track', (e) => {
        d.log('remote track ' + (e.track.muted ? 'muted' : 'unmuted'));
        e.track.addEventListener('unmute', () => d.log('remote track unmute'));
        e.track.addEventListener('mute', () => d.log('remote track mute'));
        audioEl.srcObject = e.streams[0] || new MediaStream([e.track]);
        sink();
        audioEl.play().catch(() => {});
      });
    };
    if (x.connection) hook(x.connection);
    else x.on('peerconnection', (e: any) => hook(e.peerconnection));
    x.on('sdp', (e: any) => d.log('sdp ' + e.originator + ' ' + e.type));
    x.on('reinvite', () => d.log('re-INVITE received'));
    x.on('update', () => d.log('UPDATE received'));
    x.on('accepted', () => d.log('accepted'));
    x.on('progress', (e: any) => {
      if (e.originator === 'remote') {
        setState('ringing');
        if (!(e.response && e.response.body)) tone('back');
        else tone();
      }
    });
    x.on('getusermediafailed', (e: any) => {
      x.micError = e || { name: 'NotAllowedError' };
    });
    x.on('confirmed', () => {
      d.log('confirmed');
      if (s !== x || startAt) return;
      tone();
      startAt = now = Date.now();
      if (rec.d === 'miss') rec.d = 'in';
      stateKey = '';
      tools(true);
      last = null;
      tickT = setInterval(() => (now = Date.now()), 1000);
      statT = setInterval(() => quality(x), 3000);
      // added: media watchdog
      watchT = setTimeout(() => void mediaCheck(x, d), CONFIG.mediaCheckSeconds * 1000);
    });
    x.on('hold', (e: any) => {
      if (e.originator === 'local') holdPressed = true;
    });
    x.on('unhold', (e: any) => {
      if (e.originator === 'local') holdPressed = false;
    });
    const done = (k: Key, bad?: boolean, extra?: string) => {
      if (s !== x) return;
      clearTimeout(ice);
      clearInterval(tickT);
      clearInterval(statT);
      clearTimeout(watchT);
      d.close();
      tone();
      rec.l = startAt ? Math.round((Date.now() - startAt) / 1000) : 0;
      add(rec);
      s = null;
      startAt = 0;
      stateKey = '';
      tools(false);
      audioEl.srcObject = null;
      callDisabled = !registered;
      if (!ua) return;
      view = 'idle';
      focusNum();
      if (x.micError) return micErr(x.micError);
      if (registered) msg(k, bad, extra);
      else msg('lost', true);
    };
    x.on('ended', () => done(transferring ? 'xok' : 'ended'));
    x.on('failed', (e: any) => {
      const c = e.message && e.message.status_code;
      if (rec.d === 'miss') return done(e.originator === 'local' ? 'rejected' : 'missed');
      if (e.originator === 'local' && !x.micError && e.cause === 'Canceled') return done('ended');
      if (c === 486 || c === 600) return done('busy');
      if (c === 480 || c === 408 || c === 487) return done('noans');
      if (c === 603) return done('rejected');
      if (c === 403) return done('blocked', true); // added: number not allowed by the server
      done('failed', true, c ? c + ' ' + e.message.reason_phrase : e.cause);
    });
  }

  // added: if no audio flows a few seconds after answer, say so and log why.
  async function mediaCheck(x: Session, d: MediaDiag) {
    if (s !== x) return;
    const snap = await d.snapshot();
    if (s !== x || !snap || holdPressed || x.isOnHold().remote) return;
    if (snap.packetsSent > 0 && snap.packetsReceived > 0) return;
    msg('noaudio', true);
    const base = {
      kind: 'no-media',
      at: new Date().toISOString(),
      user: loggedUser,
      peer,
      direction: rec.d,
      callId: (x as unknown as { id?: string }).id || '',
      browser: navigator.userAgent,
    };
    const report = { ...base, ...snap, events: d.events };
    lastReport = report;
    console.error('[webphone] no-media', JSON.stringify(report));
    saveDiag(report);
    try {
      ua?.sendMessage('sip:webphone-diag@' + sipDomain, compactReport(base, snap, d.events), {
        contentType: 'application/json',
      });
    } catch {
      /* offline */
    }
  }

  function mute() {
    if (!s) return;
    const m = s.isMuted().audio;
    if (m) s.unmute({ audio: true });
    else s.mute({ audio: true });
    mutePressed = !m;
  }
  function hold() {
    if (!s) return;
    holdBusy = true;
    const back = () => {
      if (s) holdBusy = false;
    };
    const ok = s.isOnHold().local ? s.unhold({}, back) : s.hold({}, back);
    if (!ok) back();
    setTimeout(back, 4000);
  }
  function panel(which: 'keys' | 'xfer') {
    const open = which === 'keys' ? !keysOpen : !xferOpen;
    keysOpen = xferOpen = false;
    if (which === 'keys') keysOpen = open;
    else xferOpen = open;
  }
  function xferClick() {
    panel('xfer');
    if (xferOpen) void tick().then(() => xnumEl?.focus());
  }
  function transfer(e: SubmitEvent) {
    e.preventDefault();
    const x = s;
    if (!x) return;
    const to = target(clean(xnum));
    if (!to) {
      msg('badnum', true);
      return;
    }
    const bad = () => {
      if (s !== x) return;
      transferring = false;
      xgoDisabled = false;
      msg('xbad', true);
    };
    transferring = true;
    xgoDisabled = true;
    msg('xfering');
    x.refer(to, {
      eventHandlers: {
        requestFailed: bad,
        failed: bad,
        accepted: () => {
          if (s === x) x.terminate();
        },
      },
    });
  }
  const KEYS = '123456789*0#'.split('');
  function padKey(k: string) {
    num += k;
    numEl?.focus();
  }
  // Keypad tones: RTCDTMFSender directly (JsSIP's sendDTMF was over a second slower per digit).
  function digit(k: string) {
    if (!s || !s.connection) return;
    const sender = s.connection.getSenders().find((x) => x.dtmf && x.track && x.track.kind === 'audio');
    const d = sender && sender.dtmf;
    if (!d || !d.canInsertDTMF) return;
    d.insertDTMF(d.toneBuffer + k, 160, 80);
    sent += k;
  }
  function onKey(e: KeyboardEvent) {
    if (view === 'call' && keysOpen && /^[0-9*#]$/.test(e.key)) digit(e.key);
  }
  async function quality(x: Session) {
    if (!x.connection || s !== x) return;
    let a: any;
    (await x.connection.getStats()).forEach((r: any) => {
      if (r.type === 'inbound-rtp' && r.kind === 'audio') a = r;
    });
    if (s !== x) return;
    const cur = { r: a ? a.packetsReceived : 0, l: a ? a.packetsLost : 0 },
      p = last;
    last = cur;
    if (!p || x.isOnHold().local || x.isOnHold().remote) {
      qual = '';
      return;
    }
    const r = cur.r - p.r,
      l = Math.max(0, cur.l - p.l),
      loss = r + l ? l / (r + l) : 0,
      j = a ? a.jitter * 1000 : 0,
      k: Key = !r ? 'silent' : loss > 0.03 || j > 50 ? 'poor' : loss > 0.01 || j > 30 ? 'fair' : 'good';
    qual = k;
    qualWarn = k !== 'good';
    // added: the "no audio" error goes away once audio arrives again.
    if (r && msgKey && msgKey[0] === 'noaudio') msg('');
  }
  function beforeUnload(e: BeforeUnloadEvent) {
    if (s) {
      e.preventDefault();
      e.returnValue = '';
    }
  }

  // ---------- recent calls ----------
  function add(r: Rec) {
    const h = store.get<Rec[]>('hist', []);
    h.unshift({ ...r });
    store.set('hist', h.slice(0, 50));
    hist = h.slice(0, 50);
  }
  function clearHist() {
    store.set('hist', []);
    hist = [];
  }
  function when(r: Rec) {
    const d = new Date(r.at),
      today = d.toDateString() === new Date().toDateString();
    return d.toLocaleString(
      lang,
      today ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' },
    );
  }
  function redial(r: Rec) {
    num = r.n;
    tab('pad');
    focusNum();
  }
  const ICON = { out: 'M7 17L17 7M9 7h8v8', in: 'M17 7L7 17M15 17H7V9', miss: 'M6 6l12 12M18 6L6 18' };

  onMount(() => {
    if (navigator.mediaDevices) navigator.mediaDevices.ondevicechange = devices;
    void devices();
    // added: follow the microphone permission, e.g. after the agent unblocks it from the lock icon.
    navigator.permissions
      ?.query({ name: 'microphone' as PermissionName })
      .then((p) => {
        micState = p.state;
        p.onchange = () => {
          micState = p.state;
          void devices();
          if (p.state === 'granted' && msgKey && msgKey[0] === 'micblocked') msg('');
        };
      })
      .catch(() => {});
    // Test hook: lets the automated tests read call statistics. Holds no credentials.
    (window as unknown as { __phone: unknown }).__phone = {
      session: () => s,
      get diag() {
        return diag ? diag.events.slice() : [];
      },
      lastReport: () => lastReport,
    };
  });
</script>

<svelte:window onkeydown={onKey} onbeforeunload={beforeUnload} />

<div id="app">
  <header>
    <div class="me"><span id="dot" class={onlineK === true ? 'on' : onlineK === 'lost' ? 'off' : ''}></span><span id="who">{who}</span></div>
    <div class="seg ltr" id="langs">
      <button type="button" aria-label="English" aria-pressed={lang === 'en'} onclick={() => setLang('en')}>EN</button><button type="button" aria-label="עברית" aria-pressed={lang === 'he'} onclick={() => setLang('he')}>עב</button><button type="button" aria-label="Français" aria-pressed={lang === 'fr'} onclick={() => setLang('fr')}>FR</button>
    </div>
  </header>
  <p id="msg" role="status" hidden={!msgKey} class={msgKey ? (msgKey[1] ? 'bad' : msgKey[0] === 'xok' ? 'ok' : '') : ''}>{msgKey ? t(msgKey[0]) + msgKey[2] : ''}</p>

  <section id="v-login" hidden={view !== 'login'}>
    <form id="loginform" style="margin:auto 0" onsubmit={login}>
      <h1 style="margin-bottom:24px">{t('welcome')}</h1>
      <label for="user">{t('user')}</label><input id="user" class="ltr" autocomplete="username" required bind:value={user} />
      <label for="pass">{t('pass')}</label><input id="pass" class="ltr" type="password" autocomplete="current-password" required bind:value={pass} />
      <details id="adv" hidden={advHidden} bind:open={advOpen}>
        <summary>{t('server')}</summary>
        <label for="wss" style="margin-top:4px">{t('wss')}</label><input id="wss" class="ltr" placeholder="wss://phone.example.com/ws" bind:value={wss} />
        <label for="domain">{t('domain')}</label><input id="domain" class="ltr" bind:value={domain} />
      </details>
      <button class="mint wide" id="login" style="margin-top:24px" disabled={loginDisabled}>{t('login')}</button>
    </form>
  </section>

  <section id="v-idle" hidden={view !== 'idle'}>
    <div id="p-pad" hidden={panelName !== 'pad'}>
      <form id="dialform" onsubmit={(e) => { e.preventDefault(); dial(num); }}>
        <div class="numbox">
          <input id="num" type="tel" autocomplete="off" aria-label={t('number')} placeholder={t('number')} bind:value={num} bind:this={numEl} /><button type="button" id="del" hidden={delHidden} aria-label={t('del')} onclick={() => { num = num.slice(0, -1); numEl.focus(); }}><svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24"><path d="M9 5h11a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-6-7zM12 9.5l5 5M17 9.5l-5 5" /></svg></button>
        </div>
        <div class="keys" id="pad">
          {#each KEYS as k (k)}<button type="button" class="up" onclick={() => padKey(k)}>{k}</button>{/each}
        </div>
        <button class="mint wide" id="call" disabled={callDisabled}><svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24"><path d="M6.5 3.5h3l1.6 4.3-2.1 1.6a12 12 0 0 0 5.6 5.6l1.6-2.1 4.3 1.6v3a2.5 2.5 0 0 1-2.7 2.5A16.5 16.5 0 0 1 4 6.2a2.5 2.5 0 0 1 2.5-2.7z" /></svg><span>{t('call')}</span></button>
      </form>
    </div>
    <div id="p-recent" hidden={panelName !== 'recent'}>
      <div class="row"><h2>{t('recent')}</h2><button class="link" id="clear" hidden={!hist.length} onclick={clearHist}>{t('clear')}</button></div>
      <ul id="hist">
        {#if !hist.length}
          <li style="color:var(--mute)">{t('none')}</li>
        {:else}
          {#each hist as r, i (r.at + ':' + i)}
            {@const kind = r.d === 'miss' ? 'miss' : r.d === 'in' ? 'in' : 'out'}
            <li>
              <button class="up" onclick={() => redial(r)}>
                <span class="ico {kind}"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24"><path d={ICON[kind]} /></svg></span>
                <span class="inf"><bdi class="ltr">{r.n || t('unknown')}</bdi><small class="">{t(kind === 'miss' ? 'missed' : kind === 'in' ? 'inn' : 'out')}</small></span>
                <span class="end"><small class="ltr">{when(r)}</small><small class="ltr">{r.l ? dur(r.l) : ''}</small></span>
              </button>
            </li>
          {/each}
        {/if}
      </ul>
    </div>
    <div id="p-audio" hidden={panelName !== 'audio'}>
      <h2>{t('audio')}</h2>
      <button type="button" class="mint wide" id="allowmic" style="margin-top:16px;height:56px;font-size:17px" hidden={micState === 'granted'} disabled={micAsking} onclick={allowMic}>{t('allowmic')}</button>
      <label for="mic">{t('mic')}</label>
      <select id="mic" bind:value={mic} onchange={micChange}>
        <option value="">{t('default')}</option>
        {#each mics as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId.slice(0, 8)}</option>{/each}
      </select>
      <label for="spk">{t('spk')}</label>
      <select id="spk" bind:value={spk} onchange={spkChange}>
        <option value="">{t('default')}</option>
        {#each spks as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId.slice(0, 8)}</option>{/each}
      </select>
      <button class="up wide" id="logout" style="margin-top:36px;height:56px;font-size:17px" hidden={logoutHidden} onclick={logout}>{t('logout')}</button>
    </div>
    <div class="seg" id="tabs">
      <button type="button" aria-pressed={panelName === 'pad'} onclick={() => { tab('pad'); focusNum(); }}>{t('keypad')}</button><button type="button" aria-pressed={panelName === 'recent'} onclick={() => tab('recent')}>{t('tabrecent')}</button><button type="button" aria-pressed={panelName === 'audio'} onclick={() => tab('audio')}>{t('tabaudio')}</button>
    </div>
  </section>

  <section id="v-ring" hidden={view !== 'ring'}>
    <div class="mid">
      <div class="halo up" aria-hidden="true"><svg aria-hidden="true" width="56" height="56" viewBox="0 0 24 24"><path d="M6.5 3.5h3l1.6 4.3-2.1 1.6a12 12 0 0 0 5.6 5.6l1.6-2.1 4.3 1.6v3a2.5 2.5 0 0 1-2.7 2.5A16.5 16.5 0 0 1 4 6.2a2.5 2.5 0 0 1 2.5-2.7z" /></svg></div>
      <p class="sub">{t('incoming')}</p>
      <h1 class="ltr" id="ringpeer">{ringPeer}</h1>
    </div>
    <div class="two push">
      <button class="coral wide" id="decline" onclick={decline}>{t('decline')}</button><button class="mint wide" id="answer" bind:this={answerEl} onclick={answer}>{t('answer')}</button>
    </div>
  </section>

  <section id="v-call" hidden={view !== 'call'}>
    <div class="mid">
      <h1 class="ltr" id="peer" style="font-size:32px;margin-top:14px">{peer}</h1>
      <p class="sub" id="state">{stateKey ? t(stateKey) : clockText}</p>
      <span class={'chip' + (qual && qualWarn ? ' warn' : '')} id="qual">{qual ? t(qual as Key) : ''}</span>
    </div>
    <div class="two" id="tools" style="margin-top:24px">
      <button class="tool up" id="mute" aria-pressed={mutePressed} disabled={!toolsOn} onclick={mute}><svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24"><path d="M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M4 3l16 18" /></svg><span>{t('mute')}</span></button><button class="tool up" id="hold" aria-pressed={holdPressed} disabled={!toolsOn || holdBusy} onclick={hold}><svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24"><path d="M9 5v14M15 5v14" /></svg><span>{t('hold')}</span></button>
      <button class="tool up" id="keys" aria-expanded={keysOpen} disabled={!toolsOn} onclick={() => panel('keys')}><svg style="stroke-width:2.8" aria-hidden="true" width="26" height="26" viewBox="0 0 24 24"><path d="M6 6h.01M12 6h.01M18 6h.01M6 12h.01M12 12h.01M18 12h.01M6 18h.01M12 18h.01M18 18h.01" /></svg><span>{t('keypad')}</span></button><button class="tool up" id="xfer" aria-expanded={xferOpen} disabled={!toolsOn} onclick={xferClick}><svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24"><path d="M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4" /></svg><span>{t('transfer')}</span></button>
    </div>
    <div id="dtmf" hidden={!keysOpen}>
      <p class="sub ltr" id="sent" style="min-height:24px;margin:12px 0 8px;text-align:center">{sent}</p>
      <div class="keys" id="pad2">
        {#each KEYS as k (k)}<button type="button" class="up" onclick={() => digit(k)}>{k}</button>{/each}
      </div>
    </div>
    <form id="xform" hidden={!xferOpen} onsubmit={transfer}>
      <label for="xnum">{t('xto')}</label><input id="xnum" class="ltr" autocomplete="off" bind:value={xnum} bind:this={xnumEl} />
      <button class="mint wide" style="margin-top:12px;height:54px;font-size:16px" id="xgo" disabled={xgoDisabled}>{t('xnow')}</button>
    </form>
    <div class="push"><button class="coral wide" id="hang" onclick={hang}>{t('hang')}</button></div>
  </section>
  <audio id="audio" autoplay bind:this={audioEl}></audio>
</div>
