// A tiny SIP-over-WebSocket server for testing the web phone without Asterisk.
// It serves the built phone (dist/), answers REGISTER with digest auth, and lets a test
// script play the other side of calls with full control over message order.
// It is NOT a SIP stack: only what the phone needs, one browser at a time.
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';

const md5 = (s) => createHash('md5').update(s).digest('hex');
const rid = (n = 8) => randomBytes(n).toString('hex');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.txt': 'text/plain' };

export function parse(raw) {
  const i = raw.indexOf('\r\n\r\n');
  const head = raw.slice(0, i).split('\r\n');
  const body = raw.slice(i + 4);
  const first = head.shift();
  const headers = {};
  for (const l of head) {
    const c = l.indexOf(':');
    const k = l.slice(0, c).trim().toLowerCase();
    (headers[k] ||= []).push(l.slice(c + 1).trim());
  }
  const m = { raw, first, headers, body, h: (k) => (headers[k.toLowerCase()] || [])[0] || '' };
  if (first.startsWith('SIP/2.0')) {
    m.status = Number(first.split(' ')[1]);
    m.reason = first.split(' ').slice(2).join(' ');
  } else {
    m.method = first.split(' ')[0];
    m.ruri = first.split(' ')[1];
  }
  const cs = m.h('cseq').split(/\s+/);
  m.cseq = Number(cs[0]);
  m.cseqMethod = cs[1];
  m.callId = m.h('call-id');
  m.fromTag = (/;tag=([^;>\s]+)/.exec(m.h('from')) || [])[1];
  m.toTag = (/;tag=([^;>\s]+)/.exec(m.h('to')) || [])[1];
  return m;
}

function build(first, headers, body = '') {
  const lines = [first, ...headers.map(([k, v]) => k + ': ' + v)];
  lines.push('Content-Length: ' + Buffer.byteLength(body));
  return lines.join('\r\n') + '\r\n\r\n' + body;
}

