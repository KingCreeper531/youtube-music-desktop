// Jam: listen together. Runs in the main process on Windows and in the page on the
// phones, so it only uses things both have (WebSocket, fetch and WebCrypto).
//
//  * host:   sends what's playing to everyone with the invite
//  * guest:  plays what the host plays, at the same moment
//  * follow: plays what someone's Discord status says they're playing (Spotify or
//            YouTube Music), read through Lanyard, a public Discord status service
//
// Jam messages go through free public relays that anyone can listen to, so they are
// encrypted with a key made from the invite code. The code is also a fingerprint of the
// host's signing key: guests can check that a message really comes from the host, and
// nobody else in the Jam (or on the relay) can take it over.

const RELAYS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const LANYARD = 'https://api.lanyard.rest/v1/users/';
const LANYARD_SOCKET = 'wss://api.lanyard.rest/socket';
const LINK_BASE = 'https://kingcreeper531.github.io/youtube-music-desktop/jam/#';
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O or U, so codes are easy to read out
const MAX_MESSAGE = 4096;

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const sha256 = async (data) => new Uint8Array(await subtle().digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

// ---------------------------------------------------------------- invites
async function codeFor(publicKey) {
  const bytes = (await sha256(publicKey)).slice(0, 10); // 80 bits = 16 letters
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  return bits.match(/.{5}/g).map((x) => ALPHABET[parseInt(x, 2)]).join('');
}
const prettyCode = (code) => code.match(/.{4}/g).join('-');
const linkFor = (code) => LINK_BASE + prettyCode(code);

/** Works out what someone pasted: a Jam link or code, a Discord user, or a Spotify link. */
function parseInvite(input) {
  const s = String(input || '').trim().slice(0, 500);
  if (!s) return null;
  if (/spotify\.(com|link)|spotify\.app\.link|^spotify:/i.test(s)) return { type: 'spotify-link' };
  const follow = /^<?@?!?(\d{17,20})>?$/.exec(s)
    || /(?:discord(?:app)?\.com\/users|api\.lanyard\.rest\/v1\/users|^ranchytm:\/\/follow)\/(\d{17,20})\b/i.exec(s);
  if (follow) return { type: 'follow', id: follow[1] };
  const tail = /(?:^ranchytm:\/\/jam\/|#)([^/?#\s]+)\/?$/i.exec(s);
  const code = (tail ? tail[1] : s).toUpperCase().replace(/[-\s]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return code.length === 16 && [...code].every((c) => ALPHABET.includes(c)) ? { type: 'jam', code } : null;
}

// ---------------------------------------------------------------- relay (a tiny MQTT client)
const str = (s) => { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
function packet(type, body) {
  const len = [];
  let n = body.length;
  do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; len.push(b); } while (n);
  return Uint8Array.from([type, ...len, ...body]);
}

class Relay {
  constructor(url, topic, onMessage, onStatus) {
    Object.assign(this, { url, topic, onMessage, onStatus, ready: false, closed: false, wait: 1000 });
    this.open();
  }

  open() {
    if (this.closed) return;
    let buf = new Uint8Array(0);
    let ws;
    try { ws = new WebSocket(this.url, 'mqtt'); } catch { this.retry(); return; }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    this.heard = Date.now();
    ws.onopen = () => {
      const id = `rj${hex(globalThis.crypto.getRandomValues(new Uint8Array(9)))}`;
      ws.send(packet(0x10, [...str('MQTT'), 4, 2, 0, 60, ...str(id)]));
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws || !(e.data instanceof ArrayBuffer)) return;
      this.heard = Date.now();
      const next = new Uint8Array(buf.length + e.data.byteLength);
      next.set(buf); next.set(new Uint8Array(e.data), buf.length);
      buf = next;
      for (;;) {
        let len = 0; let shift = 1; let i = 1;
        for (; i < 5; i++) {
          if (i >= buf.length) return;
          len += (buf[i] & 127) * shift; shift *= 128;
          if (!(buf[i] & 128)) break;
        }
        if (len > MAX_MESSAGE * 4) { ws.close(); return; }
        const end = i + 1 + len;
        if (buf.length < end) return;
        this.handle(buf[0], buf.slice(i + 1, end));
        buf = buf.slice(end);
      }
    };
    ws.onclose = () => { if (this.ws === ws) this.lost(); };
    ws.onerror = () => { /* close follows */ };
    clearInterval(this.pinger);
    this.pinger = setInterval(() => {
      if (Date.now() - this.heard > 50000) { this.lost(); return; }
      if (this.ready) this.write(packet(0xc0, []));
    }, 20000);
  }

  handle(type, body) {
    if ((type >> 4) === 2) {
      if (body[1] !== 0) { this.ws.close(); return; }
      this.write(packet(0x82, [0, 1, ...str(this.topic), 0]));
    } else if ((type >> 4) === 9) {
      this.ready = true;
      this.wait = 1000;
      this.onStatus();
    } else if ((type >> 4) === 3) {
      const n = (body[0] << 8) | body[1];
      const at = 2 + n + ((type & 6) ? 2 : 0);
      if (dec.decode(body.slice(2, 2 + n)) === this.topic) this.onMessage(body.slice(at));
    }
  }

  write(bytes) { try { if (this.ws.readyState === 1) this.ws.send(bytes); } catch { /* reconnects by itself */ } }

  publish(topic, payload) { if (this.ready) this.write(packet(0x30, [...str(topic), ...payload])); }

  lost() {
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    clearInterval(this.pinger);
    try { ws?.close(); } catch { /* already closed */ }
    this.onStatus();
    this.retry();
  }

  retry() {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.open(), this.wait);
    this.wait = Math.min(30000, this.wait * 2);
  }

  close() {
    this.closed = true;
    this.ready = false;
    clearTimeout(this.timer);
    clearInterval(this.pinger);
    const ws = this.ws;
    this.ws = null;
    setTimeout(() => { try { ws?.close(); } catch { /* already closed */ } }, 300); // let a last message out
  }
}

// ---------------------------------------------------------------- encrypted channel
/** Both ends of a Jam. Uses every relay at once, so one going down doesn't stop the music. */
class Channel {
  static async open(code, side, onMessage, onStatus) {
    const c = new Channel();
    const topic = `ranchjam/1/${hex(await sha256(`ranch-jam-topic:${code}`)).slice(0, 32)}`;
    c.key = await subtle().importKey('raw', await sha256(`ranch-jam-key:${code}`), 'AES-GCM', false, ['encrypt', 'decrypt']);
    c.sendTo = side === 'host' ? 'h' : 'g';
    const hear = side === 'host' ? 'g' : 'h';
    c.topic = topic;
    c.relays = RELAYS.map((url) => new Relay(url, `${topic}/${hear}`, async (bytes) => {
      if (bytes.length < 29 || bytes.length > MAX_MESSAGE) return;
      let msg;
      try {
        const plain = await subtle().decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: enc.encode(hear) }, c.key, bytes.slice(12));
        msg = JSON.parse(dec.decode(plain));
      } catch { return; } // not from someone with the invite
      if (msg && typeof msg === 'object') onMessage(msg);
    }, onStatus));
    return c;
  }

  get ready() { return this.relays.some((r) => r.ready); }

  async send(msg) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const data = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(this.sendTo) }, this.key, enc.encode(JSON.stringify(msg))));
    const out = new Uint8Array(12 + data.length);
    out.set(iv); out.set(data, 12);
    for (const r of this.relays) r.publish(`${this.topic}/${this.sendTo}`, out);
  }

  close() { for (const r of this.relays) r.close(); }
}

