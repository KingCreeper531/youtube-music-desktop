// Preload for the YouTube Music window.
// Runs in an isolated world; injects `pageScript` into the page's own world
// before any of YouTube's scripts run.
const { ipcRenderer, contextBridge, webFrame } = require('electron');

let cfg = ipcRenderer.sendSync('tb:get-config');

// ============================================================================
// Page-world script. Must be self-contained: it is serialized and re-evaluated
// inside the page, so it can't reference anything outside this function.
// ============================================================================
function pageScript(initialCfg) {
  if (window.__tunebox) return;
  window.__tunebox = true;
  let cfg = initialCfg;

  const emit = (name, detail) =>
    document.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(detail) }));

  // Make patched functions look native to any integrity checks.
  const nativeToString = Function.prototype.toString;
  const disguised = new WeakMap();
  const fakeToString = function toString() {
    return disguised.has(this) ? nativeToString.call(disguised.get(this)) : nativeToString.call(this);
  };
  disguised.set(fakeToString, nativeToString);
  Function.prototype.toString = fakeToString;
  const patch = (obj, key, make) => {
    const orig = obj[key];
    const wrapped = make(orig);
    disguised.set(wrapped, orig);
    obj[key] = wrapped;
  };

  // --------------------------------------------------------------- ad pruning
  // Ads are delivered inside the player's JSON. Removing these keys before the
  // player reads them means it never knows there was an ad to play.
  const AD_KEYS = ['adPlacements', 'adSlots', 'playerAds', 'adBreakHeartbeatParams', 'adBreakParams'];
  let pruned = 0;
  const prune = (o) => {
    if (!cfg.adblock || !o || typeof o !== 'object') return o;
    const one = (x) => {
      if (!x || typeof x !== 'object') return;
      for (const k of AD_KEYS) {
        if (k in x) { delete x[k]; pruned++; }
      }
    };
    one(o);
    if (o.playerResponse) one(o.playerResponse);
    if (Array.isArray(o)) for (const x of o) { one(x); if (x && x.playerResponse) one(x.playerResponse); }
    return o;
  };

  patch(JSON, 'parse', (orig) => function parse(...args) {
    const r = orig.apply(this, args);
    try { prune(r); } catch { /* never break the page */ }
    return r;
  });
  patch(Response.prototype, 'json', (orig) => async function json() {
    const r = await orig.call(this);
    try { prune(r); } catch { /* ignore */ }
    return r;
  });
  for (const name of ['ytInitialPlayerResponse', 'playerResponse']) {
    let value;
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        get: () => value,
        set: (v) => { value = prune(v); },
      });
    } catch { /* ignore */ }
  }

  // ------------------------------------------------- background play / no AFK
  try {
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get() { return cfg.noAfkPause ? false : this.webkitHidden; } });
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get() { return cfg.noAfkPause ? 'visible' : (this.webkitHidden ? 'hidden' : 'visible'); } });
    document.addEventListener('visibilitychange', (e) => { if (cfg.noAfkPause) e.stopImmediatePropagation(); }, true);
  } catch { /* ignore */ }
  setInterval(() => {
    if (cfg.noAfkPause && 'ytcfg' in window) {
      try { window._lact = Date.now(); } catch { /* ignore */ }
    }
  }, 30000);

  const player = () => document.getElementById('movie_player');

  // ------------------------------------------- fallback: skip anything left
  let mutedByUs = false;
  let lastAdLog = 0;
  setInterval(() => {
    const p = player();
    const video = document.querySelector('video');
    if (!p || !video) return;
    const adShowing = p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting');
    if (cfg.adblock && adShowing) {
      if (!video.muted) { video.muted = true; mutedByUs = true; }
      if (Number.isFinite(video.duration) && video.duration > 0 && video.currentTime < video.duration - 0.1) {
        video.currentTime = video.duration;
      }
      document.querySelectorAll('.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, button[id^="skip-button"]')
        .forEach((b) => b.click());
      if (Date.now() - lastAdLog > 5000) { lastAdLog = Date.now(); emit('tb:ad', 'skipped'); }
    } else if (mutedByUs) {
      video.muted = false;
      mutedByUs = false;
    }
  }, 300);

  // -------------------------------------------------------- now-playing feed
  let lastPruned = 0;
  setInterval(() => {
    if (pruned !== lastPruned) { lastPruned = pruned; emit('tb:ad', 'removed from player data'); }
    const p = player();
    if (!p || typeof p.getVideoData !== 'function') return;
    let data;
    try { data = p.getVideoData(); } catch { return; }
    if (!data || !data.video_id) { emit('tb:state', null); return; }
    const md = navigator.mediaSession && navigator.mediaSession.metadata;
    const art = md && md.artwork && md.artwork.length ? md.artwork[md.artwork.length - 1].src : '';
    const state = typeof p.getPlayerState === 'function' ? p.getPlayerState() : -1;
    const adShowing = p.classList.contains('ad-showing');
    emit('tb:state', {
      videoId: data.video_id,
      title: (md && md.title) || data.title || '',
      artist: (md && md.artist) || data.author || '',
      album: (md && md.album) || '',
      artwork: art,
      currentTime: p.getCurrentTime ? p.getCurrentTime() : 0,
      duration: p.getDuration ? p.getDuration() : 0,
      // 1 = playing, 3 = buffering; everything else counts as paused
      paused: !(state === 1 || state === 3) || adShowing,
      adShowing,
      // MUSIC_VIDEO_TYPE_ATV = song, _OMV / _UGC = music video (used by the Song | Video switch)
      musicVideoType: (() => { try { return p.getPlayerResponse().videoDetails.musicVideoType || ''; } catch { return ''; } })(),
    });
  }, 1000);

  // ----------------------------------------------------- remote control
  document.addEventListener('tb:control', (e) => {
    const action = e.detail;
    // Jam: open a song the way a click on it would, so the title and queue change with it
    if (typeof action === 'string' && action.startsWith('open:')) {
      const [, id, t] = action.split(':');
      if (!/^[\w-]{11}$/.test(id)) return;
      const at = Math.max(0, Math.floor(Number(t) || 0));
      try {
        document.querySelector('ytmusic-app').handleNavigationEndpoint({ watchEndpoint: { videoId: id, startTimeSeconds: at } });
      } catch {
        location.assign(`/watch?v=${id}&t=${at}s`);
      }
      return;
    }
    const p = player();
    if (!p) return;
    try {
      if (action === 'playpause') (p.getPlayerState() === 1 ? p.pauseVideo() : p.playVideo());
      else if (action === 'pause') p.pauseVideo();
      else if (action === 'play') p.playVideo();
      else if (action === 'next') p.nextVideo();
      else if (action === 'previous') p.previousVideo();
      else if (action === 'restart') p.seekTo(0, true);
      else if (typeof action === 'string' && action.startsWith('seek:')) p.seekTo(Number(action.slice(5)) || 0, true);
      else if (typeof action === 'string' && action.startsWith('load:')) {
        // Song | Video switch: play the other version in place (a page load would
        // make YouTube Music swap straight back to the song for free accounts)
        const [, id, t] = action.split(':');
        const target = Number(t) || 0;
        if (/^[\w-]{11}$/.test(id)) {
          p.loadVideoById({ videoId: id, startSeconds: target });
          // Songs ignore startSeconds: once the new one is really playing, jump to the same moment
          let tries = 0;
          const fix = setInterval(() => {
            if (++tries > 40) { clearInterval(fix); return; }
            try {
              if (p.getVideoData().video_id !== id || p.getPlayerState() !== 1) return;
              clearInterval(fix);
              const dur = p.getDuration();
              if (target > 2 && Math.abs(p.getCurrentTime() - target) > 3 && (!dur || target < dur - 3)) p.seekTo(target, true);
            } catch { /* ignore */ }
          }, 250);
        }
      }
    } catch { /* ignore */ }
  });
  document.addEventListener('tb:config', (e) => {
    try { cfg = JSON.parse(e.detail); } catch { /* ignore */ }
  });

  // ---------------------------------------- save an imported playlist to your account
  // Uses YouTube Music's own requests, so it works with whichever account you're signed in to.
  document.addEventListener('tb:save-playlist', async (e) => {
    const { reqId, title, ids, into } = JSON.parse(e.detail); // into: carry on with a playlist that was only partly saved
    let added = 0;
    let playlistId = into || '';
    const done = (r) => emit('tb:save-playlist-result', { reqId, added, playlistId, ...r });
    try {
      if (!window.ytcfg || !window.ytcfg.get('LOGGED_IN')) { done({ ok: false, error: 'signed-out' }); return; }
      const send = (endpoint, body) => document.querySelector('ytmusic-app').networkManager.fetch(endpoint, body);
      const BATCH = 50;
      if (!into) {
        const made = await send('playlist/create', { title, description: 'Imported with YouTube Music Desktop', privacyStatus: 'PRIVATE', videoIds: ids.slice(0, BATCH) });
        playlistId = (made && made.playlistId) || '';
        if (!/^[\w-]{10,}$/.test(playlistId)) { playlistId = ''; done({ ok: false, error: 'refused' }); return; }
        added = Math.min(BATCH, ids.length);
      }
      for (let i = added; i < ids.length; i += BATCH) {
        const part = ids.slice(i, i + BATCH);
        await new Promise((r) => setTimeout(r, 700)); // be gentle with YouTube
        const r = await send('browse/edit_playlist', { playlistId, actions: part.map((id) => ({ action: 'ACTION_ADD_VIDEO', addedVideoId: id })) });
        if (!r || r.status !== 'STATUS_SUCCEEDED') { done({ ok: false, error: 'partial' }); return; }
        added += part.length;
      }
      done({ ok: true });
    } catch (err) {
      done({ ok: false, error: playlistId ? 'partial' : 'refused', detail: String((err && err.message) || err).slice(0, 200) });
    }
  });

  // ---------------------------------------- imported playlist queue support
  // Tell the app when a song finishes so it can load the next one in the playlist.
  document.addEventListener('ended', (e) => {
    const p = player();
    if (e.target && e.target.tagName === 'VIDEO' && p && !p.classList.contains('ad-showing')) {
      try { emit('tb:ended', p.getVideoData().video_id); } catch { /* ignore */ }
    }
  }, true);

  // YouTube Music can jump to its own next song before 'ended' arrives, so also
  // report "the previous song had reached its end and a different one started".
  // (YouTube Music resets time/duration to 0 just before switching, so remember
  // "reached the end" per song instead of comparing the last reading.)
  let lastId = null;
  let reachedEnd = false;
  setInterval(() => {
    const p = player();
    if (!p || typeof p.getVideoData !== 'function' || p.classList.contains('ad-showing')) return;
    let id;
    try { id = p.getVideoData().video_id; } catch { return; }
    if (!id) return;
    if (id !== lastId) {
      if (lastId && reachedEnd) emit('tb:ended', lastId);
      lastId = id;
      reachedEnd = false;
    }
    const t = p.getCurrentTime ? p.getCurrentTime() : 0;
    const dur = p.getDuration ? p.getDuration() : 0;
    if (dur > 0 && t >= dur - 3) reachedEnd = true;
  }, 250);

  // Listening along in someone's Jam: when your copy of the song finishes first, wait for
  // the host's next song instead of letting YouTube Music pick one.
  let listeningAlong = false;
  document.addEventListener('tb:jam-state', (e) => {
    try { const role = JSON.parse(e.detail).role; listeningAlong = role === 'guest' || role === 'follow'; } catch { /* ignore */ }
  });
  setInterval(() => {
    const p = player();
    if (!listeningAlong || !p || typeof p.getPlayerState !== 'function' || p.classList.contains('ad-showing')) return;
    try {
      const dur = p.getDuration();
      if (dur > 0 && p.getPlayerState() === 1 && p.getCurrentTime() >= dur - 0.7) p.pauseVideo();
    } catch { /* ignore */ }
  }, 200);

  // While a playlist plays, media keys (next / previous) step through it.
  let queueActive = false;
  document.addEventListener('tb:queue', (e) => { queueActive = e.detail === 'true'; });
  if (window.MediaSession && MediaSession.prototype.setActionHandler) {
    patch(MediaSession.prototype, 'setActionHandler', (orig) => function setActionHandler(action, handler) {
      if ((action === 'nexttrack' || action === 'previoustrack') && typeof handler === 'function') {
        const dir = action === 'nexttrack' ? 1 : -1;
        const original = handler;
        handler = function (...args) {
          if (queueActive) emit('tb:queue-step', dir);
          else return original.apply(this, args);
        };
      }
      return orig.call(this, action, handler);
    });
  }
}