export async function startPbx({ dist, config = {}, users = { alice: 'secret' }, files = {} }) {
  const ev = new EventEmitter();
  const realm = 'pbx.test';
  const nonce = rid(12);
  const pbx = {
    ev,
    port: 0,
    ws: null,
    contact: null,
    log: [], // every SIP message both ways: { dir, at, m }
    registerCount: 0,
    messages: [], // SIP MESSAGE bodies received
    onInvite: null, // async (req) => void, for calls the browser makes
    onRefer: null, // async (req, dialog) => void
  };
  const started = Date.now();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/config.json') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ wss: `ws://127.0.0.1:${pbx.port}/ws`, domain: realm, iceServers: [], ...config }));
    }
    if (files[url.pathname]) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(readFileSync(files[url.pathname]));
    }
    let p = normalize(join(dist, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!p.startsWith(dist) || !existsSync(p) || statSync(p).isDirectory()) {
      res.writeHead(404);
      return res.end('not found');
    }
    res.writeHead(200, { 'content-type': TYPES[extname(p)] || 'application/octet-stream' });
    res.end(readFileSync(p));
  });
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (ps) => (ps.has('sip') ? 'sip' : false) });
  server.on('upgrade', (req, sock, head) => {
    if (pbx.refuse || !req.url.startsWith('/ws')) return sock.destroy();
    wss.handleUpgrade(req, sock, head, (ws) => {
      pbx.ws = ws;
      ev.emit('connect');
      ws.on('message', (data) => onData(ws, data.toString()));
      ws.on('close', () => {
        if (pbx.ws === ws) pbx.ws = null;
        ev.emit('disconnect');
      });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  pbx.port = server.address().port;
  pbx.url = `http://127.0.0.1:${pbx.port}/`;
  const me = `sip:pbx@127.0.0.1:${pbx.port};transport=ws`;

  pbx.send = (text) => {
    const m = parse(text);
    pbx.log.push({ dir: '>', at: Date.now() - started, m });
    pbx.ws?.send(text);
    return m;
  };
  pbx.reply = (req, status, reason, extra = [], body = '') => {
    const to = req.toTag || status === 100 ? req.h('to') : req.h('to') + ';tag=' + (req._tag ||= rid(4));
    const h = [
      ...req.headers.via.map((v) => ['Via', v]),
      ['From', req.h('from')],
      ['To', to],
      ['Call-ID', req.callId],
      ['CSeq', req.h('cseq')],
      ...extra,
    ];
    if (body) h.push(['Content-Type', 'application/sdp']);
    return pbx.send(build(`SIP/2.0 ${status} ${reason}`, h, body));
  };

  // Waits for a message from the browser that matches pred.
  pbx.waitFor = (pred, ms = 10000, label = 'message') =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        ev.off('in', f);
        reject(new Error('timeout waiting for ' + label));
      }, ms);
      const f = (m) => {
        if (pred(m)) {
          clearTimeout(t);
          ev.off('in', f);
          resolve(m);
        }
      };
      ev.on('in', f);
    });

  // A dialog where the server is the caller (incoming call for the browser).
  pbx.newDialog = (fromUser, toUser = 'alice') => {
    const d = {
      callId: rid(10),
      localTag: rid(4),
      remoteTag: null,
      cseq: 1,
      from: `"${fromUser}" <sip:${fromUser}@${realm}>`,
      to: `<sip:${toUser}@${realm}>`,
      target: pbx.contact,
    };
    d.request = (method, body = '', extra = [], cseq) => {
      if (cseq === undefined) cseq = method === 'ACK' ? d.cseq : ++d.cseq;
      // CANCEL reuses the INVITE's Via, so the phone can match it to the INVITE.
      const via = method === 'CANCEL' && d.inviteVia ? d.inviteVia : `SIP/2.0/WSS 127.0.0.1;branch=z9hG4bK${rid(6)}`;
      if (method === 'INVITE' && cseq === 1) d.inviteVia = via;
      const h = [
        ['Via', via],
        ['Max-Forwards', '70'],
        ['From', d.from + ';tag=' + d.localTag],
        ['To', d.to + (d.remoteTag && method !== 'CANCEL' ? ';tag=' + d.remoteTag : '')],
        ['Call-ID', d.callId],
        ['CSeq', `${cseq} ${method}`],
        ['Contact', `<${me}>`],
        ['Allow', 'INVITE, ACK, CANCEL, BYE, UPDATE, REFER, NOTIFY, MESSAGE, OPTIONS'],
        ...extra,
      ];
      if (body) h.push(['Content-Type', 'application/sdp']);
      return pbx.send(build(`${method} ${d.target} SIP/2.0`, h, body));
    };
    d.invite = (sdp) => {
      d.cseq = 1;
      return d.request('INVITE', sdp, [], 1);
    };
    return d;
  };
  // A dialog where the browser is the caller, built from its INVITE.
  pbx.dialogFrom = (inv) => {
    const d = {
      callId: inv.callId,
      localTag: (inv._tag ||= rid(4)),
      remoteTag: inv.fromTag,
      cseq: 100,
      target: (/<([^>]+)>/.exec(inv.h('contact')) || [])[1],
    };
    d.request = (method, body = '', extra = []) => {
      const h = [
        ['Via', `SIP/2.0/WSS 127.0.0.1;branch=z9hG4bK${rid(6)}`],
        ['Max-Forwards', '70'],
        ['From', inv.h('to') + ';tag=' + d.localTag],
        ['To', inv.h('from')],
        ['Call-ID', d.callId],
        ['CSeq', `${++d.cseq} ${method}`],
        ['Contact', `<${me}>`],
        ...extra,
      ];
      if (body) h.push(['Content-Type', method === 'NOTIFY' ? 'message/sipfrag;version=2.0' : 'application/sdp']);
      return pbx.send(build(`${method} ${d.target} SIP/2.0`, h, body));
    };
    return d;
  };

  pbx.close = async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => server.close(r));
  };
  // Drops the WebSocket, like an Asterisk restart. Refuses new ones for `ms`.
  pbx.restart = async (ms = 3000) => {
    pbx.refuse = true;
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => setTimeout(r, ms));
    pbx.refuse = false;
  };

  function onData(ws, text) {
    const m = parse(text);
    pbx.log.push({ dir: '<', at: Date.now() - started, m });
    ev.emit('in', m);
    if (!m.method) return;
    switch (m.method) {
      case 'REGISTER': {
        const auth = m.h('authorization');
        if (!auth) return pbx.reply(m, 401, 'Unauthorized', [['WWW-Authenticate', `Digest realm="${realm}", nonce="${nonce}", algorithm=MD5, qop="auth"`]]);
        const p = Object.fromEntries([...auth.matchAll(/(\w+)="?([^",]+)"?/g)].map((x) => [x[1], x[2]]));
        const pass = users[p.username];
        const ha1 = md5(`${p.username}:${realm}:${pass}`);
        const ha2 = md5(`REGISTER:${p.uri}`);
        const ok = pass && p.response === md5(`${ha1}:${p.nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`);
        if (!ok) return pbx.reply(m, 401, 'Unauthorized', [['WWW-Authenticate', `Digest realm="${realm}", nonce="${rid(12)}", algorithm=MD5, qop="auth"`]]);
        pbx.contact = (/<([^>]+)>/.exec(m.h('contact')) || [])[1];
        pbx.registerCount++;
        ev.emit('registered');
        return pbx.reply(m, 200, 'OK', [['Contact', m.h('contact') + ';expires=120']]);
      }
      case 'OPTIONS':
        return pbx.reply(m, 200, 'OK');
      case 'MESSAGE':
        pbx.messages.push({ ruri: m.ruri, type: m.h('content-type'), body: m.body });
        return pbx.reply(m, 200, 'OK');
      case 'BYE':
        return pbx.reply(m, 200, 'OK');
      case 'CANCEL':
        pbx.reply(m, 200, 'OK');
        return ev.emit('cancel', m);
      case 'INVITE':
        if (m.toTag) return; // re-INVITE from the browser (hold): the test answers it
        pbx.reply(m, 100, 'Trying');
        return pbx.onInvite ? pbx.onInvite(m) : pbx.reply(m, 480, 'Temporarily Unavailable');
      case 'REFER':
        return pbx.onRefer ? pbx.onRefer(m) : pbx.reply(m, 403, 'Forbidden');
      default:
        return;
    }
  }
  return pbx;
}