// ---------------------------------------------------------------- checking what others send
const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');
const number = (v, max) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(0, v)) : 0);
function cleanSong(s) {
  if (!s || typeof s !== 'object') return null;
  const song = {
    videoId: /^[\w-]{11}$/.test(s.v || '') ? s.v : '',
    title: text(s.ti, 200),
    artist: text(s.ar, 200),
    duration: number(s.du, 86400),
    position: number(s.po, 86400),
    playing: s.pl === true,
  };
  return song.videoId || song.title ? song : null;
}

// ---------------------------------------------------------------- playing along
/** Keeps this player on the target song, at the right moment, without fighting the listener. */
class Follower {
  constructor(player, findSong, similarity, onStatus, tolerance) {
    Object.assign(this, { player, findSong, similarity, onStatus, tolerance, target: null, found: new Map(), aliases: new Map() });
    this.loadedId = null; this.loadedAt = 0; this.tries = 0; this.heardPlaying = null;
    this.userPaused = false; this.lastCommand = 0; this.corrections = 0; this.busy = false;
  }

  /** target: { videoId, title, artist, duration, playing, at() } */
  setTarget(t) {
    this.target = t;
    this.tick();
  }

  key(t) { return t.videoId || `${t.title}\n${t.artist}`; }

  async resolve(t) {
    const k = this.key(t);
    if (this.found.has(k)) return this.found.get(k);
    let id = t.videoId || null;
    if (!id) {
      this.onStatus('Finding this song…');
      try {
        const r = await this.findSong({ title: t.title, artist: t.artist, durationMs: t.duration * 1000 });
        id = r ? r.videoId : null;
      } catch { return undefined; } // offline: try again on the next tick
    }
    if (this.found.size > 300) this.found.clear();
    this.found.set(k, id);
    return id;
  }