contextBridge.executeInMainWorld({
  func: pageScript,
  args: [{ adblock: cfg.adblock, noAfkPause: cfg.noAfkPause }],
});

// ============================================================================
// Isolated-world side: DOM cleanup, SponsorBlock, bridge to the main process.
// ============================================================================

const UPSELL_CSS = `
  ytmusic-mealbar-promo-renderer,
  ytmusic-statement-banner-renderer,
  ytmusic-upsell-dialog-renderer,
  ytmusic-premium-upsell-banner-renderer,
  .ytmusic-popup-container ytmusic-mealbar-promo-renderer { display: none !important; }
`;
let upsellCssKey = null;
function applyCss() {
  if (cfg.hideUpsells && !upsellCssKey) {
    upsellCssKey = webFrame.insertCSS(UPSELL_CSS);
  } else if (!cfg.hideUpsells && upsellCssKey) {
    webFrame.removeInsertedCSS(upsellCssKey);
    upsellCssKey = null;
  }
}
applyCss();

// Close dialogs that only exist to sell Premium, and the "Are you still there?" prompt.
setInterval(() => {
  if (cfg.hideUpsells) {
    document.querySelectorAll('ytmusic-upsell-dialog-renderer, ytmusic-mealbar-promo-renderer').forEach((el) => {
      const dialog = el.closest('tp-yt-paper-dialog');
      if (dialog) {
        dialog.remove();
        document.querySelectorAll('tp-yt-iron-overlay-backdrop').forEach((b) => b.remove());
      }
    });
  }
  if (cfg.noAfkPause) {
    const youThere = document.querySelector('ytmusic-you-there-renderer');
    if (youThere && youThere.offsetParent !== null) {
      const btn = youThere.querySelector('button, yt-button-renderer, tp-yt-paper-button');
      if (btn) btn.click();
    }
  }
}, 1000);

