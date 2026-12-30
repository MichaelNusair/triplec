/*
 * One terminal: the real Claude Code CLI, in the tmux session `cc` keeps for this
 * project or slot.
 *
 * The session lives in claude-tmux.service, so nothing here owns anything. This page
 * is a tmux client over a socket (/ws/term, see terminal.js): close it and the
 * session carries on; open it again — here, in another mux pane, on a phone, or with
 * `cc` in the editor — and tmux redraws the same screen.
 *
 * Inside a mux pane (`?embed=1`) it reports to the mux: its state, a click inside
 * it, and the terminal bell. On its own it is a page
 * for a phone, with the keys a phone keyboard lacks.
 */
(function terminalPage() {
  /*
   * A page the mux loaded ahead of need (`?spare=1`): it stops here, with everything
   * fetched, until it is told which terminal it is, and then starts as that one. So
   * opening a session costs no page load. See keepSpares in mux.js.
   */
  if (new URLSearchParams(location.search).get('spare') === '1' && window.parent !== window) {
    window.addEventListener('message', function open(e) {
      if (e.origin !== location.origin || e.source !== window.parent || e.data?.type !== 'open') return;
      window.removeEventListener('message', open);
      history.replaceState(null, '', e.data.src);
      terminalPage();
    });
    window.parent.postMessage({ source: 'triplec-term', type: 'spare-ready' }, location.origin);
    return;
  }

  const $ = (sel) => document.querySelector(sel);
  const params = new URLSearchParams(location.search);
  const EMBED = params.get('embed') === '1' && window.parent !== window;
  const project = params.get('project') || '';
  // Or any tmux session by its own name, for one that is no project's: see tasks.js.
  const SESSION = params.get('session') || '';
  const slot = Number(params.get('slot')) || 0;
  // A bare shell in the same place, in a tmux session of its own — see terminal.js.
  const kind = params.get('kind') === 'shell' || SESSION.startsWith('shell-') ? 'shell' : 'claude';
  const SHELL = kind === 'shell';
  // mux.features.outbox, written into <meta name="limits"> by limits.js: on unless it says 0.
  const OUTBOX = !/(^|\s)features\.outbox=0(\s|$)/.test(document.querySelector('meta[name="limits"]')?.content || '');
  // Which agent a fresh session starts: Claude Code or Codex. A session already
  // running is rejoined as whatever it is, and the server says which.
  const AGENT_NAMES = { claude: 'Claude', codex: 'Codex' };
  const wantedAgent = params.get('agent') === 'codex' ? 'codex' : 'claude';
  // `?join=1`: show the session if it is running and start nothing if it is not. The
  // mux asks this for a pane it put back on screen itself; see renderGrid in mux.js.
  // Starting again from here is somebody's choice, so it is asked only once.
  let joinOnly = params.get('join') === '1';
  const place = SESSION || (slot ? `${project} · slot ${slot}` : project);
  // How each request names this terminal.
  const where = () => (SESSION ? { session: SESSION } : { project, slot: String(slot) });
  // A finger rather than a mouse: the keys, the compose line and tap-to-choose are
  // for this, and nothing here changes for a desktop.
  const COARSE = window.matchMedia('(pointer: coarse)').matches;
  if (EMBED) document.documentElement.classList.add('embed');
  document.title = `${place} · ${SHELL ? 'Shell' : 'Terminal'}`;
  $('#term-title').textContent = place ? `${place}${SHELL ? ' · shell' : ''}` : 'Terminal';
  if (SESSION) $('#term-restart').hidden = true; // only ever joined; nothing here to start
  if (SHELL) {
    $('#term-restart').textContent = 'Start a shell here again';
    $('#term-line').placeholder = 'Type a command…';
  }

  const state = {
    ws: null,
    status: 'connecting',   // connecting | attached | reconnecting | ended | error
    session: null,
    existed: null,
    dir: '',                // the slot's directory, as the server reported it
    agent: wantedAgent,     // claude | codex: what the session runs, once attached
    ended: false,           // the session's own end, not a dropped socket
    fatal: false,           // refused by the server; retrying would only repeat it
    delay: 500,
  };

  // --- the emulator ---------------------------------------------------------
  // The font is each viewer's own choice, kept in this browser (see the font menu
  // below); until one is made it is the system's monospace at the size for a mouse
  // or a finger.
  const FONT_KEY = 'triplec.termFont';
  const FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace';
  const SIZE_DEFAULT = COARSE ? 12 : 13;
  const SIZE_MIN = 8;
  const SIZE_MAX = 28;
  const fontName = (v) => (typeof v === 'string' ? v.replace(/["\\;{}<>]/g, '').trim().slice(0, 80) : '');
  const fontSize = (v) => (Number.isFinite(v) ? Math.min(SIZE_MAX, Math.max(SIZE_MIN, Math.round(v))) : null);
  function readFont() {
    try {
      const v = JSON.parse(window.localStorage.getItem(FONT_KEY) || 'null') || {};
      return { family: fontName(v.family), size: fontSize(v.size) };
    } catch {
      return { family: '', size: null };
    }
  }
  // The chosen font first, and the default stack behind it for any glyph it lacks.
  const stackOf = (f) => (f.family ? `"${f.family}", ${FONT_STACK}` : FONT_STACK);
  const sizeOf = (f) => f.size || SIZE_DEFAULT;
  let font = readFont();

  const term = new window.Terminal({
    cursorBlink: true,
    fontFamily: stackOf(font),
    fontSize: sizeOf(font),
    // tmux draws on the alternate screen, so the history is tmux's and scrolling is
    // asked of it — see onWheel. A scrollback here would only ever be empty.
    scrollback: 0,
    macOptionIsMeta: true,
    // Claude Code asks for the mouse, so a plain drag goes to it and selects
    // nothing. xterm lets a drag select anyway with Shift, except on a Mac, where
    // it is Option and only with this set. Without it a Mac could not copy at all.
    macOptionClickForcesSelection: true,
    // An OSC 8 link (a word with its URL hidden, as Claude Code writes them): a click
    // opens it with no confirm box, and hovering shows the URL it goes to.
    linkHandler: {
      activate: (event, url) => {
        if (!term.hasSelection()) openLink(url);
      },
      hover: (event, url) => {
        if (term.element) term.element.title = url;
      },
      leave: () => {
        if (term.element) term.element.title = '';
      },
    },
    theme: {
      background: '#141413',
      foreground: '#f5f4ef',
      cursor: '#d97757',
      cursorAccent: '#141413',
      selectionBackground: 'rgba(217, 119, 87, 0.35)',
    },
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($('#term'));
  try {
    fit.fit();
  } catch {
    /* not laid out yet; the observer below fits it when it is */
  }

  /*
   * The font menu: a family and a size, for this browser. Saved in localStorage, so
   * every terminal this browser has open — each mux pane is a page of its own —
   * hears of a change through the storage event and redraws in it too. On its own
   * the page opens the menu from the bar's Aa; in a mux pane, from the pane's.
   */
  const FONTS = [
    'SF Mono', 'Menlo', 'Monaco', 'Consolas', 'Cascadia Code', 'Cascadia Mono',
    'JetBrains Mono', 'Fira Code', 'Fira Mono', 'Source Code Pro', 'IBM Plex Mono',
    'Roboto Mono', 'Hack', 'Ubuntu Mono', 'DejaVu Sans Mono', 'Liberation Mono',
    'Noto Sans Mono', 'Courier New',
  ];
  const OTHER = '<other>'; // never a name: fontName strips the brackets
  // Switched away from in the mux, which keeps this page connected (leaveFrame in
  // mux.js). Its size is left alone then: tmux sizes a session for the client that
  // changed last, and that must not be one nobody is looking at.
  let kept = false;
  function refit() {
    if (kept) return;
    try {
      fit.fit();
    } catch {
      /* hidden; refitted when shown */
    }
  }
  function applyFont(next) {
    font = next;
    if (term.options) {
      term.options.fontFamily = stackOf(font);
      term.options.fontSize = sizeOf(font);
    }
    // The cells change size, so the columns and rows that fit do too. A web font
    // the browser is still fetching measures as its fallback until it arrives.
    refit();
    document.fonts?.load?.(`${sizeOf(font)}px ${stackOf(font)}`).then(refit, () => {});
    paintFontMenu();
  }
  function saveFont(next) {
    const clean = { family: fontName(next.family), size: fontSize(next.size) };
    try {
      if (!clean.family && !clean.size) window.localStorage.removeItem(FONT_KEY);
      else window.localStorage.setItem(FONT_KEY, JSON.stringify(clean));
    } catch {
      /* storage refused (a private window): it holds for this page only */
    }
    applyFont(clean);
  }
  window.addEventListener('storage', (e) => {
    if (e.key === FONT_KEY || e.key === null) applyFont(readFont());
  });

  // Which of FONTS this machine has: text measured in a font that is missing falls
  // back to the generic family, so it comes out the same width as the generic alone.
  let probe = null;
  function installed(name) {
    try {
      const ctx = (probe ||= document.createElement('canvas')).getContext('2d');
      if (!ctx) return true;
      const sample = 'mmmmmmmmmmlli10OO@#WwiI';
      return ['monospace', 'serif', 'sans-serif'].some((base) => {
        ctx.font = `72px ${base}`;
        const plain = ctx.measureText(sample).width;
        ctx.font = `72px "${name}", ${base}`;
        return ctx.measureText(sample).width !== plain;
      });
    } catch {
      return true;
    }
  }
  let haveFonts = null;
  const menu = $('#term-font');
  const family = $('#term-font-family');
  const custom = $('#term-font-custom');
  function fillFamilies() {
    haveFonts ||= FONTS.filter(installed);
    const names = [...haveFonts];
    if (font.family && !names.includes(font.family)) names.unshift(font.family);
    family.replaceChildren(
      new Option('System default', ''),
      ...names.map((n) => new Option(n, n)),
      new Option('Another font…', OTHER),
    );
  }
  function paintFontMenu() {
    if (!menu || menu.classList.contains('hidden')) return;
    // Mid-way through typing another font's name, the menu stays on that.
    if (family.value !== OTHER || custom.classList.contains('hidden')) {
      if (![...family.options].some((o) => o.value === font.family)) fillFamilies();
      family.value = font.family;
      custom.classList.add('hidden');
    }
    $('#term-font-size').textContent = `${sizeOf(font)}px`;
    $('#term-font-sample').style.fontFamily = stackOf(font);
    $('#term-font-sample').style.fontSize = `${sizeOf(font)}px`;
  }
  function openFontMenu() {
    if (!menu) return;
    fillFamilies();
    menu.classList.remove('hidden');
    paintFontMenu();
    family.focus();
  }
  function closeFontMenu() {
    if (!menu || menu.classList.contains('hidden')) return;
    menu.classList.add('hidden');
    if (!COARSE) term.focus();
  }
  const toggleFontMenu = () => (menu?.classList.contains('hidden') ? openFontMenu() : closeFontMenu());
  if (menu) {
    family.addEventListener('change', () => {
      if (family.value === OTHER) {
        custom.classList.remove('hidden');
        custom.value = '';
        custom.focus();
        return;
      }
      saveFont({ ...font, family: family.value });
    });
    custom.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const name = fontName(custom.value);
      if (!name) return;
      custom.classList.add('hidden');
      saveFont({ ...font, family: name });
    });
    for (const b of menu.querySelectorAll('[data-size]')) {
      b.addEventListener('click', () => saveFont({ ...font, size: sizeOf(font) + Number(b.dataset.size) }));
    }
    $('#term-font-reset').addEventListener('click', () => {
      custom.classList.add('hidden');
      saveFont({ family: '', size: null });
    });
    $('#term-font-done').addEventListener('click', closeFontMenu);
    menu.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeFontMenu();
      }
    });
    document.addEventListener('pointerdown', (e) => {
      if (!menu.contains(e.target) && !e.target.closest?.('#term-font-btn')) closeFontMenu();
    });
    $('#term-font-btn')?.addEventListener('click', toggleFontMenu);
  }

  // Right-to-left text: tag each drawn row that holds any, and term.css lets the
  // browser's bidi turn it the right way round. Only those rows — the rest keep
  // xterm's own layout exactly. Hebrew, Arabic and their neighbours, and the
  // presentation forms (not U+FEFF, which is a byte-order mark).
  const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;
  term.onRender?.(({ start, end }) => {
    const rows = $('#term').querySelector('.xterm-rows')?.children;
    if (!rows) return;
    for (let y = start; y <= end && y < rows.length; y++) {
      rows[y].classList.toggle('bidi', RTL.test(rows[y].textContent));
    }
  });

  // --- telling the mux --------------------------------------------------------
  function report(type, extra = {}) {
    if (!EMBED) return;
    try {
      window.parent.postMessage({ source: 'triplec-term', type, ...extra }, location.origin);
    } catch {
      /* no mux to tell */
    }
  }

  function setStatus(status, says = status) {
    state.status = status;
    state.says = says;
    showStatus();
  }
  /** In the bar, and in the pane's header in a mux: never over the terminal's own rows. */
  function showStatus() {
    const { status } = state;
    const text = state.busy || state.says;
    const el = $('#term-status');
    el.textContent = text;
    el.classList.toggle('trouble', status === 'error' || status === 'reconnecting');
    el.classList.toggle('busy', Boolean(state.busy));
    report('term-state', { status, text, busy: Boolean(state.busy), session: state.session, existed: state.existed, ...(SHELL ? {} : { agent: state.agent }) });
  }

  // --- the socket -----------------------------------------------------------
  // What is typed is drawn at once, ahead of the echo: see predict.js.
  const predictor = term.onWriteParsed && window.createPredictor
    ? window.createPredictor({ term, colors: term.options.theme }) : null;
  // The wheel moves the text at once, ahead of the program that scrolls it: see glide.js.
  const glide = term.onWriteParsed && window.createGlide
    ? window.createGlide({ term, scroll: (lines, id) => send({ type: 'scroll', lines, id }) }) : null;
  function send(msg) {
    if (state.ws?.readyState !== WebSocket.OPEN) return;
    state.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
    if (msg.type === 'input') {
      unheard = typedText(msg.data, unheard);
      if (state.pongs && !overdue) ping();
      glide?.stop();
      predictor?.sent(msg.data);
    }
  }

  /*
   * Until the session itself is on screen: the status says it is loading and, in a mux pane, the screen as the mux last saw it (`muxScreen`, from
   * /api/term/screens) in place of an empty one.
   *
   * That picture may be seconds old, so nothing typed at it is sent: a digit meant for
   * the menu on it could answer another one.
   */
  let picture = false;
  let waiting = true; // for the session's first bytes
  function loading(text) {
    if ((state.busy || '') === text) return;
    state.busy = text;
    showStatus();
  }
  function drawPicture(tries = 0) {
    let text = null;
    let asked = false; // a mux with mux.features.screens off has no muxScreen at all
    try {
      asked = EMBED && typeof window.parent.muxScreen === 'function';
      text = asked ? window.parent.muxScreen(SESSION || `${kind}-${project}${slot ? `/slot-${slot}` : ''}`) : null;
    } catch {
      /* no mux to ask */
    }
    if (!text) {
      // A mux that was itself just opened may not have the screens yet.
      if (asked && waiting && tries < 50) setTimeout(() => { if (waiting) drawPicture(tries + 1); }, 100);
      return;
    }
    picture = true;
    // Rows wider than the pane are cut rather than wrapped, and the last rows are the
    // ones that stay. Colours run on from row to row, so none is dropped before writing.
    term.write(`\x1b[?25l\x1b[?7l${text.replace(/\n$/, '').replace(/\n/g, '\r\n')}\x1b[0m\x1b[?7h`);
  }
  /** The first bytes of the session, or word that there will be none. */
  function live() {
    waiting = false;
    state.joined = true;
    loading('');
    if (outbox.length) settleOutbox();
    if (!picture) return;
    picture = false;
    term.write('\x1b[0m\x1b[2J\x1b[H\x1b[?25h');
    predictor?.reset();
  }

  function connect() {
    loading(state.joined ? 'Reconnecting…' : 'Loading…');
    state.ended = false;
    state.absent = false;
    state.fatal = false;
    $('#term-ended').classList.add('hidden');
    setStatus(state.joined ? 'reconnecting' : 'connecting', 'connecting…');
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const q = new URLSearchParams({ ...where(), kind, cols: String(term.cols), rows: String(term.rows) });
    if (!SHELL) q.set('agent', wantedAgent);
    if (joinOnly) q.set('join', '1');
    const ws = new WebSocket(`${proto}//${location.host}/ws/term?${q}`);
    ws.binaryType = 'arraybuffer';
    state.ws = ws;
    predictor?.reset();
    glide?.stop();
    const stale = () => state.ws !== ws;
    // A network that is gone refuses nothing, so an attempt has to be given up on.
    const giveUp = setTimeout(() => { if (!stale() && ws.readyState === WebSocket.CONNECTING) drop(); }, 10_000);

    ws.addEventListener('message', (e) => {
      if (stale()) return;
      clearTimeout(giveUp);
      heard();
      // Text is always one of the JSON messages; anything else is the terminal's own
      // bytes. Asked as "not a string" rather than `instanceof ArrayBuffer`, which is
      // false for a buffer made in another realm.
      if (typeof e.data !== 'string') {
        live();
        term.write(new Uint8Array(e.data));
        return;
      }
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type === 'attached') {
        state.session = msg.session;
        state.existed = Boolean(msg.existed);
        if (typeof msg.dir === 'string' && msg.dir) state.dir = msg.dir;
        if (AGENT_NAMES[msg.agent]) state.agent = msg.agent;
        state.delay = 500;
        setStatus('attached', msg.existed ? 'rejoined' : 'started');
        watch();
        // The size the server was told at the start may be stale by now.
        send({ type: 'resize', cols: term.cols, rows: term.rows });
      } else if (msg.type === 'scrolled') {
        glide?.done(msg.id);
      } else if (msg.type === 'pong') {
        state.pongs = true;
      } else if (msg.type === 'exit') {
        state.ended = true;
        state.absent = Boolean(msg.absent);
      } else if (msg.type === 'error') {
        state.fatal = true;
        live();
        term.write(`\r\n\x1b[31m${String(msg.message || 'the terminal could not start')}\x1b[0m\r\n`);
        setStatus('error', 'could not start');
      }
    });

    let over = false;
    ws.addEventListener('close', () => { if (!stale() && !over) closed(); });
    /** The connection is gone, whether the browser has said so or not. */
    async function closed() {
      over = true;
      clearTimeout(giveUp);
      clearTimeout(pinging);
      clearTimeout(overdue);
      if (state.fatal) return;
      if (state.ended) {
        // `cc` exits when Claude does, and the session goes with it — on purpose, so
        // an empty shell never passes for a live Claude. Starting again is a choice.
        live();
        // Nothing was running to join: the mux empties the pane when told.
        if (state.absent) report('term-absent');
        setStatus('ended', 'session ended');
        $('#term-ended').classList.remove('hidden');
        return;
      }
      state.busy = 'Reconnecting…';
      setStatus('reconnecting', 'reconnecting…');
      keepUnheard();
      paintOutbox();
      // A refused upgrade looks the same as a dropped network from here, so ask a
      // route that answers 401 which one it was — or this retries forever, signed out.
      try {
        const res = await fetch('/api/auth-check', { credentials: 'same-origin' });
        if (res.status === 401) {
          (window.top || window).location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
          return;
        }
      } catch {
        /* offline: retrying is the right thing to do */
      }
      setTimeout(() => {
        // Not if something newer has connected since, and not from a pocket: the
        // way back to visible reconnects on its own, below.
        if (stale() || document.visibilityState !== 'visible') return;
        connect();
      }, state.delay);
      state.delay = Math.min(state.delay * 2, 8000);
    }
    drop = () => {
      if (stale() || over) return;
      closed();
      ws.close();
    };
  }

  /*
   * No connection. A network that drops says nothing for minutes, so the box is asked
   * whether it is there, and no answer counts as a drop. What is typed meanwhile goes in
   * the message box, which is this page's own; Enter there keeps the message, and it is
   * sent once the session is back.
   *
   * Sent by itself only to Claude's own prompt: the session may have come back
   * to a menu, where the Enter after a message would answer it. Then, and in a shell, it
   * waits for a click.
   */
  const PING_MS = 5000;
  const SILENT_MS = 6000;
  let drop = () => {};
  let pinging = null;
  let overdue = null;
  let unheard = '';     // typed since the box was last heard from
  const outbox = [];
  let outboxTimer = null;
  let held = false;     // back, and not at a prompt
  const offline = () => Boolean(state.joined) && !state.ended && !state.fatal && state.status !== 'attached';

  function heard() {
    unheard = '';
    clearTimeout(overdue);
    overdue = null;
  }
  function ping() {
    // A box from before this was added never answers, and is not taken for a dead one.
    if (state.status !== 'attached') return;
    send({ type: 'ping' });
    if (state.pongs && !overdue) overdue = setTimeout(() => { overdue = null; drop(); }, SILENT_MS);
  }
  function watch() {
    clearTimeout(pinging);
    ping();
    pinging = setTimeout(watch, PING_MS);
  }
  /** Text out of what the terminal was typed: no arrows, no paste marks, Backspace applied. */
  function typedText(data, before = '') {
    const out = [...before];
    // eslint-disable-next-line no-control-regex
    for (const ch of data.replace(/\x1b(?:\[[0-9;<>?]*[ -/]*[@-~]|O.|.)/g, '').replace(/\r\n?/g, '\n')) {
      if (ch === '\x7f') out.pop();
      else if (ch >= ' ' || ch === '\n') out.push(ch);
    }
    return out.join('');
  }
  function intoBox(text) {
    if (!text) return;
    const line = $('#term-line');
    line.value += text;
    showCompose(true);
  }
  /** What was typed and never answered most likely never got there: a draft, to look over. */
  function keepUnheard() {
    const text = unheard;
    unheard = '';
    // Only from Claude's prompt: elsewhere it may have been a password.
    if (OUTBOX && text.trim() && atPrompt()) intoBox(text);
  }
  function typedOffline(data) {
    const line = $('#term-line');
    const text = typedText(data);
    // A lone Enter or Backspace: nothing to start a message with.
    if (text.trim() || (text && line.value)) intoBox(text);
  }

  function paintOutbox() {
    const el = $('#term-outbox');
    el.classList.toggle('hidden', !outbox.length);
    const off = state.status !== 'attached';
    const note = document.createElement('div');
    note.textContent = off ? 'Will be sent when the connection is back:'
      : held ? 'Back online. Not sent by itself: Claude is not at its prompt.' : 'Sending…';
    const button = (label, act) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', act);
      return b;
    };
    el.replaceChildren(note, ...outbox.map((text, i) => {
      const row = document.createElement('div');
      row.className = 'term-outbox-row';
      const what = document.createElement('span');
      what.className = 'term-outbox-text';
      what.dir = 'auto';
      what.textContent = text;
      what.title = text;
      const now = button('Send', () => {
        if (state.status !== 'attached') return;
        outbox.splice(i, 1);
        deliver(text);
        paintOutbox();
      });
      now.disabled = off;
      row.append(what, now, button('Edit', () => {
        outbox.splice(i, 1);
        const line = $('#term-line');
        line.value = line.value ? `${text}\n${line.value}` : text;
        showCompose(true);
        paintOutbox();
      }));
      return row;
    }));
  }
  /** Whether the screen is at Claude's own input, no menu: a rule, `❯` right under it, a rule below. */
  function atPrompt() {
    const buffer = term.buffer?.active;
    if (!buffer) return false;
    const rows = [];
    for (let y = 0; y < term.rows; y++) rows.push(buffer.getLine(buffer.baseY + y)?.translateToString(true) || '');
    const rule = (row) => /^\s*[─━]{8,}/.test(row || '');
    for (let y = rows.length - 2; y > 0; y--) {
      if (!/^\s*❯/.test(rows[y])) continue;
      if (/^\s*❯\s*\d{1,2}[.)]\s/.test(rows[y]) || !rule(rows[y - 1])) return false;
      return rows.slice(y + 1).some(rule);
    }
    return false;
  }
  /** Send what waited, one at a time, once the screen has been quiet for a moment. */
  function settleOutbox(tries = 0) {
    clearTimeout(outboxTimer);
    held = false;
    paintOutbox();
    outboxTimer = setTimeout(() => {
      if (state.status !== 'attached' || !outbox.length) return;
      if (!state.existed || !atPrompt()) {
        // Redrawing takes a moment after joining; a menu stays.
        if (state.existed && tries < 6) settleOutbox(tries + 1);
        else {
          held = true;
          paintOutbox();
        }
        return;
      }
      deliver(outbox.shift());
      if (outbox.length) settleOutbox();
      else paintOutbox();
    }, 700);
  }
  function deliver(text) {
    const lines = text.includes('\n');
    if (lines) term.paste(text);
    else if (text) send({ type: 'input', data: text });
    setTimeout(() => send({ type: 'input', data: '\r' }), lines ? 200 : text ? 80 : 0);
  }
  // Said by the browser the moment it knows; the box is only sometimes past that network.
  window.addEventListener('offline', () => { if (state.status === 'attached') ping(); });
  window.addEventListener('online', () => { if (offline() && document.visibilityState === 'visible') connect(); });

  // --- keyboard, size, scrolling ---------------------------------------------
  // Ctrl or Alt held on the phone's key bar changes the next thing typed; see below.
  let modifyTyped = (data) => data;
  term.onData((data) => {
    // With mux.features.outbox off, what is typed offline is dropped, as send() does.
    if (offline() && OUTBOX) typedOffline(data);
    else if (!picture) send({ type: 'input', data: modifyTyped(data) });
  });
  // Mouse reports and the like: bytes, not text, so they go as a binary frame.
  term.onBinary((data) => {
    if (state.ws?.readyState !== WebSocket.OPEN) return;
    state.ws.send(Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff));
  });
  term.onBell(() => report('term-bell'));

  let resizeTimer = null;
  term.onResize(({ cols, rows }) => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => send({ type: 'resize', cols, rows }), 80);
  });
  new ResizeObserver(() => refit()).observe($('#term'));

  // A click or a selection is on the terminal's own rows.
  $('#term').addEventListener('pointerdown', () => glide?.stop(), true);

  // The wheel scrolls tmux's history, in its copy mode, or the program's own view.
  let wheel = 0;
  $('#term').addEventListener('wheel', (e) => {
    if (state.status !== 'attached') return;
    e.preventDefault();
    e.stopPropagation();
    const pixels = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    if (glide?.wheel(pixels)) return;
    wheel += pixels;
    const lines = Math.trunc(wheel / 40);
    if (!lines) return;
    wheel -= lines * 40;
    send({ type: 'scroll', lines });
  }, { capture: true, passive: false });

  /*
   * Links, and copying them.
   *
   * tmux draws the screen a row at a time, so a URL longer than the pane is broken
   * into rows the emulator has no way to know belong together — and Claude Code
   * indents the rest of it under its margin. So a run of rows is read back as one
   * line wherever a row ends in an unbroken token near the right edge and the next
   * carries on with one, and the URLs are found in that. The same joining is what a
   * copy uses, so a link copies as a link and not as three lines with a margin in.
   */
  const URL_RE = /https?:\/\/[^\s<>"'`│┃]+/g;
  const TOKEN = /^[\w\-.~:/?#[\]@!$&'()*+,;=%]+$/;
  const rowText = (y) => term.buffer.active.getLine(y)?.translateToString(true) || '';
  // Row y's last token runs on into row y+1, which then starts at the column returned.
  function carriesOn(y) {
    const line = rowText(y);
    if (line.length < term.cols - 4 || y + 1 >= term.buffer.active.length) return -1;
    const next = rowText(y + 1);
    const from = next.search(/\S/);
    if (from < 0) return -1;
    const tail = /\S+$/.exec(line)?.[0] || '';
    const head = /^\S+/.exec(next.slice(from))?.[0] || '';
    return TOKEN.test(tail) && TOKEN.test(head) ? from : -1;
  }
  // The joined rows around y: the text, and where each of its characters sits.
  function block(y) {
    let top = y;
    while (top > 0 && y - top < 8 && carriesOn(top - 1) >= 0) top--;
    let text = '';
    const at = [];
    for (let r = top, from = 0; ; ) {
      const line = rowText(r);
      for (let x = from; x < line.length; x++) {
        text += line[x];
        at.push({ x, y: r });
      }
      const next = r - top < 16 ? carriesOn(r) : -1;
      if (next < 0) break;
      r++;
      from = next;
    }
    return { text, at };
  }
  function linksIn(y) {
    const { text, at } = block(y);
    const links = [];
    for (const m of text.matchAll(URL_RE)) {
      let url = m[0].replace(/[.,;:!?'"]+$/, '');
      if (url.endsWith(')') && !url.includes('(')) url = url.slice(0, -1);
      const first = at[m.index];
      const last = at[m.index + url.length - 1];
      links.push({ url, first, last });
    }
    return links;
  }
  function openLink(url) {
    if (/^https?:\/\//.test(url)) window.open(url, '_blank', 'noopener');
  }
  // OSC 8 links — a word on screen, its URL out of sight — that row y carries. xterm.js
  // keeps the URL on the cell but has no public way to read it back, so this reaches
  // into its link service; if a new xterm moves that, there are simply none to list.
  function hiddenLinksIn(y) {
    const urls = [];
    try {
      const line = term.buffer.active.getLine(y);
      const links = term._core?._oscLinkService;
      if (!line?.getCell || !links) return urls;
      for (let x = 0; x < line.length; x++) {
        const id = line.getCell(x)?.extended?.urlId;
        const url = id ? links.getLinkData(id)?.uri : null;
        if (url && /^https?:\/\//.test(url) && !urls.includes(url)) urls.push(url);
      }
    } catch {
      /* xterm's insides changed; the visible URLs still work */
    }
    return urls;
  }
  term.registerLinkProvider({
    provideLinks(line, callback) {
      const y = line - 1;
      const found = linksIn(y).filter((l) => l.first.y <= y && l.last.y >= y);
      callback(found.length ? found.map((l) => ({
        range: { start: { x: l.first.x + 1, y: l.first.y + 1 }, end: { x: l.last.x + 1, y: l.last.y + 1 } },
        text: l.url,
        activate: () => {
          // A drag that ended on a link was a selection, not a click.
          if (!term.hasSelection()) openLink(l.url);
        },
      })) : undefined);
    },
  });
  function linkAt(clientX, clientY) {
    const cell = cellAt(clientX, clientY);
    if (!cell) return null;
    const y = term.buffer.active.viewportY + cell.row;
    return linksIn(y).find((l) => y >= l.first.y && y <= l.last.y
      && (y > l.first.y || cell.col >= l.first.x) && (y < l.last.y || cell.col <= l.last.x))?.url || null;
  }
  function cellAt(clientX, clientY) {
    const screen = term.element?.querySelector('.xterm-screen');
    if (!screen || !term.rows) return null;
    const rect = screen.getBoundingClientRect();
    if (!rect.height || clientY < rect.top || clientY >= rect.bottom) return null;
    return {
      row: Math.floor((clientY - rect.top) / (rect.height / term.rows)),
      col: Math.floor((clientX - rect.left) / (rect.width / term.cols)),
    };
  }

  // Rows y0..y1 as text, cut at x0 on the first and before x1 on the last, with a
  // URL broken across rows put back together.
  function textOf(y0, x0, y1, x1) {
    let out = '';
    let from = x0;
    for (let y = y0; y <= y1; y++) {
      out += rowText(y).slice(from, y === y1 ? x1 : undefined);
      if (y === y1) break;
      // Inside a URL, the next row carries on from the URL's own column, not its margin.
      const next = carriesOn(y);
      const inUrl = next >= 0 && linksIn(y).some((l) => l.first.y <= y && l.last.y > y);
      from = inUrl ? next : 0;
      if (!inUrl) out += '\n';
    }
    return out;
  }
  function selectionText() {
    // 0-based rows and columns, the end column exclusive — whatever the typings say,
    // this is the selection service's own position, unconverted (xterm 6.0).
    const pos = term.getSelectionPosition();
    if (!pos) return '';
    return textOf(pos.start.y, pos.start.x, pos.end.y, pos.end.x).replace(/\n+$/, '');
  }
  const screenText = () => {
    const top = term.buffer.active.viewportY;
    return textOf(top, 0, top + term.rows - 1, undefined).replace(/\n+$/, '');
  };

  async function writeClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // A frame without clipboard-write, or a page that is not focused: the old way.
      const area = document.createElement('textarea');
      area.value = text;
      area.style.cssText = 'position:fixed;opacity:0;left:0;top:0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    }
  }
  /*
   * A copy made inside the terminal: OSC 52, "set the clipboard".
   *
   * Claude Code runs full screen and has the mouse, so a plain drag is Claude
   * Code's own selection, and it copies through tmux. tmux sends it on to this
   * terminal as OSC 52, which xterm.js ignores unless asked, so every drag-copy
   * landed in tmux's buffer list and never in the clipboard you paste from. Set
   * only: a program asking to read the clipboard ("?") is refused, as a terminal
   * should, since anything running in it could otherwise read what you copied
   * elsewhere.
   */
  term.parser.registerOscHandler(52, (data) => {
    const payload = data.slice(data.indexOf(';') + 1);
    if (!payload || payload === '?') return true;
    let text;
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      text = new TextDecoder().decode(bytes);
    } catch {
      return true;
    }
    if (text) writeClipboard(text).then((ok) => toast(ok ? 'Copied' : 'Could not copy'));
    return true;
  });

  async function copySelection() {
    const text = selectionText();
    if (!text) return;
    term.clearSelection();
    toast(await writeClipboard(text) ? 'Copied' : 'Could not copy');
  }

  // Ctrl-C copies when something is selected and is ^C when nothing is — Claude's
  // interrupt stays where it was. Ctrl-Shift-C always copies. Ctrl-V and Ctrl-Shift-V
  // are the browser's paste, so an image can come with them: Claude Code's own Ctrl-V
  // reads the clipboard of this box, which is never the one you copied to.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true;
    const key = e.key.toLowerCase();
    if (key === 'c' && (e.shiftKey || term.hasSelection())) {
      e.preventDefault();
      copySelection();
      return false;
    }
    if (key === 'v') return false;
    return true;
  });
  // A copy the browser started — Cmd-C, or the context menu — gets the same text.
  $('#term').addEventListener('copy', (e) => {
    const text = selectionText();
    if (!text) return;
    e.preventDefault();
    e.stopPropagation();
    e.clipboardData.setData('text/plain', text);
  }, true);

  /*
   * Files — an image, a PDF, anything. Pasted, dropped, or picked with 📎 (on a phone
   * from the key row, in the mux from the pane's header), a file is uploaded and its
   * path pasted in its place: Claude Code attaches an image's, and reads any other —
   * see savePaste in terminal.js.
   */
  const filesIn = (list) => [...(list || [])].filter((f) => f && f.size > 0);
  async function pasteFiles(files) {
    for (const file of files) {
      const image = /^image\//.test(file.type);
      toast(image ? 'Uploading image…' : `Uploading ${file.name || 'file'}…`, 0);
      try {
        const q = new URLSearchParams(where());
        if (file.name) q.set('name', file.name);
        const res = await fetch(`/api/term/paste?${q}`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.path) throw new Error(body.error || `upload failed (${res.status})`);
        term.paste(`${body.path} `);
        toast(image ? 'Image attached' : 'File attached');
      } catch (err) {
        toast(err.message || 'upload failed');
      }
    }
    // Not away from the message box, if the file was pasted into that.
    if (!COARSE && document.activeElement !== $('#term-line')) term.focus();
  }
  const pickFile = () => $('#term-file').click();
  $('#term').addEventListener('paste', (e) => {
    const files = filesIn(e.clipboardData?.files);
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    pasteFiles(files);
  }, true);
  $('#term').addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault();
  });
  $('#term').addEventListener('drop', (e) => {
    const files = filesIn(e.dataTransfer?.files);
    if (!files.length) return;
    e.preventDefault();
    pasteFiles(files);
  });
  $('#term-file').addEventListener('change', (e) => {
    const files = filesIn(e.target.files);
    e.target.value = '';
    if (files.length) pasteFiles(files);
  });

  let toastTimer = null;
  function toast(text, ms = 1600) {
    const el = $('#term-toast');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  // A phone cannot drag a selection in a terminal, so Copy shows the screen as plain
  // text, where the phone's own selection works, with its links above it.
  function openCopySheet() {
    const sheet = $('#term-copy');
    $('#term-copy-text').value = screenText();
    const top = term.buffer.active.viewportY;
    const urls = [];
    for (let y = top; y < top + term.rows; y++) {
      for (const l of linksIn(y)) if (l.first.y === y && !urls.includes(l.url)) urls.push(l.url);
      for (const url of hiddenLinksIn(y)) if (!urls.includes(url)) urls.push(url);
    }
    $('#term-copy-links').replaceChildren(...urls.map((url) => {
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = url;
      return a;
    }));
    sheet.classList.remove('hidden');
    // The newest lines are at the bottom, and they are nearly always the ones wanted.
    const area = $('#term-copy-text');
    area.scrollTop = area.scrollHeight;
    toast('Press and hold the text to select it', 2500);
  }
  $('#term-copy-all').addEventListener('click', async () => {
    toast(await writeClipboard($('#term-copy-text').value) ? 'Copied' : 'Could not copy');
  });
  $('#term-copy-close').addEventListener('click', () => $('#term-copy').classList.add('hidden'));

  // And so does a finger, on a phone. A tap that does not move is a tap: on one
  // of the numbered choices Claude Code draws, it chooses it — see chooseAt.
  //
  // And a finger held still is a long-press, which on a phone means "select this".
  // A terminal canvas has nothing a phone can select, and the Copy key at the end of
  // the row was out of sight, so on Android there was no way to copy at all; the
  // long-press opens the screen as plain text, where the phone's own selection
  // handles work. See openCopySheet.
  const LONG_PRESS_MS = 500;
  let touchY = null;
  let touchStart = null;
  let pressTimer = null;
  const cancelPress = () => {
    clearTimeout(pressTimer);
    pressTimer = null;
  };
  $('#term').addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    touchY = t?.clientY ?? null;
    touchStart = t && e.touches.length === 1 ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
    cancelPress();
    if (touchStart) {
      pressTimer = setTimeout(() => {
        pressTimer = null;
        touchStart = null; // so lifting the finger is not also a tap
        navigator.vibrate?.(15);
        openCopySheet();
      }, LONG_PRESS_MS);
    }
  }, { passive: true });
  $('#term').addEventListener('touchmove', (e) => {
    const y = e.touches[0]?.clientY;
    if (touchStart && Math.hypot(e.touches[0].clientX - touchStart.x, y - touchStart.y) > 10) {
      touchStart = null;
      cancelPress();
    }
    if (touchY === null || state.status !== 'attached') return;
    const lines = Math.trunc((touchY - y) / 18);
    if (!lines) return;
    touchY = y;
    send({ type: 'scroll', lines });
  }, { passive: true });
  $('#term').addEventListener('touchcancel', cancelPress);
  // The browser's own long-press menu would land on top of the sheet.
  $('#term').addEventListener('contextmenu', (e) => {
    if (COARSE) e.preventDefault();
  });
  $('#term').addEventListener('touchend', (e) => {
    cancelPress();
    const start = touchStart;
    touchStart = null;
    if (!start || Date.now() - start.at > 600 || state.status !== 'attached') return;
    const url = linkAt(start.x, start.y);
    if (url) {
      e.preventDefault();
      openLink(url);
      return;
    }
    const choice = choiceAt(start.y);
    if (!choice) return;
    // Not a tap on the terminal as well: that would open the keyboard over the menu.
    e.preventDefault();
    send({ type: 'input', data: choice });
    flash(start.y);
  }, { passive: false });

  /*
   * The choice under a finger, if it is on one.
   *
   * Claude Code's menus — the permission prompt, /model, the plan approval — are
   * numbered lines with a ❯ on the selected one, and a number key picks that line.
   * They look like buttons and are not, because a terminal has no buttons. So a tap
   * on a numbered line is read as its number, but only when a ❯ marks a numbered
   * line of the same menu: a numbered list in Claude's prose is not a menu, and a
   * tap there typing a digit into the prompt would be a surprise.
   */
  const OPTION = /^[\s│┃|]*(?:[❯›>▶]\s*)?(\d{1,2})[.)]\s+\S/;
  const SELECTED = /^[\s│┃|]*[❯›▶]\s*\d{1,2}[.)]\s+\S/;
  function choiceAt(clientY) {
    const buffer = term.buffer?.active;
    const screen = term.element?.querySelector('.xterm-screen');
    if (!buffer || !screen || !term.rows) return null;
    const rect = screen.getBoundingClientRect();
    if (!rect.height || clientY < rect.top || clientY >= rect.bottom) return null;
    const row = Math.floor((clientY - rect.top) / (rect.height / term.rows));
    const text = (r) => buffer.getLine(buffer.viewportY + r)?.translateToString(true) || '';
    const match = OPTION.exec(text(row));
    if (!match) return null;
    // The same menu: the selected line's number is in the same column, and no blank
    // line comes between them.
    const column = (line) => line.search(/\d/);
    const at = column(text(row));
    for (const step of [-1, 1]) {
      for (let r = row; r >= 0 && r < term.rows && Math.abs(r - row) <= 12; r += step) {
        const line = text(r);
        if (!line.trim()) break;
        if (SELECTED.test(line) && column(line) === at) return match[1];
      }
    }
    return null;
  }

  // A tapped choice is acknowledged where the finger was, before the redraw lands.
  function flash(clientY) {
    const screen = term.element?.querySelector('.xterm-screen');
    if (!screen) return;
    const rect = screen.getBoundingClientRect();
    const h = rect.height / term.rows;
    const mark = document.createElement('div');
    mark.className = 'term-tap';
    mark.style.top = `${rect.top + Math.floor((clientY - rect.top) / h) * h}px`;
    mark.style.height = `${h}px`;
    document.body.appendChild(mark);
    setTimeout(() => mark.remove(), 350);
  }

  // Each key's bytes. An array is a chord, sent a beat apart, so the CLI reads two
  // keypresses rather than a burst. ^B^B is two because tmux's prefix is Ctrl-B:
  // the first is tmux's, and only the second reaches Claude.
  const KEYS = {
    esc: '\x1b', tab: '\t', stab: '\x1b[Z', up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', right: '\x1b[C', ctrlc: '\x03',
    enter: '\r', bksp: '\x7f', d1: '1', d2: '2', d3: '3', d4: '4',
    sendnow: ['\x18', '\x13'], ctrlx: '\x18', ctrls: '\x13', newline: '\x1b\r', escesc: ['\x1b', '\x1b'],
    ctrlo: '\x0f', ctrlr: '\x12', ctrlbb: '\x02\x02', ctrlt: '\x14', ctrlg: '\x07', ctrld: '\x04',
    ctrlu: '\x15', ctrlw: '\x17', ctrlk: '\x0b', ctrla: '\x01', ctrle: '\x05', ctrll: '\x0c',
    home: '\x1b[H', end: '\x1b[F', pgup: '\x1b[5~', pgdn: '\x1b[6~', del: '\x1b[3~',
  };

  // Ctrl and Alt hold for one key: the next one from this bar, the phone's keyboard
  // or the compose line. Tapped again before then, they let go.
  const mods = { ctrl: false, alt: false };
  const modButton = (name) => $(`.term-keys [data-mod="${name}"]`);
  function setMod(name, on) {
    mods[name] = on;
    const button = modButton(name);
    button?.classList.toggle('on', on);
    button?.setAttribute('aria-pressed', String(on));
  }
  // The bytes a key makes with the held modifiers, which are then let go.
  function modified(data) {
    if (!mods.ctrl && !mods.alt) return data;
    const { ctrl, alt } = mods;
    setMod('ctrl', false);
    setMod('alt', false);
    if (typeof data !== 'string') return data;
    // An arrow, Home or End takes them as a parameter: Ctrl-← is a word left.
    const csi = /^\x1b\[([A-DHF])$/.exec(data);
    if (csi) return `\x1b[1;${1 + (alt ? 2 : 0) + (ctrl ? 4 : 0)}${csi[1]}`;
    let out = data;
    if (ctrl && data.length === 1) {
      const c = data.toUpperCase().charCodeAt(0);
      if (data === ' ') out = '\x00';
      else if (c >= 0x40 && c <= 0x5f) out = String.fromCharCode(c & 0x1f);
      else if (data === '?') out = '\x7f';
    }
    return alt ? `\x1b${out}` : out;
  }
  function sendKey(data) {
    const keys = Array.isArray(data) ? data : [data];
    send({ type: 'input', data: keys[0] });
    keys.slice(1).forEach((k, i) => setTimeout(() => send({ type: 'input', data: k }), (i + 1) * 40));
  }

  // Whether the phone's keyboard is up: the page is a keyboard's height shorter than
  // it has been at this width. Both pages say resizes-content, and the mux fits its
  // body to the visible part, so this holds in a pane's frame as well.
  const tallest = new Map();
  const viewHeight = () => window.visualViewport?.height ?? window.innerHeight;
  const noteHeight = () => {
    const width = Math.round(window.innerWidth);
    tallest.set(width, Math.max(tallest.get(width) || 0, viewHeight()));
  };
  const keyboardUp = () => {
    noteHeight();
    return viewHeight() < tallest.get(Math.round(window.innerWidth)) - 150;
  };
  window.addEventListener('resize', noteHeight);
  window.visualViewport?.addEventListener('resize', noteHeight);
  noteHeight();

  for (const button of document.querySelectorAll('.term-keys [data-key], .term-keys [data-text], .term-keys [data-mod]')) {
    // pointerdown + preventDefault, so tapping a key leaves the focus where it was:
    // the phone's keyboard stays open if it was, and is not opened if it was not.
    //
    // Except that a keyboard put away with Back or its own ⌄ leaves the terminal or
    // the compose line focused, and Android brings the keyboard back on any tap while
    // a text field has the focus, a key here included, re-laying the whole screen
    // out under a run of key presses. So with the keyboard down, the field lets go
    // first: the keyboard opens from a tap on the terminal or the line, never a key.
    button.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const field = document.activeElement;
      if (COARSE && field?.matches?.('input, textarea') && !keyboardUp()) field.blur();
      const { mod } = button.dataset;
      if (mod) return setMod(mod, !mods[mod]);
      const data = button.dataset.key ? KEYS[button.dataset.key] : button.dataset.text;
      sendKey(Array.isArray(data) ? data : modified(data));
    });
  }
  // A letter typed while Ctrl or Alt is held is that chord, and what follows it is
  // plain again. Only the first character: a phone's keyboard can hand over a word.
  modifyTyped = (data) => (mods.ctrl || mods.alt) && data ? modified(data[0]) + data.slice(1) : data;
  // The compose line is a text field, so a letter typed there while one is held is
  // taken back out of it and sent as the chord instead.
  $('#term-line').addEventListener('input', (e) => {
    if (!mods.ctrl && !mods.alt) return;
    const line = e.target;
    const typed = e.data || '';
    if (!typed || !/^insert/.test(e.inputType || 'insertText')) return;
    const at = line.selectionStart ?? line.value.length;
    line.value = line.value.slice(0, at - typed.length) + line.value.slice(at);
    send({ type: 'input', data: modified(typed[0]) });
  });
  // Not keys: these open something, so they act on the click.
  $('#term-keys [data-act="copy"]').addEventListener('click', openCopySheet);
  $('#term-keys [data-act="attach"]').addEventListener('click', pickFile);

  // The compose line: typed as text, with the phone's autocorrect and dictation,
  // then Enter. Sent apart, because the CLI takes a burst ending in a return as a
  // paste and puts a newline in its prompt instead of submitting it. Empty, it is
  // just Enter. Several lines (a desktop's box) go as a paste, or each line break
  // would be an Enter of its own.
  $('#term-compose').addEventListener('submit', (e) => {
    e.preventDefault();
    const line = $('#term-line');
    const text = line.value;
    // send() drops what it cannot deliver, so a message waits for the connection.
    if (offline() || state.ws?.readyState !== WebSocket.OPEN) {
      if (!OUTBOX) {
        toast('Not connected — your text is still here.');
        return;
      }
      if (!text.trim()) return;
      outbox.push(text);
      line.value = '';
      growLine();
      paintOutbox();
      return;
    }
    line.value = '';
    growLine();
    deliver(text);
  });

  /*
   * The same line on a desktop, behind Alt+I or Cmd+Shift+A: a message is typed here, in the browser,
   * with no round trip per key, and reaches the terminal whole on Enter. Alt+I or Esc
   * puts it away and gives the terminal the keyboard back; a draft stays in it.
   *
   * There it is a textarea, so Shift+Enter is a new line. A phone keeps the input,
   * whose Send key submits the form without a keydown to go by.
   */
  if (!COARSE) {
    const box = document.createElement('textarea');
    box.id = 'term-line';
    box.rows = 1;
    box.dir = 'auto';
    box.placeholder = `${SHELL ? 'Type a command' : 'Message'} — Enter sends, Shift+Enter for a new line, Esc closes`;
    box.setAttribute('aria-label', 'Type to the terminal');
    $('#term-line').replaceWith(box);
    box.addEventListener('input', growLine);
    box.addEventListener('keydown', (e) => {
      if (e.isComposing) return; // an input method's own Enter and Esc
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        $('#term-compose').requestSubmit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        showCompose(false);
      }
    });
    // An image or a file pasted here is attached in the terminal's prompt, ahead of
    // the message, as 📎 does.
    box.addEventListener('paste', (e) => {
      const files = filesIn(e.clipboardData?.files);
      if (!files.length) return;
      e.preventDefault();
      pasteFiles(files);
    });
  }
  function growLine() {
    const line = $('#term-line');
    if (COARSE) return;
    line.style.height = 'auto';
    line.style.height = `${line.scrollHeight + 2}px`; // and its border
  }
  const composing = () => document.documentElement.classList.contains('composing');
  function showCompose(on) {
    if (!COARSE) document.documentElement.classList.toggle('composing', on);
    if (on) {
      growLine();
      $('#term-line').focus();
    } else {
      $('#term-line').blur();
      term.focus();
    }
  }
  // Open but not focused, it takes the keyboard rather than closing.
  const toggleCompose = () => showCompose(document.activeElement !== $('#term-line'));
  // By the key and not its character: Option+I is a dead key on a Mac. Caught on the
  // way down, before the terminal would send it on as Meta-i. Cmd+Shift+A is the same;
  // Chrome's tab search has it too, and lets a page take it first.
  const composeKey = (e) => !e.ctrlKey && (
    (e.code === 'KeyI' && e.altKey && !e.metaKey && !e.shiftKey)
    || (e.code === 'KeyA' && e.metaKey && e.shiftKey && !e.altKey));
  document.addEventListener('keydown', (e) => {
    if (!composeKey(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) toggleCompose();
  }, true);

  // iOS keeps the layout viewport when its keyboard opens, so the keys and the
  // compose line would sit under it. The visible part is what the page fits to.
  if (COARSE && !EMBED && window.visualViewport) {
    const fitView = () => {
      document.documentElement.style.setProperty('--term-vh', `${window.visualViewport.height}px`);
      window.scrollTo(0, 0);
    };
    window.visualViewport.addEventListener('resize', fitView);
    fitView();
  }

  $('#term-restart').addEventListener('click', () => {
    joinOnly = false;
    term.reset();
    connect();
    if (!COARSE) term.focus();
  });

  // --- inside the mux --------------------------------------------------------
  if (EMBED) {
    const focused = () => report('pane-focus');
    document.addEventListener('pointerdown', focused, true);
    document.addEventListener('focusin', focused, true);
    window.addEventListener('message', (e) => {
      if (e.origin !== location.origin || e.source !== window.parent) return;
      if (e.data?.type === 'kept') {
        kept = e.data.kept === true;
        if (kept) term.blur?.();
        else {
          refit();
          rejoin();
          // Another device may have resized the session meanwhile: see `shown` in terminal.js.
          send({ type: 'shown', cols: term.cols, rows: term.rows });
        }
      }
      if (e.data?.type === 'focus') (composing() ? $('#term-line') : term).focus();
      // Alt+I while the mux's own page has the keyboard.
      if (e.data?.type === 'compose') showCompose(true);
      // The pane's Aa: this page's font menu.
      if (e.data?.type === 'font') toggleFontMenu();
      // The pane's 📎: the mux picks the files — a picker opened from a message has no
      // click behind it, so a browser would refuse it here — and hands them over.
      if (e.data?.type === 'attach' && Array.isArray(e.data.files)) pasteFiles(filesIn(e.data.files));
    });
  }

  // --- the bar, on its own ----------------------------------------------------
  /*
   * What a mux pane's header offers, for the page a phone (or a bookmark) opens on
   * its own: this slot's shell or its Claude, Read aloud, 📎 and ❯…. In a
   * mux pane the bar is hidden and the pane's header has the same buttons.
   */
  if (!EMBED) {
    const act = (name) => document.querySelector(`.term-acts [data-act="${name}"]`);
    const kindBtn = act('kind');
    // A shell's way back is the slot's agent: Claude, or Codex beside it. Either rejoins a session already
    // running there as whatever it runs, because a slot holds one.
    kindBtn.textContent = SHELL ? AGENT_NAMES[wantedAgent] : '';
    kindBtn.title = `Show this slot's ${AGENT_NAMES[wantedAgent]} terminal instead — the shell keeps running`;
    kindBtn.hidden = !SHELL;
    // A shell has no Claude to listen to or replace; its way back is the kind button.
    act('shell').hidden = SHELL;
    act('listen').hidden = SHELL;
    act('run').hidden = SHELL;
    // No slot beside it to switch to, or to run another line in.
    if (SESSION) for (const name of ['kind', 'shell', 'run']) act(name).hidden = true;

    const termHref = (shell, agent = state.agent) => {
      const q = new URLSearchParams({ project, slot: String(slot) });
      if (shell) q.set('kind', 'shell');
      // Carried both ways, so a shell opened from a Codex terminal comes back to Codex.
      if (agent === 'codex') q.set('agent', 'codex');
      return `/chat/term?${q}`;
    };
    // Links, not buttons: the other kind is another page, and a phone's long press
    // on a link is how it opens one in a new tab.
    act('shell').href = termHref(true);
    if (SHELL && !SESSION) {
      kindBtn.href = termHref(false);
      const other = wantedAgent === 'codex' ? 'claude' : 'codex';
      const codexBtn = act('codex');
      codexBtn.textContent = AGENT_NAMES[other];
      codexBtn.title = `Start ${AGENT_NAMES[other]} in this slot's terminal instead — the shell keeps running; a running agent is rejoined as it is`;
      codexBtn.href = termHref(false, other);
      codexBtn.hidden = false;
    }
    act('attach').addEventListener('click', pickFile);

    // ❯…: the mux's own prompt, and the line it remembered last.
    act('run').addEventListener('click', async () => {
      const RUN_KEY = 'triplec-mux-run';
      let last = 'claude';
      try {
        last = localStorage.getItem(RUN_KEY) || last;
      } catch {
        /* storage blocked: start from the default */
      }
      const line = window.prompt(
        `Run in ${place}'s terminal, in place of what runs there now — it is stopped. `
          + 'NAME=value words first set its environment; quotes work, pipes and $ do not.',
        last,
      );
      if (line === null || !line.trim()) return;
      try {
        localStorage.setItem(RUN_KEY, line.trim());
      } catch {
        /* not remembered; it still runs */
      }
      try {
        const res = await fetch('/api/term/run', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project, slot, command: line.trim() }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `server returned ${res.status}`);
      } catch (err) {
        toast(`Couldn't run that: ${err.message}`, 3000);
        return;
      }
      // Attached, the new program just appears; ended, there is nothing to see it in.
      if (state.ended || state.status !== 'attached') {
        $('#term-ended').classList.add('hidden');
        term.reset();
        connect();
      }
    });

    // 🔊: the mux's voice stack, the overlay, in the same mode — loaded on the first
    // press, so a page that never asks never pays for it.
    let overlay = null;
    const loadOverlay = () => overlay || (overlay = new Promise((resolve, reject) => {
      window.cmoHost = { name: 'mux' };
      const script = document.createElement('script');
      script.src = '/chat/mobile-overlay.js';
      script.onload = resolve;
      script.onerror = () => { overlay = null; reject(new Error('Read aloud did not load')); };
      document.body.appendChild(script);
    }));
    act('listen').addEventListener('click', async () => {
      if (!state.dir) {
        toast('Still connecting — try again in a moment.');
        return;
      }
      try {
        // Already loaded, this is still inside the tap — which iOS needs for audio.
        if (typeof window.cmoHost?.open !== 'function') await loadOverlay();
        if (typeof window.cmoHost?.open !== 'function') throw new Error('Read aloud did not load');
        window.cmoHost.open({ cwd: state.dir, sessionId: null, agent: state.agent });
      } catch (err) {
        toast(err.message, 3000);
      }
    });
    // Loaded ahead on a phone, where the first press is the one audio is unlocked in.
    if (COARSE && !SHELL) setTimeout(() => loadOverlay().catch(() => {}), 1500);
  }

  // A phone that slept has a dead socket it still believes in. Rejoin on the way back.
  function rejoin() {
    const ws = state.ws;
    const dead = !ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING;
    if (dead && !state.ended && !state.fatal) connect();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') rejoin();
  });

  if (!project && !SESSION) {
    state.fatal = true;
    term.write('\x1b[31mNo project was named in the address.\x1b[0m\r\n');
    setStatus('error', 'no project');
  } else {
    drawPicture();
    connect();
    // Not on a phone: the keyboard would open over the screen before it is drawn.
    if (!COARSE) term.focus();
  }

  // For term-test.js and mux-test.js, which drive this in jsdom.
  window.__termForTest = { state, term, connect, send, choiceAt, linksIn, selectionText, screenText, pasteFiles, predictor, glide, font: () => font };
})();
