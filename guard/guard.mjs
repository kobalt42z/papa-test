// Login guard: sits between Caddy and Asterisk's WebSocket (/ws).
//
// Asterisk only sees connections from 127.0.0.1 because Caddy proxies them, so a classic
// fail2ban jail on Asterisk's security log cannot tell attackers apart. This proxy knows the
// real client IP (X-Forwarded-For set by Caddy), watches SIP authentication results, and bans
// an IP for BAN_TIME seconds after MAX_FAILURES failed logins within FIND_TIME seconds.
// It never logs passwords or Authorization headers.
import http from 'node:http';
import fs from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';

const env = (k, d) => (process.env[k] && process.env[k].trim()) || d;
const LISTEN_PORT = Number(env('GUARD_PORT', '8089'));
const UPSTREAM = env('GUARD_UPSTREAM', 'ws://127.0.0.1:8088/ws');
const MAX_FAILURES = Number(env('LOGIN_MAX_FAILURES', '5'));
const FIND_TIME = Number(env('LOGIN_FIND_TIME', '600')) * 1000;
const BAN_TIME = Number(env('LOGIN_BAN_TIME', '1800')) * 1000;
const MAX_CONN_PER_IP = Number(env('MAX_CONNECTIONS_PER_IP', '30'));
const LOG_FILE = env('GUARD_LOG', '/var/log/webphone/guard.log');
const WHITELIST = env('LOGIN_IGNORE_IPS', '').split(/[\s,]+/).filter(Boolean);

let logStream = null;
try {
  fs.mkdirSync(LOG_FILE.replace(/\/[^/]+$/, ''), { recursive: true });
  logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
} catch {
  /* stdout only */
}
function log(msg) {
  const line = new Date().toISOString() + ' ' + msg;
  console.log(line);
  if (logStream) logStream.write(line + '\n');
}

const failures = new Map(); // ip -> [timestamps]
const bans = new Map(); // ip -> until (ms)
const conns = new Map(); // ip -> Set<WebSocket>

function isBanned(ip) {
  const until = bans.get(ip);
  if (!until) return false;
  if (Date.now() > until) {
    bans.delete(ip);
    log(`UNBAN ip=${ip}`);
    return false;
  }
  return true;
}
function recordFailure(ip, user) {
  if (WHITELIST.includes(ip)) return;
  const now = Date.now();
  const list = (failures.get(ip) || []).filter((t) => now - t < FIND_TIME);
  list.push(now);
  failures.set(ip, list);
  log(`LOGIN FAILED ip=${ip} user=${user} failures=${list.length}/${MAX_FAILURES}`);
  if (list.length >= MAX_FAILURES) {
    bans.set(ip, now + BAN_TIME);
    failures.delete(ip);
    log(`BAN ip=${ip} for ${BAN_TIME / 1000}s after ${MAX_FAILURES} failed logins`);
    for (const ws of conns.get(ip) || []) ws.close(4003, 'banned');
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, until] of bans) if (now > until) isBanned(ip);
  for (const [ip, list] of failures) if (!list.some((t) => now - t < FIND_TIME)) failures.delete(ip);
}, 60000).unref();

// --- minimal SIP parsing: first line and a few headers, nothing is stored or logged in full
function parse(data) {
  const text = typeof data === 'string' ? data : data.toString('utf8');
  const end = text.indexOf('\r\n\r\n');
  const head = end >= 0 ? text.slice(0, end) : text;
  const lines = head.split('\r\n');
  const first = lines[0] || '';
  const h = {};
  for (const l of lines.slice(1)) {
    const i = l.indexOf(':');
    if (i > 0) {
      const k = l.slice(0, i).trim().toLowerCase();
      if (['call-id', 'i', 'cseq', 'authorization', 'proxy-authorization', 'from', 'f'].includes(k)) h[k] = l.slice(i + 1).trim();
    }
  }
  const callId = h['call-id'] || h['i'] || '';
  const cseq = h['cseq'] || '';
  const isResponse = first.startsWith('SIP/2.0 ');
  const status = isResponse ? Number(first.split(' ')[1]) : 0;
  const auth = h['authorization'] || h['proxy-authorization'] || '';
  const userMatch = /username="([^"]*)"/i.exec(auth);
  return { isResponse, status, key: callId + '|' + cseq, hasAuth: !!auth, user: userMatch ? userMatch[1].replace(/[^\w.@*+-]/g, '?').slice(0, 64) : '' };
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok\n');
    return;
  }
  res.writeHead(404);
  res.end();
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, handleProtocols: (p) => (p.has('sip') ? 'sip' : false) });

function clientIp(req) {
  const xff = (req.headers['x-forwarded-for'] || '').toString();
  const ip = xff.split(',').map((s) => s.trim()).filter(Boolean).pop();
  return ip || req.socket.remoteAddress || 'unknown';
}

server.on('upgrade', (req, socket, head) => {
  const ip = clientIp(req);
  if (!req.url || !req.url.startsWith('/ws')) {
    socket.destroy();
    return;
  }
  if (isBanned(ip)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if ((conns.get(ip)?.size || 0) >= MAX_CONN_PER_IP) {
    log(`REFUSED ip=${ip}: more than ${MAX_CONN_PER_IP} connections`);
    socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => proxy(client, ip));
});

function proxy(client, ip) {
  if (!conns.has(ip)) conns.set(ip, new Set());
  conns.get(ip).add(client);
  const pending = new Map(); // key -> user, for requests that carried credentials
  const queue = [];
  const upstream = new WebSocket(UPSTREAM, 'sip', { headers: { 'x-forwarded-for': ip } });

  upstream.on('open', () => {
    for (const m of queue.splice(0)) upstream.send(m);
  });
  client.on('message', (data, isBinary) => {
    if (isBanned(ip)) {
      client.close(4003, 'banned');
      return;
    }
    const m = parse(data);
    if (!m.isResponse && m.hasAuth) {
      pending.set(m.key, m.user);
      if (pending.size > 200) pending.delete(pending.keys().next().value);
    }
    const payload = isBinary ? data : data.toString('utf8');
    if (upstream.readyState === WebSocket.OPEN) upstream.send(payload);
    else queue.push(payload);
  });
  upstream.on('message', (data, isBinary) => {
    const m = parse(data);
    if (m.isResponse && pending.has(m.key) && m.status >= 200) {
      const user = pending.get(m.key);
      pending.delete(m.key);
      if (m.status === 401 || m.status === 407 || m.status === 403) recordFailure(ip, user);
    }
    if (client.readyState === WebSocket.OPEN) client.send(isBinary ? data : data.toString('utf8'));
  });
  const closeBoth = () => {
    conns.get(ip)?.delete(client);
    if (conns.get(ip)?.size === 0) conns.delete(ip);
    if (client.readyState === WebSocket.OPEN) client.close();
    if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
  };
  client.on('close', closeBoth);
  client.on('error', closeBoth);
  upstream.on('close', closeBoth);
  upstream.on('error', (e) => {
    log(`UPSTREAM ERROR ${e.code || e.message} (is Asterisk running?)`);
    closeBoth();
  });
}

server.listen(LISTEN_PORT, '127.0.0.1', () =>
  log(`login guard listening on 127.0.0.1:${LISTEN_PORT} -> ${UPSTREAM}; ban after ${MAX_FAILURES} failures in ${FIND_TIME / 1000}s for ${BAN_TIME / 1000}s`),
);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