// ------------------------------------------------------------------- Jam
// The panel (src/jam-ui.js) lives in the page; the Jam itself runs in the main process.
let jam = { role: null };
const showJam = () => document.dispatchEvent(new CustomEvent('tb:jam-state', { detail: JSON.stringify(jam) }));
ipcRenderer.on('tb:jam-state', (_e, s) => { jam = s || { role: null }; showJam(); });
document.addEventListener('tb:jam-action', (e) => {
  try { ipcRenderer.send('tb:jam-action', JSON.parse(e.detail)); } catch { /* ignore */ }
});
document.addEventListener('DOMContentLoaded', () => {
  if (location.hostname !== 'music.youtube.com') return;
  ipcRenderer.invoke('tb:jam-ui').then((source) => webFrame.executeJavaScript(source)).catch(() => {});
});

// ----------------------------------------------------------- SponsorBlock
let segments = [];
let segmentsFor = null;
async function loadSegments(videoId) {
  if (videoId === segmentsFor) return;
  segmentsFor = videoId;
  segments = [];
  if (!cfg.sponsorBlock || !videoId) return;
  try {
    const res = await ipcRenderer.invoke('tb:segments', videoId);
    if (segmentsFor === videoId) segments = res || [];
  } catch { /* ignore */ }
}
setInterval(() => {
  if (!cfg.sponsorBlock || !segments.length || adShowing) return;
  if (jam.role === 'guest' || jam.role === 'follow') return; // the host decides where the song is
  const video = document.querySelector('video');
  if (!video || video.paused) return;
  const t = video.currentTime;
  for (const s of segments) {
    if (t >= s.start && t < s.end - 0.3) {
      // If the segment runs to the end, just skip to the next track.
      if (Number.isFinite(video.duration) && s.end >= video.duration - 1) {
        document.dispatchEvent(new CustomEvent('tb:control', { detail: 'next' }));
      } else {
        video.currentTime = s.end;
      }
      break;
    }
  }
}, 250);