  async tick() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try { await this.step(); } finally { this.busy = false; }
  }

  async step() {
    const t = this.target;
    if (!t) return;
    let st = this.player.state();
    if (st && st.ad) return;
    const now = Date.now();
    const settled = now - this.lastCommand > 3000;
    const nearEnd = (s) => s.duration > 0 && s.position >= s.duration - 3;

    if (!t.playing) {
      if (st && !st.paused && settled) { this.player.pause(); this.lastCommand = now; }
      this.heardPlaying = null;
      this.onStatus('Paused');
      return;
    }
    if (this.userPaused) {
      if (!st || st.paused) { this.onStatus('You paused. Press play to catch up'); return; }
      this.userPaused = false;
    }

    const id = await this.resolve(t);
    if (this.stopped || t !== this.target) return;
    if (id === undefined) { this.onStatus('Can\'t reach YouTube Music right now'); return; }
    if (!id) {
      this.onStatus('This one isn\'t on YouTube Music. Waiting for the next song');
      if (st && !st.paused && settled) { this.player.pause(); this.lastCommand = now; }
      this.heardPlaying = null;
      return;
    }
    const at = t.at();
    st = this.player.state();
    if (t.duration && at > t.duration + 2) return; // over; the next song is about to arrive

    let right = !!st && (st.videoId === id || this.aliases.get(st.videoId) === id);
    // YouTube Music sometimes plays its own version of the song it was asked for
    if (st && !right && this.loadedId === id && st.title && this.similarity(st.title, t.title) >= 0.6 && now - this.loadedAt > 2000) {
      this.aliases.set(st.videoId, id);
      right = true;
    }
    if (!right) {
      if (this.loadedId === id) {
        if (now - this.loadedAt < 12000) return; // still opening
        if (++this.tries >= 2) {
          // Not available here: look for the same song under another id, once
          this.loadedId = null;
          this.tries = 0;
          const k = this.key(t);
          let other = null;
          if (t.videoId && t.title && id === t.videoId) {
            try { other = (await this.findSong({ title: t.title, artist: t.artist, durationMs: t.duration * 1000 }))?.videoId; } catch { /* none then */ }
          }
          this.found.set(k, other && other !== id ? other : null);
          return;
        }
      } else this.tries = 0;
      this.loadedId = id;
      this.loadedAt = this.lastCommand = now;
      this.heardPlaying = null;
      this.corrections = 0;
      this.onStatus('Starting the song…');
      this.player.load(id, at);
      return;
    }

    if (st.paused) {
      if (nearEnd(st) && Math.abs(at - st.position) < 5) return; // finished a moment early
      if (this.heardPlaying === id && settled && !nearEnd(st)) { this.userPaused = true; this.heardPlaying = null; return; }
      if (now - this.lastCommand > 2000) {
        if (Math.abs(at - st.position) > 3) this.player.seek(at);
        this.player.play();
        this.lastCommand = now;
      }
      return;
    }
    this.heardPlaying = id;
    this.onStatus('Listening along');
    // Small differences are left alone, and a slow connection isn't made to jump over and over
    const drift = Math.abs(at - st.position);
    if (drift < this.tolerance) { this.corrections = 0; return; }
    if (st.duration && at > st.duration - 2) return;
    if (now - this.lastCommand > (this.corrections >= 3 ? 20000 : 4000)) {
      this.corrections++;
      this.player.seek(at);
      this.lastCommand = now;
    }
  }

  stop() { this.stopped = true; }
}

