// Call media diagnostics.
// Records ICE, DTLS, candidate and SIP events with timestamps from the start of the call,
// and checks a few seconds after answer that audio packets flow both ways.
// The report is printed to the console, kept in localStorage (last 20) and sent to
// Asterisk as a SIP MESSAGE, which writes it to /var/log/asterisk/webphone/media-diag.log.
import { store } from './store';

export interface DiagSnapshot {
  packetsSent: number;
  packetsReceived: number;
  bytesReceived: number;
  iceState: string;
  pcState: string;
  dtlsState: string;
  dtlsRole: string;
  srtpCipher: string;
  selectedPair: string;
  localCandidates: string[];
  remoteCandidates: string[];
  senderTrack: string;
  receiverTrack: string;
}

// First lines of recent SIP messages (no headers, no bodies), kept for the whole UA so that
// an incoming INVITE, which arrives before the call exists, is still in the call's report.
const sipRecent: { at: number; line: string }[] = [];
let current: MediaDiag | null = null;

/** Records the first line of a SIP message. REGISTER and OPTIONS are left out. */
export function sipTap(dir: '>' | '<', data: unknown): void {
  if (typeof data !== 'string') return;
  const first = data.slice(0, data.indexOf('\r\n'));
  const cseq = /\r\nCSeq:\s*(\d+)\s+(\w+)/i.exec(data);
  const method = cseq ? cseq[2].toUpperCase() : '';
  if (method === 'REGISTER' || method === 'OPTIONS') return;
  const line =
    'sip ' + dir + ' ' + (first.startsWith('SIP/2.0') ? first.slice(8) + ' (' + method + ')' : first.split(' ')[0]) + (cseq ? ' cseq ' + cseq[1] : '');
  sipRecent.push({ at: performance.now(), line });
  if (sipRecent.length > 30) sipRecent.shift();
  current?.log(line);
}

export class MediaDiag {
  readonly t0 = performance.now();
  readonly events: string[] = [];
  constructor() {
    // SIP lines from the last 3 seconds, such as the INVITE of an incoming call.
    for (const x of sipRecent) if (this.t0 - x.at < 3000) this.events.push(Math.round(x.at - this.t0) + 'ms ' + x.line);
    current = this;
  }
  /** Stops collecting SIP lines for this call. */
  close(): void {
    if (current === this) current = null;
  }
  private dtlsWatched = new WeakSet<RTCDtlsTransport>();
  private pc: RTCPeerConnection | null = null;

  log(e: string): void {
    const ms = Math.round(performance.now() - this.t0);
    this.events.push(ms + 'ms ' + e);
    if (this.events.length > 200) this.events.shift();
  }

  watch(pc: RTCPeerConnection): void {
    if (this.pc === pc) return;
    this.pc = pc;
    this.log('pc created');
    pc.addEventListener('iceconnectionstatechange', () => this.log('ice ' + pc.iceConnectionState));
    pc.addEventListener('connectionstatechange', () => {
      this.log('pc ' + pc.connectionState);
      this.watchDtls();
    });
    pc.addEventListener('icegatheringstatechange', () => this.log('gathering ' + pc.iceGatheringState));
    pc.addEventListener('signalingstatechange', () => {
      this.log('signaling ' + pc.signalingState);
      this.watchDtls();
    });
    pc.addEventListener('icecandidate', (e) => {
      if (e.candidate) this.log('local candidate ' + shortCand(e.candidate.candidate));
    });
    pc.addEventListener('icecandidateerror', (e) => {
      const x = e as RTCPeerConnectionIceErrorEvent;
      this.log('candidate error ' + x.errorCode + ' ' + (x.url || ''));
    });
  }

  private watchDtls(): void {
    if (!this.pc) return;
    for (const s of this.pc.getSenders()) {
      const t = s.transport;
      if (t && !this.dtlsWatched.has(t)) {
        this.dtlsWatched.add(t);
        this.log('dtls ' + t.state);
        t.addEventListener('statechange', () => this.log('dtls ' + t.state));
        t.addEventListener('error', () => this.log('dtls error'));
        t.iceTransport?.addEventListener('selectedcandidatepairchange', () => this.log('selected pair changed'));
      }
    }
  }