// -------------------------------------------------------- now-playing bridge
let adShowing = false;
let latestState = null;

// ---------------------------------------------------------- Song | Video switch
// Free accounts don't get YouTube Music's own switch. Both versions are free to
// play, so this finds the other one and jumps to it at the same moment.
const AV_ID = 'tb-av-switch';
let avBusy = false;
let avMessage = '';
function avKind(s) {
  if (!s || !s.videoId) return null;
  if (s.musicVideoType === 'MUSIC_VIDEO_TYPE_ATV') return 'song';
  if (/OMV|UGC/.test(s.musicVideoType || '')) return 'video';
  return null; // podcasts etc.
}
// In "song" mode YouTube Music covers the player with the album art; show the
// actual video whenever a music video is playing.
webFrame.insertCSS(`
  html[data-tb-video] ytmusic-player #song-image { display: none !important; }
  html[data-tb-video] ytmusic-player #song-video { display: block !important; }
`);
function renderAvSwitch() {
  const kind = avKind(latestState);
  document.documentElement.toggleAttribute('data-tb-video', kind === 'video');
  const host = document.querySelector('ytmusic-player-bar .middle-controls-buttons')
    || document.querySelector('ytmusic-player-bar #right-controls');
  let box = document.getElementById(AV_ID);
  if (!kind || !host) { if (box) box.remove(); return; }
  if (!box) {
    box = document.createElement('div');
    box.id = AV_ID;
    box.style.cssText = 'display:inline-flex;align-items:center;margin:0 10px;padding:2px;border-radius:16px;' +
      'background:rgba(255,255,255,.1);font:500 12px/1 Roboto,"Segoe UI",sans-serif;flex-shrink:0;user-select:none;';
    for (const k of ['song', 'video']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.kind = k;
      b.textContent = k === 'song' ? 'Song' : 'Video';
      b.style.cssText = 'border:0;border-radius:14px;padding:6px 12px;cursor:pointer;background:transparent;color:#aaa;font:inherit;';
      b.addEventListener('click', (e) => { e.stopPropagation(); switchTo(k); });
      box.appendChild(b);
    }
  }
  if (box.parentElement !== host) host.insertBefore(box, host.firstChild);
  for (const b of box.querySelectorAll('button')) {
    const on = b.dataset.kind === kind;
    b.style.background = on ? '#fff' : 'transparent';
    b.style.color = on ? '#000' : '#ccc';
    b.style.opacity = avBusy && !on ? '0.6' : '1';
  }
  box.title = avMessage || (kind === 'song' ? 'Playing the song. Click Video for the music video.' : 'Playing the music video. Click Song for the audio version.');
}
async function switchTo(kind) {
  const s = latestState;
  if (avBusy || !s || avKind(s) === kind || avKind(s) == null) return;
  const v = document.querySelector('video');
  avBusy = true;
  avMessage = 'Looking for the other version…';
  renderAvSwitch();
  try {
    const res = await ipcRenderer.invoke('tb:switch-version', {
      videoId: s.videoId, title: s.title, artist: s.artist, type: avKind(s), currentTime: v ? v.currentTime : 0,
    });
    avMessage = res && res.ok ? '' : (kind === 'video' ? 'No music video found for this song' : 'No song version found for this video');
  } catch {
    avMessage = 'Couldn\'t switch right now';
  }
  avBusy = false;
  renderAvSwitch();
  if (avMessage) {
    const box = document.getElementById(AV_ID);
    if (box) { box.style.outline = '1px solid #ff8080'; setTimeout(() => { box.style.outline = ''; avMessage = ''; renderAvSwitch(); }, 3000); }
  }
}
setInterval(renderAvSwitch, 2000);
let lastSent = '';
let lastSentAt = 0;
document.addEventListener('tb:state', (e) => {
  let state = null;
  try { state = JSON.parse(e.detail); } catch { return; }
  adShowing = !!(state && state.adShowing);
  latestState = state;
  renderAvSwitch();
  if (state) loadSegments(state.videoId);
  // Send when anything but the clock changes, or every 5s to correct drift.
  const key = state ? JSON.stringify({ ...state, currentTime: 0 }) : 'null';
  if (key !== lastSent || jam.role || Date.now() - lastSentAt > 5000) { // a Jam needs the exact moment
    lastSent = key;
    lastSentAt = Date.now();
    ipcRenderer.send('tb:now-playing', state);
  }
});
// --------------------------------------------- imported playlist queue (isolated side)
let queueActive = false;
document.addEventListener('tb:ended', (e) => {
  try { ipcRenderer.send('tb:ended', JSON.parse(e.detail)); } catch { /* ignore */ }
});
document.addEventListener('tb:queue-step', (e) => {
  try { ipcRenderer.send('tb:queue-step', JSON.parse(e.detail)); } catch { /* ignore */ }
});
function setQueueActive(on) {
  queueActive = !!on;
  document.dispatchEvent(new CustomEvent('tb:queue', { detail: String(queueActive) }));
}
ipcRenderer.on('tb:queue', (_e, on) => setQueueActive(on));
ipcRenderer.invoke('tb:queue-get').then(setQueueActive).catch(() => {});
// The player bar's own next / previous buttons step through the playlist too.
document.addEventListener('click', (e) => {
  if (!queueActive) return;
  const b = e.target.closest && e.target.closest('ytmusic-player-bar .next-button, ytmusic-player-bar .previous-button');
  if (!b) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  ipcRenderer.send('tb:queue-step', b.classList.contains('next-button') ? 1 : -1);
}, true);

