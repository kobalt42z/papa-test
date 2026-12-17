// Runtime settings, read from /config.json when the page loads.
// Edit that file on the server (phone-config.json) and reload the page: no rebuild needed.
export interface PhoneConfig {
  /** WebSocket address of Asterisk. Empty means wss://<this site>/ws */
  wss: string;
  /** SIP domain used in the agent's address. Empty means the host of wss. */
  domain: string;
  /** ICE servers passed to the browser. Usually one STUN server; add TURN if you enable coturn. */
  iceServers: RTCIceServer[];
  /** Kept for compatibility with the reference page: a single STUN URL. */
  stun?: string;
  /** Seconds after answer before the "no audio" check runs. */
  mediaCheckSeconds: number;
}

const defaults: PhoneConfig = { wss: '', domain: '', iceServers: [], mediaCheckSeconds: 5 };

export let CONFIG: PhoneConfig = { ...defaults };
/** True when the page got a server address from config.json or the page's own origin. */
export let serverFixed = false;

export async function loadConfig(): Promise<void> {
  let c: Partial<PhoneConfig> = {};
  let found = false;
  try {
    const r = await fetch('config.json', { cache: 'no-store' });
    if (r.ok) {
      c = await r.json();
      found = true;
    }
  } catch {
    /* no config file: the login form shows the server fields, like the reference */
  }
  CONFIG = { ...defaults, ...c, iceServers: Array.isArray(c.iceServers) ? c.iceServers : [] };
  if (CONFIG.stun && !CONFIG.iceServers.length) CONFIG.iceServers = [{ urls: CONFIG.stun }];
  if (found && !CONFIG.wss && location.protocol === 'https:') CONFIG.wss = 'wss://' + location.host + '/ws';
  serverFixed = !!CONFIG.wss;
}