// ---------------------------------------------------------------- the Jam itself
/**
 * player: { state(), load(videoId, seconds), play(), pause(), seek(seconds) }
 *   state() → null or { videoId, title, artist, duration, position, paused, ad }
 */
function createJam({ player, findSong, similarity, fetchImpl, log = () => {}, onChange = () => {}, onFriend = () => {} }) {
  const IDLE = { role: null, code: '', link: '', listeners: 0, status: '', name: '', song: null, error: '' };
  let ui = { ...IDLE };
  let run = null; // what's going on now: { stop() }
  let lastJson = '';
  const show = (patch) => {
    ui = { ...ui, ...patch };
    const json = JSON.stringify(ui);
    if (json !== lastJson) { lastJson = json; onChange(ui); }
  };
  const finish = (error = '') => { const r = run; run = null; r?.stop(); show({ ...IDLE, error }); };
  const songLabel = (s) => (s ? { title: s.title, artist: s.artist } : null);

  // ------------------------------------------------ host
  async function start(saved) {
    finish();
    const mine = run = { stop() {} };
    const algo = { name: 'ECDSA', namedCurve: 'P-256' };
    let keys;
    if (saved) {
      keys = {
        privateKey: await subtle().importKey('jwk', saved, algo, true, ['sign']),
        publicKey: await subtle().importKey('jwk', { ...saved, d: undefined, key_ops: ['verify'] }, algo, true, ['verify']),
      };
    } else keys = await subtle().generateKey(algo, true, ['sign', 'verify']);
    const pub = new Uint8Array(await subtle().exportKey('raw', keys.publicKey));
    const jwk = await subtle().exportKey('jwk', keys.privateKey);
    const code = await codeFor(pub);
    const guests = new Map();
    let last = null;
    let lastSent = 0;
    let seq = Date.now();
    let channel = null;

    const send = async (extra) => {
      const s = player.state();
      lastSent = Date.now();
      last = s && { ...s, when: lastSent };
      const body = JSON.stringify({
        q: ++seq,
        t: lastSent,
        n: guests.size,
        s: s && { v: s.videoId || '', ti: String(s.title || '').slice(0, 200), ar: String(s.artist || '').slice(0, 200), du: s.duration || 0, po: s.position || 0, pl: !s.paused },
        ...extra,
      });
      const sig = await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, enc.encode(body));
      await channel.send({ pub: b64(pub), body, sig: b64(sig) });
    };
    const tick = () => {
      if (!channel?.ready) return;
      const now = Date.now();
      for (const [id, seen] of guests) if (now - seen > 50000) guests.delete(id);
      const s = player.state();
      show({ listeners: guests.size, song: songLabel(s) });
      if (s && s.ad) return; // the clock is the ad's, not the song's
      const changed = !s !== !last || (s && (s.videoId !== last.videoId || s.title !== last.title || s.paused !== last.paused
        || Math.abs(s.position - (last.position + (last.paused ? 0 : (now - last.when) / 1000))) > 1.5));
      if (changed || now - lastSent > 4000) send().catch(() => {});
    };
    const c = await Channel.open(code, 'host', (msg) => {
      if (run !== mine) return;
      const id = text(msg.id, 24);
      if (!/^[0-9a-f]{16}$/.test(id)) return;
      if (msg.bye) guests.delete(id);
      else {
        const isNew = !guests.has(id);
        if (isNew && guests.size >= 200) return;
        guests.set(id, Date.now());
        if (isNew && Date.now() - lastSent > 500) send().catch(() => {}); // don't keep a newcomer waiting
      }
      if (run === mine) show({ listeners: guests.size });
    }, () => { if (run === mine) show({ status: channel?.ready ? '' : 'Connecting…' }); });
    channel = c;
    if (run !== mine) { c.close(); return; }
    const timer = setInterval(tick, 500);
    mine.jwk = jwk;
    mine.stop = () => { clearInterval(timer); send({ end: true }).catch(() => {}).finally(() => c.close()); };
    show({ role: 'host', code: prettyCode(code), link: linkFor(code), status: c.ready ? '' : 'Connecting…', error: '' });
    log('Jam started');
  }

  // ------------------------------------------------ guest
  async function join(code) {
    finish();
    const mine = run = { stop() {}, code };
    show({ role: 'guest', code: prettyCode(code), link: linkFor(code), status: 'Connecting…', error: '' });
    const me = hex(globalThis.crypto.getRandomValues(new Uint8Array(8)));
    const follower = new Follower(player, findSong, similarity, (status) => { if (run === mine) show({ status }); }, 1.2);
    let hostKey = null;
    let hostPub = '';
    let lastSeq = 0;
    let lastHeard = 0;
    const lags = []; // the smallest recent (our clock - host's clock) is the steadiest reading
    const joinedAt = Date.now();

    const c = await Channel.open(code, 'guest', async (msg) => {
      if (typeof msg.body !== 'string' || typeof msg.pub !== 'string' || typeof msg.sig !== 'string') return;
      const arrived = Date.now();
      let body;
      try {
        if (msg.pub !== hostPub) {
          const raw = unb64(msg.pub);
          if (await codeFor(raw) !== code) return; // not this Jam's host
          hostKey = await subtle().importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
          hostPub = msg.pub;
        }
        if (!await subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, hostKey, unb64(msg.sig), enc.encode(msg.body))) return;
        body = JSON.parse(msg.body);
      } catch { return; }
      if (run !== mine || !Number.isSafeInteger(body.q) || body.q <= lastSeq) return; // old, or the other relay's copy
      lastSeq = body.q;
      lastHeard = arrived;
      if (body.end) { log('The host ended the Jam'); player.pause(); finish('The host ended the Jam'); return; }
      const sent = Number.isFinite(body.t) ? body.t : arrived;
      lags.push(arrived - sent);
      if (lags.length > 15) lags.shift();
      const offset = Math.min(...lags);
      const song = cleanSong(body.s);
      show({ listeners: Math.round(number(body.n, 200)), song: songLabel(song) });
      if (!song) { show({ status: 'Waiting for the host to play something' }); return; }
      follower.setTarget({ ...song, at: () => song.position + (song.playing ? Math.max(0, Date.now() - sent - offset) / 1000 : 0) });
    }, () => {});
    if (run !== mine) { c.close(); return; }
    let greeted = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      if (c.ready && now - greeted > (lastHeard ? 20000 : 5000)) { greeted = now; c.send({ id: me }).catch(() => {}); }
      if (!c.ready) show({ status: 'Reconnecting…' });
      else if (!lastHeard) show({ status: now - joinedAt > 12000 ? 'No answer from the host yet. The Jam may have ended' : 'Joining…' });
      else if (now - lastHeard > 20000) show({ status: 'Lost the host. Waiting for them to come back' });
      else follower.tick();
    }, 500);
    mine.stop = () => { clearInterval(timer); follower.stop(); c.send({ id: me, bye: true }).catch(() => {}).finally(() => c.close()); };
    log('Joined a Jam');
  }

  // ------------------------------------------------ follow a Discord status
  /** How far this computer's clock is from the real time. Status times are real times. */
  async function clockOffset() {
    try {
      const t0 = Date.now();
      const res = await fetchImpl('https://music.youtube.com/generate_204', { cache: 'no-store' });
      const t1 = Date.now();
      const server = Date.parse(res.headers.get('date'));
      const off = server + 500 - (t0 + t1) / 2; // the header has whole seconds only
      return Number.isFinite(off) && Math.abs(off) > 1500 ? off : 0;
    } catch { return 0; }
  }

  async function follow(id) {
    finish();
    const mine = run = { stop() {}, follow: id };
    show({ role: 'follow', name: '', status: 'Connecting…', error: '' });
    let first;
    try { first = await (await fetchImpl(LANYARD + id)).json(); } catch { first = null; }
    if (run !== mine) return;
    if (!first) { finish('Couldn\'t reach the Discord status service. Try again in a moment'); return; }
    if (!first.success) {
      finish(first.error?.code === 'user_not_monitored'
        ? 'That person needs to join the Lanyard Discord server first. The steps are under "Friend in a Spotify Jam?"'
        : 'Couldn\'t find that Discord user');
      return;
    }
    const nameOf = (d) => text(d?.discord_user?.global_name || d?.discord_user?.display_name || d?.discord_user?.username, 40) || 'your friend';
    const name = nameOf(first.data);
    const offset = await clockOffset();
    if (run !== mine) return;
    onFriend({ id, name });
    const follower = new Follower(player, findSong, similarity, (status) => { if (run === mine) show({ status }); }, 3);
    let quiet = null;

    const songFrom = (d) => {
      const sp = d?.spotify;
      const song = d?.listening_to_spotify && sp
        ? { title: sp.song, artist: String(sp.artist || '').replace(/;\s*/g, ', '), times: sp.timestamps }
        : (() => {
          // Someone using this app: "Listening to" with the song and artist
          const a = Array.isArray(d?.activities) ? d.activities.find((x) => x?.type === 2 && x.details) : null;
          return a && a.timestamps?.start ? { title: a.details, artist: a.state, times: a.timestamps } : null;
        })();
      if (!song) return null;
      const began = number(song.times?.start, 1e14);
      const ends = number(song.times?.end, 1e14);
      const title = text(song.title, 200);
      if (!title || !began) return null;
      return { videoId: '', title, artist: text(song.artist, 200), duration: ends > began ? Math.min(86400, (ends - began) / 1000) : 0, playing: true,
        at: () => Math.max(0, (Date.now() + offset - began) / 1000) };
    };
    const update = (d) => {
      if (run !== mine || !d) return;
      const song = songFrom(d);
      clearTimeout(quiet);
      if (song) { show({ song: songLabel(song) }); follower.setTarget(song); return; }
      // Discord drops the status for a moment between songs, so wait before pausing
      quiet = setTimeout(() => {
        if (run !== mine) return;
        if (follower.target) follower.setTarget({ ...follower.target, playing: false });
        show({ song: null, status: `${name} isn't playing anything on Discord right now` });
      }, 4000);
    };

    let ws = null;
    let beat = null;
    let again = null;
    let wait = 2000;
    const connect = () => {
      if (run !== mine) return;
      const sock = ws = new WebSocket(LANYARD_SOCKET);
      const retry = () => {
        if (ws !== sock) return;
        ws = null;
        clearInterval(beat);
        if (run === mine) { again = setTimeout(connect, wait); wait = Math.min(60000, wait * 2); }
      };
      sock.onmessage = (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch { return; }
        if (m.op === 1) {
          sock.send(JSON.stringify({ op: 2, d: { subscribe_to_id: id } }));
          clearInterval(beat);
          beat = setInterval(() => { try { sock.send(JSON.stringify({ op: 3 })); } catch { /* closing */ } }, Math.max(5000, number(m.d?.heartbeat_interval, 60000) || 30000));
        } else if (m.op === 0 && (m.t === 'INIT_STATE' || m.t === 'PRESENCE_UPDATE')) { wait = 2000; update(m.d); }
      };
      sock.onclose = retry;
      sock.onerror = () => { try { sock.close(); } catch { /* closed */ } };
    };
    show({ name, status: `Waiting for ${name} to play something` });
    update(first.data);
    connect();
    const timer = setInterval(() => { if (follower.target?.playing) follower.tick(); }, 500);
    mine.stop = () => {
      clearInterval(timer); clearInterval(beat); clearTimeout(again); clearTimeout(quiet);
      follower.stop();
      const s = ws; ws = null;
      try { s?.close(); } catch { /* closed */ }
    };
    log('Following a Discord status');
  }

  // ------------------------------------------------
  const guard = (p) => p.catch((e) => { log(`Jam failed: ${e.message}`); finish('Something went wrong. Please try again'); });
  return {
    state: () => ui,
    start: () => guard(start()),
    /** Takes whatever was pasted. */
    open(input) {
      const invite = parseInvite(input);
      if (invite?.type === 'jam') return ui.role === 'host' && ui.code === prettyCode(invite.code) ? undefined : guard(join(invite.code));
      if (invite?.type === 'follow') return guard(follow(invite.id));
      show({ error: invite?.type === 'spotify-link'
        ? 'Spotify doesn\'t let other apps into its Jams. Follow someone who\'s in the Jam instead: see "Friend in a Spotify Jam?"'
        : 'That isn\'t a Jam link, a Jam code or a Discord user ID' });
      return undefined;
    },
    leave: () => { if (run) log('Left the Jam'); finish(); },
    /** The phones keep the Jam going across page reloads with these two. */
    save: () => (run ? { host: run.jwk || null, code: run.code || null, follow: run.follow || null } : null),
    restore(s) {
      if (s?.host) return guard(start(s.host));
      if (s?.code) return guard(join(s.code));
      if (s?.follow) return guard(follow(s.follow));
      return undefined;
    },
  };
}

module.exports = { createJam, parseInvite, Follower, Channel, codeFor, cleanSong };