document.addEventListener('tb:ad', (e) => {
  try { ipcRenderer.send('tb:ad-skipped', JSON.parse(e.detail)); } catch { /* ignore */ }
});

// ---------------------------------------------------------- green Update button
let updateState = null;
const UPDATE_BTN_ID = 'tb-update-button';
const DOWNLOAD_ICON_PATH = 'M12 3a1 1 0 0 1 1 1v9.59l3.3-3.3a1 1 0 1 1 1.4 1.42l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.42l3.3 3.3V4a1 1 0 0 1 1-1Zm-7 15a1 1 0 0 1 1 1v1h12v-1a1 1 0 1 1 2 0v2a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z';
function makeIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', DOWNLOAD_ICON_PATH);
  svg.appendChild(p);
  return svg;
}

function updateLabel(s) {
  if (!s) return null;
  if (s.status === 'available') return { text: 'Update', title: `Update to version ${s.version}`, busy: false };
  if (s.status === 'downloading') return { text: `Updating… ${s.percent || 0}%`, title: 'Downloading the update', busy: true };
  if (s.status === 'ready') return { text: 'Restart to update', title: `Version ${s.version} is ready`, busy: false };
  if (s.status === 'error' && s.version) return { text: 'Retry update', title: s.error || 'The update failed', busy: false };
  return null;
}

