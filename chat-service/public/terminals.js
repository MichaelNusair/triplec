/*
 * What is running on this box, for the two pages that list it: the box page
 * (admin.js) and the Mux's task manager drawer (tasks.js). How a session reads, how
 * much CPU it is using, and how one or all of them are ended live here and only here.
 * Each page used to have its own copy, and a column added to one was missing from
 * the other.
 *
 * Loaded before either, as a plain script. Nothing in it runs until it is called, and
 * it touches no element it was not handed, so it cannot take a page down by loading.
 */
(() => {
  let redirecting = false;
  /** Whether the cookie died and this page is on its way to the login page. */
  const signedOut = () => redirecting;

  async function api(url, options) {
    const res = await fetch(url, options);
    if (res.status === 401) {
      if (!redirecting) location.replace(`/login?next=${encodeURIComponent(location.pathname)}`);
      redirecting = true;
      throw new Error('not signed in');
    }
    return res;
  }

  async function overview() {
    const res = await api('/api/admin/overview');
    if (!res.ok) throw new Error(`server returned ${res.status}`);
    return res.json();
  }

  // --- how things read ---

  // Kilobytes, which is what /proc, `df` and os.totalmem() all deal in.
  const size = (kb) => (kb == null
    ? '—'
    : kb >= 1024 * 1024
      ? `${(kb / (1024 * 1024)).toFixed(kb >= 10 * 1024 * 1024 ? 0 : 1)} GB`
      : `${Math.round(kb / 1024)} MB`);

  const percent = (share) => (share == null ? '—'
    : `${share > 0 && share < 0.0995 ? (share * 100).toFixed(1) : Math.round(share * 100)}%`);

  function duration(seconds) {
    if (seconds == null) return '—';
    if (seconds < 60) return `${Math.round(seconds)}s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
    if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
    return `${Math.round(seconds / 86400)}d`;
  }

  /** What a session is titled and grouped by, on every surface. */
  const nameOf = (s) => s.project || s.cwd || (s.kind !== 'tmux' && s.pid ? `pid ${s.pid}` : s.name) || 'unknown';

  /**
   * What ending it would interrupt, or null. Waiting on an answer comes first: it is
   * the one a confirmation can talk you out of, since it will still be there when you
   * get back to it.
   */
  const doing = (s) => (s.awaiting ? 'waiting for an answer from you'
    : s.working ? 'working right now' : s.clients || s.attachedClients ? 'open on a device' : null);

  // --- rows, in style.css's `.row` shape ---

  function div(className) {
    const el = document.createElement('div');
    el.className = className;
    return el;
  }

  function buildRow() {
    const el = div('row admin-row');
    const main = div('row-main');
    main.append(div('row-title'), div('row-sub'));
    el.append(main, div('row-badges'));
    return el;
  }

  function paintRow(el, { title, sub, hint = '', badges = [] }) {
    const heading = el.querySelector('.row-title');
    heading.textContent = title;
    heading.title = title;
    const line = el.querySelector('.row-sub');
    line.textContent = sub;
    line.title = hint;
    el.querySelector('.row-badges').replaceChildren(...badges.map(([text, kind = '']) => {
      const pill = document.createElement('span');
      pill.className = `pill ${kind}`.trim();
      pill.textContent = text;
      return pill;
    }));
  }

  function addButton(el, { text, label = text, className = '', onClick }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `kill-btn ${className}`.trim();
    btn.textContent = text;
    btn.setAttribute('aria-label', label);
    btn.addEventListener('click', onClick);
    el.append(btn);
    return btn;
  }

  // --- CPU ---

  const FIRST_CPU_MS = 700; // a rate takes two readings, so ask for the second this soon
  const STALE_MS = 30_000; // older than this, the difference is history and not "now"

  /**
   * Turns the running totals in an overview into shares of the whole box: each
   * terminal's, all of theirs together, and the box's own. All of them come from the
   * same pair of overviews, so they can be set against each other: the box's share is
   * the terminals' plus everything that is not in one. The load average is neither. It
   * counts tasks, running or waiting, averaged over minutes.
   */
  function cpuMeter() {
    const BOX = Symbol('box');
    const last = new Map(); // session name, or BOX -> { ms, at, share }
    function take(key, ms, at, cores) {
      if (ms == null) return;
      const was = last.get(key);
      const took = was ? at - was.at : 0;
      // Too close together to divide by; the older reading stays the one to measure from.
      if (was && took >= 0 && took < FIRST_CPU_MS / 2) return;
      const share = took > 0 && took < STALE_MS ? Math.min(1, Math.max(0, (ms - was.ms) / took / cores)) : null;
      last.set(key, { ms, at, share });
    }
    return ({ host, surfaces }) => {
      const cores = host?.cpus || 1;
      const names = new Set(surfaces.tmux.map((s) => s.name));
      for (const key of last.keys()) if (key !== BOX && !names.has(key)) last.delete(key);
      take(BOX, host?.cpuMs, host?.cpuAt, cores);
      for (const s of surfaces.tmux) take(s.name, s.cpuMs, s.cpuAt, cores);
      const shareOf = (key) => last.get(key)?.share ?? null;
      const known = [...names].map(shareOf).filter((n) => n !== null);
      return {
        cores,
        shareOf,
        box: shareOf(BOX),
        terminals: known.length ? Math.min(1, known.reduce((sum, n) => sum + n, 0)) : names.size ? null : 0,
      };
    };
  }

  // --- the terminal list ---

  function terminalBadges(s) {
    const out = [];
    // `awaiting` replaces `working`: both are true of a turn stopped at a question, and
    // the reader needs the second. No badge is idle, or that nothing could be asked.
    if (s.awaiting) out.push(['needs you · a question', 'ask']);
    else if (s.working) out.push(['working', 'hot']);
    if (s.attachedClients) out.push([`${s.attachedClients} attached`]);
    if (s.hasClaude) out.push(['claude']);
    // A shell's title is its project, the same as the Claude beside it.
    if (s.isShell) out.push(['shell']);
    if (s.serverInOwnUnit === false) out.push(['wrong cgroup', 'warn']);
    return out;
  }

  // Only what `cc` or a Mux shell pane started. Anything else on the tmux server is
  // someone's own: shown, because memory is memory, but the server will not end it.
  const endable = (s) => s.isClaudeSession || s.isShell;

  /** The terminals, drawn into `el`. `onOpen` is optional: without it, no Open button. */
  function terminalList(el, { onEnd, onOpen = null }) {
    const rows = new Map(); // name -> element, kept so a poll never replaces a button under a click
    const none = div('empty small');
    none.textContent = 'No terminals running.';
    const measure = cpuMeter();

    function build(s) {
      const row = buildRow();
      const what = `${nameOf(s)}${s.isShell ? ' shell' : ''}`;
      if (onOpen) {
        addButton(row, { text: 'Open', label: `Open ${what} in a pane`, className: 'open-btn', onClick: () => onOpen(row.session) })
          .title = 'Show it in a pane';
      }
      if (endable(s)) addButton(row, { text: 'End', label: `End ${what}`, onClick: () => onEnd(row.session) });
      return row;
    }

    /** Draws an overview, and returns its CPU shares (see cpuMeter). */
    return (data) => {
      const sessions = data.surfaces.tmux;
      const cpu = measure(data);
      const names = new Set(sessions.map((s) => s.name));
      for (const [name, row] of rows) {
        if (names.has(name)) continue;
        row.remove();
        rows.delete(name);
      }
      if (sessions.length) none.remove();
      else el.append(none);
      sessions.forEach((s, i) => {
        if (!rows.has(s.name)) rows.set(s.name, build(s));
        const row = rows.get(s.name);
        row.session = s;
        const share = cpu.shareOf(s.name);
        paintRow(row, {
          title: nameOf(s),
          sub: `CPU ${percent(share)} · ${size(s.rssKb)} · ${duration(s.createdAt ? Math.max(0, Date.now() - s.createdAt) / 1000 : null)} old`,
          hint: share == null ? '' : `Using ${(share * cpu.cores).toFixed(1)} of ${cpu.cores} CPU cores`,
          badges: terminalBadges(s),
        });
        if (el.children[i] !== row) el.insertBefore(row, el.children[i] || null);
      });
      return cpu;
    };
  }

  // --- ending things ---

  /**
   * The surfaces a session can be ended on. `targets` is what the server would agree to
   * end, and `live` what it would refuse it for: a bulk stop asks once, so it puts the
   * reasons all those refusals would have carried into the one question. They mirror
   * `kill()` in chat-service/admin.js, which still enforces them.
   */
  const SURFACES = {
    broker: {
      noun: 'editor panel session',
      verb: 'Stop',
      risk: 'a turn in flight cannot be recovered',
      // A probe has no reason at all, so a page full of them asks the short question.
      targets: (list) => list.map((s) => ({ target: s.pid, group: nameOf(s), live: doing(s) })),
    },
    tmux: {
      noun: 'terminal session',
      verb: 'End',
      risk: 'scrollback cannot come back',
      targets: (list) => list.filter(endable)
        .map((s) => ({ target: s.name, group: nameOf(s), live: doing(s) || 'holding its scrollback' })),
    },
  };

  async function send(kind, target, force) {
    const res = await api('/api/admin/kill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, target, force }),
    });
    const ok = res.status === 200;
    return { ok, status: res.status, error: ok ? null : (await res.json().catch(() => ({}))).error || `Server returned ${res.status}` };
  }

  /**
   * End one. The server refuses anything that might hold a turn in flight and says
   * why, that reason is the question, and `force` is only sent as the answer to it.
   * Returns { ok, error }, or null when the answer was no.
   */
  async function endOne(kind, target, label, now = null) {
    const first = await send(kind, target, false);
    if (first.status !== 409) return first;
    if (!confirm(`${SURFACES[kind].verb} ${label}?\n\n${now ? `It is ${now}. ` : ''}${first.error}.`)) return null;
    return send(kind, target, true);
  }

  /**
   * End a whole surface, or one project's part of it. The list is read afresh, because
   * a turn may have started since the rows were drawn. Returns { total, stopped, noun,
   * error }, or null when the answer was no. Partial is normal: something can exit by
   * itself before its turn in the loop.
   */
  async function endAll(kind, group = null, onStart = () => {}) {
    const surface = SURFACES[kind];
    const targets = surface.targets((await overview()).surfaces[kind] || [])
      .filter((t) => group === null || t.group === group);
    const total = targets.length;
    const noun = `${surface.noun}${total === 1 ? '' : 's'}`;
    const result = { total, stopped: 0, noun, error: null };
    if (!total) return result;
    const counts = new Map();
    for (const { live } of targets) if (live) counts.set(live, (counts.get(live) || 0) + 1);
    const summary = [...counts].map(([reason, n]) => `${n} ${reason}`).join(', ');
    if (!confirm(`${surface.verb} all ${total} ${group ? `${group} ` : ''}${noun}?${summary ? `\n\n${summary} — ${surface.risk}.` : ''}`)) return null;
    onStart(result);
    for (const { target } of targets) {
      const one = await send(kind, target, true);
      if (one.ok) result.stopped += 1;
      else result.error = one.error;
    }
    return result;
  }

  const sessionLabel = (s) => `the ${nameOf(s)} ${s.isShell ? 'shell' : 'session'}`;

  window.Terminals = {
    FIRST_CPU_MS, SURFACES, api, signedOut, overview, size, percent, duration, nameOf, sessionLabel, doing,
    buildRow, paintRow, addButton, terminalList, endOne, endAll,
  };
})();
