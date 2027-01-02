/*
 * The mux: TripleC's desktop surface.
 *
 * A laptop with a big screen wants what cmux gives a Mac — every agent down the
 * side with a light that says which one needs you, and several of them on screen at
 * once. This page is that, for this box, in a browser.
 *
 * A pane is one of three things, each a frame on something that already exists
 * rather than a second implementation of it:
 *
 *   - a terminal: the real Claude Code CLI (`/chat/term?embed=1`), in the tmux
 *     session `cc` keeps for that slot — claude-tmux.service's, not this tab's.
 *     `cc <project>/slot-N` from any other terminal is the same session.
 *   - a shell: the same terminal page with `kind=shell` — a bare `bash -l` in the
 *     slot, in a tmux session of its own beside Claude's (`shell-<project>/slot-N`).
 *     For running things yourself while Claude works; exiting it resets nothing.
 *   - the browser: the box's own Chrome (`/chat/browser?embed=1`), one per box, not
 *     per slot — the Browser link opens it. A Claude driving it over DevTools and you
 *     watching it here are looking at the same tabs. See browser.js.
 *
 * Either way the work belongs to the box. Shut the laptop mid-turn and the turn
 * finishes. There used to be a fourth kind, a chat pane framing the chat app; the
 * chat was removed on 2026-12-17, and a chat pane in a saved layout opens as that
 * slot's terminal.
 *
 * A project's own checkout takes a terminal, for reading and questions; building
 * belongs in a slot.
 *
 * Each runs in a worktree slot — `<project>/.claude/worktrees/slot-N`, see slots.js
 * — so eight agents on one project are eight checkouts rather than eight writers in
 * one. A slot is refreshed (fast-forwarded, never reset) when something new starts
 * in it, and only when nothing in it would be lost.
 *
 * Nothing here stops anything. Closing a pane, changing the layout to fewer panes,
 * or closing the tab all leave the work running; stopping one is /chat/admin's job,
 * where it asks first.
 */
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);

  /*
   * The editor overlay's voice half, over this page too: what Claude last said in a
   * pane's slot, read aloud, talked over, and followed while its sheet is open. The
   * overlay (pwa/mobile-overlay.js, loaded after this) sees this, leaves out
   * everything that only means something in the editor, and puts `open` on it. Set
   * before anything else so it is there when that script runs.
   */
  window.cmoHost = { name: 'mux' };

  const STORE_KEY = 'triplec-mux';
  // How much of the Mux this deployment offers — its `mux` setting, which server.js
  // writes into <meta name="limits"> as "slots=10 panes=8 workspaces=5". A page
  // served without it (an old server, a test) gets those defaults, and one that says
  // nothing of slotTerminals, show.* or features.* gets what every server did before
  // they existed, and every feature, which is each one's default.
  const LIMITS = (() => {
    const out = {
      slots: 10, panes: 8, workspaces: 5, lagSeconds: 4,
      slotTerminals: true,
      show: { lag: true, progress: true, notes: true, details: true, account: true },
      features: { keep: true, screens: true, groups: true, minimize: true, twice: true, windows: true, links: true, outbox: true },
    };
    const raw = document.querySelector('meta[name="limits"]')?.content || '';
    for (const [, key, n] of raw.matchAll(/(slots|panes|workspaces|lagSeconds)=(\d+)/g)) {
      if (Number(n) >= 1) out[key] = Number(n);
    }
    // What a workspace is called where people read it (mux.workspaceWord).
    out.workspaceWord = raw.match(/(?:^| )workspaceWord=([A-Za-z][A-Za-z0-9-]{0,19})(?= |$)/)?.[1] || 'epic';
    for (const [, key, on] of raw.matchAll(/(slotTerminals|syncLayout|show\.\w+|features\.\w+)=([01])/g)) {
      if (key === 'slotTerminals') out.slotTerminals = on === '1';
      // Absent, the server has no layout of its own to share: see "one layout" below.
      else if (key === 'syncLayout') out.syncLayout = on === '1';
      else if (key.startsWith('show.')) out.show[key.slice('show.'.length)] = on === '1';
      else out.features[key.slice('features.'.length)] = on === '1';
    }
    return out;
  })();
  const PANES = LIMITS.panes;
  // A workspace as people read it, in the forms a sentence needs: "epic", "epics",
  // "Epic", "an epic". limits.js has the same for what the server says.
  const WS = ((word) => {
    const an = `${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}`;
    return { one: word, many: `${word}s`, One: word[0].toUpperCase() + word.slice(1), an, An: `A${an.slice(1)}` };
  })(LIMITS.workspaceWord);
  // Whether people open terminals in slots. Off, a worktree is Claude's own affair: a
  // project has its checkout's terminal, and a second one is a feature's.
  const SLOT_TERMINALS = LIMITS.slotTerminals;
  const SHOW = LIMITS.show;
  // The parts of the Mux a deployment can turn off (mux.features.* in its config).
  const FEATURES = LIMITS.features;
  // Any number of panes can be on screen, up to what the deployment has: a phone shows
  // a tab for each, so five has to be there to pick even though five do not tile. A
  // layout is how many panes each row holds. Up to three are side by side, and more
  // go four to a row at most; a number that leaves a row short puts the short rows
  // first, so their panes are the wider ones: five is two over three.
  const rowsFor = (n) => {
    const across = Math.max(4, Math.ceil(Math.sqrt(n)));
    const rows = n <= 3 ? 1 : Math.max(2, Math.ceil(n / across));
    const short = rows - (n % rows);
    return Array.from({ length: rows }, (_, r) => Math.floor(n / rows) + (r >= short ? 1 : 0));
  };
  const LAYOUTS = Object.fromEntries(Array.from({ length: PANES }, (_, i) => [i + 1, rowsFor(i + 1)]));
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const KINDS = ['terminal', 'shell'];
  // What a + may open: the same two.
  const NEW_KINDS = KINDS;
  // Both are the terminal page; a shell is the same page asking for `bash` instead.
  // A third is only ever joined: a tmux session by its own name, for a task that is no
  // project's. Its "directory" is that name, so it matches no slot's row.
  const TERM_KINDS = ['terminal', 'shell', 'session'];
  const SESSION_CWD = 'session:';
  const isSession = (pane) => pane?.kind === 'session';
  const isTerm = (kind) => TERM_KINDS.includes(kind);
  // What a terminal pane's agent session runs: Claude Code, or OpenAI's Codex CLI.
  // Asked only of a session being started; one already running says what it is.
  const AGENTS = { claude: 'Claude', codex: 'Codex' };
  const agentOf = (value) => (value === 'codex' ? 'codex' : 'claude');
  // The browser pane belongs to no project or slot. It is given this in place of a
  // directory, so everything that asks "is there something in this pane?" says yes,
  // and nothing that looks a directory up ever matches it.
  const BROWSER_CWD = 'browser:';
  const isBrowser = (pane) => pane?.kind === 'browser';
  // How often the terminals on screen are asked whether their Claude is working.
  const LIVE_POLL_MS = 5000;
  const SLOTS_POLL_MS = 15000;
  const PROJECTS_POLL_MS = 60000;
  const TASKS_POLL_MS = 5000;
  const VERSION_POLL_MS = 3000;
  const SCREENS_POLL_MS = 3000;
  // The Other group's name in `expanded`; no project's can have a slash.
  const OTHER = '/other';
  const ENDED_SHOWN = 5;
  // A phone: one pane on screen, the sidebar a drawer. The width mux.css switches at.
  const PHONE = window.matchMedia?.('(max-width: 760px)') || { matches: false };
  const phone = () => PHONE.matches;

  const state = {
    projects: [],              // /api/projects
    groups: null,              // the custom groups, { version, list }, or null for none here: see groups.js
    loaded: false,             // whether /api/projects has answered once
    slots: new Map(),          // project name -> /api/slots answer
    tasks: null,               // /api/tasks, once asked: see pollTasks
    full: null,                // the pane filling the window, or null; see enterFull
    attention: new Set(),      // directories whose turn ended while nobody watched
    expanded: new Set(),
    filter: '',
    layout: 2,
    first: 0,                  // index of the first pane on screen: 3 shows panes 4-6
    focus: 0,                  // an index into panes, like first, not into those on screen
    panes: [],                 // see emptyPane
    alerts: false,
    newKind: 'terminal',       // what a + opens
    newAgent: 'claude',        // which agent a + that opens a terminal starts
  };

  // The first load of the projects, which anything arriving from a notification waits on.
  let ready = Promise.resolve();

  function emptyPane() {
    return {
      kind: 'terminal', // 'terminal' | 'shell' | 'session' | 'browser'
      session: null,   // a session pane's tmux session, and `dir`, where it runs
      dir: null,
      agent: 'claude', // a terminal's: 'claude' | 'codex'
      project: null,   // project name, as /api/slots and /api/projects know it
      slot: null,      // 1-10, or 0 for the project's own checkout
      cwd: null,
      title: '',
      talk: null,      // the conversation that title names, { cwd, sessionId }, once known
      busy: false,
      sub: '',
      trouble: false,
      attention: false,
      note: '',        // what preparing the slot said, when it kept something
      el: null,
      frame: null,
      src: '',
      joined: false,   // whether the terminal in it has connected
      fresh: false,    // opened here just now, so its terminal may start a session: see renderGrid
      arrived: 0,      // when another device or window put this here, if one did
      kept: [],        // terminals switched away from: see leaveFrame
      spares: [],      // { frame, ready }: see keepSpares
    };
  }

  // --- persistence ----------------------------------------------------------
  // This laptop's layout, and only that. Which conversations exist is the box's to
  // say; this remembers which of them were on screen where.
  //
  // One laptop can have the mux open in two windows, one per monitor: panes 1-3 on
  // one and 4-6 on the other. The eight panes are shared between them (localStorage,
  // kept in step by the storage event); how many are on screen and from which one on
  // belong to the window (sessionStorage, which a reload keeps). A window writes
  // only the panes it shows, plus any it was asked to change, so neither undoes the
  // other's.
  const paneRecord = (p) => ({
    kind: p.kind, project: p.project, slot: p.slot, cwd: p.cwd, title: p.title,
    ...(p.kind === 'terminal' ? { agent: p.agent } : {}),
    ...(isSession(p) ? { session: p.session, dir: p.dir } : {}),
  });
  function save(touched = []) {
    const own = new Set([...visibleRange(), ...touched]);
    try {
      const stored = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      const theirs = Array.isArray(stored?.panes) ? stored.panes : [];
      localStorage.setItem(STORE_KEY, JSON.stringify({
        layout: state.layout,
        focus: state.focus,
        expanded: [...state.expanded],
        alerts: state.alerts,
        newKind: state.newKind,
        newAgent: state.newAgent,
        panes: state.panes.map((p, i) => (own.has(i) || !theirs[i] ? paneRecord(p) : theirs[i])),
      }));
    } catch {
      /* private mode: the layout is lost on reload, the conversations are not */
    }
    saveWindow();
    pushLayout();
  }

  /** What belongs to this window alone: the page of panes it shows, and its focus. */
  function saveWindow() {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify({ layout: state.layout, first: state.first, focus: state.focus }));
    } catch {
      /* this window's view falls back to the laptop's */
    }
  }

  const readStored = (key) => {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null');
    } catch {
      return null;
    }
  };

  /** A pane as saved, made whole: the browser, a slot, or empty. */
  function paneFrom(s) {
    const pane = emptyPane();
    if (s?.kind === 'browser') Object.assign(pane, { kind: 'browser', cwd: BROWSER_CWD });
    else if (s?.kind === 'session' && typeof s.session === 'string' && s.session) Object.assign(pane, {
      kind: 'session', session: s.session, dir: s.dir || null, cwd: SESSION_CWD + s.session, title: s.title || '',
    });
    else if (s?.cwd && s?.project) Object.assign(pane, {
      // A chat pane — the chat was removed on 2026-12-17 — or a layout from before
      // pane kinds existed, which held only chats: the slot's terminal, where Claude
      // runs now.
      kind: KINDS.includes(s.kind) ? s.kind : 'terminal',
      project: s.project, slot: Number.isInteger(s.slot) ? s.slot : null,
      cwd: s.cwd, title: s.title || '', agent: agentOf(s.agent),
    });
    return pane;
  }

  function load() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    } catch {
      saved = null;
    }
    let mine = null;
    try {
      mine = JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
    } catch {
      mine = null;
    }
    // A window's own count of panes is for a device keeping its own layout. Shared,
    // the count is part of what is shared, and only the page shown is the window's.
    const own = syncing() ? null : mine;
    state.layout = LAYOUTS[own?.layout] ? Number(own.layout) : LAYOUTS[saved?.layout] ? Number(saved.layout) : LAYOUTS[2] ? 2 : 1;
    state.first = firstFor(Number(mine?.first) || 0);
    state.expanded = new Set(Array.isArray(saved?.expanded) ? saved.expanded : []);
    state.alerts = Boolean(saved?.alerts) && 'Notification' in window && Notification.permission === 'granted';
    state.newKind = NEW_KINDS.includes(saved?.newKind) ? saved.newKind : 'terminal';
    state.newAgent = agentOf(saved?.newAgent);
    const panes = Array.isArray(saved?.panes) ? saved.panes : [];
    state.panes = [];
    for (let i = 0; i < PANES; i++) state.panes.push(paneFrom(panes[i]));
    const focus = Number(mine ? mine.focus : saved?.focus) || 0;
    state.focus = Math.max(state.first, Math.min(focus, state.first + paneCount() - 1));
  }

  /**
   * Another window of the mux saved: take what it put in the panes. A pane on screen
   * here that now holds something else gets a new frame; one that holds the same
   * thing keeps its frame, and only learns the title.
   */
  function syncFromStorage(raw) {
    let saved;
    try {
      saved = JSON.parse(raw || 'null');
    } catch {
      return;
    }
    // Sharing a layout, the window follows all of it: the count of panes too.
    if (syncing()) applyShared(saved);
    else applyPanes(saved);
  }

  function applyPanes(saved) {
    if (!Array.isArray(saved?.panes)) return;
    let changed = false;
    for (let i = 0; i < PANES; i++) {
      const pane = state.panes[i];
      const next = paneFrom(saved.panes[i]);
      const same = next.kind === pane.kind && next.cwd === pane.cwd;
      if (same) {
        if (next.title && next.title !== pane.title) pane.title = next.title;
        continue;
      }
      pane.el?.remove();
      if (next.cwd) next.arrived = Date.now();
      state.panes[i] = next;
      changed = true;
    }
    if (!changed) return;
    renderGrid();
    renderSidebar();
  }

  // --- one layout, on every device --------------------------------------------
  /*
   * The box keeps a copy of the layout (chat-service/layout.js), and a device that
   * shares it shows the same thing as every other: open a feature in pane 2 on the
   * phone and it is in pane 2 on the laptop. What is shared is what is in each pane,
   * how many are on screen, which projects are opened out and what a + opens. Which
   * page of panes a window shows, its focus and its alerts stay its own.
   *
   * Sharing is the default (`mux.syncLayout`), and one device can step out of it with
   * the Layout switch in the sidebar: it keeps what it has and goes its own way, and
   * the others are not touched. Stepping back in takes the shared layout as it is now.
   *
   * localStorage stays the page's own memory, so nothing else here changes. Beside
   * it is the box's copy as this browser last merged it (SYNC_KEY). What differs
   * between the two is what this device changed and the box has not heard, and that
   * difference, never the whole layout, is what is sent. So a phone that wakes up
   * with a day-old layout sends nothing and takes the laptop's, and two devices
   * changing different panes at once both land.
   */
  const SYNC_KEY = 'triplec-mux-synced';
  const SYNC_CHOICE_KEY = 'triplec-mux-sync';
  // A server that says nothing of it has no copy to share: an old one, or a test.
  const SYNC_OFFERED = LIMITS.syncLayout !== undefined;
  function syncing() {
    if (!SYNC_OFFERED) return false;
    let choice = null;
    try {
      choice = localStorage.getItem(SYNC_CHOICE_KEY);
    } catch {
      /* no storage, no choice: the deployment's default */
    }
    return choice === 'on' || (choice !== 'off' && LIMITS.syncLayout);
  }

  /** The shared part of a layout, the page's or the box's, in one comparable shape. */
  function sharedOf(stored) {
    const pane = (raw) => {
      const p = paneFrom(raw);
      return p.cwd ? JSON.stringify(paneRecord(p)) : 'null';
    };
    return {
      layout: LAYOUTS[stored?.layout] ? Number(stored.layout) : null,
      expanded: JSON.stringify(Array.isArray(stored?.expanded) ? [...new Set(stored.expanded)].sort() : []),
      newKind: NEW_KINDS.includes(stored?.newKind) ? stored.newKind : 'terminal',
      newAgent: agentOf(stored?.newAgent),
      panes: Array.from({ length: PANES }, (_, i) => pane(stored?.panes?.[i])),
    };
  }
  const SHARED_FIELDS = ['layout', 'expanded', 'newKind', 'newAgent'];

  /** What `local` has that `base` does not, as the change to send. Null when nothing. */
  function layoutPatch(local, base) {
    const [mine, theirs] = [sharedOf(local), sharedOf(base)];
    const set = {};
    for (const key of SHARED_FIELDS) {
      if (mine[key] === theirs[key] || mine[key] === null) continue;
      set[key] = key === 'expanded' ? JSON.parse(mine[key]) : mine[key];
    }
    const panes = {};
    mine.panes.forEach((p, i) => {
      if (p !== theirs.panes[i]) panes[i] = JSON.parse(p);
    });
    return Object.keys(set).length || Object.keys(panes).length ? { set, panes } : null;
  }

  /** Put a stored layout on screen: the panes, and everything else that is shared. */
  function applyShared(stored) {
    if (!stored) return;
    applyPanes(stored);
    const next = sharedOf(stored);
    let changed = false;
    if (next.expanded !== sharedOf({ expanded: [...state.expanded] }).expanded) {
      state.expanded = new Set(JSON.parse(next.expanded));
      changed = true;
    }
    if (next.newKind !== state.newKind || next.newAgent !== state.newAgent) {
      state.newKind = next.newKind;
      state.newAgent = next.newAgent;
      changed = true;
    }
    if (next.layout && next.layout !== state.layout) showPanes(next.layout, state.first, { remote: true });
    else if (changed) {
      renderGrid();
      renderSidebar();
    }
  }

  // The newest copy this page has had from the box, whatever storage kept of it.
  let seenLayout = null;
  // Nothing is sent before the box has been heard from once: until then there is no
  // telling a change made here from a layout that is simply old.
  let layoutHeard = false;
  let layoutRound = 0;
  let layoutAsk = null;
  let layoutSending = false;
  let layoutSendAgain = false;
  let layoutRetry = null;
  // The last change sent that the box said changed nothing, so it is not sent twice.
  let layoutMoot = null;

  /** Take the box's copy: merge it under what this device changed, and show it. */
  function receiveLayout(answer) {
    if (typeof answer?.id !== 'string' || !Number.isInteger(answer.rev)) return false;
    const had = readStored(SYNC_KEY);
    const local = readStored(STORE_KEY) || {};
    const known = had?.id === answer.id;
    if (known && answer.rev < had.rev) return true; // an older answer, overtaken
    seenLayout = { id: answer.id, rev: answer.rev };
    layoutHeard = true;
    let merged = local;
    if (!known || answer.rev !== had.rev) {
      layoutMoot = null;
      if (answer.state) {
        // What this device changed since the copy it knew stays; the rest is the
        // box's. A copy it never knew (first time, or back from its own layout) has
        // nothing of this device's in it yet, so all of it is taken.
        const base = sharedOf(known ? had.state : local);
        const [mine, theirs] = [sharedOf(local), sharedOf(answer.state)];
        merged = { ...local };
        for (const key of SHARED_FIELDS) {
          if (mine[key] !== base[key] || theirs[key] === null) continue;
          merged[key] = key === 'expanded' ? JSON.parse(theirs[key]) : theirs[key];
        }
        merged.panes = mine.panes.map((p, i) => JSON.parse(p === base.panes[i] ? theirs.panes[i] : p));
      }
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify(merged));
        localStorage.setItem(SYNC_KEY, JSON.stringify(answer));
      } catch {
        /* no storage: this page still follows, and a reload starts from the box's */
      }
    }
    // Also when another window of this browser merged it first: this one has not shown it.
    applyShared(merged);
    for (const tell of layoutWaiting.splice(0)) tell();
    pushLayout();
    return true;
  }

  /**
   * The box's layout as it is now, for something that is about to pick a pane: what a
   * page heard before it slept says nothing of now, and the held request answers only
   * on a change, so it is asked afresh. At once for a device with its own layout, and
   * not for long otherwise: an answer that does not come must not hold up a tap.
   */
  const layoutWaiting = [];
  function layoutFresh() {
    if (!syncing()) return Promise.resolve();
    const heard = new Promise((resolve) => {
      layoutWaiting.push(resolve);
      setTimeout(resolve, 3000);
    });
    followLayout();
    return heard;
  }

  /** Send what this device changed. One at a time; a change made meanwhile goes next. */
  async function pushLayout() {
    if (!syncing() || !layoutHeard) return;
    if (layoutSending) {
      layoutSendAgain = true;
      return;
    }
    const patch = layoutPatch(readStored(STORE_KEY), readStored(SYNC_KEY)?.state);
    const body = patch && JSON.stringify(patch);
    if (!body || body === layoutMoot) return;
    clearTimeout(layoutRetry);
    layoutSending = true;
    let retry = false;
    try {
      // Not through api(): a late answer here is not one the page needs explained.
      const res = await fetch('/api/mux/layout', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body,
      });
      if (res.ok) {
        layoutMoot = body;
        receiveLayout(await res.json());
      } else if (res.status >= 500) retry = true;
      else if (res.status !== 401) console.warn(`mux: the box refused a layout change (${res.status})`);
    } catch {
      retry = true;
    } finally {
      layoutSending = false;
    }
    if (retry) layoutRetry = setTimeout(pushLayout, 3000);
    else if (layoutSendAgain) {
      layoutSendAgain = false;
      pushLayout();
    }
  }

  /**
   * Follow the box's copy: once now, then a request the server holds until the layout
   * changes (or half a minute), so another device's change is here as it is made.
   */
  async function followLayout() {
    const round = ++layoutRound;
    layoutAsk?.abort();
    if (!syncing()) return;
    let fails = 0;
    let first = true;
    while (round === layoutRound) {
      layoutAsk = new AbortController();
      const held = first || !seenLayout ? '' : `?id=${encodeURIComponent(seenLayout.id)}&rev=${seenLayout.rev}`;
      try {
        const res = await fetch(`/api/mux/layout${held}`, { credentials: 'same-origin', signal: layoutAsk.signal });
        if (round !== layoutRound) return;
        // Signed out: the page's other reads send it to the login, and it starts again.
        if (res.status === 401) return;
        if (!res.ok || !receiveLayout(await res.json())) throw new Error('no layout');
        first = false;
        fails = 0;
      } catch {
        if (round !== layoutRound) return;
        fails += 1;
        await new Promise((resolve) => { setTimeout(resolve, Math.min(30000, 1000 * 2 ** fails)); });
      }
    }
  }

  function paintSync() {
    const row = $('#mux-sync');
    if (!row) return;
    row.hidden = !SYNC_OFFERED;
    const on = syncing();
    // Two ways back for a device on its own: take what the others show, or have them
    // take what this one shows.
    const words = {
      on: on ? ['Synced', 'This device shows the same panes as your other devices, and what you change here changes there']
        : ['Use shared', 'Sync again: this device takes the layout your other devices show, and its own is dropped'],
      off: ['This device', 'This device keeps its own panes. Your other devices are not touched'],
      mine: ['Share this', 'Sync again the other way: what this device shows becomes the layout on every device'],
    };
    for (const button of row.querySelectorAll('[data-sync]')) {
      const which = button.dataset.sync;
      const active = which !== 'mine' && (which === 'on') === on;
      [button.textContent, button.title] = words[which];
      button.hidden = which === 'mine' && on;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  }

  /**
   * This device joins the shared layout, or leaves it with what it is showing. Joining
   * takes the shared one; with `mine` it is the other way, and what this device shows
   * becomes the shared one.
   */
  async function setSync(on, { mine = false } = {}) {
    if (on === syncing()) return;
    let theirs = null;
    if (on && mine) {
      // The box's copy as it is, kept as the one this browser knows: then all that
      // differs here is a change to send, and every window of this browser agrees.
      try {
        const res = await fetch('/api/mux/layout', { credentials: 'same-origin' });
        theirs = res.ok ? await res.json() : null;
      } catch {
        theirs = null;
      }
      if (typeof theirs?.id !== 'string' || !Number.isInteger(theirs.rev)) {
        toast('Couldn\'t reach the box, so nothing was changed. Try again.');
        return;
      }
    }
    try {
      // Taking the shared layout, nothing here is a change to send: no copy is known.
      if (theirs) localStorage.setItem(SYNC_KEY, JSON.stringify(theirs));
      else localStorage.removeItem(SYNC_KEY);
      localStorage.setItem(SYNC_CHOICE_KEY, on ? 'on' : 'off');
    } catch {
      toast('This browser keeps no storage, so the choice cannot be remembered.');
      return;
    }
    startSync();
    say(!on ? 'This device keeps its own layout now. Your other devices are not touched.'
      : mine ? 'Synced: every device now shows what this one shows.'
        : 'Synced: this device shows the shared layout again.', 5000);
  }

  function startSync() {
    layoutHeard = false;
    seenLayout = null;
    layoutMoot = null;
    paintSync();
    followLayout();
  }

  const paneCount = () => state.layout;
  // Where a window's panes can start for the layout: whole pages of it, 1-3 and 4-6
  // for three across. A layout of six or eight has only the one.
  const pageStarts = () => {
    const starts = [];
    for (let s = 0; s + paneCount() <= PANES; s += paneCount()) starts.push(s);
    return starts;
  };
  const firstFor = (wanted) => {
    const starts = pageStarts();
    return starts.includes(wanted) ? wanted
      : starts.filter((s) => s <= wanted).pop() ?? 0;
  };
  const visibleRange = () => Array.from({ length: paneCount() }, (_, i) => state.first + i);
  const onScreen = (index) => index >= state.first && index < state.first + paneCount();
  /** The index, in panes, of the first on screen that matches; -1 when none does. */
  const shownIndex = (match) => {
    const i = visiblePanes().findIndex(match);
    return i < 0 ? -1 : state.first + i;
  };

  // --- the network ----------------------------------------------------------
  async function api(url, options) {
    // A read should be quick, so a read that is not is one the page explains (see
    // "A late answer" below). Writes — a clone, preparing a slot — may take as long
    // as they take and say so themselves.
    const watched = !options?.method || options.method === 'GET';
    const id = watched ? trackPending(url) : null;
    try {
      const res = await fetch(url, { credentials: 'same-origin', ...options });
      if (res.status === 401) {
        location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
        throw new Error('signed out');
      }
      return res;
    } finally {
      if (id != null) pending.delete(id);
    }
  }

  /*
   * A late answer, and why.
   *
   * When the box is out of CPU or swapping, a request here can sit for minutes, and
   * from the page that looks exactly like a network that dropped or a server that
   * died: "Loading…", forever. Nothing here times out — the answer is coming — but
   * the person should know which of those it is. The page cannot ask the server at
   * that moment, because the question would queue behind the requests it is asking
   * about, so it keeps a reading from GET /api/load (answered from memory, see
   * load.js), polled while nothing is wrong, and says what that reading and its age
   * mean once a read has been out for LATE_MS.
   */
  const LATE_MS = LIMITS.lagSeconds * 1000;
  const LOAD_POLL_MS = 5000;
  // A reading older than this is the server not answering even that.
  const LOAD_STALE_MS = 12000;
  const pending = new Map(); // id -> { url, started }
  let pendingSeq = 0;
  let lastLoad = null; // { reading, receivedAt }
  let loadInFlight = false;

  function trackPending(url) {
    const id = ++pendingSeq;
    pending.set(id, { url, started: Date.now() });
    return id;
  }

  async function pollLoad() {
    // Read only to explain a wait, so not at all when the wait is not shown.
    if (loadInFlight || !SHOW.lag) return;
    loadInFlight = true;
    try {
      // Not through api(): this request is the explanation, not something to explain.
      const res = await fetch('/api/load', { credentials: 'same-origin' });
      if (res.ok) lastLoad = { reading: await res.json(), receivedAt: Date.now() };
    } catch {
      /* the age of the last reading says it */
    } finally {
      loadInFlight = false;
    }
  }

  const seconds = (ms) => `${Math.max(1, Math.round(ms / 1000))} s`;

  /*
   * The wait, as parts: the sentence, and a chip per resource it points at — cpu,
   * memory, disk, server, or network when the machine is idle — so the kind of
   * trouble reads at a glance, in colour, before the words do.
   */
  const KIND_LABEL = { cpu: 'CPU', memory: 'Memory', disk: 'Disk', server: 'Server', network: 'Network', busy: 'Busy', unknown: 'Unknown' };

  function lateParts(waited, load, now) {
    const head = `Waiting ${seconds(waited)} for the server`;
    if (!load) return { text: `${head}.`, kinds: ['unknown'] };
    const reasons = load.reading.reasons || [];
    // An older server sends only the words; it is busy with something, unnamed.
    const kindsOf = () => [...new Set((load.reading.causes || []).map((c) => c.kind))];
    const age = now - load.receivedAt;
    if (age > LOAD_STALE_MS) {
      return {
        text: `${head} — it has answered nothing for ${seconds(age)}.`
          + (reasons.length ? ` Last reading: the machine is busy — ${reasons.join(', ')}.` : ''),
        kinds: ['server', ...kindsOf().filter((k) => k !== 'server')],
      };
    }
    if (load.reading.busy) {
      const kinds = kindsOf();
      return {
        text: `${head} — the machine is busy: ${reasons.join(', ')}. The answer is queued behind that work and will come.`,
        kinds: kinds.length ? kinds : ['busy'],
      };
    }
    return { text: `${head} — the machine is not busy, so the wait is this request itself or the network.`, kinds: ['network'] };
  }

  /** The words for a read that has been out `waited` ms, given the last reading. */
  const lateText = (waited, load, now) => lateParts(waited, load, now).text;

  /** What was asked for, as a path a person can read: no origin, query decoded. */
  function requestPath(url) {
    try {
      const u = new URL(url, location.href);
      return decodeURIComponent(u.pathname + u.search);
    } catch {
      return String(url);
    }
  }

  function paintLate() {
    const el = $('#mux-wait');
    if (!el) return;
    const now = Date.now();
    let oldest = null;
    for (const p of pending.values()) if (!oldest || p.started < oldest.started) oldest = p;
    const waited = oldest ? now - oldest.started : 0;
    if (!SHOW.lag || waited < LATE_MS) {
      el.hidden = true;
      return;
    }
    // The moment a read goes late is the moment a fresh reading is worth the most.
    if (!lastLoad || now - lastLoad.receivedAt > LOAD_POLL_MS) pollLoad();
    const { text, kinds } = lateParts(waited, lastLoad, now);
    const others = [...pending.values()].filter((p) => p !== oldest && now - p.started >= LATE_MS).length;
    const chips = kinds.map((k) => `<span class="mux-wait-chip mux-wait-k-${k}">${KIND_LABEL[k] || escapeHtml(k)}</span>`).join('');
    el.innerHTML = `<div class="mux-wait-top">${chips}`
      + `<code class="mux-wait-path" title="${escapeHtml(requestPath(oldest.url))}">${escapeHtml(requestPath(oldest.url))}</code>`
      + (others ? `<span class="mux-wait-more">+${others} more</span>` : '')
      + `</div><div class="mux-wait-text">${escapeHtml(text)}</div>`;
    el.classList.toggle('mux-wait-busy', Boolean(lastLoad?.reading.busy));
    el.hidden = false;
  }

  async function loadProjects() {
    const epoch = groupsEpoch;
    try {
      const res = await api('/api/projects');
      if (!res.ok) throw new Error(`server returned ${res.status}`);
      const body = await res.json();
      state.projects = body.projects || [];
      if (epoch === groupsEpoch) state.groups = (FEATURES.groups && body.groups) || null;
      state.loaded = true;
    } catch (err) {
      if (!state.projects.length) {
        $('#mux-projects').innerHTML = `<div class="mux-empty">Couldn't load projects — ${escapeHtml(err.message)}.</div>`;
      }
      return;
    }
    // Every project with a pane open is one the user is working in, so it is open
    // in the sidebar too.
    for (const pane of state.panes) if (pane.project) state.expanded.add(pane.project);
    renderSidebar();
    // A project never read is read once, so its rows are not "Loading slots…"; after
    // that only the ones worth keeping fresh. See polledProjects.
    const polled = new Set(polledProjects());
    await Promise.all(expandedProjects().filter((name) => polled.has(name) || !state.slots.has(name)).map(loadSlots));
  }

  /*
   * The project list and the sidebar's groups are files on an install that has them
   * (projects.json, groups.json), and somebody may rearrange them while this page is
   * open. So their version is asked every few seconds, and a new one is read at once.
   * A mistake is said once; the server keeps the last good list meanwhile.
   */
  let version; // undefined until asked; null where there is no such file
  let versionError = null;
  async function pollVersion() {
    if (version === null) return;
    let answer;
    try {
      // Not through api(): nobody is waiting on this, so it is never a late answer.
      const res = await fetch('/api/projects/version', { credentials: 'same-origin' });
      if (!res.ok) return;
      answer = await res.json();
    } catch {
      return;
    }
    const first = version === undefined;
    const changed = answer.version !== version;
    version = answer.version ?? null;
    if (answer.error && answer.error !== versionError) toast(`The sidebar's files have a mistake, so the last good list is still in use: ${answer.error}`, 10000);
    versionError = answer.error || null;
    if (first || !changed || versionError) return;
    await loadProjects();
    // A project may be somewhere else now, or have another number of slots.
    await Promise.all(expandedProjects().filter(projectByName).map(loadSlots));
    pollTasks();
  }

  /*
   * What each session's screen last showed, so a pane opened on one has that to draw
   * while it connects: see drawPicture in term.js. In memory only.
   */
  const screens = new Map(); // tmux session -> its screen, as text with colours
  let screensNext = '';
  let screensInFlight = false;
  async function pollScreens() {
    if (!FEATURES.screens || screensInFlight) return;
    screensInFlight = true;
    try {
      const res = await fetch(`/api/term/screens?since=${encodeURIComponent(screensNext)}`, { credentials: 'same-origin' });
      if (!res.ok) return;
      const body = await res.json();
      const running = new Set(body.sessions);
      for (const name of screens.keys()) if (!running.has(name)) screens.delete(name);
      for (const s of body.changed) screens.set(s.session, s.text);
      screensNext = body.next;
    } catch {
      /* a pane opens empty, as it would without this */
    } finally {
      screensInFlight = false;
    }
  }
  // Not there at all with mux.features.screens off, so a pane does not wait for one.
  if (FEATURES.screens) window.muxScreen = (session) => screens.get(session) || null;

  /*
   * The projects whose slots are re-read on a timer: the ones a pane on screen is
   * in, and the ones opened in the sidebar that no pane is in at all — those are
   * open because somebody is browsing them.
   *
   * Not a project whose every pane is off screen, on another page of the layout. It
   * is expanded (every project with a pane is), but nobody is looking at it, and
   * each read is a `git status` and a `git log` in every one of its slots — on a big
   * repository, on a busy box, that is the read the panes on screen queue behind.
   * Its rows keep the last answer, and showing one of its panes reads it again.
   */
  // Other's key and the groups' start with a slash, which no project's name can.
  const expandedProjects = () => [...state.expanded].filter((name) => name[0] !== '/');
  function polledProjects() {
    const shown = new Set(visiblePanes().map((p) => p.project).filter(Boolean));
    const paned = new Set(state.panes.map((p) => p.project).filter(Boolean));
    return expandedProjects().filter((name) => shown.has(name) || !paned.has(name));
  }
  const pollSlots = () => Promise.all(polledProjects().map(loadSlots));

  // One request per project at a time. On a big repository an answer can take
  // longer than SLOTS_POLL_MS, and a poll fired anyway only queued another scan
  // behind the first, until the box was busy with nothing else. Callers share the
  // request already out.
  const slotsInFlight = new Map(); // project name -> promise
  function loadSlots(name) {
    if (slotsInFlight.has(name)) return slotsInFlight.get(name);
    const promise = (async () => {
      try {
        const res = await api(`/api/slots?project=${encodeURIComponent(name)}`);
        if (!res.ok) return;
        state.slots.set(name, await res.json());
        renderSidebar();
      } catch {
        /* a stale slot list is a few seconds old; the next poll repairs it */
      } finally {
        slotsInFlight.delete(name);
      }
    })();
    slotsInFlight.set(name, promise);
    return promise;
  }

  /*
   * Whether the Claude in each terminal pane is working.
   *
   * A terminal cannot say, because what runs in it is the CLI itself and the page
   * only sees its bytes. So it is asked the way the
   * editor's status button asks about a tmux session: /api/claude-status reads the
   * newest transcript in that directory. Only for panes on screen — that is where a
   * ring can be seen.
   */
  async function pollTerminals() {
    // A Codex pane says so: the two record their conversations separately, and a slot
    // may have held both.
    await Promise.all(visiblePanes().filter((p) => p.kind === 'terminal' && p.cwd).map(async (pane) => {
      let status;
      try {
        const res = await api(`/api/claude-status?cwd=${encodeURIComponent(pane.cwd)}${pane.agent === 'codex' ? '&agent=codex' : ''}`);
        if (!res.ok) return;
        status = await res.json();
      } catch {
        return;
      }
      // The project's own checkout reads every worktree's transcripts as its own; an
      // answer about a slot is not an answer about this terminal.
      if (pane.slot === 0 && status.worktree) return;
      const wasBusy = pane.busy;
      // Waiting on background sub-agents is still a turn in flight: it carries on by
      // itself, so it must not ring as finished.
      pane.busy = status.state === 'working' || status.state === 'agents';
      // A title from before the slot was reset is the conversation that ended, not
      // the one starting now.
      const since = resetAtFor(pane.project, pane.cwd);
      if (status.title && (!since || (status.transcriptAt || 0) > since)) {
        pane.title = status.title;
        pane.talk = status.sessionId && pane.agent !== 'codex' ? { cwd: pane.cwd, sessionId: status.sessionId } : null;
      }
      const waiting = status.state === 'question';
      if ((wasBusy && !pane.busy) || (waiting && !pane.attention && wasBusy)) {
        if (!watched(pane)) flag(pane.cwd, pane);
      }
      paintPane(pane);
    }));
  }

  /*
   * What is running on the box, for Other and for the panes holding one of those
   * sessions. Asked only while one of them is on show: it reads every transcript.
   */
  let tasksEpoch = 0; // counts the sessions ended here: a list from before one still has it
  async function loadTasks() {
    const epoch = tasksEpoch;
    const res = await api('/api/tasks');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `server returned ${res.status}`);
    if (epoch !== tasksEpoch) return loadTasks();
    state.tasks = body.tasks || [];
    return state.tasks;
  }
  // A group's heading counts its sessions, so with groups they are always on show.
  const listsTasks = () => state.expanded.has(OTHER) || groupList().length > 0;
  // One at a time, as for the slots: on a busy box an answer can outlast the interval.
  let tasksPoll = null;
  function pollTasks() {
    tasksPoll ||= readTasks().finally(() => { tasksPoll = null; });
    return tasksPoll;
  }
  async function readTasks() {
    if (!listsTasks() && !visiblePanes().some(isSession)) return;
    try {
      await loadTasks();
    } catch {
      return;
    }
    for (const pane of visiblePanes().filter(isSession)) {
      const task = state.tasks.find((t) => t.session === pane.session);
      if (!task) continue;
      const wasBusy = pane.busy;
      pane.busy = isWorking(task);
      pane.conversation = task.sessionId;
      if (task.title) pane.title = task.title;
      const at = task.cwd || pane.dir;
      pane.talk = task.title && task.sessionId && at ? { cwd: at, sessionId: task.sessionId } : null;
      if (wasBusy && !pane.busy && !watched(pane)) flag(pane.cwd, pane);
      paintPane(pane);
    }
    for (const pane of visiblePanes()) paintWindows(pane);
    if (listsTasks()) renderSidebar();
  }
  const isWorking = (task) => task.state === 'working' || task.state === 'agents';

  // --- attention ------------------------------------------------------------
  /*
   * The ring. Something whose turn ends while nobody is looking at it is the one
   * waiting for a person, which is the thing a screen of eight agents most needs to
   * say. Cleared by looking: focusing its pane, or opening its slot.
   */
  function flag(cwd, pane) {
    if (pane) pane.attention = true;
    state.attention.add(cwd);
    paintTitle();
    renderSidebar();
    if (pane) paintPane(pane);
    if (state.alerts && document.visibilityState !== 'visible') {
      const label = labelFor(cwd);
      try {
        const n = new Notification(`${label}: finished`, {
          body: pane?.title || 'Waiting for you',
          tag: `mux:${cwd}`,
        });
        n.onclick = () => {
          window.focus();
          const index = shownIndex((p) => p.cwd === cwd);
          if (index >= 0) focusPane(index);
          n.close();
        };
      } catch {
        /* the ring and the title are still there */
      }
    }
  }

  function unflag(cwd) {
    if (!cwd) return;
    state.attention.delete(cwd);
    for (const pane of state.panes) if (pane.cwd === cwd) pane.attention = false;
    paintTitle();
  }

  /** Whether a pane is the one being looked at, right now. */
  function watched(pane) {
    return state.panes.indexOf(pane) === state.focus && document.visibilityState === 'visible' && document.hasFocus();
  }

  function paintTitle() {
    const n = state.attention.size;
    const base = document.title.replace(/^\(\d+\) /, '');
    document.title = n ? `(${n}) ${base}` : base;
  }

  function labelFor(cwd) {
    const pane = state.panes.find((p) => p.cwd === cwd);
    if (pane?.project) return `${projectTitle(pane.project)} · ${slotLabel(pane.slot)}`;
    if (isSession(pane)) return pane.session;
    const m = /\/([^/]+)\/\.claude\/worktrees\/([^/]+)$/.exec(cwd || '');
    return m ? `${m[1]} · ${m[2]}` : String(cwd || '').split('/').pop();
  }

  const slotLabel = (n) => (n ? `slot ${n}` : 'main checkout');
  const kindLabel = (kind) => (kind === 'shell' ? 'shell' : kind === 'browser' ? 'browser' : 'terminal');
  const kindMark = (kind) => (kind === 'terminal' ? ' ❯' : kind === 'shell' ? ' $' : '');

  // --- the sidebar ----------------------------------------------------------
  function projectByName(name) {
    return state.projects.find((p) => p.name === name) || null;
  }

  /** A project as people say it: a workspace is "app · Feature A", not app--feature-a. */
  function projectTitle(name) {
    const ws = projectByName(name)?.workspace;
    return ws ? `${ws.parent} · ${ws.name}` : name;
  }

  /**
   * The projects in sidebar order: each with its workspaces right after it. A
   * workspace whose project is gone is listed on its own.
   */
  function sidebarOrder() {
    const names = new Set(state.projects.map((p) => p.name));
    const nested = (p) => p.workspace && names.has(p.workspace.parent);
    const out = [];
    for (const project of state.projects) {
      if (nested(project)) continue;
      out.push(project);
      out.push(...state.projects.filter((w) => nested(w) && w.workspace.parent === project.name)
        .sort((a, b) => a.workspace.name.localeCompare(b.workspace.name)));
    }
    return out;
  }

  /** When a slot was last reset (its Claude exited), from /api/slots; 0 if never. */
  function resetAtFor(project, cwd) {
    return state.slots.get(project)?.slots?.find((s) => s.cwd === cwd)?.resetAt || 0;
  }

  /**
   * The newest conversation recorded in a directory, from /api/projects — and only
   * one since the slot was last reset: a conversation that was ended with `/exit` is
   * not what the slot is called any more.
   */
  function latestSession(project, cwd) {
    const since = resetAtFor(project, cwd);
    const sessions = (projectByName(project)?.sessions || [])
      .filter((s) => (s.cwd || projectByName(project).path) === cwd)
      .filter((s) => !since || (s.mtime || 0) > since)
      .sort((a, b) => b.mtime - a.mtime);
    return sessions[0] || null;
  }

  /**
   * Whether a project has slots, so its own checkout is for reading rather than
   * building: its terminal is for questions and looking around. Feature work belongs in a slot, because every other session on the box
   * shares that checkout's one working tree.
   */
  const slotsOn = (name) => SLOT_TERMINALS && state.slots.get(name)?.enabled;
  const MAIN_TERMINAL_NOTE = 'Main checkout: for reading and questions. Build features in a slot — '
    + 'every other session on this box shares this working tree.';

  /** The agent running in a pane's slot session, or null when none is. */
  function runningAgent(pane) {
    const place = placesOf(pane.project).find((p) => p.cwd === pane.cwd);
    return place?.terminal ? agentOf(place.agent) : null;
  }

  function placesOf(name) {
    const project = projectByName(name);
    if (!project) return [];
    const slots = state.slots.get(name);
    const places = [{
      n: 0, cwd: project.path, created: true, dirty: 0, unpushed: 0, held: false, busy: false, elsewhere: 0,
      sessions: [], terminal: Boolean(slots?.rootTerminal), agent: slots?.rootAgent, account: slots?.rootAccount, shell: Boolean(slots?.rootShell),
    }];
    if (slots?.enabled) places.push(...slots.slots);
    return places;
  }

  /** Agent processes in a place that its own terminal does not explain. */
  const strangers = (place) => Math.max(0, (place.elsewhere || 0) - (place.terminal ? 1 : 0));

  function dotFor(place) {
    const busy = visiblePanes().some((p) => p.cwd === place.cwd && p.busy);
    if (state.attention.has(place.cwd)) return 'attention';
    if (busy) return 'working';
    if (strangers(place)) return 'elsewhere';
    return place.held || place.terminal ? 'live' : 'idle';
  }

  function renderSidebar() {
    // A row replaced under a press loses its click or its drag, and one taken away
    // mid-drag ends it. Letting go draws the sidebar again.
    if (dragged) return;
    if (Date.now() - pressedAt < PRESS_MS) {
      pressMissed = true;
      return;
    }
    const body = $('#mux-projects');
    if (!state.projects.length) {
      // Only once a load has answered: before that, "Loading…" is still true.
      if (state.loaded) {
        body.innerHTML = '<div class="mux-empty">No projects yet. Add one with the + above.</div>';
        appendGroups(body);
        body.append(otherGroup());
      }
      return;
    }
    const filter = state.filter.toLowerCase();
    body.innerHTML = '';
    const lastOf = new Map(); // project name -> the last group shown of it and its features
    appendGroups(body);
    for (const project of sidebarOrder()) {
      const ws = project.workspace;
      if (filter && !`${project.name} ${ws?.name || ''}`.toLowerCase().includes(filter)) continue;
      const open = state.expanded.has(project.name);
      const group = document.createElement('section');
      group.className = 'mux-project';
      if (ws) group.classList.add('mux-workspace');
      group.dataset.project = project.name;

      const head = document.createElement('div');
      head.className = 'mux-project-head';
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'mux-project-name';
      toggle.setAttribute('aria-expanded', String(open));
      const working = placesOf(project.name).filter((p) => dotFor(p) === 'working').length;
      const waiting = placesOf(project.name).filter((p) => dotFor(p) === 'attention').length;
      toggle.innerHTML = `<span class="mux-caret">${open ? '▾' : '▸'}</span>${kindIcon(ws ? 'feature' : 'folder')}<span class="mux-pname"></span>`
        + (waiting ? `<span class="mux-count attention">${waiting}</span>` : '')
        + (working ? `<span class="mux-count working">${working}</span>` : '');
      $('.mux-pname', toggle).textContent = ws ? ws.name : project.name;
      if (ws) toggle.title = `${ws.parent}'s ${WS.one} "${ws.name}" — its own clone${ws.branch ? `, on ${ws.branch}` : ''}${SLOT_TERMINALS ? ', with its own slots' : ''}`;
      toggle.addEventListener('click', () => {
        if (state.expanded.has(project.name)) state.expanded.delete(project.name);
        else {
          state.expanded.add(project.name);
          loadSlots(project.name);
        }
        save();
        renderSidebar();
      });
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'mux-add';
      add.title = SLOT_TERMINALS ? `New ${kindLabel(state.newKind)} in a free slot of ${project.name}`
        : `New ${kindLabel(state.newKind)} in ${project.name}, or in a new ${WS.one} when it has one`;
      add.setAttribute('aria-label', add.title);
      add.textContent = '+';
      add.addEventListener('click', () => {
        closeSide();
        if (SLOT_TERMINALS) newInFreeSlot(project.name);
        else newInProject(project.name);
      });
      const manage = document.createElement('button');
      manage.type = 'button';
      manage.className = 'mux-add mux-manage';
      manage.title = `Manage ${project.name}: what it holds, add a repository, remove it`;
      manage.setAttribute('aria-label', `Manage ${project.name}`);
      manage.textContent = '⋯';
      manage.addEventListener('click', () => openProjectSheet(project));
      head.append(toggle, manage, add);
      group.appendChild(head);

      if (open) {
        const slots = state.slots.get(project.name);
        if (!slots) {
          group.insertAdjacentHTML('beforeend', `<div class="mux-empty small">Loading${SLOT_TERMINALS ? ' slots' : ''}…</div>`);
        } else if (!slots.enabled && SLOT_TERMINALS) {
          group.insertAdjacentHTML('beforeend',
            '<div class="mux-empty small">No git repository at the root, so no slots — everything runs in the project itself.</div>');
        }
        for (const place of placesOf(project.name)) group.appendChild(slotRow(project, place));
      }
      body.appendChild(group);
      lastOf.set(ws && projectByName(ws.parent) ? ws.parent : project.name, group);
    }
    body.append(otherGroup());
    if (SLOT_TERMINALS) return;
    for (const [name, group] of lastOf) {
      const project = projectByName(name);
      // A folded project with no features on show stays one line, and one that is
      // not a git repository has nothing to clone.
      const unfolded = state.expanded.has(name) || group.dataset.project !== name;
      if (project.workspace || !unfolded || state.slots.get(name)?.enabled === false) continue;
      group.after(newFeatureRow(project));
    }
  }

  // --- custom groups --------------------------------------------------------
  /*
   * Three kinds of heading, told apart by their icon: a project is a folder on the box,
   * a feature is a clone of one, and a custom group is only a name somebody gave some
   * sessions (groups.js). The first two list what runs in their directories, so nothing
   * is moved in or out of them. Everything else is free: a session is dragged between
   * custom groups and Other, and a group among the groups.
   */
  const ICONS = {
    folder: ['A project: a folder on this machine', '<path d="M1.5 4.5v8h13V5.5H8L6.5 3.5h-5z"/>'],
    feature: [`${WS.An}: a clone of the project, on its own branch`, '<circle cx="4.5" cy="3.5" r="1.7"/><circle cx="4.5" cy="12.5" r="1.7"/><circle cx="11.5" cy="5.5" r="1.7"/><path d="M4.5 5.2v5.6M11.5 7.2c0 2.600-4 2-6 4"/>'],
    custom: ['A custom group: drag sessions into it, out of it, and around', '<rect x="1.500" y="2.500" width="13" height="3"/><rect x="1.500" y="6.700" width="13" height="3"/><rect x="1.500" y="10.900" width="13" height="3"/>'],
  };
  const kindIcon = (kind) => `<span class="mux-kind" data-kind-of="${kind}" title="${ICONS[kind][0]}"><svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[kind][1]}</svg></span>`;

  const groupList = () => state.groups?.list || [];
  // In `expanded` too, but there when the group is folded: a group is open until then, or
  // what somebody put in it elsewhere would seem to have vanished here.
  const foldedKey = (name) => `/folded/${name}`;
  // When a row was last pressed, 0 once let go. It runs out by itself, since letting go
  // over a pane is told to the pane's frame and not to this page.
  const PRESS_MS = 1500;
  let pressedAt = 0;
  let pressMissed = false;
  let dragged = null; // { task } or { group }, while something in the sidebar is dragged

  const wildcard = (text) => new RegExp(`^${text.split('*').map((s) => s.replace(/[\\^$.+?()[\]{}|]/g, '\\$&')).join('.*')}$`);
  const matchesIn = (g, session) => !g.sessions.includes(`!${session}`)
    && g.sessions.some((s) => s.includes('*') && s[0] !== '!' && wildcard(s).test(session));

  /**
   * The custom group a session is in, or null: the one with its conversation's id, then
   * the one with its tmux name, then the first with a pattern for that name. Never for a
   * project's own terminal, which is its project's.
   */
  function groupOf(task) {
    if (task.project) return null;
    const list = groupList();
    return (task.sessionId && list.find((g) => g.sessions.includes(task.sessionId)))
      || (task.session && (list.find((g) => g.sessions.includes(task.session)) || list.find((g) => matchesIn(g, task.session))))
      || null;
  }

  /** What a session is written down as: its conversation, and its tmux name, which outlives a /clear. */
  const keysOf = (task) => [task.sessionId, task.session].filter(Boolean);

  /** A group's sessions, in the file's order; what only a pattern matches goes last. */
  function tasksIn(group) {
    const at = (t) => Math.min(...keysOf(t).map((k) => group.sessions.indexOf(k)).filter((i) => i >= 0), group.sessions.length);
    return (state.tasks || []).filter((t) => groupOf(t) === group).sort((a, b) => at(a) - at(b));
  }

  /**
   * Save a new arrangement, shown at once and taken back if the server refuses it. One
   * request at a time, each on the version the last one made: a second drag before the
   * first is answered would otherwise be refused as somebody else's change.
   */
  let groupsSaved = null; // what the server last confirmed, while a save is out
  let groupsAgain = false;
  let groupsEpoch = 0; // counts changes made here, so an answer from before one is dropped
  async function saveGroups(list) {
    const before = state.groups;
    state.groups = { ...before, list };
    groupsEpoch += 1;
    renderSidebar();
    groupsAgain = true;
    if (groupsSaved) return;
    groupsSaved = before;
    let refused = false;
    try {
      while (groupsAgain) {
        groupsAgain = false;
        const res = await api('/api/groups', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: groupsSaved.version, groups: groupList() }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `server returned ${res.status}`);
        groupsSaved = body;
      }
    } catch (err) {
      groupsAgain = false;
      refused = true;
      toast(`Couldn't change the groups: ${err.message}`, 6000);
    }
    state.groups = groupsSaved;
    groupsSaved = null;
    groupsEpoch += 1;
    renderSidebar();
    if (refused) loadProjects();
  }

  /** Put a session in a group, before another of its sessions or last; `null` is Other. */
  function moveTask(task, name, before = null) {
    const keys = keysOf(task);
    const target = groupList().find((g) => g.name === name);
    if (before === task || (!target && !groupOf(task))) return;
    const list = groupList().map((g) => {
      const kept = g.sessions.filter((s) => !keys.includes(s) && s !== `!${task.session}`);
      if (g !== target) {
        // Only Other needs keeping out of a pattern; any other group's own entry wins.
        const caught = !target && task.session && matchesIn({ sessions: kept }, task.session);
        return { ...g, sessions: caught ? [...kept, `!${task.session}`] : kept };
      }
      const order = tasksIn(g).filter((t) => t !== task);
      const at = before ? order.indexOf(before) : -1;
      order.splice(at < 0 ? order.length : at, 0, task);
      const shown = order.flatMap(keysOf);
      return { ...g, sessions: [...shown, ...kept.filter((s) => !shown.includes(s))] };
    });
    saveGroups(list);
  }

  function moveGroup(name, before = null) {
    if (name === before) return;
    const moving = groupList().find((g) => g.name === name);
    const list = groupList().filter((g) => g !== moving);
    const at = list.findIndex((g) => g.name === before);
    list.splice(at < 0 ? list.length : at, 0, moving);
    saveGroups(list);
  }

  /** Ask for a group's name; null when there is none to use. */
  function askGroupName(question, current = '') {
    const name = window.prompt(question, current)?.trim().slice(0, 100);
    if (!name || name === current) return null;
    if (!groupList().some((g) => g.name === name)) return name;
    toast(`There is a group called ${name} already.`);
    return null;
  }

  function newGroup(task = null) {
    const name = askGroupName('Name the new group.');
    if (!name) return;
    const keys = task ? keysOf(task) : [];
    saveGroups([...groupList().map((g) => ({ ...g, sessions: g.sessions.filter((s) => !keys.includes(s)) })), { name, sessions: keys }]);
  }

  /** The custom groups, first in the sidebar, and the row that makes one. */
  function appendGroups(body) {
    if (!state.groups) return;
    const filter = state.filter.toLowerCase();
    for (const g of groupList()) if (!filter || g.name.toLowerCase().includes(filter)) body.append(customGroup(g));
    if (filter) return;
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'mux-new-feature mux-new-group';
    add.textContent = '+ New group';
    add.title = 'A custom group, for any sessions you like. Drop one here to start it with that';
    add.addEventListener('click', () => newGroup());
    body.append(add);
  }

  /** Ask in a dialog of the page's own, and do `act` only on a yes. Escape, Cancel and the backdrop are a no. */
  const askSheet = $('#mux-ask-sheet');
  const closeAsk = () => askSheet.classList.add('hidden');
  function askFirst(title, text, yes, act) {
    $('#mux-ask-title').textContent = title;
    $('#mux-ask-text').textContent = text;
    const button = $('#mux-ask-yes');
    button.textContent = yes;
    button.onclick = () => { closeAsk(); act(); };
    askSheet.classList.remove('hidden');
    button.focus();
  }
  for (const el of askSheet.querySelectorAll('[data-close-ask]')) el.addEventListener('click', closeAsk);

  function customGroup(g) {
    const key = foldedKey(g.name);
    const open = !state.expanded.has(key);
    const tasks = tasksIn(g);
    const group = document.createElement('section');
    group.className = 'mux-group';
    group.dataset.group = g.name;
    const head = document.createElement('div');
    head.className = 'mux-project-head';
    head.draggable = true;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'mux-project-name';
    toggle.setAttribute('aria-expanded', String(open));
    const working = tasks.filter(isWorking).length;
    toggle.innerHTML = `<span class="mux-caret">${open ? '▾' : '▸'}</span>${kindIcon('custom')}<span class="mux-pname"></span>`
      + (working ? `<span class="mux-count working">${working}</span>` : '');
    $('.mux-pname', toggle).textContent = g.name;
    toggle.addEventListener('click', () => {
      if (open) state.expanded.add(key);
      else state.expanded.delete(key);
      save();
      renderSidebar();
    });
    const button = (text, title, act) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mux-add small';
      b.textContent = text;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.addEventListener('click', act);
      return b;
    };
    head.append(toggle, button('✎', `Rename the group ${g.name}`, () => {
      const name = askGroupName(`Rename the group ${g.name}.`, g.name);
      if (!name) return;
      if (!open) state.expanded.add(foldedKey(name));
      saveGroups(groupList().map((x) => (x.name === g.name ? { ...x, name } : x)));
    }), button('×', `Remove the group ${g.name}; its sessions keep running, under Other`, () => {
      askFirst(`Remove the group ${g.name}?`, tasks.length ? 'Its sessions keep running, under Other.' : 'It has no sessions in it.', 'Remove group',
        () => saveGroups(groupList().filter((x) => x.name !== g.name)));
    }));
    group.append(head);
    if (!open) return group;
    if (!tasks.length) group.insertAdjacentHTML('beforeend', `<div class="mux-empty small">${state.tasks ? 'Drag sessions here.' : 'Loading…'}</div>`);
    for (const task of tasks) group.append(taskRow(task));
    return group;
  }

  /** Where a drop would land: a group (null for Other, `new` for a new one) and what it goes before. */
  const taskOfRow = new WeakMap();
  function dropAt(target) {
    const el = target?.closest?.('.mux-group, .mux-other, .mux-new-group');
    if (!el) return null;
    if (el.matches('.mux-new-group')) return { el, isNew: true };
    if (dragged.group) return { el, name: el.dataset.group || null };
    if (el.matches('.mux-other')) return { el, name: null };
    const row = target.closest('.mux-task');
    return { el: row || el, name: el.dataset.group, before: taskOfRow.get(row) || null };
  }
  function paintDrop(at) {
    for (const el of document.querySelectorAll('.drop-into, .drop-before')) el.classList.remove('drop-into', 'drop-before');
    at?.el.classList.add(at.before || (dragged?.group && at.name) ? 'drop-before' : 'drop-into');
  }
  {
    const list = $('#mux-projects');
    list.addEventListener('dragstart', (e) => {
      const row = e.target.closest?.('.mux-task');
      const group = e.target.closest?.('.mux-group')?.dataset.group;
      if (row ? !taskOfRow.has(row) : !group) return;
      dragged = row ? { task: taskOfRow.get(row) } : { group };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', row ? taskPlace(dragged.task) : group);
      // The panes are frames, which take the pointer; the class keeps them out of it.
      document.body.classList.add('side-drag');
    });
    list.addEventListener('dragover', (e) => {
      if (!dragged) return;
      const at = dropAt(e.target);
      paintDrop(at);
      if (!at) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });
    list.addEventListener('dragleave', (e) => { if (!list.contains(e.relatedTarget)) paintDrop(null); });
    list.addEventListener('drop', (e) => {
      if (!dragged) return;
      e.preventDefault();
      const at = dropAt(e.target);
      const { task, group } = dragged;
      endDrag();
      if (!at) return;
      if (group) moveGroup(group, at.name || null);
      else if (at.isNew) newGroup(task);
      else moveTask(task, at.name, at.before);
    });
    const endDrag = () => {
      paintDrop(null);
      if (!dragged) return;
      dragged = null;
      document.body.classList.remove('side-drag');
      renderSidebar();
    };
    list.addEventListener('dragend', endDrag);
    list.addEventListener('pointerdown', () => { pressedAt = Date.now(); });
    for (const type of ['pointerup', 'pointercancel']) {
      window.addEventListener(type, () => {
        pressedAt = 0;
        if (!pressMissed) return;
        pressMissed = false;
        setTimeout(renderSidebar); // after the click this ends in
      });
    }
  }

  /**
   * Other, the last group: everything running on the box, wherever it was started,
   * and the conversations that ended most recently. A click puts one in a pane.
   */
  function otherGroup() {
    const open = state.expanded.has(OTHER);
    const group = document.createElement('section');
    group.className = 'mux-other';
    const head = document.createElement('div');
    head.className = 'mux-project-head';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'mux-project-name';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = 'Everything running on this machine, to put in a pane';
    toggle.innerHTML = `<span class="mux-caret">${open ? '▾' : '▸'}</span><span class="mux-pname">Other</span>`;
    toggle.addEventListener('click', () => {
      if (open) state.expanded.delete(OTHER);
      else state.expanded.add(OTHER);
      save();
      renderSidebar();
      pollTasks();
    });
    head.append(toggle);
    group.append(head);
    if (!open) return group;
    const line = (text) => {
      const el = document.createElement('div');
      el.className = 'mux-empty small';
      el.textContent = text;
      group.append(el);
    };
    if (!state.tasks) {
      line('Loading…');
      return group;
    }
    const filter = state.filter.toLowerCase();
    const matches = (t) => !filter || `${taskPlace(t)} ${t.title}`.toLowerCase().includes(filter);
    // What no project above lists comes first.
    // One in a group is listed there, and here only for the filter to find.
    const running = [...state.tasks].sort((a, b) => Boolean(a.project) - Boolean(b.project)).filter(matches)
      .filter((t) => filter || !groupOf(t));
    if (!running.length) line(filter ? 'Nothing running matches.' : 'Nothing is running.');
    for (const task of running) group.append(taskRow(task));
    const live = new Set(state.tasks.map((t) => t.sessionId));
    const seen = new Set();
    const ended = state.projects.flatMap((p) => (p.sessions || []).map((s) => ({
      ended: true, sessionId: s.sessionId, cwd: s.cwd || p.path, title: s.title || '', mtime: s.mtime || 0,
    }))).filter((t) => t.sessionId && !live.has(t.sessionId) && !seen.has(t.sessionId) && seen.add(t.sessionId) && matches(t))
      .sort((a, b) => b.mtime - a.mtime).slice(0, ENDED_SHOWN);
    if (ended.length) line('Ended — opening one carries it on');
    for (const task of ended) group.append(taskRow(task));
    return group;
  }

  /** Where a task is, as its row and its pane say it. */
  function taskPlace(task) {
    if (task.project) return `${projectTitle(task.project)} · ${slotLabel(task.slot)}`;
    return task.session || String(task.cwd || '').split('/').pop() || 'claude';
  }
  const holds = (task) => (pane) => (task.project
    ? pane.cwd === task.dir && (pane.kind === 'shell') === Boolean(task.shell)
    : Boolean(task.session) && pane.cwd === SESSION_CWD + task.session);

  function taskRow(task) {
    const row = document.createElement('div');
    row.className = 'mux-slot mux-task';
    const at = state.panes.findIndex(holds(task));
    if (at >= 0 && onScreen(at)) row.classList.add('on-screen', ...(at === state.focus ? ['in-focus'] : []));
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'mux-slot-main';
    const outside = !task.session && !task.ended;
    main.title = task.ended ? 'Carry this conversation on in a pane'
      : outside ? 'Open a copy of this conversation in a pane; the original keeps running where it is'
        : 'Show it in a pane';
    main.innerHTML = `<span class="mux-dot ${task.ended ? 'idle' : isWorking(task) ? 'working' : outside ? 'elsewhere' : 'live'}"></span>
      <span class="mux-slot-text"><span class="mux-slot-name"></span><span class="mux-slot-title"></span><span class="mux-slot-facts"></span></span>`;
    $('.mux-slot-name', main).textContent = taskPlace(task) + (at >= 0 ? ` · pane ${at + 1}` : '');
    $('.mux-slot-title', main).textContent = task.title || (task.shell ? 'Shell' : `${AGENTS[task.agent] || 'Claude'} in a terminal`);
    $('.mux-slot-facts', main).textContent = [
      task.state === 'question' ? 'needs you' : isWorking(task) ? 'working' : '',
      outside ? 'outside the Mux — opens as a copy' : '',
    ].filter(Boolean).join(' · ');
    main.addEventListener('click', () => openTask(task));
    row.append(main);
    // A project's own terminal stays under its project, and an ended one has no row to keep.
    if (state.groups && !task.project && !task.ended && keysOf(task).length) {
      row.draggable = true;
      taskOfRow.set(row, task);
    }
    if (task.session) row.append(...endButton(task.session, taskPlace(task), isWorking(task), task.project));
    return row;
  }

  /**
   * The x on a running session's row: ends it, after asking. Unlike the task manager's
   * End it takes any session, one made by hand included, so it names the one it ends.
   * A list, empty where this install cannot end sessions.
   */
  function endButton(session, label, working, project = null) {
    if (installFeatures?.admin === false) return [];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mux-add small mux-end';
    button.title = `End ${label}`;
    button.setAttribute('aria-label', button.title);
    button.textContent = '×';
    button.addEventListener('click', () => endSession(session, label, working, project));
    return [button];
  }

  async function endSession(session, label, working, project) {
    if (!window.confirm(`End ${label}?\n\n${working ? 'It is working right now. ' : ''}`
      + `This closes the tmux session "${session}" and everything running in it.`)) return;
    try {
      const res = await api('/api/admin/kill', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'tmux', target: session, any: true, force: true }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `server returned ${res.status}`);
    } catch (err) {
      toast(`Couldn't end ${label}: ${err.message}`, 6000);
      return;
    }
    tasksEpoch += 1;
    if (state.tasks) state.tasks = state.tasks.filter((t) => t.session !== session);
    screens.delete(session);
    // Nothing is left to show in a pane that held it.
    state.panes.forEach((pane, i) => {
      if (sessionOf(pane) !== session) return;
      pane.busy = false;
      closePane(i);
    });
    renderSidebar();
    if (project) loadSlots(project);
    pollTasks();
  }

  /** The tmux session a pane shows, by `cc`'s names: see terminalTarget in terminal.js. */
  function sessionOf(pane) {
    if (isSession(pane)) return pane.session;
    if (!pane?.project || isBrowser(pane)) return null;
    return `${pane.kind === 'shell' ? 'shell' : 'claude'}-${pane.project}${pane.slot ? `/slot-${pane.slot}` : ''}`;
  }

  /**
   * Put a task in a pane: focused if it is in one here, joined if a tmux session
   * holds it, and otherwise its conversation is started in one. See tasks.js.
   */
  async function openTask(task, note = '') {
    closeSide();
    const shown = shownIndex(holds(task));
    if (shown >= 0) {
      focusPane(shown);
      return;
    }
    if (task.project) {
      openIn(freePane(), {
        kind: task.shell ? 'shell' : 'terminal', project: task.project, slot: task.slot, cwd: task.dir, title: task.title, agent: task.agent, note,
      });
      return;
    }
    if (task.session) {
      openIn(freePane(), {
        kind: 'session', project: null, slot: null, cwd: SESSION_CWD + task.session, title: task.title,
        session: task.session, dir: task.cwd, agent: task.agent, note,
      });
      pollTasks();
      return;
    }
    say('Opening the conversation…', 20000);
    try {
      const res = await api('/api/tasks/open', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: task.sessionId, cwd: task.cwd }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `server returned ${res.status}`);
      hideToast();
      openTask({ ...body.task, title: body.task.title || task.title }, body.how === 'copied'
        ? 'A copy of the conversation up to now. The original is still running where it was started.' : '');
    } catch (err) {
      toast(`Couldn't open it: ${err.message}`, 6000);
    }
  }

  /** The task manager's Open, which knows only the session's name. */
  async function openSession(name) {
    try {
      const task = (await loadTasks()).find((t) => t.session === name);
      if (task) openTask(task);
      else toast('That session has ended. If it held a conversation, it is under Other, at the end of the projects.', 6000);
    } catch (err) {
      toast(`Couldn't open it: ${err.message}`, 6000);
    }
  }
  window.muxOpenSession = openSession;

  /** The last row of a project whose slots are not for opening: make a feature of it. */
  function newFeatureRow(project) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'mux-new-feature';
    row.dataset.project = project.name;
    row.textContent = `+ New ${WS.one}`;
    row.title = `A new ${WS.one} of ${project.name}: a clone of its own, with its own terminal`;
    row.setAttribute('aria-label', `New ${WS.one} of ${project.name}`);
    row.addEventListener('click', () => {
      closeSide();
      newFeature(project, `Name the new ${WS.one} of ${project.name}. It gets a clone of its own.`);
    });
    return row;
  }

  /** The badge saying which Claude account a terminal is on; nothing when unknown. */
  const ACCOUNTS = { personal: 'Personal', organization: 'Org' };
  function paintAccount(el, account) {
    el.hidden = !SHOW.account || !ACCOUNTS[account];
    el.dataset.account = account || '';
    el.textContent = ACCOUNTS[account] || '';
    el.title = ACCOUNTS[account] ? `Claude here is using the ${account} account` : '';
  }

  function slotRow(project, place) {
    const row = document.createElement('div');
    row.className = 'mux-slot';
    row.dataset.cwd = place.cwd;
    const dot = dotFor(place);
    row.classList.add(`is-${dot}`);
    const shown = shownIndex((p) => p.cwd === place.cwd);
    if (shown >= 0) row.classList.add('on-screen', ...(shown === state.focus ? ['in-focus'] : []));

    // The project's own checkout is for looking at, as in the editor: work happens in
    // the slots. What is already running there can be opened, and a terminal can be
    // started there for read-only work.
    const viewOnly = place.n === 0 && Boolean(slotsOn(project.name));
    // With slots not for opening, one is listed only while something still runs in it.
    const closed = place.n > 0 && !SLOT_TERMINALS;
    const latest = latestSession(project.name, place.cwd);
    // In a pane here or in the other window's: either way it has a number.
    const inPane = state.panes.findIndex((p) => p.cwd === place.cwd);
    const pane = state.panes[inPane];
    const title = pane?.title
      || (place.terminal ? `${AGENTS[place.agent] || 'Claude'} in a terminal` : '')
      || latest?.title
      || (place.created ? 'Nothing yet' : 'Not created yet');
    const facts = [];
    if (place.terminal) facts.push('terminal');
    if (place.shell) facts.push('shell');
    if (place.n && place.branch && place.branch !== `slot-${place.n}`) facts.push(place.branch);
    if (place.dirty) facts.push(`${place.dirty} changed`);
    if (place.unpushed) facts.push(`${place.unpushed} unpushed`);
    if (strangers(place)) facts.push('open in the editor or another terminal');

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'mux-slot-main';
    // What a click opens: the terminal, if its session is running right now, or
    // something new.
    const opens = place.terminal ? 'its terminal' : `a new ${kindLabel(viewOnly ? 'terminal' : state.newKind)}`;
    main.title = `Open ${opens} in the focused pane`;
    main.innerHTML = `<span class="mux-dot ${dot}"></span>
      <span class="mux-slot-text">
        <span class="mux-slot-name"></span>
        <span class="mux-slot-title"></span>
        <span class="mux-slot-facts"></span>
      </span>`;
    $('.mux-slot-name', main).textContent = slotLabel(place.n) + (viewOnly ? ' · read-only work' : '')
      + (inPane >= 0 ? ` · pane ${inPane + 1}` : '');
    const badge = document.createElement('span');
    badge.className = 'mux-account';
    paintAccount(badge, place.terminal ? place.account : null);
    $('.mux-slot-title', main).textContent = title;
    $('.mux-slot-facts', main).textContent = SHOW.details ? facts.join(' · ') : '';
    if (!badge.hidden) $('.mux-slot-facts', main).prepend(badge);
    main.addEventListener('click', () => {
      closeSide();
      // In the pane with the focus already, there is nothing to open. In another one,
      // it is opened here as well (mux.features.twice): the same terminal twice, or on
      // its way from one pane to another. With that off, the pane it is in is shown.
      const here = state.panes[state.focus]?.cwd === place.cwd;
      if (here) {
        focusPane(state.focus);
        return;
      }
      if (shown >= 0 && !FEATURES.twice) {
        focusPane(shown);
        return;
      }
      // A slot left with only its shell, where nothing new is started.
      if (closed && !place.terminal) startIn(state.focus, project.name, place, 'shell');
      else if (place.terminal) openIn(state.focus, { kind: 'terminal', project: project.name, slot: place.n, cwd: place.cwd, agent: place.agent });
      else startIn(state.focus, project.name, place, viewOnly ? 'terminal' : state.newKind);
    });

    const fresh = document.createElement('button');
    fresh.type = 'button';
    fresh.className = 'mux-add small';
    // In the main checkout the + is always a terminal, never a bare shell's +.
    const freshKind = viewOnly ? 'terminal' : state.newKind;
    fresh.title = viewOnly
      ? `Terminal in ${project.name}'s main checkout, for read-only work`
      : `New ${kindLabel(freshKind)} in ${slotLabel(place.n)}`;
    fresh.setAttribute('aria-label', fresh.title);
    fresh.textContent = '+';
    fresh.addEventListener('click', () => {
      closeSide();
      startIn(state.focus, project.name, place, freshKind);
    });

    // A bare shell here, beside whatever Claude is doing: started if there is none,
    // joined if there is. Never a second agent, so it asks nothing.
    const shell = document.createElement('button');
    shell.type = 'button';
    shell.className = 'mux-add small mux-shell';
    shell.title = `${place.shell ? 'Open the' : 'A'} shell in ${project.name} ${slotLabel(place.n)}`;
    shell.setAttribute('aria-label', shell.title);
    shell.textContent = '$';
    shell.addEventListener('click', () => {
      closeSide();
      startIn(state.focus, project.name, place, 'shell');
    });

    if (viewOnly) row.classList.add('view-only');
    // A running terminal is joined by the row itself; a second + would only do that again.
    if (closed || ((viewOnly || !SLOT_TERMINALS) && place.terminal)) row.append(main, shell);
    else row.append(main, fresh, shell);
    // Its agent first; the shell's own x comes once that is all there is.
    if (place.terminal || place.shell) {
      const kind = place.terminal ? 'terminal' : 'shell';
      row.append(...endButton(sessionOf({ kind, project: project.name, slot: place.n }),
        `${projectTitle(project.name)} · ${slotLabel(place.n)}${kind === 'shell' ? ' shell' : ''}`, dot === 'working', project.name));
    }
    return row;
  }

  // --- opening things -------------------------------------------------------
  /**
   * Something new in a free slot: one nobody is in, preferring one that is clean, so
   * the agent starts from the default branch rather than from a predecessor's edits.
   */
  async function newInFreeSlot(name, kind = state.newKind) {
    if (!state.slots.has(name)) await loadSlots(name);
    const slots = state.slots.get(name);
    if (!slots?.enabled) {
      startIn(state.focus, name, placesOf(name)[0], kind);
      return;
    }
    const taken = (s) => s.held || s.terminal || visiblePanes().some((p) => p.cwd === s.cwd);
    const free = slots.slots.filter((s) => !taken(s));
    const pick = free.find((s) => !s.dirty && !s.unpushed) || free[0];
    if (!pick) {
      toast(`All ${slots.slots.length} slots of ${name} have something in them. Open one, or start in one anyway with its +.`);
      return;
    }
    state.expanded.add(name);
    startIn(state.focus, name, pick, kind);
  }

  /**
   * Something new in a project whose slots are not for opening: its own checkout's
   * terminal, or, when that is taken, a feature: a full clone with a terminal of its
   * own. A shell is no agent, so it always goes to the checkout.
   */
  async function newInProject(name, kind = state.newKind) {
    await loadSlots(name);
    const place = placesOf(name)[0];
    if (!place) return;
    state.expanded.add(name);
    if (kind === 'shell' || !place.terminal) {
      startIn(freePane(), name, place, kind);
      return;
    }
    const project = projectByName(projectByName(name)?.workspace?.parent || name);
    if (!project) return;
    await newFeature(project, `${projectTitle(name)} already has a terminal running. `
      + `Name a new ${WS.one} of ${project.name} to open another: it gets a clone of its own.`);
  }

  /** Ask for a name, then make that feature of a project and open its terminal. */
  async function newFeature(project, question) {
    const have = state.projects.filter((p) => p.workspace?.parent === project.name).length;
    if (have + 1 >= LIMITS.workspaces) {
      toast(`${project.name} has ${have + 1} clones, which is the limit here. Delete ${WS.an}, or raise mux.workspaces on the box page.`, 6000);
      return;
    }
    const label = window.prompt(question)?.trim();
    if (!label) return;
    say(`Cloning ${project.name} for "${label}"…`, 600000);
    try {
      await makeWorkspace(project, label, '');
    } catch (err) {
      toast(`Couldn't make the ${WS.one}: ${err.message}`, 8000);
    }
  }

  /** The first empty pane on screen, or the focused one. */
  const freePane = () => {
    const empty = shownIndex((p) => !p.cwd);
    return empty >= 0 ? empty : state.focus;
  };

  /**
   * Something new in one place, after getting the slot ready for it.
   *
   * A terminal whose session is already running is not new — it is joined, with no
   * question and no refresh, because joining is what a tmux session is for. Anything
   * else that would put a second agent into a checkout already holding one asks.
   */
  async function startIn(index, name, place, kind = state.newKind, agent = state.newAgent) {
    if (place.n && !SLOT_TERMINALS && !(kind === 'shell' ? place.shell : place.terminal)) {
      toast('Slots are for Claude\'s own worktrees here. Use + on the project for another terminal.', 5000);
      return;
    }
    const mainNote = SHOW.notes && !place.n && slotsOn(name) ? MAIN_TERMINAL_NOTE : '';
    // A shell is not an agent: it takes any place, asks nothing, and refreshes
    // nothing — the server makes a slot that does not exist yet.
    if (kind === 'shell') {
      openIn(index, { kind, project: name, slot: place.n, cwd: place.cwd });
      return;
    }
    if (kind === 'terminal' && place.terminal) {
      openIn(index, { kind, project: name, slot: place.n, cwd: place.cwd, note: mainNote, agent: place.agent || agent });
      return;
    }
    const others = [];
    if (place.terminal) others.push('a terminal with Claude in it');
    if (strangers(place)) others.push('Claude from the editor or another terminal');
    if (place.n && others.length) {
      const ok = window.confirm(`${name} ${slotLabel(place.n)} already has ${others.join(' and ')} in it. `
        + `Two agents in one checkout is the collision slots exist to avoid. Start a ${kindLabel(kind)} there anyway?`);
      if (!ok) return;
    }
    let cwd = place.cwd;
    let note = '';
    if (place.n) {
      // A slot made just now runs the project's set-up command first, which can take
      // minutes, so the toast stays up until the answer arrives.
      say(`Getting ${name} ${slotLabel(place.n)} ready…`, place.created === false ? 600000 : 6000);
      try {
        const res = await api('/api/slots/prepare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: name, slot: place.n }),
        });
        const result = await res.json();
        if (!res.ok || !result.ok) throw new Error(result.error || `server returned ${res.status}`);
        cwd = result.cwd;
        // Said in the pane, because it is about what the new agent is starting from.
        if (!SHOW.notes) note = '';
        else if (result.kept) note = `Started on ${result.branch} as it was: ${result.kept}.`;
        else if (result.refreshed && !result.fetched) note = `Up to date with ${result.base} as this machine last fetched it.`;
        // A new slot's set-up command (slots.postCreate) that failed. The slot is a
        // working checkout regardless; whoever starts here decides whether it matters.
        const setup = result.postCreate;
        if (setup?.state === 'failed') {
          const tail = String(setup.output || '').trim().split('\n').slice(-3).join(' ⏎ ');
          note = `${note ? `${note} ` : ''}This slot's set-up command failed (exit ${setup.exitCode ?? '?'}): `
            + `${tail || 'no output'}. The slot is usable as it is.`;
        }
      } catch (err) {
        toast(`Couldn't prepare ${slotLabel(place.n)}: ${err.message}`);
        return;
      }
      loadSlots(name);
    }
    hideToast();
    openIn(index, { kind, project: name, slot: place.n, cwd, title: '', note: note || (kind === 'terminal' ? mainNote : ''), agent });
  }

  function openIn(index, { kind = 'terminal', project, slot, cwd, title = '', note = '', agent = state.newAgent, session = null, dir = null }) {
    const pane = state.panes[index];
    const was = { kind: pane.kind, src: pane.src };
    Object.assign(pane, {
      kind, project, slot, cwd, session, dir, conversation: null, title: title || '',
      busy: false, sub: '', trouble: false, attention: false, note, agent: agentOf(agent),
    });
    unflag(cwd);
    pane.src = frameSrc(pane);
    pane.fresh = true;
    pane.arrived = 0;
    // Off screen, its frames went with its element.
    for (const list of ['kept', 'spares']) pane[list] = pane[list].filter((k) => k.frame.isConnected);
    leaveFrame(pane, was.kind, was.src, pane.src);
    pane.joined = false;
    // With neither, renderGrid makes a frame.
    if (isTerm(kind) && (useKept(pane) || useSpare(pane))) pane.fresh = false;
    save();
    renderGrid();
    // On a phone, handing the frame the keyboard opens it over half of what was
    // just opened. A tap in the pane does that when it is wanted.
    focusPane(index, { input: !phone() });
  }

  /*
   * Terminals switched away from, kept connected out of sight: going back to one shows it
   * as it is now, scrolled where it was, with nothing to load. Each belongs to its pane,
   * because a frame cannot be moved without reloading. The ones left longest ago go first.
   */
  // None with mux.features.keep off: a terminal switched away from is closed.
  const KEPT = !FEATURES.keep ? 0 : phone() ? 2 : 10;
  let keptAt = 0;
  const pageKey = (src) => new URL(src, location.href).search;
  function hideFrame(frame, hidden) {
    frame.classList.toggle('spare', hidden);
    if (hidden) {
      frame.tabIndex = -1;
      frame.setAttribute('aria-hidden', 'true');
      if (document.activeElement === frame) frame.blur();
    } else {
      frame.removeAttribute('tabindex');
      frame.removeAttribute('aria-hidden');
    }
  }
  /** Take a pane's page off it. A terminal that was connected is kept, unless it is `next`. */
  function leaveFrame(pane, kind, src, next = '') {
    const { frame } = pane;
    pane.frame = null;
    if (!frame) return;
    // One still loading is not kept: it takes the keyboard when it starts.
    if (!KEPT || !isTerm(kind) || !pane.joined || (next && pageKey(src) === pageKey(next))) {
      frame.remove();
      return;
    }
    hideFrame(frame, true);
    frame.contentWindow.postMessage({ type: 'kept', kept: true }, location.origin);
    keptAt += 1;
    pane.kept.push({ frame, key: pageKey(src), at: keptAt });
    const all = state.panes.flatMap((p) => p.kept.map((k) => ({ p, k }))).sort((a, b) => a.k.at - b.k.at);
    for (const { p, k } of all.slice(0, Math.max(0, all.length - KEPT))) dropKept(p, k);
  }
  function dropKept(pane, entry) {
    pane.kept = pane.kept.filter((k) => k !== entry);
    entry.frame.remove();
  }
  /** Show a kept terminal again, if this pane has the one wanted. */
  function useKept(pane) {
    const entry = pane.kept.find((k) => k.key === pageKey(pane.src));
    if (!entry) return false;
    pane.kept = pane.kept.filter((k) => k !== entry);
    pane.frame = entry.frame;
    pane.joined = true;
    pane.sub = entry.sub ?? 'rejoined';
    pane.trouble = Boolean(entry.trouble);
    pane.waiting = Boolean(entry.waiting);
    hideFrame(entry.frame, false);
    entry.frame.contentWindow.postMessage({ type: 'kept', kept: false }, location.origin);
    return true;
  }

  /*
   * Terminal pages kept loaded, out of sight, in the panes the next click opens: two in
   * the focused one, for one click right after another, and one in the first empty one.
   * They hold no session until they are used.
   */
  let spareTimer = null;
  function keepSpares() {
    clearTimeout(spareTimer);
    // After what was just opened has had the network to itself.
    spareTimer = setTimeout(() => {
      const free = state.panes[freePane()];
      for (const pane of state.panes) {
        const want = !pane.el?.isConnected ? 0 : pane === state.panes[state.focus] ? 2 : pane === free ? 1 : 0;
        while (pane.spares.length > want) pane.spares.pop().frame.remove();
        while (pane.spares.length < want) {
          const frame = document.createElement('iframe');
          frame.className = 'mux-frame';
          hideFrame(frame, true);
          frame.allow = 'clipboard-read; clipboard-write';
          frame.src = '/chat/term?embed=1&spare=1';
          pane.spares.push({ frame, ready: false });
          $('.mux-pane-body', pane.el).append(frame);
        }
      }
    }, 300);
  }
  function useSpare(pane) {
    const spare = pane.spares.shift();
    if (!spare) return false;
    pane.frame = spare.frame;
    hideFrame(pane.frame, false);
    pane.frame.title = `Pane ${state.panes.indexOf(pane) + 1}: ${kindLabel(pane.kind)}`;
    // One still loading is told when it says it is ready.
    if (spare.ready) pane.frame.contentWindow.postMessage({ type: 'open', src: pane.src }, location.origin);
    return true;
  }

  function frameSrc(pane) {
    if (isBrowser(pane)) return '/chat/browser?embed=1';
    if (isSession(pane)) return `/chat/term?${new URLSearchParams({ embed: '1', session: pane.session })}`;
    const q = new URLSearchParams({ embed: '1', project: pane.project, slot: String(pane.slot || 0) });
    if (pane.kind === 'shell') q.set('kind', 'shell');
    if (pane.agent === 'codex') q.set('agent', 'codex');
    return `/chat/term?${q}`;
  }

  /**
   * From a shell pane back to the slot's agent terminal. The shell is not stopped by
   * the switch — it keeps running, and the sidebar still has it.
   */
  function switchKind(pane, agent = pane.agent) {
    const index = state.panes.indexOf(pane);
    const place = placesOf(pane.project).find((p) => p.cwd === pane.cwd) || { n: pane.slot || 0, cwd: pane.cwd };
    startIn(index, pane.project, place, 'terminal', agentOf(agent));
  }

  /**
   * Run a command line of your own in this slot's terminal session, in place of the
   * `claude` a pane starts: `CLAUDE_X=off claude --resume <id>`. The server restarts
   * the program in the session and keeps the session, so nothing is reset and every
   * device attached to it sees the new one. See runInTerminal in terminal.js.
   */
  const RUN_KEY = 'triplec-mux-run';
  async function runCommand(pane) {
    let last = 'claude';
    try {
      last = localStorage.getItem(RUN_KEY) || last;
    } catch {
      /* storage blocked: start from the default */
    }
    const where = `${pane.project} ${slotLabel(pane.slot)}`;
    const line = window.prompt(
      `Run in ${where}'s terminal, in place of what runs there now — it is stopped. `
        + 'NAME=value words first set its environment; quotes work, pipes and $ do not.',
      last,
    );
    if (line === null || !line.trim()) return;
    try {
      localStorage.setItem(RUN_KEY, line.trim());
    } catch {
      /* not remembered; it still runs */
    }
    let result;
    try {
      const res = await api('/api/term/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: pane.project, slot: pane.slot || 0, command: line.trim() }),
      });
      result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || `server returned ${res.status}`);
    } catch (err) {
      toast(`Couldn't run that in ${where}: ${err.message}`);
      return;
    }
    // A terminal pane already attached to the session just sees the new program.
    // Anything else — a shell pane, or a session that was not running — opens it.
    if (pane.kind !== 'terminal' || !result.existed) {
      openIn(state.panes.indexOf(pane), { kind: 'terminal', project: pane.project, slot: pane.slot, cwd: pane.cwd });
    }
    loadSlots(pane.project);
  }

  /**
   * The box's browser, in a pane: the one already on screen if there is one — two
   * would only take turns at the size of the one screen behind them — otherwise the
   * first empty pane, otherwise the focused one.
   */
  function openBrowser() {
    const shown = shownIndex(isBrowser);
    if (shown >= 0) {
      focusPane(shown);
      return;
    }
    const empty = shownIndex((p) => !p.cwd);
    const index = empty >= 0 ? empty : state.focus;
    const pane = state.panes[index];
    leaveFrame(pane, pane.kind, pane.src);
    pane.joined = false;
    Object.assign(pane, {
      kind: 'browser', project: null, slot: null, session: null, dir: null, cwd: BROWSER_CWD, title: '',
      busy: false, sub: '', trouble: false, attention: false, note: '',
    });
    pane.src = frameSrc(pane);
    save();
    renderGrid();
    focusPane(index, { input: !phone() });
    if (phone()) closeSide();
  }

  /** Take something off screen. It keeps running; that is the point. */
  function closePane(index) {
    const pane = state.panes[index];
    if (pane.busy) say(`${pane.title || labelFor(pane.cwd)} keeps working — it's in the sidebar, and on the phone.`);
    state.panes[index] = emptyPane();
    pane.el?.remove();
    save([index]);
    renderGrid();
    renderSidebar();
  }

  // --- the grid -------------------------------------------------------------
  const visiblePanes = () => state.panes.slice(state.first, state.first + paneCount());

  /*
   * Full screen: one pane fills the window, in this page.
   *
   * The pane's element is restyled, never moved or rebuilt, so its frame does not
   * reload: the terminal keeps its connection and a half-typed message stays. The
   * other panes keep running behind it. A history entry is pushed on the way in,
   * so the browser's Back (or a phone's back gesture) closes it like ‹ Back does,
   * rather than leaving the mux. Esc is deliberately not a way out: in a terminal
   * it belongs to Claude, which uses it to interrupt.
   */
  function enterFull(pane) {
    if (!pane?.cwd || state.full === pane) return;
    const previous = state.full;
    state.full = pane;
    document.body.classList.add('pane-full');
    if (previous) paintPane(previous);
    else if (history.state?.muxFull !== true) history.pushState({ muxFull: true }, '');
    focusPane(state.panes.indexOf(pane));
  }

  function leaveFull({ fromHistory = false } = {}) {
    const pane = state.full;
    if (!pane) return;
    state.full = null;
    document.body.classList.remove('pane-full');
    paintPane(pane);
    // Take back the entry enterFull pushed, so Back afterwards leaves the page.
    if (!fromHistory && history.state?.muxFull === true) history.back();
  }

  window.addEventListener('popstate', () => {
    if (state.full && history.state?.muxFull !== true) leaveFull({ fromHistory: true });
  });

  function focusPane(index, { input = true } = {}) {
    state.focus = Math.max(state.first, Math.min(index, state.first + paneCount() - 1));
    const pane = state.panes[state.focus];
    // Alt+number, or a tab on the phone, while one pane is full screen: that pane
    // takes the screen instead, or full screen ends if there is nothing in it.
    if (state.full && state.full !== pane) {
      if (pane.cwd) {
        enterFull(pane);
        return;
      }
      leaveFull();
    }
    if (pane.cwd) unflag(pane.cwd);
    pane.attention = false;
    for (const p of visiblePanes()) paintPane(p);
    renderSidebar();
    save();
    keepSpares();
    if (!input) return;
    try {
      pane.frame?.contentWindow?.postMessage({ type: 'focus' }, location.origin);
    } catch {
      /* not loaded yet; it will be focused by the click that loads it */
    }
  }

  function buildPane(pane, index) {
    const el = document.createElement('section');
    el.className = 'mux-pane';
    el.innerHTML = `
      <header class="mux-pane-head">
        <button type="button" class="mux-pane-btn mux-pane-back" data-act="back" title="Back to all the panes (the browser's Back does the same)">‹ Back</button>
        <span class="mux-dot"></span>
        <span class="mux-pane-label"></span>
        <span class="mux-account" hidden></span>
        <span class="mux-pane-title"></span>
        <span class="mux-pane-sub"></span>
        <button type="button" class="mux-pane-btn mux-pane-kind" data-act="kind"></button>
        <button type="button" class="mux-pane-btn mux-pane-kind" data-act="codex" title="Start Codex in this slot's terminal here instead — the shell keeps running">Codex</button>
        <button type="button" class="mux-pane-btn" data-act="listen" title="What the agent last said here — read it aloud, or talk it over">🔊</button>
        <button type="button" class="mux-pane-btn" data-act="attach" title="Attach a file — an image, a PDF — to what you type here">📎</button>
        <button type="button" class="mux-pane-btn mux-pane-more-btn" data-act="more" aria-haspopup="true" aria-expanded="false" title="More for this pane">⋯</button>
        <div class="mux-pane-more">
          <button type="button" class="mux-pane-btn" data-act="shell" title="Show a bare shell in this slot here instead — Claude keeps running">$ Shell</button>
          <button type="button" class="mux-pane-btn" data-act="run" data-label="Run a command" title="Run your own command line in this slot's terminal — an environment variable, claude --resume <id>">❯…</button>
          <button type="button" class="mux-pane-btn" data-act="font" data-label="Font" title="The terminal's font and size, in this browser">Aa</button>
          <button type="button" class="mux-pane-btn" data-act="full" data-label="Full screen" title="Full screen: this pane fills the window, nothing reloads; ‹ Back returns">⛶</button>
          <button type="button" class="mux-pane-btn" data-act="phone" data-label="Link for the phone" title="Copy a link that opens this on the phone">⇱</button>
          <button type="button" class="mux-pane-btn" data-act="swap" data-label="Swap panes" title="Swap with another pane, one for one — here or in your other window (Alt+Shift+number)">⇄</button>
        </div>
        ${FEATURES.minimize
    ? '<button type="button" class="mux-pane-btn" data-act="close" aria-label="Minimize" title="Minimize — it keeps running, and is in the sidebar"><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M1.5 10h9"/></svg></button>'
    : '<button type="button" class="mux-pane-btn" data-act="close" title="Close the pane — what is in it keeps running">✕</button>'}
      </header>
      <div class="mux-windows" role="group" aria-label="Windows of this tmux session" hidden></div>
      <p class="mux-pane-note hidden"></p>
      <div class="mux-pane-body"></div>
      <div class="mux-pane-scrim"></div>`;
    el.addEventListener('pointerdown', (e) => {
      // A click on the name is about to type there: the terminal must not take the keyboard.
      const input = !e.target.closest?.('.can-rename, .mux-pane-rename');
      if (state.focus !== state.panes.indexOf(pane)) focusPane(state.panes.indexOf(pane), { input });
    }, true);
    const title = el.querySelector('.mux-pane-title');
    title.addEventListener('click', () => rename(pane));
    title.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      rename(pane);
    });
    el.querySelector('[data-act="close"]').addEventListener('click', (e) => {
      e.stopPropagation();
      closePane(state.panes.indexOf(pane));
    });
    el.querySelector('[data-act="swap"]').addEventListener('click', (e) => {
      e.stopPropagation();
      askSwap(pane);
    });
    // A shell's way back is the slot's agent: whichever is running there, or, with
    // none, the one asked for — Claude here, Codex on the button beside it.
    el.querySelector('[data-act="kind"]').addEventListener('click', () => {
      if (!pane.project) return;
      if (pane.kind === 'shell') switchKind(pane, runningAgent(pane) || 'claude');
    });
    el.querySelector('[data-act="codex"]').addEventListener('click', () => {
      if (pane.project && pane.kind === 'shell') switchKind(pane, 'codex');
    });
    el.querySelector('[data-act="shell"]').addEventListener('click', () => {
      if (!pane.project) return;
      const place = placesOf(pane.project).find((p) => p.cwd === pane.cwd) || { n: pane.slot || 0, cwd: pane.cwd };
      startIn(state.panes.indexOf(pane), pane.project, place, 'shell');
    });
    el.querySelector('[data-act="phone"]').addEventListener('click', () => copyPhoneLink(pane));
    el.querySelector('[data-act="full"]').addEventListener('click', () => enterFull(pane));
    el.querySelector('[data-act="back"]').addEventListener('click', leaveFull);
    el.querySelector('[data-act="run"]').addEventListener('click', () => {
      if (pane.project) runCommand(pane);
    });
    el.querySelector('[data-act="listen"]').addEventListener('click', () => listen(pane));
    // Aa: the terminal in the pane opens its own font menu, where the choice is kept.
    el.querySelector('[data-act="font"]').addEventListener('click', () => {
      if (!pane.frame || !isTerm(pane.kind)) return;
      try {
        pane.frame.contentWindow.postMessage({ type: 'font' }, location.origin);
      } catch {
        /* the frame is gone */
      }
    });
    // 📎: picked here, where the click is, and handed to the terminal in the pane,
    // which uploads each file and pastes its path — see pasteFiles in term.js.
    el.querySelector('[data-act="attach"]').addEventListener('click', () => {
      if (!pane.frame || !isTerm(pane.kind)) return;
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.addEventListener('change', () => {
        const files = [...(input.files || [])];
        if (!files.length) return;
        try {
          pane.frame.contentWindow.postMessage({ type: 'attach', files }, location.origin);
        } catch {
          /* the frame went away while the picker was open */
        }
      });
      input.click();
    });
    // ⋯: in a narrow pane (mux.css, "A narrow pane's header") the controls used less
    // often are a menu under the header instead of a row that pushes Minimize off the
    // edge. The buttons are the same ones, so each still does what it does in the row.
    const more = el.querySelector('[data-act="more"]');
    const setMore = (open) => {
      el.classList.toggle('more-open', open);
      more.setAttribute('aria-expanded', String(open));
    };
    more.addEventListener('click', () => setMore(!el.classList.contains('more-open')));
    // Capture: Swap stops its click on the way up, and picking it closes the menu too.
    el.querySelector('.mux-pane-more').addEventListener('click', () => setMore(false), true);
    // A tap on the terminal is a tap inside a frame, which this document never hears
    // of: the scrim lies over the pane while the menu is open and takes it.
    el.querySelector('.mux-pane-scrim').addEventListener('click', () => setMore(false));
    document.addEventListener('pointerdown', (e) => {
      if (el.isConnected && !el.contains(e.target)) setMore(false);
    });
    pane.el = el;
    // Frames went with the element they were in.
    pane.kept = [];
    pane.spares = [];
    void index;
    return el;
  }

  const canRename = (pane) => Boolean(pane.title && pane.talk && (pane.kind === 'terminal' || isSession(pane)));

  /**
   * The title, typed over where it stands. Enter or leaving it saves, Escape does not.
   * The name goes into the conversation itself, so the phone and `claude --resume`
   * show it too.
   */
  function rename(pane) {
    const label = $('.mux-pane-title', pane.el);
    if (!canRename(pane) || label.hidden) return;
    const { talk, title: before } = pane;
    const input = document.createElement('input');
    input.className = 'mux-pane-rename';
    input.maxLength = 120;
    input.value = before;
    input.setAttribute('aria-label', 'Name of this conversation');
    label.hidden = true;
    label.after(input);
    input.focus();
    input.select();
    let over = false;
    const finish = async (keep) => {
      if (over) return;
      over = true;
      const name = input.value.replace(/\s+/g, ' ').trim();
      input.remove();
      label.hidden = false;
      if (!keep || !name || name === before) return;
      const show = (text) => {
        // Something else may have been opened in the pane meanwhile.
        if (pane.talk?.sessionId !== talk.sessionId) return;
        pane.title = text;
        paintPane(pane);
        save();
        renderSidebar();
      };
      show(name);
      try {
        const res = await api('/api/claude-rename', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...talk, title: name }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `server returned ${res.status}`);
        show(body.title || name);
      } catch (err) {
        show(before);
        toast(`Couldn't rename it: ${err.message}`);
      }
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      // Enter that picks a word in an input method is not the end of the name.
      if (e.isComposing) return;
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      finish(e.key === 'Enter');
      focusPane(state.panes.indexOf(pane)); // back to typing in the terminal
    });
    input.addEventListener('blur', () => finish(true));
  }

  function placeholder(index) {
    const div = document.createElement('div');
    div.className = 'mux-placeholder';
    div.innerHTML = `<p>Pane ${index + 1}</p><p class="mux-hint">Pick a slot on the left, or press + next to a project to start in a free one.</p>`
      + '<button type="button" class="wide mux-placeholder-open">Projects and slots</button>';
    $('.mux-placeholder-open', div).addEventListener('click', openSide);
    return div;
  }

  function renderGrid() {
    const grid = $('#mux-grid');
    // Rows of different lengths share one grid: enough columns that each row's panes
    // span a whole number of them (two over three is six columns, spans of 3 and 2).
    const rows = LAYOUTS[state.layout];
    const cols = rows.reduce((a, b) => (a * b) / gcd(a, b), 1);
    const spans = rows.flatMap((n) => Array(n).fill(cols / n));
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows.length}, minmax(0, 1fr))`;
    for (const button of document.querySelectorAll('[data-layout]')) {
    // Only the layouts this deployment has panes for.
    if (!LAYOUTS[button.dataset.layout]) {
      button.remove();
      continue;
    }
      const across = LAYOUTS[button.dataset.layout];
      const n = across.reduce((a, b) => a + b, 0);
      button.title = n === 1 ? 'One pane' : across.length === 1 ? `${n} side by side` : `${n} panes: ${across.join(' over ')}`;
      button.classList.toggle('active', n === state.layout);
    }
    // Ten to a row at most, and the rows even: sixteen are eight over eight.
    const counts = $('.mux-counts');
    if (counts) counts.style.gridTemplateColumns = `repeat(${Math.ceil(PANES / Math.ceil(PANES / 10))}, minmax(0, 1fr))`;
    renderPages();
    for (const button of document.querySelectorAll('[data-kind]')) {
      const on = button.dataset.kind === state.newKind
        && (button.dataset.kind !== 'terminal' || agentOf(button.dataset.agent) === state.newAgent);
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    }

    // Frames are moved, never rebuilt: rebuilding one reloads what is in it, which
    // for a terminal costs a reconnect and a redraw.
    const keep = new Set();
    visiblePanes().forEach((pane, at) => {
      const index = state.first + at;
      if (!pane.el) buildPane(pane, index);
      keep.add(pane.el);
      const body = $('.mux-pane-body', pane.el);
      if (pane.cwd) {
        if (!pane.frame) {
          pane.frame = document.createElement('iframe');
          pane.frame.className = 'mux-frame';
          pane.frame.title = `Pane ${index + 1}: ${kindLabel(pane.kind)}`;
          // A terminal and the browser paste. A frame gets nothing unless asked.
          pane.frame.allow = 'clipboard-read; clipboard-write';
          pane.src = pane.src || frameSrc(pane);
          // Only a pane somebody just opened starts a session. One put back on screen
          // — a reload, a bigger layout, another page, another device's change — is
          // there to show what is still running, so it only joins (`join=1`); with
          // nothing to join it says so, and the pane is emptied: see term-absent.
          pane.frame.src = KINDS.includes(pane.kind) && !pane.fresh ? `${pane.src}&join=1` : pane.src;
          pane.fresh = false;
          pane.joined = false;
          body.prepend(pane.frame);
        }
        $('.mux-placeholder', body)?.remove();
      } else {
        pane.frame = null;
        const hidden = new Set([...pane.spares, ...pane.kept].map((k) => k.frame));
        for (const el of [...body.children]) if (!hidden.has(el)) el.remove();
        body.prepend(placeholder(index));
      }
      pane.el.style.order = String(at);
      pane.el.style.gridColumn = `span ${spans[at]}`;
      if (pane.el.parentNode !== grid) grid.appendChild(pane.el);
      paintPane(pane);
    });
    for (const el of [...grid.children]) if (!keep.has(el)) el.remove();
    if (state.full && !(keep.has(state.full.el) && state.full.cwd)) leaveFull();
    renderTabs();
  }

  /** The phone's bar: a tab per pane, since only one of them is on screen. */
  function renderTabs() {
    const bar = $('#mux-tabs');
    if (!bar) return;
    const tabs = visiblePanes().map((pane, at) => {
      const index = state.first + at;
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'mux-tab';
      tab.classList.toggle('active', index === state.focus);
      tab.classList.toggle('attention', pane.attention);
      tab.setAttribute('aria-pressed', String(index === state.focus));
      const dot = pane.attention ? 'attention' : pane.busy ? 'working' : pane.trouble ? 'trouble' : pane.cwd ? 'live' : 'idle';
      tab.innerHTML = `<span class="mux-dot ${dot}"></span><span class="mux-tab-text"></span>`;
      const where = isBrowser(pane) ? 'Browser' : pane.project
        ? `${projectTitle(pane.project)} · ${pane.slot ? `slot ${pane.slot}` : 'main'}${kindMark(pane.kind)}`
        : isSession(pane) ? pane.session
        : 'empty';
      $('.mux-tab-text', tab).textContent = `${index + 1} · ${where}`;
      tab.title = pane.title || where;
      tab.addEventListener('click', () => focusPane(index, { input: false }));
      return tab;
    });
    bar.replaceChildren(...tabs);
    if (phone()) bar.children[state.focus - state.first]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  // --- the drawer, on a phone ------------------------------------------------
  function openSide() {
    document.body.classList.add('side-open');
    $('#mux-menu')?.setAttribute('aria-expanded', 'true');
  }
  function closeSide() {
    document.body.classList.remove('side-open');
    $('#mux-menu')?.setAttribute('aria-expanded', 'false');
  }

  /*
   * A tmux session can hold several windows and shows one, so a session named after
   * its Claude may well be showing a shell. A tab for each, when there is a choice.
   */
  function paintWindows(pane) {
    const el = pane.el && $('.mux-windows', pane.el);
    if (!el) return;
    // The tasks are read for a session's pane, or for the sidebar; else they are old.
    const task = isTerm(pane.kind) && pane.cwd && (isSession(pane) || listsTasks())
      ? state.tasks?.find((t) => t.session && t.session === sessionOf(pane)) : null; // none yet while the page loads
    const windows = FEATURES.windows ? task?.windows || [] : [];
    el.hidden = windows.length < 2;
    // Redrawn only when it changed: a poll must not take a tab from under a press.
    const drawn = JSON.stringify(el.hidden ? [] : windows);
    if (el.dataset.drawn === drawn) return;
    el.dataset.drawn = drawn;
    const claudes = windows.filter((w) => w.claude).length;
    el.replaceChildren(...(el.hidden ? [] : windows).map((win) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'mux-window';
      tab.textContent = win.claude ? (claudes > 1 && win.title) || 'Claude' : win.name;
      tab.title = `Show ${win.title || tab.textContent} here, and wherever else this session is open`;
      tab.setAttribute('aria-pressed', String(win.active));
      tab.addEventListener('click', () => showWindow(pane, task.session, win.id));
      return tab;
    }));
  }

  async function showWindow(pane, session, id) {
    const mark = () => {
      tasksEpoch += 1; // an answer already on its way has the window before this one
      for (const w of state.tasks?.find((t) => t.session === session)?.windows || []) w.active = w.id === id;
      paintWindows(pane);
    };
    mark();
    focusPane(state.panes.indexOf(pane));
    try {
      const res = await api('/api/tasks/window', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session, window: id }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `server returned ${res.status}`);
      mark();
    } catch (err) {
      tasksEpoch += 1;
      toast(`Could not switch: ${err.message}`);
      pollTasks();
    }
  }

  function paintPane(pane) {
    const el = pane.el;
    if (!el) return;
    const index = state.panes.indexOf(pane);
    el.classList.toggle('focused', index === state.focus);
    el.classList.toggle('attention', pane.attention);
    el.classList.toggle('is-empty', !pane.cwd);
    el.dataset.kind = pane.kind;
    const dot = $('.mux-dot', el);
    dot.className = `mux-dot ${pane.attention ? 'attention' : pane.busy ? 'working' : pane.trouble ? 'trouble' : pane.cwd ? 'live' : 'idle'}`;
    $('.mux-pane-label', el).textContent = isBrowser(pane) ? `${index + 1} · Browser` : pane.project
      ? `${index + 1} · ${projectTitle(pane.project)} · ${slotLabel(pane.slot)} ·${kindMark(pane.kind)}`
      : isSession(pane) ? `${index + 1} · ${pane.session} ·${kindMark('terminal')}` : `${index + 1}`;
    const untitled = { terminal: `${AGENTS[pane.agent] || 'Claude'} in a terminal`, shell: 'Shell', session: 'A terminal', browser: 'Chrome on the box' }[pane.kind];
    const title = $('.mux-pane-title', el);
    title.textContent = pane.title || (pane.cwd ? untitled : '');
    const nameable = canRename(pane);
    title.classList.toggle('can-rename', nameable);
    title.title = nameable ? `${pane.title} — click to rename` : pane.title || '';
    if (nameable) {
      title.tabIndex = 0;
      title.setAttribute('role', 'button');
    } else {
      title.removeAttribute('tabindex');
      title.removeAttribute('role');
    }
    // Which Claude account the terminal is on, when this box manages two.
    paintAccount($('.mux-account', el), pane.kind === 'terminal' && pane.cwd
      ? placesOf(pane.project).find((p) => p.cwd === pane.cwd)?.account : null);
    const sub = $('.mux-pane-sub', el);
    sub.textContent = pane.sub || '';
    // The terminal's connection is said here, so that nothing lies over the terminal.
    sub.classList.toggle('busy', Boolean(pane.waiting));
    sub.classList.toggle('trouble', pane.trouble);
    paintWindows(pane);
    for (const b of el.querySelectorAll('.mux-pane-btn')) b.hidden = !pane.cwd;
    // A shell has no Claude to listen to or replace; its way back is the kind button.
    $('[data-act="shell"]', el).hidden = !pane.cwd || pane.kind !== 'terminal';
    $('[data-act="listen"]', el).hidden = !pane.cwd || pane.kind === 'shell';
    $('[data-act="run"]', el).hidden = !pane.cwd || pane.kind !== 'terminal';
    $('[data-act="attach"]', el).hidden = !pane.cwd || !isTerm(pane.kind);
    $('[data-act="font"]', el).hidden = !pane.cwd || !isTerm(pane.kind);
    // An empty pane swaps too: that is how something moves into it.
    $('[data-act="swap"]', el).hidden = false;
    // ⋯ holds Swap in a narrow pane, so it is there whenever Swap is.
    $('[data-act="more"]', el).hidden = false;
    // The browser has no slot to switch, start in or run a command in: it keeps the
    // link for another device and the close.
    if (isBrowser(pane)) {
      for (const b of el.querySelectorAll('.mux-pane-btn')) b.hidden = !['phone', 'full', 'swap', 'close', 'more'].includes(b.dataset.act);
    }
    const full = state.full === pane;
    el.classList.toggle('full', full);
    $('[data-act="back"]', el).hidden = !full;
    $('[data-act="full"]', el).hidden = !pane.cwd || full;
    // A shell's way back: the slot's agent.
    const kind = $('[data-act="kind"]', el);
    const running = pane.kind === 'shell' ? runningAgent(pane) : null;
    const back = running || 'claude';
    kind.textContent = pane.kind === 'shell' ? AGENTS[back] : '';
    kind.title = pane.kind !== 'shell' ? ''
      : running
        ? `Show this slot's ${AGENTS[back]} terminal here instead — the shell keeps running`
        : 'Start Claude in this slot\'s terminal here instead — the shell keeps running';
    if (pane.kind !== 'shell') kind.hidden = true;
    // Two agents cannot share a slot's session, so Codex is offered only when none runs.
    $('[data-act="codex"]', el).hidden = !pane.cwd || pane.kind !== 'shell' || Boolean(running);
    const note = $('.mux-pane-note', el);
    note.textContent = pane.note;
    note.classList.toggle('hidden', !pane.note);
    renderTabs();
  }

  /**
   * The overlay's sheet, aimed at this pane's slot: whichever conversation in it was
   * written to last — which is the CLI in its terminal. Called straight from the click, because the overlay has to unlock
   * audio inside the gesture or a phone will not play the read.
   */
  function listen(pane) {
    if (!pane.cwd) return;
    if (typeof window.cmoHost?.open !== 'function') {
      toast('Read aloud is still loading — try again in a moment.');
      return;
    }
    window.cmoHost.open({ cwd: pane.dir || pane.cwd, sessionId: pane.conversation || null, agent: agentOf(pane.agent) });
  }

  /**
   * A link to this pane for another device: a terminal opens as a page of its own, on
   * the same tmux session.
   */
  async function copyPhoneLink(pane) {
    let url;
    if (isBrowser(pane)) {
      url = `${location.origin}/chat/browser`;
    } else if (isSession(pane)) {
      url = `${location.origin}/chat/term?${new URLSearchParams({ session: pane.session })}`;
    } else {
      const q = new URLSearchParams({ project: pane.project, slot: String(pane.slot || 0) });
      if (pane.kind === 'shell') q.set('kind', 'shell');
      url = `${location.origin}/chat/term?${q}`;
    }
    try {
      await navigator.clipboard.writeText(url);
      const where = `${pane.project}${pane.slot ? `/slot-${pane.slot}` : ''}`;
      toast(pane.kind === 'terminal'
        ? `Link copied. From any terminal, \`cc ${where}\` is the same session.`
        : pane.kind === 'shell'
          ? `Link copied. From any terminal, \`tmux attach -t =shell-${where}\` is the same shell.`
          : 'Link copied.');
    } catch {
      window.prompt('Open this on the other device:', url);
    }
  }

  // --- what the frames say --------------------------------------------------
  // How long a pane from another device is given for its session to start there.
  const ARRIVAL_MS = 15000;
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin) return;
    const msg = e.data;
    if (msg?.source !== 'triplec-term') return;
    if (msg.type === 'spare-ready') {
      for (const p of state.panes) {
        const spare = p.spares.find((s) => s.frame.contentWindow === e.source);
        if (spare) spare.ready = true;
        // Already put to use, before it had loaded.
        else if (p.frame?.contentWindow === e.source) e.source.postMessage({ type: 'open', src: p.src }, location.origin);
      }
      return;
    }
    const keeper = state.panes.find((p) => p.kept.some((k) => k.frame.contentWindow === e.source));
    if (keeper) {
      const entry = keeper.kept.find((k) => k.frame.contentWindow === e.source);
      if (msg.type !== 'term-state') return;
      // Over: opening it again starts afresh.
      if (msg.status === 'ended' || msg.status === 'error') dropKept(keeper, entry);
      else Object.assign(entry, { sub: msg.text || '', trouble: msg.status === 'reconnecting', waiting: Boolean(msg.busy) });
      return;
    }
    const pane = visiblePanes().find((p) => p.frame && p.frame.contentWindow === e.source);
    if (!pane) return;
    if (msg.type === 'pane-focus') {
      const index = state.panes.indexOf(pane);
      // Not handing the keyboard over: this click may be selecting text.
      if (index !== state.focus || pane.attention) focusPane(index, { input: false });
      return;
    }

    if (msg.type === 'term-absent') {
      // A pane put back on screen whose session is over: empty, rather than a new
      // session nobody asked for. One another device put here a moment ago may be
      // that device's, still starting, so it is asked again before it is given up.
      if (Date.now() - pane.arrived < ARRIVAL_MS) {
        const { frame } = pane;
        setTimeout(() => {
          if (pane.frame !== frame) return;
          frame.remove();
          pane.frame = null;
          if (onScreen(state.panes.indexOf(pane))) renderGrid();
        }, 2000);
        return;
      }
      closePane(state.panes.indexOf(pane));
      return;
    }

    if (msg.type === 'term-state') {
      pane.sub = msg.text || '';
      if (msg.status === 'attached') pane.joined = true;
      else if (msg.status === 'ended' || msg.status === 'error') pane.joined = false;
      // A session that was already running is whatever agent it is, not the one asked for.
      if (pane.kind === 'terminal' && AGENTS[msg.agent] && msg.agent !== pane.agent) {
        pane.agent = msg.agent;
        save();
      }
      pane.trouble = msg.status === 'error' || msg.status === 'reconnecting';
      pane.waiting = Boolean(msg.busy);
      paintPane(pane);
      // Claude exiting in a slot resets it (see resetSlot), so the title goes too.
      if (msg.status === 'ended' && pane.slot && pane.kind === 'terminal') {
        pane.title = '';
        pane.talk = null;
        save();
      }
      // A terminal started or ended changes what its slot row says.
      if (pane.project && (msg.status === 'attached' || msg.status === 'ended')) loadSlots(pane.project);
    } else if (msg.type === 'term-bell' && !watched(pane)) {
      // The CLI rings when it wants a person; so do most things run in a terminal.
      flag(pane.cwd, pane);
    }
  });

  // --- managing projects ----------------------------------------------------
  /*
   * Adding, inspecting and removing projects. This lived first in the chat's New
   * chat screen and its project sheet (the chat is gone now), over the same routes:
   * /api/projects (create), /api/projects/clone,
   * /api/github/repos, /api/project-status and /api/projects/remove. Every check
   * that matters — a name that is safe, a folder that is not already there, work
   * that exists nowhere but this machine — is the server's; what these dialogs
   * show is a courtesy.
   */
  const addSheet = $('#mux-add-sheet');
  const projectSheet = $('#mux-project-sheet');
  let sheetProject = null;

  function openAddSheet() {
    closeSide();
    $('#mux-repo-picker').innerHTML = '';
    $('#mux-clone-status').textContent = '';
    $('#mux-project-status').textContent = '';
    addSheet.classList.remove('hidden');
    $('#mux-input-clone').focus();
  }
  const closeAddSheet = () => addSheet.classList.add('hidden');

  /** A project that just arrived: in the list, opened out, and something running in it. */
  async function arrivedProject(project, how) {
    closeAddSheet();
    toast(how, 5000);
    state.expanded.add(project.name);
    save();
    await loadProjects();
    if (projectByName(project.name)) newInFreeSlot(project.name);
  }

  /**
   * Deliberately no client-side timeout: a large repository takes minutes to clone
   * on a small box, and abandoning the request would leave a clone still running
   * server-side that nobody is watching. The server's own git timeout is the bound.
   */
  async function cloneRepo(repo) {
    if (!repo) return;
    const status = $('#mux-clone-status');
    status.textContent = `Cloning ${repo}… a large repository can take a few minutes.`;
    try {
      const res = await api('/api/projects/clone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'clone failed');
      status.textContent = '';
      $('#mux-input-clone').value = '';
      $('#mux-repo-picker').innerHTML = '';
      await arrivedProject(data.project, `Cloned ${repo}.`);
    } catch (err) {
      status.textContent = err.message;
    }
  }

  async function browseRepos() {
    const picker = $('#mux-repo-picker');
    picker.innerHTML = '<div class="empty">Loading your repositories…</div>';
    try {
      const res = await api('/api/github/repos');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'could not list repositories');
      if (!data.repos?.length) {
        picker.innerHTML = '<div class="empty">No repositories visible to this GitHub token.</div>';
        return;
      }
      picker.innerHTML = '';
      for (const repo of data.repos) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'row repo-row';
        const tags = (repo.private ? '<span class="repo-tag">private</span>' : '')
          + (repo.present ? '<span class="repo-tag">already here</span>' : '');
        row.innerHTML = `<div class="row-main">
            <div class="row-title">${escapeHtml(repo.slug)}${tags}</div>
            <div class="row-sub">${escapeHtml(repo.description || 'No description')}</div>
          </div>`;
        row.addEventListener('click', () => {
          // Cloning over an existing folder is refused server-side; this saves the trip.
          if (repo.present) {
            toast(`"${repo.name}" is already a project here.`);
            return;
          }
          $('#mux-input-clone').value = repo.slug;
          cloneRepo(repo.slug);
        });
        picker.appendChild(row);
      }
    } catch (err) {
      picker.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
    }
  }

  async function createProject(name) {
    const status = $('#mux-project-status');
    if (!name) return;
    const github = $('#mux-opt-github').checked;
    status.textContent = github ? 'Creating folder, git repo and GitHub remote…' : 'Creating…';
    try {
      const res = await api('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, github, private: $('#mux-opt-private').checked }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'could not create the project');
      // A local repo whose remote failed is a different result from a fully wired
      // project, and opening a pane over it would hide that.
      const failed = (data.project.steps || []).filter((s) => !s.ok);
      if (failed.length) {
        status.textContent = `Created "${name}", but `
          + failed.map((s) => `${s.step} failed: ${s.error || 'unknown'}`).join('; ');
        await loadProjects();
        return;
      }
      status.textContent = '';
      $('#mux-input-project').value = '';
      const repo = (data.project.steps || []).find((s) => s.step === 'github' && s.ok);
      await arrivedProject(data.project, repo?.url ? `Created "${name}" and pushed to ${repo.url}` : `Created "${name}".`);
    } catch (err) {
      status.textContent = err.message;
    }
  }

  function closeProjectSheet() {
    projectSheet.classList.add('hidden');
    sheetProject = null;
  }

  async function openProjectSheet(project) {
    closeSide();
    sheetProject = project;
    $('#mux-project-title').textContent = projectTitle(project.name);
    $('#mux-project-body').textContent = 'Checking the repository…';
    const btn = $('#mux-project-remove');
    btn.classList.add('hidden');
    btn.disabled = false;
    const discard = $('#mux-project-discard');
    discard.classList.add('hidden');
    discard.disabled = false;
    projectSheet.classList.remove('hidden');
    try {
      const res = await api(`/api/project-status?name=${encodeURIComponent(project.name)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'could not read the project');
      // Closed, or opened on another project, while this was in flight.
      if (sheetProject?.name !== project.name) return;
      renderProjectFacts(data.status);
    } catch (err) {
      if (sheetProject?.name === project.name) $('#mux-project-body').textContent = err.message;
    }
  }

  function factList(facts) {
    return `<ul class="fact-list">${facts.map((f) => `<li class="${f.atRisk ? 'at-risk' : ''}">`
      + `<span>${escapeHtml(f.label)}</span><span>${escapeHtml(f.value)}</span></li>`).join('')}</ul>`;
  }

  /** What one repository holds, in the order that matters if the folder disappears. */
  function repoFacts(repo) {
    const facts = [];
    const add = (label, value, atRisk = false) => facts.push({ label, value, atRisk });
    add('Branch', repo.hasCommits ? repo.branch || 'unknown' : 'no commits yet');
    add('Remote', repo.remote ? repo.remote.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '') : 'none', !repo.remote);
    add('Uncommitted changes', repo.dirty ? `${repo.dirty} (will be committed)` : 'none');
    // Every branch, not only the one named above, so say how many they are spread over.
    const on = repo.unpushedBranches?.length || 0;
    add('Unpushed commits', repo.unpushed
      ? `${repo.unpushed}${on > 1 ? ` on ${on} branches` : ''} (will be pushed)` : 'none');
    if (repo.stashes) add('Stashes', `${repo.stashes} — not pushed by anything`, true);
    if (repo.ignored?.length) {
      add('Not in git', repo.ignored.join(', ') + (repo.ignoredMore ? `, and ${repo.ignoredMore} more` : ''), true);
    }
    return facts;
  }

  function renderProjectFacts(status) {
    const repos = status.repos || [];
    let body = '';
    if (!repos.length) body += factList([{ label: 'Git', value: 'not a repository', atRisk: true }]);
    else if (repos.length === 1 && !repos[0].dir) body += factList(repoFacts(repos[0]));
    else for (const repo of repos) {
      body += `<h3 class="repo-heading">${escapeHtml(repo.dir || 'project root')}</h3>${factList(repoFacts(repo))}`;
    }
    const tail = [];
    // The rows above are each repository's own checkout. Nothing commits a slot's.
    if (status.worktrees?.length) {
      tail.push({
        label: SLOT_TERMINALS ? 'Uncommitted in slots' : 'Uncommitted in worktrees',
        value: status.worktrees.map((w) => `${w.name} (${w.dirty})`).join(', '),
        atRisk: true,
      });
    }
    // Claude or Codex still running in the project or a slot: deleting it would leave
    // them standing in a folder that is gone, so the server refuses until forced.
    if (status.agents) tail.push({ label: 'Agents running', value: String(status.agents), atRisk: true });
    tail.push({ label: 'Conversation history', value: `${status.transcripts ?? 0} kept after deleting` });
    body += factList(tail);
    body += `<p class="hint" style="margin-top:14px">Commits and pushes ${
      repos.length > 1 ? 'every repository above, checks each remote' : 'everything, checks the remote'
    } really has it, then deletes the folder — slots included — from this machine. Conversation history stays.</p>`
      + '<h3 class="repo-heading">Add a repository</h3>'
      + '<form id="mux-form-add-repo" class="inline-form">'
      + '<input id="mux-input-add-repo" type="text" placeholder="owner/repo" autocomplete="off" '
      + 'autocapitalize="none" autocorrect="off" spellcheck="false" required>'
      + '<button type="submit">Clone in</button></form>'
      + '<p class="hint" id="mux-add-repo-status">Clones it into this project, beside what is already here.</p>';
    const ws = sheetProject?.workspace;
    if (ws) {
      body += `<p class="hint">${WS.An} of ${escapeHtml(ws.parent)}: its own clone${
        ws.branch ? ` on ${escapeHtml(ws.branch)}` : ''}${SLOT_TERMINALS ? ', with its own slots' : ''}. Deleting it leaves ${escapeHtml(ws.parent)} as it is.</p>`;
    } else {
      const have = state.projects.filter((p) => p.workspace?.parent === sheetProject?.name).length;
      // At the limit the form could only be refused, so say so in its place.
      if (have + 1 >= LIMITS.workspaces) {
        body += `<h3 class="repo-heading">New ${WS.one}</h3>`
          + `<p class="hint" id="mux-workspace-status">No room for another: ${escapeHtml(sheetProject.name)} and its ${
            have} ${have === 1 ? WS.one : WS.many} make ${have + 1} clones, and the limit here is ${LIMITS.workspaces}. ${
            ''}Delete ${WS.an}, or raise <code>mux.workspaces</code> on the box page.</p>`;
      } else body += `<h3 class="repo-heading">New ${WS.one}</h3>`
        + '<form id="mux-form-workspace" class="inline-form mux-workspace-form">'
        + `<input id="mux-input-workspace" type="text" placeholder="${WS.One} A" maxlength="40" autocomplete="off" required>`
        + '<input id="mux-input-workspace-branch" type="text" placeholder="branch (optional)" autocomplete="off" '
        + 'autocapitalize="none" autocorrect="off" spellcheck="false">'
        + '<button type="submit">Create</button></form>'
        + `<p class="hint" id="mux-workspace-status">${SLOT_TERMINALS
          ? `Another full clone of this repository, with its own main checkout and ${LIMITS.slots} slots — one per `
            + 'orchestrated task. Its slots branch from the branch you give, or the default one. '
          : 'Another full clone of this repository, with a terminal of its own, on the branch you give or the default one. '
        }${have + 1} of ${LIMITS.workspaces} in use.</p>`;
    }
    $('#mux-project-body').innerHTML = body;
    $('#mux-form-add-repo').addEventListener('submit', addRepoToProject);
    $('#mux-form-workspace')?.addEventListener('submit', createWorkspace);
    // Without retire the server has no delete route, so a button would only ever
    // answer "not found". Say where it is switched on instead.
    if (installFeatures?.retire === false) {
      $('#mux-project-body').insertAdjacentHTML('beforeend', '<p class="hint">Deleting projects is off on this '
        + 'machine. Turn on <code>features.retire</code> in the TripleC config to delete from here.</p>');
      return;
    }
    const btn = $('#mux-project-remove');
    btn.textContent = 'Push & delete from this machine';
    btn.onclick = () => removeProject(false);
    btn.classList.remove('hidden');
    const discard = $('#mux-project-discard');
    discard.textContent = 'Delete without pushing';
    discard.onclick = () => confirmDiscard(status);
    discard.classList.remove('hidden');
  }

  /**
   * What only this machine holds, in one line, for the confirmation before a
   * delete that pushes nothing. Empty when nothing would be lost but ignored files.
   */
  /** From /api/features once it answers; null until then, which shows everything. */
  let installFeatures = null;

  function localOnly(status) {
    const parts = [];
    const sum = (key) => (status.repos || []).reduce((n, r) => n + (r[key] || 0), 0);
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const unpushed = sum('unpushed');
    const dirty = sum('dirty') + (status.worktrees || []).reduce((n, w) => n + w.dirty, 0);
    const stashes = sum('stashes');
    if (unpushed) parts.push(plural(unpushed, 'unpushed commit'));
    if (dirty) parts.push(plural(dirty, 'uncommitted change'));
    if (stashes) parts.push(plural(stashes, 'stash'));
    if (!(status.repos || []).length) parts.push('every file — it is not a git repository');
    return parts.join(', ');
  }

  /**
   * Delete without pushing is a second, deliberate press: the first one only says
   * what goes with the folder. It never falls out of a failed push — that path
   * keeps its own "Delete anyway" — so choosing to lose work is always a choice.
   */
  function confirmDiscard(status) {
    const discard = $('#mux-project-discard');
    const lost = localOnly(status);
    $('#mux-project-remove').classList.add('hidden');
    $('#mux-project-body').innerHTML = `<p style="color:var(--accent);margin:0 0 12px">${
      lost ? `This loses ${escapeHtml(lost)}.` : 'Nothing here is unpushed.'}</p>`
      + '<p class="hint" style="margin:0">Nothing is committed or pushed. The folder and its slots are '
      + 'deleted from this machine; GitHub keeps whatever it already has. Conversation history stays.</p>';
    discard.textContent = lost ? 'Delete, losing that work' : 'Delete from this machine';
    discard.classList.remove('subtle');
    discard.classList.add('danger');
    discard.onclick = () => removeProject(false, { discard: true });
  }

  async function addRepoToProject(e) {
    e.preventDefault();
    const project = sheetProject;
    const input = $('#mux-input-add-repo');
    const status = $('#mux-add-repo-status');
    const repo = input.value.trim();
    if (!project || !repo) return;
    input.disabled = true;
    status.textContent = `Cloning ${repo} into ${project.name}… this can take a few minutes.`;
    try {
      const res = await api('/api/projects/clone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo, into: project.name }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'could not clone that repository');
      say(`Cloned ${repo} into "${project.name}".`);
      await loadProjects();
      // Re-read, so the new repository appears in the facts: the confirmation it landed.
      if (sheetProject?.name === project.name) await openProjectSheet(project);
    } catch (err) {
      input.disabled = false;
      status.textContent = err.message;
    }
  }

  /** Make a feature and show it. Where slots are not for opening, its terminal is opened too. */
  async function makeWorkspace(project, name, branch) {
    const res = await api('/api/projects/add-workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: project.name, name, branch }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `could not make the ${WS.one}`);
    const failed = (data.project.steps || []).filter((s) => !s.ok).map((s) => `${s.step}: ${s.error}`);
    hideToast();
    (failed.length ? toast : say)(
      `${WS.One} "${name}" is ready${failed.length ? ` — but ${failed.join('; ')}` : ''}.`, failed.length ? 8000 : 4000);
    state.expanded.add(data.project.name);
    save();
    closeProjectSheet();
    await loadProjects();
    // Not through startIn, which clears the toast that says what failed.
    const place = SLOT_TERMINALS ? null : placesOf(data.project.name)[0];
    if (place) openIn(freePane(), { kind: 'terminal', project: data.project.name, slot: 0, cwd: place.cwd });
  }

  async function createWorkspace(e) {
    e.preventDefault();
    const project = sheetProject;
    const input = $('#mux-input-workspace');
    const branchInput = $('#mux-input-workspace-branch');
    const status = $('#mux-workspace-status');
    const name = input.value.trim();
    const branch = branchInput.value.trim();
    if (!project || !name) return;
    input.disabled = true;
    branchInput.disabled = true;
    status.textContent = `Cloning ${project.name} for "${name}"${SLOT_TERMINALS ? ' and making its slots' : ''}… this can take a few minutes.`;
    try {
      await makeWorkspace(project, name, branch);
    } catch (err) {
      input.disabled = false;
      branchInput.disabled = false;
      status.textContent = err.message;
    }
  }

  async function removeProject(force, { discard = false } = {}) {
    const project = sheetProject;
    if (!project) return;
    const btn = $(discard ? '#mux-project-discard' : '#mux-project-remove');
    const other = $(discard ? '#mux-project-remove' : '#mux-project-discard');
    const body = $('#mux-project-body');
    const previous = btn.textContent;
    btn.disabled = true;
    other.classList.add('hidden');
    btn.textContent = force || discard ? 'Deleting…' : 'Committing, pushing, verifying…';
    try {
      const res = await api('/api/projects/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: project.name, force, discard }),
      });
      const data = await res.json();
      // 409 is a refusal: something exists only on this machine. Say what, and make
      // overriding a separate, deliberate second press rather than a retry.
      if (res.status === 409) {
        body.innerHTML = `<p style="color:var(--accent);margin:0 0 12px">${escapeHtml(data.error)}</p>`
          + '<p class="hint" style="margin:0">Deleting now would lose that. Fix it from a terminal in '
          + 'this project, or override — the folder goes away either way.</p>';
        btn.disabled = false;
        btn.textContent = 'Delete anyway, losing that work';
        btn.onclick = () => removeProject(true, { discard });
        return;
      }
      if (!res.ok) throw new Error(data.error || 'could not remove the project');
      closeProjectSheet();
      toast(discard
        ? `Deleted "${project.name}" from this machine without pushing.`
        : force
          ? `Deleted "${project.name}" — forced, so check GitHub before relying on it.`
          : `Pushed and deleted "${project.name}".`, 5000);
      // Panes in the project or its slots now point at a folder that is gone.
      const inside = (cwd) => cwd === project.path || cwd?.startsWith(`${project.path}/`);
      state.panes.forEach((pane, i) => {
        if (pane.project === project.name || inside(pane.cwd)) closePane(i);
      });
      state.expanded.delete(project.name);
      state.slots.delete(project.name);
      save();
      await loadProjects();
      renderSidebar();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = previous;
      if (!discard) other.classList.remove('hidden');
      toast(err.message, 5000);
    }
  }

  $('#mux-new-project').addEventListener('click', openAddSheet);
  for (const el of document.querySelectorAll('[data-close-add]')) el.addEventListener('click', closeAddSheet);
  for (const el of document.querySelectorAll('[data-close-project]')) el.addEventListener('click', closeProjectSheet);
  $('#mux-form-clone').addEventListener('submit', (e) => {
    e.preventDefault();
    cloneRepo($('#mux-input-clone').value.trim());
  });
  $('#mux-browse-repos').addEventListener('click', browseRepos);
  $('#mux-form-project').addEventListener('submit', (e) => {
    e.preventDefault();
    createProject($('#mux-input-project').value.trim());
  });

  // --- chrome ---------------------------------------------------------------
  function toast(message, ms = 3600) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.add('hidden'), ms);
  }
  /** A toast that something started or finished: `mux.show.progress` turns these off. */
  function say(message, ms) {
    if (SHOW.progress) toast(message, ms);
  }
  function hideToast() {
    clearTimeout(toast.timer);
    $('#toast').classList.add('hidden');
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  function paintAlerts() {
    $('#mux-alerts').textContent = `Desktop alerts: ${state.alerts ? 'on' : 'off'}`;
  }

  // --- where a push notification lands --------------------------------------
  /*
   * This device's choice between the editor and the mux, for a tapped notification.
   *
   * Kept where the service worker reads it at the moment of the tap — a cache entry,
   * not localStorage, which a worker cannot see. Same name and key as `opens` in
   * pwa/sw.js and the overlay's switch; the three are one setting.
   */
  const PREFS_CACHE = 'triplec-prefs';
  const OPENS_KEY = '/chat/prefs/notification-opens';

  async function readOpens() {
    try {
      const value = (await (await (await caches.open(PREFS_CACHE)).match(OPENS_KEY))?.text())?.trim();
      return value === 'editor' ? 'editor' : 'mux';
    } catch {
      return 'mux';
    }
  }

  async function writeOpens(value) {
    const cache = await caches.open(PREFS_CACHE);
    await cache.put(OPENS_KEY, new Response(value === 'mux' ? 'mux' : 'editor', { headers: { 'Content-Type': 'text/plain' } }));
  }

  async function paintOpens() {
    const button = $('#mux-opens');
    if (!button) return;
    if (!('caches' in window)) {
      button.hidden = true;
      return;
    }
    button.dataset.opens = await readOpens();
    button.textContent = `Notifications open: ${button.dataset.opens === 'mux' ? 'the Mux' : 'the editor'}`;
  }

  $('#mux-opens')?.addEventListener('click', async () => {
    const next = $('#mux-opens').dataset.opens === 'mux' ? 'editor' : 'mux';
    try {
      await writeOpens(next);
    } catch (err) {
      toast(`Couldn't save that on this device: ${err.message}`);
      return;
    }
    await paintOpens();
    toast(next === 'mux'
      ? 'Tapping a notification on this device now opens its slot here, in the Mux.'
      : 'Tapping a notification on this device now opens the project in the editor.');
  });

  /*
   * Arriving from one: `/chat/mux?project=&slot=` from a window the worker opened, or
   * the same address in a message to a mux that was already open. Or, from another page,
   * `/chat/mux?tmux=` with the name of any tmux session.
   *
   * Joins, never starts. The pane already on that place is the one shown: on a phone
   * its tab, on a desktop the focus, and from another page of panes if that is where
   * it is. A place whose terminal is running but is in no pane is opened in a free
   * one (or the focused one); anything else — the conversation is in the editor's
   * panel, or the slot has since been reset — is shown in the sidebar and said in a
   * toast, because a tap starting a second Claude in a checkout is the collision
   * slots exist to prevent.
   *
   * A conversation in a worktree that is no slot is one Claude made for itself, from
   * the terminal in the project's own checkout, so that terminal's pane is its pane.
   *
   * A pane that is already there is shown first, from the address alone. Everything
   * else here is a request, and reading a project's slots is a `git status` in each:
   * seconds on a busy box, all of them spent looking at the pane from last time.
   */
  let arrivals = 0;
  async function arrive({ project, slot, tmux }) {
    const round = ++arrivals;
    let went = tmux ? null : showPlace(project, slot);
    // The panes may be another device's by now, and a phone that slept has the ones
    // from before: look again in the layout as the box has it.
    await layoutFresh();
    if (round !== arrivals) return; // a later tap has its own place to go
    if (went) {
      // Still on screen; or gone, and somebody has since chosen another pane.
      const at = state.panes.indexOf(went);
      const still = at >= 0 && samePlace(went, project, slot);
      if (still ? onScreen(at) : state.focus !== went.arrivedAt) return;
    }
    went = tmux ? null : showPlace(project, slot);
    if (went) return;
    await ready;
    if (round !== arrivals) return;
    if (tmux) {
      await openSession(tmux);
      return;
    }
    if (!project || !projectByName(project)) return;
    state.expanded.add(project);
    await loadSlots(project);
    if (round !== arrivals) return;
    const place = placesOf(project).find((p) => p.n === (slot ?? 0)) || null;
    const where = place && slot !== null ? `${project} · ${slotLabel(place.n)}` : project;
    if (place) {
      // Opened while the slots were being read.
      if (showPlace(project, slot)) return;
      if (place.terminal) {
        closeSide();
        const empty = shownIndex((p) => !p.cwd);
        openIn(empty >= 0 ? empty : state.focus, { kind: 'terminal', project, slot: place.n, cwd: place.cwd });
        return;
      }
    }
    save();
    renderSidebar();
    if (phone()) openSide();
    const row = place && [...document.querySelectorAll('.mux-slot')].find((el) => el.dataset.cwd === place.cwd);
    row?.scrollIntoView?.({ block: 'nearest' });
    toast(`${where}: no terminal to join here — that conversation is in the editor or another terminal.`, 6000);
  }

  /** Is this pane on that place? Its terminal or its shell; no slot is the main checkout. */
  const samePlace = (pane, project, slot) => Boolean(pane.cwd) && isTerm(pane.kind)
    && pane.project === project && (pane.slot || 0) === (slot ?? 0);

  /**
   * Show the pane that is on a place, and answer it; null when none is. The terminal
   * before a shell in the same checkout, since a conversation is in the terminal; then
   * one on screen before one on another page of panes, whose page is shown.
   */
  function showPlace(project, slot) {
    const on = (p) => samePlace(p, project, slot);
    const talks = (p) => on(p) && p.kind === 'terminal';
    const index = [shownIndex(talks), state.panes.findIndex(talks), shownIndex(on), state.panes.findIndex(on)]
      .find((i) => i >= 0);
    if (index === undefined) return null;
    closeSide();
    if (!onScreen(index)) showPanes(state.layout, index);
    focusPane(index, { input: !phone() });
    const pane = state.panes[index];
    pane.arrivedAt = index;
    return pane;
  }

  /** The place an address names, or null when it names none. A notification's `session` is a conversation's id, not a tmux session. */
  function arrivalFrom(search) {
    const q = new URLSearchParams(search);
    // mux.features.links: off, an address naming a tmux session is not one this page follows.
    if (q.get('tmux') && FEATURES.links) return { tmux: q.get('tmux') };
    const project = q.get('project');
    if (!project) return null;
    const n = q.has('slot') ? Number(q.get('slot')) : NaN;
    return { project, slot: Number.isInteger(n) && n >= 0 ? n : null };
  }

  navigator.serviceWorker?.addEventListener?.('message', (event) => {
    const data = event?.data;
    if (!data || data.type !== 'cw-notification-click' || typeof data.url !== 'string') return;
    let url;
    try {
      url = new URL(data.url, location.origin);
    } catch {
      return;
    }
    if (url.origin !== location.origin || !url.pathname.startsWith('/chat/mux')) return;
    const target = arrivalFrom(url.search);
    if (target) arrive(target);
  });

  for (const button of document.querySelectorAll('[data-layout]')) {
    button.addEventListener('click', () => {
      showPanes(Number(button.dataset.layout), state.first);
    });
  }

  /**
   * Put a layout on screen, from a pane on: 3 and 3 shows panes 4-6. Panes that fall
   * off the screen keep their place in the layout, so going back brings them back.
   * What was in them never stopped.
   */
  function showPanes(layout, first, { remote = false } = {}) {
    const before = new Set(visibleRange());
    const wasShown = new Set(visiblePanes().map((p) => p.project));
    state.layout = layout;
    state.first = firstFor(first);
    const now = new Set(visibleRange());
    const hidden = [...before].filter((i) => !now.has(i) && state.panes[i].cwd).length;
    if (hidden && !remote) say(`${hidden} pane${hidden === 1 ? '' : 's'} off screen — still running, and back when you show them again.`);
    for (const [i, pane] of state.panes.entries()) {
      if (now.has(i)) continue;
      pane.el?.remove();
      pane.el = null;
      pane.frame = null;
    }
    if (!now.has(state.focus)) state.focus = state.first;
    // Another device's choice is already saved, by whoever brought it here. Saving
    // this window's panes over it would put back what that device just changed.
    if (remote) saveWindow();
    else save();
    renderGrid();
    renderSidebar();
    // A project just brought on screen has not been polled while it was off it.
    for (const name of new Set(visiblePanes().map((p) => p.project))) {
      if (name && !wasShown.has(name)) loadSlots(name);
    }
  }

  /** Which panes this window shows, for a layout with more than one page of them. */
  function renderPages() {
    const box = $('#mux-pages');
    if (!box) return;
    const starts = pageStarts();
    box.hidden = starts.length < 2;
    box.replaceChildren(...starts.map((s) => {
      const button = document.createElement('button');
      button.type = 'button';
      const last = s + paneCount();
      button.textContent = paneCount() === 1 ? String(s + 1) : `${s + 1}–${last}`;
      button.title = `Show panes ${s + 1} to ${last} in this window — another window can show the rest`;
      button.classList.toggle('active', s === state.first);
      button.setAttribute('aria-pressed', String(s === state.first));
      button.addEventListener('click', () => showPanes(state.layout, s));
      return button;
    }));
  }

  /**
   * Swap what two panes show, one for one: pane 2's terminal to pane 5 and pane 5's
   * to pane 2. Either can be in the other window, which follows. Nothing stops.
   */
  function swapPanes(a, b) {
    if (a === b || a < 0 || b < 0 || a >= PANES || b >= PANES) return;
    const [pa, pb] = [state.panes[a], state.panes[b]];
    for (const pane of [pa, pb]) {
      // A frame cannot move between windows, and moving it within one reloads it
      // anyway, so each pane gets a fresh one where it lands.
      pane.el?.remove();
      pane.el = null;
      pane.frame = null;
    }
    state.panes[a] = pb;
    state.panes[b] = pa;
    save([a, b]);
    renderGrid();
    renderSidebar();
    if (onScreen(b)) focusPane(b);
  }

  function askSwap(pane) {
    const from = state.panes.indexOf(pane);
    const answer = window.prompt(`Swap pane ${from + 1} with which pane (1–${PANES})?`, '');
    if (answer === null) return;
    const to = Number(answer.trim()) - 1;
    if (!Number.isInteger(to) || to < 0 || to >= PANES) {
      toast(`There is no pane ${answer.trim()} — the panes are 1 to ${PANES}.`);
      return;
    }
    swapPanes(from, to);
  }

  window.addEventListener('storage', (e) => {
    if (e.key === STORE_KEY) syncFromStorage(e.newValue);
    // Another window of this browser pressed the Layout switch: it is the device's.
    if (e.key === SYNC_CHOICE_KEY) startSync();
  });

  for (const button of document.querySelectorAll('[data-sync]')) {
    button.addEventListener('click', () => setSync(button.dataset.sync !== 'off', { mine: button.dataset.sync === 'mine' }));
  }

  for (const button of document.querySelectorAll('[data-kind]')) {
    button.addEventListener('click', () => {
      state.newKind = NEW_KINDS.includes(button.dataset.kind) ? button.dataset.kind : 'terminal';
      if (state.newKind === 'terminal') state.newAgent = agentOf(button.dataset.agent);
      save();
      renderGrid();
      renderSidebar();
    });
  }

  $('#mux-menu')?.addEventListener('click', () => {
    if (document.body.classList.contains('side-open')) closeSide();
    else openSide();
  });
  $('#mux-scrim')?.addEventListener('click', closeSide);
  // Back on a desktop width, a drawer left open would be a sidebar with a scrim on it.
  PHONE.addEventListener?.('change', () => {
    if (!phone()) closeSide();
  });

  $('#mux-filter').addEventListener('input', (e) => {
    state.filter = e.target.value.trim();
    renderSidebar();
  });

  $('#mux-alerts').addEventListener('click', async () => {
    if (!('Notification' in window)) {
      toast('This browser has no desktop notifications. The rings and the tab title still say who is waiting.');
      return;
    }
    if (!state.alerts && Notification.permission !== 'granted') {
      const answer = await Notification.requestPermission();
      if (answer !== 'granted') {
        toast('Notifications are blocked for this site — allow them in the browser to turn this on.');
        return;
      }
    }
    state.alerts = !state.alerts;
    paintAlerts();
    save();
  });

  // Alt+1…9 focuses a pane, from anywhere on this page. Inside a frame the
  // terminal has the keyboard, which is where it should be while typing.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !askSheet.classList.contains('hidden')) {
      closeAsk();
      return;
    }
    if (e.key === 'Escape' && !projectSheet.classList.contains('hidden')) {
      closeProjectSheet();
      return;
    }
    if (e.key === 'Escape' && !addSheet.classList.contains('hidden')) {
      closeAddSheet();
      return;
    }
    if (e.key === 'Escape' && document.body.classList.contains('side-open')) {
      closeSide();
      return;
    }
    // Alt+I or Cmd+Shift+A: the focused terminal's message box. Inside a frame the
    // terminal's own page hears it — see term.js.
    if (!e.ctrlKey && ((e.code === 'KeyI' && e.altKey && !e.metaKey && !e.shiftKey)
      || (e.code === 'KeyA' && e.metaKey && e.shiftKey && !e.altKey))) {
      const pane = state.panes[state.focus];
      if (!pane?.frame || !isTerm(pane.kind)) return;
      e.preventDefault();
      pane.frame.contentWindow?.focus();
      pane.frame.contentWindow?.postMessage({ type: 'compose' }, location.origin);
      return;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const n = Number(e.key);
    // Alt+Shift+N swaps the focused pane with pane N; e.key is the digit's shifted
    // character then, so read the key itself.
    if (e.shiftKey) {
      const d = /^Digit([1-9])$/.exec(e.code || '');
      if (d) {
        e.preventDefault();
        swapPanes(state.focus, Number(d[1]) - 1);
      }
      return;
    }
    if (n >= 1 && n <= paneCount()) {
      e.preventDefault();
      focusPane(state.first + n - 1);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    pollTerminals();
    const pane = state.panes[state.focus];
    if (pane?.cwd && pane.attention) focusPane(state.focus);
  });

  // The Browser link: shown only where this box has one (the route answers at all),
  // and opening it in a pane here rather than leaving the mux. A modified click still
  // opens it as a page of its own.
  const browserLink = $('#mux-browser');
  if (browserLink) {
    browserLink.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      openBrowser();
    });
    api('/api/browser/status')
      .then(async (res) => {
        const body = res.ok ? await res.json() : {};
        browserLink.hidden = !(body.installed || body.running);
      })
      .catch(() => {});
  }

  // What this install has. A feature that is off has no routes, so its controls
  // are hidden rather than left to answer 404: the Editor link, and project delete.
  const editorLink = $('#mux-editor');
  api('/api/features')
    .then(async (res) => {
      const body = res.ok ? await res.json() : {};
      installFeatures = body.features || null;
      if (editorLink) editorLink.hidden = installFeatures?.editor === false;
      const tasks = $('#mux-tasks-open');
      if (tasks) tasks.hidden = installFeatures?.admin === false;
    })
    .catch(() => { if (editorLink) editorLink.hidden = false; });

  // --- boot -----------------------------------------------------------------
  load();
  paintAlerts();
  paintOpens();
  // Read once and dropped from the address, so a reload is not a second arrival.
  const arrival = arrivalFrom(location.search);
  if (arrival) history.replaceState(null, '', location.pathname);
  renderGrid();
  // iOS keeps the layout viewport when its keyboard opens, so a terminal's keys
  // would sit under it. On a phone the page is the visible part.
  if (window.visualViewport) {
    const fitView = () => {
      document.body.style.height = phone() ? `${window.visualViewport.height}px` : '';
      if (phone()) window.scrollTo(0, 0);
    };
    window.visualViewport.addEventListener('resize', fitView);
    PHONE.addEventListener?.('change', fitView);
    fitView();
  }
  // A phone opened on an empty pane has nothing to show but the way to something.
  if (phone() && !state.panes[state.focus]?.cwd) openSide();
  // What an arrival waits on: it can only find a slot once the projects are in.
  ready = loadProjects();
  ready.then(pollTerminals);
  ready.then(pollTasks);
  keepSpares();
  pollVersion();
  setInterval(() => {
    if (document.visibilityState === 'visible') pollVersion();
  }, VERSION_POLL_MS);
  if (FEATURES.screens) {
    pollScreens();
    setInterval(() => {
      if (document.visibilityState === 'visible') pollScreens();
    }, SCREENS_POLL_MS);
  }
  if (arrival) arrive(arrival);
  setInterval(() => {
    if (document.visibilityState === 'visible') pollTerminals();
  }, LIVE_POLL_MS);
  pollTasks();
  setInterval(() => {
    if (document.visibilityState === 'visible') pollTasks();
  }, TASKS_POLL_MS);
  pollLoad();
  setInterval(() => {
    if (document.visibilityState === 'visible') pollLoad();
  }, LOAD_POLL_MS);
  setInterval(paintLate, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') pollLoad();
  });
  // The layout the other devices share. Asked again on coming back to the page: a
  // phone that slept has a request that died with the radio, and a day-old layout.
  startSync();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') followLayout();
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') pollSlots();
  }, SLOTS_POLL_MS);
  setInterval(() => {
    if (document.visibilityState === 'visible') loadProjects();
  }, PROJECTS_POLL_MS);

  // For mux-test.js, which drives this in jsdom without a server behind it.
  window.__muxForTest = {
    state, openIn, closePane, focusPane, showPanes, swapPanes, syncFromStorage, syncing, setSync, receiveLayout, layoutPatch, followLayout, flag, renderGrid, renderSidebar, frameSrc, startIn, paneCount,
    newInFreeSlot, newInProject, switchKind, pollTerminals, pollSlots, polledProjects, openSide, closeSide, listen, arrive, arrivalFrom,
    readOpens, writeOpens, openBrowser, openTask, openSession, pollTasks, pollVersion, pollScreens, endSession, groupOf, moveTask,
    api, pending, lateText, lateParts, paintLate, pollLoad, setLastLoad: (v) => { lastLoad = v; },
    openAddSheet, cloneRepo, createProject, openProjectSheet, removeProject, createWorkspace, projectTitle,
  };
})();