function renderUpdateButton() {
  const want = updateLabel(updateState);
  let btn = document.getElementById(UPDATE_BTN_ID);
  if (!want) { btn?.remove(); return; }

  if (!btn) {
    btn = document.createElement('button');
    btn.id = UPDATE_BTN_ID;
    btn.type = 'button';
    btn.style.cssText = [
      'display:inline-flex', 'align-items:center', 'gap:6px', 'height:36px', 'padding:0 16px',
      'margin:0 12px 0 0', 'border:0', 'border-radius:18px', 'background:#1ed760', 'color:#04210f',
      'font:600 14px/1 Roboto,"Segoe UI",sans-serif', 'cursor:pointer', 'white-space:nowrap',
      'box-shadow:none', 'transition:background .15s',
    ].join(';');
    btn.addEventListener('mouseenter', () => { if (!btn.disabled) btn.style.background = '#1bc456'; });
    btn.addEventListener('mouseleave', () => { btn.style.background = '#1ed760'; });
    btn.addEventListener('click', () => ipcRenderer.send('tb:update-install'));
  }

  // Place it in the top bar, left of the cast / account buttons.
  const host = document.querySelector('ytmusic-nav-bar #right-content') || document.querySelector('ytmusic-nav-bar');
  if (host && btn.parentElement !== host) {
    host.insertBefore(btn, host.firstChild);
    btn.style.position = '';
  } else if (!host && !btn.isConnected && document.body) {
    btn.style.position = 'fixed';
    btn.style.top = '14px';
    btn.style.right = '200px';
    btn.style.zIndex = '9999';
    document.body.appendChild(btn);
  }

  const key = `${want.busy}|${want.text}`;
  if (btn.dataset.key !== key) {
    btn.dataset.key = key;
    btn.replaceChildren();
    if (!want.busy) btn.appendChild(makeIcon());
    const span = document.createElement('span');
    span.textContent = want.text;
    btn.appendChild(span);
  }
  btn.title = want.title;
  btn.disabled = want.busy;
  btn.style.cursor = want.busy ? 'default' : 'pointer';
  btn.style.opacity = want.busy ? '0.85' : '1';
}