  async snapshot(): Promise<DiagSnapshot | null> {
    const pc = this.pc;
    if (!pc) return null;
    this.watchDtls();
    const st = await pc.getStats();
    const byId = new Map<string, any>();
    st.forEach((r: any) => byId.set(r.id, r));
    let out: any, inb: any, tr: any;
    const lc: string[] = [];
    const rc: string[] = [];
    st.forEach((r: any) => {
      if (r.type === 'outbound-rtp' && r.kind === 'audio') out = r;
      if (r.type === 'inbound-rtp' && r.kind === 'audio') inb = r;
      if (r.type === 'transport') tr = r;
      if (r.type === 'local-candidate') lc.push(cand(r));
      if (r.type === 'remote-candidate') rc.push(cand(r));
    });
    const pair = tr && tr.selectedCandidatePairId ? byId.get(tr.selectedCandidatePairId) : null;
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'audio');
    const recv = pc.getReceivers().find((r) => r.track && r.track.kind === 'audio');
    return {
      packetsSent: out ? out.packetsSent : 0,
      packetsReceived: inb ? inb.packetsReceived : 0,
      bytesReceived: inb ? inb.bytesReceived : 0,
      iceState: pc.iceConnectionState + '/' + (tr ? tr.iceState : '?'),
      pcState: pc.connectionState,
      dtlsState: tr ? tr.dtlsState : 'none',
      dtlsRole: tr ? tr.dtlsRole || '' : '',
      srtpCipher: tr ? tr.srtpCipher || '' : '',
      selectedPair: pair
        ? cand(byId.get(pair.localCandidateId)) + ' -> ' + cand(byId.get(pair.remoteCandidateId)) + ' ' + pair.state
        : 'none',
      localCandidates: lc,
      remoteCandidates: rc,
      senderTrack: sender && sender.track ? sender.track.readyState + (sender.track.enabled ? '' : ' disabled') + (sender.track.muted ? ' muted' : '') : 'none',
      receiverTrack: recv && recv.track ? recv.track.readyState + (recv.track.muted ? ' muted' : '') : 'none',
    };
  }
}

function cand(r: any): string {
  if (!r) return '?';
  return (r.candidateType || '?') + ' ' + (r.protocol || '') + ' ' + (r.address || r.ip || '') + ':' + (r.port || '');
}
function shortCand(c: string): string {
  const p = c.split(' ');
  return (p[7] || '?') + ' ' + (p[2] || '') + ' ' + (p[4] || '') + ':' + (p[5] || '');
}

/**
 * Builds the report sent to Asterisk as a SIP MESSAGE: at most `max` characters of JSON,
 * with the last 40 events. Older events, then extra candidates, are dropped to fit.
 */
export function compactReport(base: Record<string, unknown>, snap: DiagSnapshot, events: string[], max = 3500): string {
  let ev = events.slice(-40);
  const sn = { ...snap };
  const build = () => JSON.stringify({ ...base, ...sn, events: ev });
  let out = build();
  while (out.length > max && ev.length) {
    ev = ev.slice(1);
    out = build();
  }
  if (out.length > max) {
    sn.localCandidates = sn.localCandidates.slice(0, 3);
    sn.remoteCandidates = sn.remoteCandidates.slice(0, 3);
    out = build();
  }
  if (out.length <= max) return out;
  const { iceState, dtlsState, dtlsRole, selectedPair, packetsSent, packetsReceived, receiverTrack } = sn;
  return JSON.stringify({ ...base, iceState, dtlsState, dtlsRole, selectedPair, packetsSent, packetsReceived, receiverTrack });
}

export function saveDiag(report: unknown): void {
  const all = store.get<unknown[]>('diag', []);
  all.unshift(report);
  store.set('diag', all.slice(0, 20));
}
