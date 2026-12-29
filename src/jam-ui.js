// The Jam button and panel, drawn inside YouTube Music's own page on every platform.
// Runs in the page, so it's one self-contained script. It only shows things: it sends
// 'tb:jam-action' events and redraws on 'tb:jam-state'.
(function () {
  if (window.__ranchJamUi) return;
  window.__ranchJamUi = true;
  const LANYARD_INVITE = 'https://discord.gg/UrXF2cfJ7F';
  let state = { role: null, recent: [] };
  let open = false;
  let help = false;
  let copied = false;

  const act = (a, extra) => document.dispatchEvent(new CustomEvent('tb:jam-action', { detail: JSON.stringify({ a, ...extra }) }));
  const el = (tag, props, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'on') for (const [n, f] of Object.entries(v)) e.addEventListener(n, f);
      else if (k in e && k !== 'list') e[k] = v; else e.setAttribute(k, v);
    }
    e.append(...kids.filter((x) => x != null && x !== false));
    return e;
  };

  const CSS = `
    #tb-jam-button { display:inline-flex; align-items:center; gap:6px; height:36px; padding:0 14px; margin:0 12px 0 0; border:1px solid rgba(255,255,255,.2);
      border-radius:18px; background:transparent; color:#fff; font:500 14px/1 Roboto,"Segoe UI",sans-serif; cursor:pointer; white-space:nowrap; flex-shrink:0; }
    #tb-jam-button:hover { background:rgba(255,255,255,.1); }
    #tb-jam-button.on { background:#fff; color:#000; border-color:#fff; }
    #tb-jam-button.small { width:36px; padding:0; margin:0 4px; justify-content:center; order:-2; }
    #tb-jam-button.small.busy { width:auto; padding:0 10px; } #tb-jam-button.small:not(.busy) span { display:none; }
    @media (max-width:1500px) { #tb-jam-button:not(.busy) { width:36px; padding:0; justify-content:center; } #tb-jam-button:not(.busy) span { display:none; } }
    #tb-jam-panel { position:fixed; z-index:2147483000; width:340px; max-width:calc(100vw - 16px); max-height:calc(100vh - 88px); overflow:auto; box-sizing:border-box;
      padding:18px; border-radius:12px; background:#212121; color:#fff; box-shadow:0 8px 32px rgba(0,0,0,.6); font:400 14px/1.45 Roboto,"Segoe UI",sans-serif; }
    #tb-jam-panel h2 { margin:0 0 4px; font:700 18px/1.3 Roboto,"Segoe UI",sans-serif; }
    #tb-jam-panel p { margin:0 0 14px; color:#aaa; }
    #tb-jam-panel .row { display:flex; gap:8px; margin:0 0 12px; }
    #tb-jam-panel button.b { height:38px; padding:0 16px; border:0; border-radius:19px; background:#fff; color:#000; font:500 14px/1 Roboto,"Segoe UI",sans-serif; cursor:pointer; white-space:nowrap; }
    #tb-jam-panel button.b.wide { width:100%; }
    #tb-jam-panel button.b.quiet { background:rgba(255,255,255,.12); color:#fff; }
    #tb-jam-panel button.b:hover { opacity:.88; }
    #tb-jam-panel input[type=text] { flex:1; min-width:0; height:38px; box-sizing:border-box; padding:0 12px; border:1px solid rgba(255,255,255,.25); border-radius:8px; background:#121212; color:#fff; font:400 14px/1 Roboto,"Segoe UI",sans-serif; }
    #tb-jam-panel :is(button,input):focus-visible { outline:2px solid #3ea6ff; outline-offset:2px; }
    #tb-jam-panel .code { margin:0 0 12px; padding:12px; border-radius:8px; background:#121212; font:600 17px/1 Consolas,"Roboto Mono",monospace; text-align:center; letter-spacing:.5px; user-select:all; }
    #tb-jam-panel .err { margin:0 0 12px; color:#ff9b9b; }
    #tb-jam-panel .song { margin:0 0 12px; padding:10px 12px; border-radius:8px; background:#121212; }
    #tb-jam-panel .song b { display:block; font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    #tb-jam-panel .song span { color:#aaa; }
    #tb-jam-panel .link { padding:4px 0; border:0; background:none; color:#3ea6ff; font:inherit; cursor:pointer; text-align:left; }
    #tb-jam-panel ol { margin:6px 0 0; padding:0 0 0 20px; color:#ccc; } #tb-jam-panel li { margin:0 0 8px; } #tb-jam-panel li a { color:#3ea6ff; }
    #tb-jam-panel label { display:flex; gap:10px; align-items:flex-start; margin:0 0 14px; cursor:pointer; } #tb-jam-panel label small { display:block; color:#aaa; font-size:12px; }
    #tb-jam-panel label input { margin:3px 0 0; width:16px; height:16px; flex:none; accent-color:#fff; }`;
  function addStyle() {
    if (document.getElementById('tb-jam-style') || !document.head) return;
    document.head.appendChild(el('style', { id: 'tb-jam-style', textContent: CSS }));
  }

  async function copyLink() {
    try { await navigator.clipboard.writeText(state.link); } catch {
      const t = el('textarea', { value: state.link });
      t.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(t); t.select();
      try { document.execCommand('copy'); } catch { /* the code is on screen too */ }
      t.remove();
    }
    copied = true; draw();
    setTimeout(() => { copied = false; draw(); }, 2000);
  }

  const songBox = () => state.song && state.song.title
    ? el('div', { className: 'song' }, el('b', { textContent: state.song.title }), el('span', { textContent: state.song.artist || '' })) : null;
  const discordToggle = () => state.canDiscord ? el('label', {},
    el('input', { type: 'checkbox', checked: !!state.onDiscord, on: { change: (e) => act('discord', { on: e.target.checked }) } }),
    el('span', { textContent: '"Join Jam" button on my Discord status' },
      el('small', { textContent: 'Starts a Jam whenever you listen. Anyone who can see your status can join.' }))) : null;

  function contents() {
    const err = state.error ? el('div', { className: 'err', role: 'alert', textContent: state.error }) : null;
    if (state.role === 'host') {
      const n = state.listeners || 0;
      return [
        el('h2', { textContent: 'Your Jam is on' }),
        el('p', { textContent: state.status || (n ? `${n} ${n === 1 ? 'person is' : 'people are'} listening with you` : 'Nobody has joined yet. Send friends the link.') }),
        songBox(),
        el('div', { className: 'code', title: 'Jam code', textContent: state.code }),
        el('div', { className: 'row' },
          el('button', { className: 'b wide', type: 'button', textContent: copied ? 'Copied' : 'Copy invite link', on: { click: copyLink } }),
          el('button', { className: 'b quiet', type: 'button', textContent: 'End Jam', on: { click: () => act('leave') } })),
        discordToggle(),
      ];
    }
    if (state.role) {
      return [
        el('h2', { textContent: state.role === 'follow' ? (state.name ? `Following ${state.name}` : 'Following a friend') : 'You\'re in a Jam' }),
        el('p', { role: 'status', textContent: state.status || '' }),
        songBox(),
        el('button', { className: 'b quiet wide', type: 'button', textContent: state.role === 'follow' ? 'Stop following' : 'Leave Jam', on: { click: () => act('leave') } }),
      ];
    }
    const input = el('input', { type: 'text', id: 'tb-jam-input', placeholder: 'Jam link, code or Discord user ID', 'aria-label': 'Jam link, code or Discord user ID', autocomplete: 'off', spellcheck: false });
    const join = () => { if (input.value.trim()) act('open', { text: input.value }); };
    // Typing here shouldn't trigger YouTube Music's keyboard shortcuts
    for (const type of ['keydown', 'keypress', 'keyup']) input.addEventListener(type, (e) => { e.stopPropagation(); if (type === 'keydown' && e.key === 'Enter') join(); });
    const recent = (state.recent || []).slice(0, 4);
    return [
      el('h2', { textContent: 'Listen together' }),
      el('p', { textContent: 'Friends hear what you play, at the same moment.' }),
      err,
      el('div', { className: 'row' }, el('button', { className: 'b wide', type: 'button', textContent: 'Start a Jam', on: { click: () => act('start') } })),
      el('div', { className: 'row' }, input, el('button', { className: 'b quiet', type: 'button', textContent: 'Join', on: { click: join } })),
      ...recent.map((f) => el('div', { className: 'row' }, el('button', { className: 'b quiet wide', type: 'button', textContent: `Follow ${f.name}`, on: { click: () => act('open', { text: f.id }) } }))),
      discordToggle(),
      el('button', { className: 'link', type: 'button', 'aria-expanded': String(help), textContent: 'Friend in a Spotify Jam?', on: { click: () => { help = !help; draw(true); } } }),
      help && el('ol', {},
        el('li', {}, 'Spotify keeps its Jams closed to other apps, so you follow someone who\'s in the Jam instead.'),
        el('li', {}, 'They join the ', el('a', { href: LANYARD_INVITE, target: '_blank', rel: 'noreferrer', textContent: 'Lanyard Discord server' }), '. This makes their Discord status public.'),
        el('li', {}, 'They show Spotify as their Discord status (Discord settings, Connections).'),
        el('li', {}, 'You paste their Discord user ID above. In Discord: Developer Mode on, then right-click them and choose Copy User ID.')),
    ];
  }

  let drawn = '';
  function draw(force) {
    let panel = document.getElementById('tb-jam-panel');
    if (!open) { if (panel) panel.remove(); drawn = ''; return; }
    if (!panel) {
      panel = el('div', { id: 'tb-jam-panel', role: 'dialog', 'aria-label': 'Jam' });
      document.body.appendChild(panel);
      drawn = '';
    }
    const key = JSON.stringify([state, copied, help]);
    if (!force && key === drawn) return;
    drawn = key;
    const typed = panel.querySelector('#tb-jam-input');
    const keep = typed && { value: typed.value, focus: document.activeElement === typed };
    panel.replaceChildren(...contents().filter(Boolean));
    const input = panel.querySelector('#tb-jam-input');
    if (input && keep) { input.value = keep.value; if (keep.focus) input.focus(); }
    place(panel);
  }
  function place(panel) {
    const btn = document.getElementById('tb-jam-button');
    const r = btn && btn.isConnected ? btn.getBoundingClientRect() : { bottom: 56, right: window.innerWidth - 8 };
    panel.style.top = `${Math.round(Math.max(8, r.bottom + 8))}px`;
    panel.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - panel.offsetWidth - 8, r.right - panel.offsetWidth)))}px`;
  }
  const setOpen = (on) => { open = on; draw(); };

  function button() {
    addStyle();
    const host = document.querySelector('ytmusic-nav-bar #right-content');
    if (!host) return;
    let btn = document.getElementById('tb-jam-button');
    if (!btn) {
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: 18, height: 18, fill: 'currentColor', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm0 2c-3.3 0-7 1.6-7 4.5V20h14v-2.500C16 14.600 12.300 13 9 13Zm7.500-2a3 3 0 1 0-1.300-5.700 5.400 5.400 0 0 1-.4 5.200c.5.300 1.100.500 1.700.500Zm.4 2.100c.700.900 1.100 2 1.100 3.400V20h4v-2.300c0-2.400-2.500-4-5.100-4.600Z');
      svg.appendChild(path);
      btn = el('button', { id: 'tb-jam-button', type: 'button', title: 'Listen together (Ctrl+J)', 'aria-label': 'Jam', on: { click: () => setOpen(!open) } }, svg, el('span'));
    }
    const pl = document.getElementById('tb-playlists-button');
    btn.classList.toggle('small', !pl);
    if (pl && pl.parentElement === host) { if (btn.previousSibling !== pl) host.insertBefore(btn, pl.nextSibling); } else if (btn.parentElement !== host) host.insertBefore(btn, host.firstChild);
    btn.classList.toggle('on', !!state.role);
    btn.classList.toggle('busy', state.role === 'host' && state.listeners > 0);
    const label = state.role === 'host' && state.listeners ? (btn.classList.contains('small') ? String(state.listeners) : `Jam · ${state.listeners}`) : 'Jam';
    const span = btn.querySelector('span');
    if (span.textContent !== label) span.textContent = label;
  }

  document.addEventListener('tb:jam-state', (e) => {
    try { state = JSON.parse(e.detail) || state; } catch { return; }
    if (state.error && !state.role) open = true; // e.g. an invite link that didn't work
    button(); draw();
  });
  document.addEventListener('tb:jam-open', () => setOpen(true));
  document.addEventListener('mousedown', (e) => { if (open && !(e.target.closest && e.target.closest('#tb-jam-panel, #tb-jam-button'))) setOpen(false); }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) setOpen(false);
    else if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j') { e.preventDefault(); setOpen(!open); }
  }, true);
  window.addEventListener('resize', () => { const p = document.getElementById('tb-jam-panel'); if (p) place(p); });
  setInterval(() => { button(); draw(); }, 2000);
  act('hello');
})();