ipcRenderer.on('tb:update', (_e, s) => { updateState = s; renderUpdateButton(); });
ipcRenderer.invoke('tb:update-get').then((s) => { updateState = s; renderUpdateButton(); }).catch(() => {});
// ---------------------------------------------- upload My Music songs to YouTube Music
// YouTube Music uploads files dropped onto the page (when you're signed in). Hand
// it the files the same way, so they go through its own uploads feature.
ipcRenderer.on('tb:upload-files', (_e, { reqId, files }) => {
  const reply = (r) => ipcRenderer.send('tb:upload-result', { reqId, ...r });
  try {
    const signedOut = document.querySelector('a.sign-in-link, ytmusic-nav-bar a[href*="ServiceLogin"]');
    if (signedOut || !document.querySelector('ytmusic-settings-button')) {
      reply({ ok: false, error: 'Sign in to YouTube Music first, then try again' });
      return;
    }
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([f.data], f.name, { type: f.type }));
    const target = document.querySelector('ytmusic-app') || document.body;
    const r = target.getBoundingClientRect();
    const at = { clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
    for (const type of ['dragenter', 'dragover', 'drop']) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, ...at }));
    }
    reply({ ok: true });
  } catch (err) {
    reply({ ok: false, error: `Upload failed: ${err.message}` });
  }
});

ipcRenderer.on('tb:save-playlist', (_e, job) => document.dispatchEvent(new CustomEvent('tb:save-playlist', { detail: JSON.stringify(job) })));
document.addEventListener('tb:save-playlist-result', (e) => {
  try { ipcRenderer.send('tb:save-playlist-result', JSON.parse(e.detail)); } catch { /* ignore */ }
});

// ---------------------------------------------------------- My Music button
const LIB_BTN_ID = 'tb-library-button';
// open: the My Music panel is showing; playing/title: one of your songs is playing
let libraryState = { open: false, playing: false, title: '', artist: '' };

function paintLibraryButton(btn) {
  if (!btn) return;
  const span = btn.querySelector('span');
  const s = libraryState;
  if (s.open) {
    btn.style.background = '#fff';
    btn.style.color = '#000';
    btn.style.borderColor = '#fff';
  } else {
    btn.style.background = 'transparent';
    btn.style.color = '#fff';
    btn.style.borderColor = 'rgba(255,255,255,.2)';
  }
  // While one of your songs plays, the button shows it, so it's easy to get back to
  const label = !s.open && s.playing && s.title ? (s.title.length > 22 ? `${s.title.slice(0, 21)}…` : s.title) : 'My Music';
  if (span && span.textContent !== label) span.textContent = label;
  btn.title = s.open ? 'Back to YouTube Music (Esc)'
    : s.playing ? `Playing from My Music: ${s.title}${s.artist ? ` by ${s.artist}` : ''}`
    : 'Your own music files (Ctrl+L)';
}

ipcRenderer.on('tb:library-state', (_e, s) => {
  libraryState = s || libraryState;
  paintLibraryButton(document.getElementById(LIB_BTN_ID));
});
ipcRenderer.invoke('tb:library-state').then((s) => { libraryState = s || libraryState; }).catch(() => {});

