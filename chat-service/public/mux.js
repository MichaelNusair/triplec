/*
 * The mux: TripleC's desktop surface.
 *
 * A laptop with a big screen wants what cmux gives a Mac — every agent down the
 * side with a light that says which one needs you, and several of them on screen at
 * once. This page is that, for this box, in a browser.
 *
 * A pane is one of two things, and both are frames on something that already
 * exists rather than a second implementation of it:
 *
 *   - a chat: the chat app (`/chat/?embed=1`), talking to claude-chat.service over
 *     the same socket the phone uses. Open the phone afterwards and the
 *     conversation is in its list, labelled with its slot, exactly where it was.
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
 * finishes. The chat kind is deprecated — a chat pane says so, with a button across
 * to the terminal — and so is the chat list it comes from (index.html).
 *
 * A project's own checkout takes a terminal, for reading and questions; no chat
 * starts there, and building belongs in a slot.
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
  // served without it (an old server, a test) gets those defaults.
  const LIMITS = (() => {
    const out = { slots: 10, panes: 8, workspaces: 5 };
    const raw = document.querySelector('meta[name="limits"]')?.content || '';
    for (const [, key, n] of raw.matchAll(/(slots|panes|workspaces)=(\d+)/g)) {
      if (Number(n) >= 1) out[key] = Number(n);
    }
    return out;
  })();
  const PANES = LIMITS.panes;
  // A window cannot show more panes than the deployment has, so a layout bigger
  // than that is not offered.
  const LAYOUTS = Object.fromEntries(
    Object.entries({ 1: [1, 1], 2: [2, 1], 3: [3, 1], 4: [2, 2], 6: [3, 2], 8: [4, 2], 12: [4, 3], 16: [4, 4] })
      .filter(([n]) => Number(n) <= PANES),
  );
  const KINDS = ['chat', 'terminal', 'shell'];
  // What a + may open. A chat pane still loads from a saved layout, but none is offered.
  const NEW_KINDS = ['terminal', 'shell'];
  // Both are the terminal page; a shell is the same page asking for `bash` instead.
  const TERM_KINDS = ['terminal', 'shell'];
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
  const LIVE_POLL_MS = 5000;
  const SLOTS_POLL_MS = 15000;
  const PROJECTS_POLL_MS = 60000;
  // A phone: one pane on screen, the sidebar a drawer. The same width app.js calls
  // narrow, and the one mux.css switches at.
  const PHONE = window.matchMedia?.('(max-width: 760px)') || { matches: false };
  const phone = () => PHONE.matches;

  const state = {
    projects: [],              // /api/projects
    loaded: false,             // whether /api/projects has answered once
    slots: new Map(),          // project name -> /api/slots answer
    full: null,                // the pane filling the window, or null; see enterFull
    live: new Map(),           // `${cwd}|${sessionId}` -> { busy }
    busyCwds: new Set(),       // directories with a chat turn in flight, from /api/live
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
      kind: 'chat',    // 'chat' | 'terminal' | 'shell'
      agent: 'claude', // a terminal's: 'claude' | 'codex'
      project: null,   // project name, as /api/slots and /api/projects know it
      slot: null,      // 1-10, or 0 for the project's own checkout
      cwd: null,
      sessionId: null, // a chat's; a terminal is named by its slot
      title: '',
      busy: false,
      sub: '',
      trouble: false,
      attention: false,
      note: '',        // what preparing the slot said, when it kept something
      el: null,
      frame: null,
      src: '',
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
    kind: p.kind, project: p.project, slot: p.slot, cwd: p.cwd, sessionId: p.sessionId, title: p.title,
    ...(p.kind === 'terminal' ? { agent: p.agent } : {}),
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
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify({ layout: state.layout, first: state.first, focus: state.focus }));
    } catch {
      /* this window's view falls back to the laptop's */
    }
  }

  /** A pane as saved, made whole: the browser, a slot, or empty. */
  function paneFrom(s) {
    const pane = emptyPane();
    if (s?.kind === 'browser') Object.assign(pane, { kind: 'browser', cwd: BROWSER_CWD });
    else if (s?.cwd && s?.project) Object.assign(pane, {
      // A layout saved before terminals existed has chats in it, and says nothing.
      kind: KINDS.includes(s.kind) ? s.kind : 'chat',
      project: s.project, slot: Number.isInteger(s.slot) ? s.slot : null,
      cwd: s.cwd, sessionId: s.sessionId || null, title: s.title || '', agent: agentOf(s.agent),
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
    state.layout = LAYOUTS[mine?.layout] ? Number(mine.layout) : LAYOUTS[saved?.layout] ? Number(saved.layout) : LAYOUTS[2] ? 2 : 1;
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
    if (!Array.isArray(saved?.panes)) return;
    let changed = false;
    for (let i = 0; i < PANES; i++) {
      const pane = state.panes[i];
      const next = paneFrom(saved.panes[i]);
      const same = next.kind === pane.kind && next.cwd === pane.cwd
        && (next.kind !== 'chat' || next.sessionId === pane.sessionId);
      if (same) {
        if (next.title && next.title !== pane.title) pane.title = next.title;
        continue;
      }
      pane.el?.remove();
      state.panes[i] = next;
      changed = true;
    }
    if (!changed) return;
    renderGrid();
    renderSidebar();
  }

  const paneCount = () => LAYOUTS[state.layout][0] * LAYOUTS[state.layout][1];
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
  const LATE_MS = 4000;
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
    if (loadInFlight) return;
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

  /** The words for a read that has been out `waited` ms, given the last reading. */
  function lateText(waited, load, now) {
    const head = `Waiting ${seconds(waited)} for the server`;
    if (!load) return `${head}.`;
    const reasons = load.reading.reasons || [];
    const age = now - load.receivedAt;
    if (age > LOAD_STALE_MS) {
      return `${head} — it has answered nothing for ${seconds(age)}.`
        + (reasons.length ? ` Last reading: the machine is busy — ${reasons.join(', ')}.` : '');
    }
    if (load.reading.busy) {
      return `${head} — the machine is busy: ${reasons.join(', ')}. The answer is queued behind that work and will come.`;
    }
    return `${head} — the machine is not busy, so the wait is this request itself or the network.`;
  }

  function paintLate() {
    const el = $('#mux-wait');
    if (!el) return;
    const now = Date.now();
    let oldest = null;
    for (const p of pending.values()) if (!oldest || p.started < oldest.started) oldest = p;
    const waited = oldest ? now - oldest.started : 0;
    if (waited < LATE_MS) {
      el.hidden = true;
      return;
    }
    // The moment a read goes late is the moment a fresh reading is worth the most.
    if (!lastLoad || now - lastLoad.receivedAt > LOAD_POLL_MS) pollLoad();
    el.textContent = lateText(waited, lastLoad, now);
    el.classList.toggle('mux-wait-busy', Boolean(lastLoad?.reading.busy));
    el.hidden = false;
  }

  async function loadProjects() {
    try {
      const res = await api('/api/projects');
      if (!res.ok) throw new Error(`server returned ${res.status}`);
      state.projects = (await res.json()).projects || [];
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
    await Promise.all([...state.expanded].map(loadSlots));
  }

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

  async function pollLive() {
    if (document.visibilityState !== 'visible') return;
    let sessions;
    try {
      const res = await api('/api/live');
      if (!res.ok) return;
      ({ sessions } = await res.json());
    } catch {
      return;
    }
    const busy = new Set();
    state.live = new Map();
    for (const s of sessions || []) {
      state.live.set(`${s.cwd}|${s.sessionId}`, s);
      if (s.busy) busy.add(s.cwd);
    }
    // A turn that ended in a directory no pane is showing: that slot wants you.
    // Panes say so for themselves, from the frame, and faster.
    for (const cwd of state.busyCwds) {
      if (!busy.has(cwd) && !visiblePanes().some((p) => p.cwd === cwd)) flag(cwd, null);
    }
    state.busyCwds = busy;
    renderSidebar();
    pollTerminals();
  }

  /*
   * Whether the Claude in each terminal pane is working.
   *
   * A chat pane is told by its frame; a terminal cannot be, because what runs in it
   * is the CLI itself and the page only sees its bytes. So it is asked the way the
   * editor's status button asks about a tmux session: /api/claude-status reads the
   * newest transcript in that directory. Only for panes on screen — that is where a
   * ring can be seen.
   */
  async function pollTerminals() {
    // Not a Codex pane: the answer is read from Claude's transcripts, and in a slot
    // where Claude ran before it would be about that conversation, not this one.
    await Promise.all(visiblePanes().filter((p) => p.kind === 'terminal' && p.cwd && p.agent !== 'codex').map(async (pane) => {
      let status;
      try {
        const res = await api(`/api/claude-status?cwd=${encodeURIComponent(pane.cwd)}`);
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
      if (status.title && (!since || (status.transcriptAt || 0) > since)) pane.title = status.title;
      const waiting = status.state === 'question';
      if ((wasBusy && !pane.busy) || (waiting && !pane.attention && wasBusy)) {
        if (!watched(pane)) flag(pane.cwd, pane);
      }
      paintPane(pane);
    }));
  }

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
    const m = /\/([^/]+)\/\.claude\/worktrees\/([^/]+)$/.exec(cwd || '');
    return m ? `${m[1]} · ${m[2]}` : String(cwd || '').split('/').pop();
  }

  const slotLabel = (n) => (n ? `slot ${n}` : 'main checkout');
  const kindLabel = (kind) => (kind === 'terminal' ? 'terminal' : kind === 'shell' ? 'shell' : kind === 'browser' ? 'browser' : 'chat');
  const kindMark = (kind) => (kind === 'terminal' ? ' ❯' : kind === 'shell' ? ' $' : '');

  // --- the sidebar ----------------------------------------------------------
  function projectByName(name) {
    return state.projects.find((p) => p.name === name) || null;
  }

  /** A project as people say it: a workspace is "mono · Feature A", not mono--feature-a. */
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
   * building: no chat starts there, and its terminal is for questions and looking
   * around. Feature work belongs in a slot, because every other session on the box
   * shares that checkout's one working tree.
   */
  const slotsOn = (name) => state.slots.get(name)?.enabled;
  const MAIN_TERMINAL_NOTE = 'Main checkout: for reading and questions. Build features in a slot — '
    + 'every other session on this box shares this working tree.';
  /*
   * Chats are deprecated: a pane runs Claude Code in a terminal now. A chat pane
   * still works, and says so with a way across. See switchKind.
   */
  const CHAT_DEPRECATED = 'Chat panes are deprecated. Use a terminal: the real Claude Code CLI, in the same slot.';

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
      sessions: [], terminal: Boolean(slots?.rootTerminal), agent: slots?.rootAgent, shell: Boolean(slots?.rootShell),
    }];
    if (slots?.enabled) places.push(...slots.slots);
    return places;
  }

  /** Processes in a place that neither this service nor its own terminal explain. */
  const strangers = (place) => Math.max(0, (place.elsewhere || 0) - (place.terminal ? 1 : 0));

  function dotFor(place) {
    const busy = place.busy || state.busyCwds.has(place.cwd)
      || visiblePanes().some((p) => p.cwd === place.cwd && p.busy);
    if (state.attention.has(place.cwd)) return 'attention';
    if (busy) return 'working';
    if (strangers(place)) return 'elsewhere';
    const live = [...state.live.values()].some((s) => s.cwd === place.cwd);
    return live || place.held || place.terminal ? 'live' : 'idle';
  }

  function renderSidebar() {
    const body = $('#mux-projects');
    if (!state.projects.length) {
      // Only once a load has answered: before that, "Loading…" is still true.
      if (state.loaded) body.innerHTML = '<div class="mux-empty">No projects yet. Add one with the + above.</div>';
      return;
    }
    const filter = state.filter.toLowerCase();
    body.innerHTML = '';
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
      toggle.innerHTML = `<span class="mux-caret">${open ? '▾' : '▸'}</span><span class="mux-pname"></span>`
        + (waiting ? `<span class="mux-count attention">${waiting}</span>` : '')
        + (working ? `<span class="mux-count working">${working}</span>` : '');
      $('.mux-pname', toggle).textContent = ws ? ws.name : project.name;
      if (ws) toggle.title = `${ws.parent}'s workspace "${ws.name}" — its own clone${ws.branch ? `, on ${ws.branch}` : ''}, with its own slots`;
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
      add.title = `New ${kindLabel(state.newKind)} in a free slot of ${project.name}`;
      add.setAttribute('aria-label', add.title);
      add.textContent = '+';
      add.addEventListener('click', () => {
        closeSide();
        newInFreeSlot(project.name);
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
          group.insertAdjacentHTML('beforeend', '<div class="mux-empty small">Loading slots…</div>');
        } else if (!slots.enabled) {
          group.insertAdjacentHTML('beforeend',
            '<div class="mux-empty small">No git repository at the root, so no slots — everything runs in the project itself.</div>');
        }
        for (const place of placesOf(project.name)) group.appendChild(slotRow(project, place));
      }
      body.appendChild(group);
    }
  }

  function slotRow(project, place) {
    const row = document.createElement('div');
    row.className = 'mux-slot';
    row.dataset.cwd = place.cwd;
    const dot = dotFor(place);
    row.classList.add(`is-${dot}`);
    const shown = shownIndex((p) => p.cwd === place.cwd);
    if (shown >= 0) row.classList.add('on-screen');

    // The project's own checkout is for looking at, as in the editor: work happens in
    // the slots. What is already running there can be opened, and a terminal can be
    // started there for read-only work; no new chat starts.
    const viewOnly = place.n === 0 && Boolean(slotsOn(project.name));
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
    // What a click opens: whatever is alive here — a terminal first, because its
    // session is running right now — then the last chat, then something new.
    const reopens = place.terminal || (latest && state.newKind === 'chat');
    const opens = place.terminal ? 'its terminal' : reopens ? `"${title}"` : `a new ${kindLabel(viewOnly ? 'terminal' : state.newKind)}`;
    main.title = `Open ${opens} in the focused pane`;
    main.innerHTML = `<span class="mux-dot ${dot}"></span>
      <span class="mux-slot-text">
        <span class="mux-slot-name"></span>
        <span class="mux-slot-title"></span>
        <span class="mux-slot-facts"></span>
      </span>`;
    $('.mux-slot-name', main).textContent = slotLabel(place.n) + (viewOnly ? ' · read-only work' : '')
      + (inPane >= 0 ? ` · pane ${inPane + 1}` : '');
    $('.mux-slot-title', main).textContent = title;
    $('.mux-slot-facts', main).textContent = facts.join(' · ');
    main.addEventListener('click', () => {
      closeSide();
      if (shown >= 0) {
        focusPane(shown);
        return;
      }
      if (place.terminal) openIn(state.focus, { kind: 'terminal', project: project.name, slot: place.n, cwd: place.cwd, agent: place.agent });
      else if (reopens) openIn(state.focus, { kind: 'chat', project: project.name, slot: place.n, cwd: place.cwd, sessionId: latest.sessionId, title: latest.title });
      else startIn(state.focus, project.name, place, viewOnly ? 'terminal' : state.newKind);
    });

    const fresh = document.createElement('button');
    fresh.type = 'button';
    fresh.className = 'mux-add small';
    // In the main checkout the + is always a terminal: a chat does not start there.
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
    if (viewOnly && place.terminal) row.append(main, shell);
    else row.append(main, fresh, shell);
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
   * Something new in one place, after getting the slot ready for it.
   *
   * A terminal whose session is already running is not new — it is joined, with no
   * question and no refresh, because joining is what a tmux session is for. Anything
   * else that would put a second agent into a checkout already holding one asks.
   */
  async function startIn(index, name, place, kind = state.newKind, agent = state.newAgent) {
    const mainNote = !place.n && slotsOn(name) ? MAIN_TERMINAL_NOTE : '';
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
    // No chat starts in a project's own checkout once it has slots; a terminal can,
    // for reading and questions. See slotRow.
    if (!place.n && slotsOn(name) && kind !== 'terminal') {
      toast(`${name}'s main checkout takes a terminal, for read-only work. Start a chat in a slot.`);
      return;
    }
    const others = [];
    if (place.busy || (place.sessions || []).length) others.push('a chat');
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
      toast(`Getting ${name} ${slotLabel(place.n)} ready…`, place.created === false ? 600000 : 6000);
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
        if (result.kept) note = `Started on ${result.branch} as it was: ${result.kept}.`;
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
    openIn(index, { kind, project: name, slot: place.n, cwd, sessionId: null, title: '', note: note || (kind === 'terminal' ? mainNote : ''), agent });
  }

  function openIn(index, { kind = 'chat', project, slot, cwd, sessionId = null, title = '', note = '', agent = state.newAgent }) {
    const pane = state.panes[index];
    const sameKind = pane.kind === kind;
    Object.assign(pane, {
      kind, project, slot, cwd, sessionId: kind === 'chat' ? sessionId || null : null, title: title || '',
      busy: false, sub: '', trouble: false, attention: false, note, agent: agentOf(agent),
    });
    unflag(cwd);
    pane.src = frameSrc(pane);
    if (pane.frame) {
      // A chat frame and a terminal frame ask for different permissions, so a pane
      // changing kind gets a new frame rather than a new address in the old one.
      if (sameKind) pane.frame.src = pane.src;
      else {
        pane.frame.remove();
        pane.frame = null;
      }
    }
    save();
    renderGrid();
    // On a phone, handing the frame the keyboard opens it over half of what was
    // just opened. A tap in the pane does that when it is wanted.
    focusPane(index, { input: !phone() });
  }

  function frameSrc(pane) {
    if (isBrowser(pane)) return '/chat/browser?embed=1';
    if (isTerm(pane.kind)) {
      const q = new URLSearchParams({ embed: '1', project: pane.project, slot: String(pane.slot || 0) });
      if (pane.kind === 'shell') q.set('kind', 'shell');
      if (pane.agent === 'codex') q.set('agent', 'codex');
      return `/chat/term?${q}`;
    }
    const q = new URLSearchParams({ embed: '1', cwd: pane.cwd, project: pane.project });
    if (pane.sessionId) q.set('session', pane.sessionId);
    if (pane.title) q.set('title', pane.title);
    return `/chat/?${q}`;
  }

  /**
   * Put the other kind of pane on the same place: the slot's terminal, or its chat.
   * Neither is stopped by the switch — the one left keeps running, and the sidebar
   * still has it.
   */
  function switchKind(pane, agent = pane.agent) {
    const index = state.panes.indexOf(pane);
    const place = placesOf(pane.project).find((p) => p.cwd === pane.cwd) || { n: pane.slot || 0, cwd: pane.cwd };
    if (pane.kind === 'chat' || pane.kind === 'shell') {
      startIn(index, pane.project, place, 'terminal', agentOf(agent));
      return;
    }
    const latest = latestSession(pane.project, pane.cwd);
    if (latest) {
      openIn(index, { kind: 'chat', project: pane.project, slot: pane.slot, cwd: pane.cwd, sessionId: latest.sessionId, title: latest.title });
    } else {
      startIn(index, pane.project, place, 'chat');
    }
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
    // Anything else — a chat pane, or a session that was not running — opens it.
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
    if (pane.frame) {
      pane.frame.remove();
      pane.frame = null;
    }
    Object.assign(pane, {
      kind: 'browser', project: null, slot: null, cwd: BROWSER_CWD, sessionId: null, title: '',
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
    if (pane.busy) toast(`${pane.title || labelFor(pane.cwd)} keeps working — it's in the sidebar, and on the phone.`);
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
        <span class="mux-pane-title"></span>
        <span class="mux-pane-sub"></span>
        <button type="button" class="mux-pane-btn mux-pane-kind" data-act="kind"></button>
        <button type="button" class="mux-pane-btn mux-pane-kind" data-act="codex" title="Start Codex in this slot's terminal here instead — the shell keeps running">Codex</button>
        <button type="button" class="mux-pane-btn" data-act="shell" title="Show a bare shell in this slot here instead — Claude keeps running">$ Shell</button>
        <button type="button" class="mux-pane-btn" data-act="listen" title="What Claude last said here — read it aloud, or talk it over">🔊</button>
        <button type="button" class="mux-pane-btn" data-act="new" title="New chat in this slot">+</button>
        <button type="button" class="mux-pane-btn" data-act="attach" title="Attach a file — an image, a PDF — to what you type here">📎</button>
        <button type="button" class="mux-pane-btn" data-act="run" title="Run your own command line in this slot's terminal — an environment variable, claude --resume <id>">❯…</button>
        <button type="button" class="mux-pane-btn" data-act="font" title="The terminal's font and size, in this browser">Aa</button>
        <button type="button" class="mux-pane-btn" data-act="full" title="Full screen: this pane fills the window, nothing reloads; ‹ Back returns">⛶</button>
        <button type="button" class="mux-pane-btn" data-act="phone" title="Copy a link that opens this on the phone">⇱</button>
        <button type="button" class="mux-pane-btn" data-act="swap" title="Swap with another pane, one for one — here or in your other window (Alt+Shift+number)">⇄</button>
        <button type="button" class="mux-pane-btn" data-act="close" title="Close the pane — what is in it keeps running">✕</button>
      </header>
      <p class="mux-pane-note hidden"></p>
      <p class="mux-pane-deprecated hidden"><span></span>
        <button type="button" class="mux-pane-btn" data-act="to-terminal">Switch to terminal</button></p>
      <div class="mux-pane-body"></div>`;
    el.addEventListener('pointerdown', () => {
      if (state.focus !== state.panes.indexOf(pane)) focusPane(state.panes.indexOf(pane));
    }, true);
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
      else if (pane.kind === 'chat') switchKind(pane);
    });
    el.querySelector('[data-act="codex"]').addEventListener('click', () => {
      if (pane.project && pane.kind === 'shell') switchKind(pane, 'codex');
    });
    el.querySelector('[data-act="to-terminal"]').addEventListener('click', () => {
      if (pane.project && pane.kind === 'chat') switchKind(pane);
    });
    el.querySelector('[data-act="new"]').addEventListener('click', () => {
      if (!pane.project) return;
      const place = placesOf(pane.project).find((p) => p.cwd === pane.cwd) || { n: pane.slot || 0, cwd: pane.cwd };
      // This chat is the one being replaced, so it is not a second agent in the slot.
      startIn(state.panes.indexOf(pane), pane.project, { ...place, busy: false, sessions: [], elsewhere: 0 }, 'chat');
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
      if (!pane.frame || pane.kind === 'chat') return;
      try {
        pane.frame.contentWindow.postMessage({ type: 'font' }, location.origin);
      } catch {
        /* the frame is gone */
      }
    });
    // 📎: picked here, where the click is, and handed to the terminal in the pane,
    // which uploads each file and pastes its path — see pasteFiles in term.js.
    el.querySelector('[data-act="attach"]').addEventListener('click', () => {
      if (!pane.frame || pane.kind === 'chat') return;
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
    pane.el = el;
    void index;
    return el;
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
    const [cols, rows] = LAYOUTS[state.layout];
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    for (const button of document.querySelectorAll('[data-layout]')) {
    // Only the layouts this deployment has panes for.
    if (!LAYOUTS[button.dataset.layout]) {
      button.remove();
      continue;
    }
      button.classList.toggle('active', Number(button.dataset.layout) === state.layout);
    }
    renderPages();
    for (const button of document.querySelectorAll('[data-kind]')) {
      const on = button.dataset.kind === state.newKind
        && (button.dataset.kind !== 'terminal' || agentOf(button.dataset.agent) === state.newAgent);
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    }

    // Frames are moved, never rebuilt: rebuilding one reloads what is in it, which
    // for a chat costs a transcript replay and a half-typed message.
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
          // A chat dictates and reads aloud; a terminal pastes. A frame gets none of
          // it unless asked.
          pane.frame.allow = isTerm(pane.kind) || isBrowser(pane)
            ? 'clipboard-read; clipboard-write'
            : 'microphone; autoplay; clipboard-write';
          pane.frame.src = pane.src || frameSrc(pane);
          pane.src = pane.frame.src;
          body.replaceChildren(pane.frame);
        }
      } else {
        pane.frame = null;
        body.replaceChildren(placeholder(index));
      }
      pane.el.style.order = String(at);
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
      ? `${index + 1} · ${projectTitle(pane.project)} · ${slotLabel(pane.slot)}${pane.kind === 'chat' ? '' : ` ·${kindMark(pane.kind)}`}`
      : `${index + 1}`;
    const untitled = { terminal: `${AGENTS[pane.agent] || 'Claude'} in a terminal`, shell: 'Shell', chat: 'New chat', browser: 'Chrome on the box' }[pane.kind];
    $('.mux-pane-title', el).textContent = pane.title || (pane.cwd ? untitled : '');
    $('.mux-pane-sub', el).textContent = pane.sub || '';
    for (const b of el.querySelectorAll('.mux-pane-btn')) b.hidden = !pane.cwd;
    // "New" was a chat's, and no new chat is offered.
    $('[data-act="new"]', el).hidden = true;
    // A shell has no Claude to listen to or replace; its way back is the kind button.
    $('[data-act="shell"]', el).hidden = !pane.cwd || pane.kind !== 'terminal';
    $('[data-act="listen"]', el).hidden = !pane.cwd || pane.kind === 'shell';
    $('[data-act="run"]', el).hidden = !pane.cwd || pane.kind === 'shell';
    $('[data-act="attach"]', el).hidden = !pane.cwd || pane.kind === 'chat';
    $('[data-act="font"]', el).hidden = !pane.cwd || pane.kind === 'chat';
    // An empty pane swaps too: that is how something moves into it.
    $('[data-act="swap"]', el).hidden = false;
    // The browser has no slot to switch, start in or run a command in: it keeps the
    // link for another device and the close.
    if (isBrowser(pane)) {
      for (const b of el.querySelectorAll('.mux-pane-btn')) b.hidden = !['phone', 'full', 'swap', 'close'].includes(b.dataset.act);
    }
    const full = state.full === pane;
    el.classList.toggle('full', full);
    $('[data-act="back"]', el).hidden = !full;
    $('[data-act="full"]', el).hidden = !pane.cwd || full;
    // No way from a terminal to a chat: the chat is deprecated. A chat pane left in a
    // saved layout keeps its way out; a shell offers the slot's agent.
    const kind = $('[data-act="kind"]', el);
    const running = pane.kind === 'shell' ? runningAgent(pane) : null;
    const back = running || 'claude';
    kind.textContent = { shell: AGENTS[back], chat: 'Terminal' }[pane.kind] || '';
    kind.title = {
      shell: running
        ? `Show this slot's ${AGENTS[back]} terminal here instead — the shell keeps running`
        : 'Start Claude in this slot\'s terminal here instead — the shell keeps running',
      chat: 'Show this slot\'s terminal here instead — the chat keeps running',
    }[pane.kind] || '';
    if (pane.kind === 'terminal') kind.hidden = true;
    // Two agents cannot share a slot's session, so Codex is offered only when none runs.
    $('[data-act="codex"]', el).hidden = !pane.cwd || pane.kind !== 'shell' || Boolean(running);
    const note = $('.mux-pane-note', el);
    note.textContent = pane.note;
    note.classList.toggle('hidden', !pane.note);
    const deprecated = $('.mux-pane-deprecated', el);
    $('span', deprecated).textContent = CHAT_DEPRECATED;
    deprecated.classList.toggle('hidden', !(pane.cwd && pane.kind === 'chat'));
    renderTabs();
  }

  /**
   * The overlay's sheet, aimed at this pane: its slot, and for a chat its conversation.
   * A terminal's is whichever conversation in the slot was written to last — which is
   * the CLI in it. Called straight from the click, because the overlay has to unlock
   * audio inside the gesture or a phone will not play the read.
   */
  function listen(pane) {
    if (!pane.cwd) return;
    if (typeof window.cmoHost?.open !== 'function') {
      toast('Read aloud is still loading — try again in a moment.');
      return;
    }
    window.cmoHost.open({ cwd: pane.cwd, sessionId: pane.kind === 'chat' ? pane.sessionId : null });
  }

  /**
   * A link to this pane for another device. A chat opens in the ordinary chat — not
   * the mux — joined to the process already running it; a terminal opens as a page
   * of its own, on the same tmux session.
   */
  async function copyPhoneLink(pane) {
    let url;
    if (isBrowser(pane)) {
      url = `${location.origin}/chat/browser`;
    } else if (isTerm(pane.kind)) {
      const q = new URLSearchParams({ project: pane.project, slot: String(pane.slot || 0) });
      if (pane.kind === 'shell') q.set('kind', 'shell');
      url = `${location.origin}/chat/term?${q}`;
    } else {
      if (!pane.sessionId) {
        toast('Send the first message, then the chat has a name another device can open.');
        return;
      }
      // The project is the phone's tab, and the slot is where the chat in it runs.
      const q = new URLSearchParams({
        cwd: projectByName(pane.project)?.path || pane.cwd,
        sessionCwd: pane.cwd,
        session: pane.sessionId,
        project: pane.project,
      });
      if (pane.title) q.set('title', pane.title);
      url = `${location.origin}/chat/?${q}`;
    }
    try {
      await navigator.clipboard.writeText(url);
      const where = `${pane.project}${pane.slot ? `/slot-${pane.slot}` : ''}`;
      toast(pane.kind === 'terminal'
        ? `Link copied. From any terminal, \`cc ${where}\` is the same session.`
        : pane.kind === 'shell'
          ? `Link copied. From any terminal, \`tmux attach -t =shell-${where}\` is the same shell.`
          : 'Link copied. On the phone it is also in the chat list, under the slot.');
    } catch {
      window.prompt('Open this on the other device:', url);
    }
  }

  // --- what the frames say --------------------------------------------------
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin) return;
    const msg = e.data;
    if (msg?.source !== 'triplec-chat' && msg?.source !== 'triplec-term') return;
    const pane = visiblePanes().find((p) => p.frame && p.frame.contentWindow === e.source);
    if (!pane) return;
    if (msg.type === 'pane-focus') {
      const index = state.panes.indexOf(pane);
      // Not handing the keyboard over: this click may be selecting text.
      if (index !== state.focus || pane.attention) focusPane(index, { input: false });
      return;
    }

    if (msg.source === 'triplec-term') {
      if (msg.type === 'term-state') {
        pane.sub = msg.text || '';
        // A session that was already running is whatever agent it is, not the one asked for.
        if (pane.kind === 'terminal' && AGENTS[msg.agent] && msg.agent !== pane.agent) {
          pane.agent = msg.agent;
          save();
        }
        pane.trouble = msg.status === 'error' || msg.status === 'reconnecting';
        paintPane(pane);
        // Claude exiting in a slot resets it (see resetSlot), so the title goes too.
        if (msg.status === 'ended' && pane.slot && pane.kind === 'terminal') {
          pane.title = '';
          save();
        }
        // A terminal started or ended changes what its slot row says.
        if (msg.status === 'attached' || msg.status === 'ended') loadSlots(pane.project);
      } else if (msg.type === 'term-bell' && !watched(pane)) {
        // The CLI rings when it wants a person; so do most things run in a terminal.
        flag(pane.cwd, pane);
      }
      return;
    }

    if (msg.type !== 'pane-state') return;
    const wasBusy = pane.busy;
    pane.busy = Boolean(msg.busy);
    pane.sub = msg.sub || '';
    pane.trouble = Boolean(msg.trouble);
    if (msg.title) pane.title = msg.title;
    if (msg.sessionId && msg.sessionId !== pane.sessionId) {
      pane.sessionId = msg.sessionId;
      // What a reload has to put back: the frame's own URL still names the chat it
      // was opened on, which for a new one is none.
      pane.src = frameSrc(pane);
      save();
    } else if (msg.title) {
      save();
    }
    if (wasBusy && !pane.busy && !watched(pane)) flag(pane.cwd, pane);
    if (pane.busy) state.busyCwds.add(pane.cwd);
    paintPane(pane);
    renderSidebar();
  });

  // --- managing projects ----------------------------------------------------
  /*
   * Adding, inspecting and removing projects. This lived only in the chat's New
   * chat screen and its project sheet, and the chat is deprecated, so it is here
   * now, over the same routes: /api/projects (create), /api/projects/clone,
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
        picker.innerHTML = '<div class="empty">No repositories visible to this workspace token.</div>';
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
            toast(`"${repo.name}" is already in the workspace.`);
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
    add('Unpushed commits', repo.unpushed ? `${repo.unpushed} (will be pushed)` : 'none');
    if (repo.stashes) add('Stashes', `${repo.stashes} — not pushed by anything`, true);
    if (repo.ignored?.length) add('Not in git', repo.ignored.join(', '), true);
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
    const live = status.live || [];
    const tail = [];
    if (live.length) {
      const busy = live.filter((c) => c.busy).length;
      tail.push({ label: 'Open chats', value: busy ? `${live.length} (${busy} working)` : String(live.length), atRisk: Boolean(busy) });
    }
    tail.push({ label: 'Chat history', value: `${status.transcripts ?? 0} kept after deleting` });
    body += factList(tail);
    body += `<p class="hint" style="margin-top:14px">Commits and pushes ${
      repos.length > 1 ? 'every repository above, checks each remote' : 'everything, checks the remote'
    } really has it, then deletes the folder — slots included — from this machine. Chat history stays.</p>`
      + '<h3 class="repo-heading">Add a repository</h3>'
      + '<form id="mux-form-add-repo" class="inline-form">'
      + '<input id="mux-input-add-repo" type="text" placeholder="owner/repo" autocomplete="off" '
      + 'autocapitalize="none" autocorrect="off" spellcheck="false" required>'
      + '<button type="submit">Clone in</button></form>'
      + '<p class="hint" id="mux-add-repo-status">Clones it into this project, beside what is already here.</p>';
    const ws = sheetProject?.workspace;
    if (ws) {
      body += `<p class="hint">A workspace of ${escapeHtml(ws.parent)}: its own clone${
        ws.branch ? ` on ${escapeHtml(ws.branch)}` : ''}, with its own slots. Deleting it leaves ${escapeHtml(ws.parent)} as it is.</p>`;
    } else {
      const have = state.projects.filter((p) => p.workspace?.parent === sheetProject?.name).length;
      body += '<h3 class="repo-heading">New workspace</h3>'
        + '<form id="mux-form-workspace" class="inline-form mux-workspace-form">'
        + '<input id="mux-input-workspace" type="text" placeholder="Feature A" maxlength="40" autocomplete="off" required>'
        + '<input id="mux-input-workspace-branch" type="text" placeholder="branch (optional)" autocomplete="off" '
        + 'autocapitalize="none" autocorrect="off" spellcheck="false">'
        + '<button type="submit">Create</button></form>'
        + `<p class="hint" id="mux-workspace-status">Another full clone of this repository, with its own main checkout and ${
          ''}${LIMITS.slots} slots — one per orchestrated task. Its slots branch from the branch you give, or the default one. ${
          ''}${have + 1} of ${LIMITS.workspaces} in use.</p>`;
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
      + 'deleted from this machine; GitHub keeps whatever it already has. Chat history stays.</p>';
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
      toast(`Cloned ${repo} into "${project.name}".`);
      await loadProjects();
      // Re-read, so the new repository appears in the facts: the confirmation it landed.
      if (sheetProject?.name === project.name) await openProjectSheet(project);
    } catch (err) {
      input.disabled = false;
      status.textContent = err.message;
    }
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
    status.textContent = `Cloning ${project.name} for "${name}" and making its slots… this can take a few minutes.`;
    try {
      const res = await api('/api/projects/add-workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: project.name, name, branch }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'could not make the workspace');
      const failed = (data.project.steps || []).filter((s) => !s.ok).map((s) => `${s.step}: ${s.error}`);
      toast(`Workspace "${name}" is ready${failed.length ? ` — but ${failed.join('; ')}` : ''}.`, failed.length ? 8000 : 4000);
      state.expanded.add(data.project.name);
      save();
      closeProjectSheet();
      await loadProjects();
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
      return value === 'mux' ? 'mux' : 'editor';
    } catch {
      return 'editor';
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
   * the same address in a message to a mux that was already open.
   *
   * Joins, never starts. A pane already on that place is focused; a slot whose
   * terminal is running is opened in a free pane (or the focused one); anything else
   * — the conversation is in the editor's panel, or the slot has since been reset —
   * is shown in the sidebar and said in a toast, because a tap starting a second
   * Claude in a checkout is the collision slots exist to prevent.
   */
  async function arrive({ project, slot }) {
    await ready;
    if (!project || !projectByName(project)) return;
    state.expanded.add(project);
    await loadSlots(project);
    const place = slot === null ? null : placesOf(project).find((p) => p.n === slot) || null;
    const where = place ? `${project} · ${slotLabel(place.n)}` : project;
    if (place) {
      const shown = shownIndex((p) => p.cwd === place.cwd);
      if (shown >= 0) {
        closeSide();
        focusPane(shown, { input: !phone() });
        return;
      }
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

  /** The place a notification's address names, or null when it names none. */
  function arrivalFrom(search) {
    const q = new URLSearchParams(search);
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
  function showPanes(layout, first) {
    const before = new Set(visibleRange());
    state.layout = layout;
    state.first = firstFor(first);
    const now = new Set(visibleRange());
    const hidden = [...before].filter((i) => !now.has(i) && state.panes[i].cwd).length;
    if (hidden) toast(`${hidden} pane${hidden === 1 ? '' : 's'} off screen — still running, and back when you show them again.`);
    for (const [i, pane] of state.panes.entries()) {
      if (now.has(i)) continue;
      pane.el?.remove();
      pane.el = null;
      pane.frame = null;
    }
    if (!now.has(state.focus)) state.focus = state.first;
    save();
    renderGrid();
    renderSidebar();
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
  });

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

  // Alt+1…9 focuses a pane, from anywhere on this page. Inside a frame the chat or
  // the terminal has the keyboard, which is where it should be while typing.
  document.addEventListener('keydown', (e) => {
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
    pollLive();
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
  // iOS keeps the layout viewport when its keyboard opens, so a chat's composer or a
  // terminal's keys would sit under it. On a phone the page is the visible part.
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
  ready.then(pollLive);
  if (arrival) arrive(arrival);
  setInterval(pollLive, LIVE_POLL_MS);
  pollLoad();
  setInterval(() => {
    if (document.visibilityState === 'visible') pollLoad();
  }, LOAD_POLL_MS);
  setInterval(paintLate, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') pollLoad();
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') for (const name of state.expanded) loadSlots(name);
  }, SLOTS_POLL_MS);
  setInterval(() => {
    if (document.visibilityState === 'visible') loadProjects();
  }, PROJECTS_POLL_MS);

  // For mux-test.js, which drives this in jsdom without a server behind it.
  window.__muxForTest = {
    state, openIn, closePane, focusPane, showPanes, swapPanes, syncFromStorage, flag, renderGrid, renderSidebar, frameSrc, startIn, paneCount,
    newInFreeSlot, switchKind, pollTerminals, openSide, closeSide, listen, arrive, arrivalFrom,
    readOpens, writeOpens, openBrowser,
    api, pending, lateText, paintLate, pollLoad, setLastLoad: (v) => { lastLoad = v; },
    openAddSheet, cloneRepo, createProject, openProjectSheet, removeProject, createWorkspace, projectTitle,
    // The name the first tests knew it by: a new chat, in a free slot.
    newChatInFreeSlot: (name) => newInFreeSlot(name, 'chat'),
  };
})();