// Tell the app how tall the top bar is, so the My Music panel sits right below it
let lastNavHeight = 0;
setInterval(() => {
  const nav = document.querySelector('ytmusic-nav-bar');
  if (!nav) return;
  const h = Math.round(nav.getBoundingClientRect().bottom);
  if (h > 0 && h !== lastNavHeight) {
    lastNavHeight = h;
    ipcRenderer.send('tb:navbar-height', h);
  }
}, 1000);
function renderLibraryButton() {
  const host = document.querySelector('ytmusic-nav-bar #right-content');
  if (!host) return;
  let btn = document.getElementById(LIB_BTN_ID);
  if (!btn) {
    btn = document.createElement('button');
    btn.id = LIB_BTN_ID;
    btn.type = 'button';
    btn.title = 'Your own music files (Ctrl+L)';
    btn.style.cssText = [
      'display:inline-flex', 'align-items:center', 'gap:6px', 'height:36px', 'padding:0 14px',
      'margin:0 12px 0 0', 'border:1px solid rgba(255,255,255,.2)', 'border-radius:18px',
      'background:transparent', 'color:#fff', 'font:500 14px/1 Roboto,"Segoe UI",sans-serif',
      'cursor:pointer', 'white-space:nowrap', 'transition:background .15s',
    ].join(';');
    btn.addEventListener('mouseenter', () => { if (!libraryState.open) btn.style.background = 'rgba(255,255,255,.1)'; });
    btn.addEventListener('mouseleave', () => paintLibraryButton(btn));
    btn.addEventListener('click', () => ipcRenderer.send('tb:open-library'));
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('fill', 'currentColor');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', 'M12 3v10.6A4 4 0 1 0 14 17V7h4V3h-6Z');
    svg.appendChild(p);
    const span = document.createElement('span');
    span.textContent = 'My Music';
    btn.append(svg, span);
    paintLibraryButton(btn);
  }
  // Keep it just right of the Update button (or first in the bar when there's no update)
  const upd = document.getElementById(UPDATE_BTN_ID);
  const ref = upd && upd.parentElement === host ? upd.nextSibling : host.firstChild;
  if (btn.parentElement !== host || (upd && upd.parentElement === host && btn.previousSibling !== upd)) {
    host.insertBefore(btn, ref);
  }
}

// YouTube Music re-renders its top bar while you browse; keep the buttons in place.
// ---------------------------------------------------------- Playlists button
const PL_BTN_ID = 'tb-playlists-button';
function renderPlaylistsButton() {
  const host = document.querySelector('ytmusic-nav-bar #right-content');
  const lib = document.getElementById(LIB_BTN_ID);
  if (!host || !lib || lib.parentElement !== host) return;
  let btn = document.getElementById(PL_BTN_ID);
  if (!btn) {
    btn = lib.cloneNode(true);
    btn.id = PL_BTN_ID;
    btn.title = 'Playlists imported from Spotify (Ctrl+I)';
    btn.querySelector('span').textContent = 'Playlists';
    btn.querySelector('path').setAttribute('d', 'M3 5h12v2H3V5Zm0 4h12v2H3V9Zm0 4h8v2H3v-2Zm14-4v6.6A3 3 0 1 0 19 18v-7h3V9h-5Z');
    btn.addEventListener('mouseenter', () => { btn.style.background = 'rgba(255,255,255,.1)'; });
    btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
    btn.addEventListener('click', () => ipcRenderer.send('tb:open-playlists'));
  }
  if (btn.previousSibling !== lib) host.insertBefore(btn, lib.nextSibling);
}

setInterval(() => { renderUpdateButton(); renderLibraryButton(); renderPlaylistsButton(); }, 2000);
document.addEventListener('DOMContentLoaded', () => setTimeout(renderLibraryButton, 1500));

ipcRenderer.on('tb:control', (_e, action) => {
  document.dispatchEvent(new CustomEvent('tb:control', { detail: action }));
});
ipcRenderer.on('tb:config', (_e, next) => {
  cfg = next;
  applyCss();
  segmentsFor = null;
  document.dispatchEvent(new CustomEvent('tb:config', {
    detail: JSON.stringify({ adblock: cfg.adblock, noAfkPause: cfg.noAfkPause }),
  }));
});
