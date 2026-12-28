/*
 * The Mux's task manager: a drawer listing the terminal sessions on this box, with
 * a button to put one in a pane and to end one or all of them. The box page's Terminal section, reachable
 * without leaving the panes.
 *
 * Closed until asked for, and while it is closed it asks the server nothing: an
 * overview costs a `ps` and a tmux call, and this page is open all day.
 *
 * A file of its own, loaded after mux.js, so an error here costs the drawer and not
 * the Mux. Its rules for ending things are admin.js's, which mirror `kill()` in
 * chat-service/admin.js: the server refuses first, and `force` is only sent as the
 * answer to a question somebody read.
 */
(() => {
  const $ = (sel) => document.querySelector(sel);
  const drawer = $('#mux-tasks');
  const opener = $('#mux-tasks-open');
  if (!drawer || !opener) return;
  const list = $('#mux-tasks-list');
  const note = $('#mux-tasks-note');
  const endAllBtn = $('#mux-tasks-end-all');
  const POLL_MS = 2000;

  const FIRST_CPU_MS = 700; // a rate takes two readings, so the second comes early
  const cpu = new Map(); // session name -> { ms, at, share }, share being of the whole box
  let cores = 1;
  const rows = new Map(); // session name -> its element, kept so a poll never replaces a button under a click
  let open = false;
  let timer = null;
  let loading = null;
  let ending = false;

  async function api(url, options) {
    const res = await fetch(url, { credentials: 'same-origin', ...options });
    if (res.status === 401) {
      location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
      throw new Error('signed out');
    }
    return res;
  }

  const size = (kb) => (kb == null ? '—'
    : kb >= 1024 * 1024 ? `${(kb / (1024 * 1024)).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);
  const percent = (share) => (share == null ? '—'
    : `${share > 0 && share < 0.0995 ? (share * 100).toFixed(1) : Math.round(share * 100)}%`);

  /** How much of the box each session used since the last reading of it. */
  function measure(sessions) {
    const names = new Set(sessions.map((s) => s.name));
    for (const name of cpu.keys()) if (!names.has(name)) cpu.delete(name);
    for (const s of sessions) {
      if (s.cpuMs == null) continue;
      const last = cpu.get(s.name);
      const took = last ? s.cpuAt - last.at : 0;
      // Too close together to divide by; the older reading stays the one to measure from.
      if (last && took >= 0 && took < FIRST_CPU_MS / 2) continue;
      const share = took > 0 ? Math.min(1, Math.max(0, (s.cpuMs - last.ms) / took / cores)) : null;
      cpu.set(s.name, { ms: s.cpuMs, at: s.cpuAt, share });
    }
  }

  function age(createdAt) {
    if (!createdAt) return '—';
    const s = Math.max(0, (Date.now() - createdAt) / 1000);
    if (s < 60) return `${Math.round(s)}s`;
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${(s / 3600).toFixed(1)}h`;
    return `${Math.round(s / 86400)}d`;
  }

  // Anything else on the tmux server is someone's own, and the server will not end it.
  const endable = (s) => s.isClaudeSession || s.isShell;
  const nameOf = (s) => s.project || s.name;
  const doing = (s) => (s.awaiting ? 'waiting for an answer from you'
    : s.working ? 'working right now' : s.attachedClients ? 'open on a device' : null);

  function badgesOf(s) {
    const out = [];
    if (s.awaiting) out.push(['needs you', 'ask']);
    else if (s.working) out.push(['working', 'hot']);
    if (s.attachedClients) out.push([`${s.attachedClients} attached`, '']);
    if (s.hasClaude) out.push(['claude', '']);
    if (s.isShell) out.push(['shell', '']);
    return out;
  }

  function div(className) {
    const el = document.createElement('div');
    el.className = className;
    return el;
  }

  function buildRow(s) {
    const el = div('row admin-row');
    const main = div('row-main');
    main.append(div('row-title'), div('row-sub'));
    el.append(main, div('row-badges'));
    if (window.muxOpenSession) {
      const show = document.createElement('button');
      show.type = 'button';
      show.className = 'kill-btn open-btn';
      show.textContent = 'Open';
      show.title = 'Show it in a pane';
      show.setAttribute('aria-label', `Open ${nameOf(s)}${s.isShell ? ' shell' : ''} in a pane`);
      show.addEventListener('click', () => {
        setOpen(false);
        window.muxOpenSession(el.session.name);
      });
      el.append(show);
    }
    if (endable(s)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kill-btn';
      btn.textContent = 'End';
      btn.setAttribute('aria-label', `End ${nameOf(s)}${s.isShell ? ' shell' : ''}`);
      btn.addEventListener('click', () => endOne(el.session));
      el.append(btn);
    }
    return el;
  }

  function paintRow(el, s) {
    el.session = s;
    const title = el.querySelector('.row-title');
    title.textContent = nameOf(s);
    title.title = nameOf(s);
    const share = cpu.get(s.name)?.share;
    const sub = el.querySelector('.row-sub');
    sub.textContent = `CPU ${percent(share)} · ${size(s.rssKb)} · ${age(s.createdAt)} old`;
    sub.title = share == null ? '' : `Using ${(share * cores).toFixed(1)} of ${cores} CPU cores`;
    el.querySelector('.row-badges').replaceChildren(...badgesOf(s).map(([text, kind]) => {
      const pill = document.createElement('span');
      pill.className = `pill ${kind}`.trim();
      pill.textContent = text;
      return pill;
    }));
  }

  function render(sessions) {
    measure(sessions);
    const names = new Set(sessions.map((s) => s.name));
    for (const [name, el] of rows) {
      if (names.has(name)) continue;
      el.remove();
      rows.delete(name);
    }
    sessions.forEach((s, i) => {
      if (!rows.has(s.name)) rows.set(s.name, buildRow(s));
      const el = rows.get(s.name);
      paintRow(el, s);
      if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
    });
    const total = sessions.reduce((sum, s) => sum + (s.rssKb || 0), 0);
    const shares = sessions.map((s) => cpu.get(s.name)?.share).filter((n) => n != null);
    const busy = shares.length ? Math.min(1, shares.reduce((sum, n) => sum + n, 0)) : null;
    note.textContent = sessions.length
      ? `${sessions.length} terminal${sessions.length === 1 ? '' : 's'} · CPU ${percent(busy)} · ${size(total)}`
      : 'No terminals running.';
    const n = sessions.filter(endable).length;
    endAllBtn.textContent = `End all ${n}`;
    // With one, its own button does the same thing.
    endAllBtn.classList.toggle('hidden', n < 2);
  }

  async function read() {
    const res = await api('/api/admin/overview');
    if (!res.ok) throw new Error(`server returned ${res.status}`);
    const { host, surfaces } = await res.json();
    cores = host?.cpus || 1;
    return surfaces.tmux;
  }

  /** One read at a time: on a loaded box one can outlast the interval. */
  function refresh() {
    loading ||= read()
      .then(render, (err) => { note.textContent = `Couldn't load: ${err.message}`; })
      .finally(() => { loading = null; });
    return loading;
  }

  async function kill(name, force) {
    const res = await api('/api/admin/kill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'tmux', target: name, force }),
    });
    return { ok: res.ok, status: res.status, error: (await res.json().catch(() => ({}))).error || `server returned ${res.status}` };
  }

  /** A read begun before the kill would still list it, so let that one finish first. */
  async function reread() {
    await loading;
    await refresh();
  }

  async function endOne(s) {
    if (ending) return;
    ending = true;
    try {
      let answer = await kill(s.name, false);
      if (answer.status === 409) {
        const now = doing(s);
        const what = `End ${nameOf(s)}${s.isShell ? ' (shell)' : ''}?`;
        if (!window.confirm(`${what}\n\n${now ? `It is ${now}. ` : ''}${answer.error}.`)) return;
        answer = await kill(s.name, true);
      }
      await reread();
      if (!answer.ok) note.textContent = answer.error;
    } catch (err) {
      note.textContent = err.message;
    } finally {
      ending = false;
    }
  }

  async function endAll() {
    if (ending) return;
    ending = true;
    try {
      // Asked afresh: a turn may have started since the rows were drawn.
      const targets = (await read()).filter(endable);
      if (targets.length) {
        const counts = new Map();
        for (const s of targets) if (doing(s)) counts.set(doing(s), (counts.get(doing(s)) || 0) + 1);
        const busy = [...counts].map(([what, n]) => `${n} ${what}`).join(', ');
        if (!window.confirm(`End all ${targets.length} terminal${targets.length === 1 ? '' : 's'}?\n\n${busy ? `${busy}. ` : ''}Scrollback cannot come back.`)) return;
      }
      let failed = null;
      for (const s of targets) {
        const answer = await kill(s.name, true);
        if (!answer.ok) failed = `${nameOf(s)}: ${answer.error}`;
      }
      await reread();
      if (failed) note.textContent = failed;
    } catch (err) {
      note.textContent = err.message;
    } finally {
      ending = false;
    }
  }

  function setOpen(next) {
    if (open === next) return;
    open = next;
    // On a phone the button is inside the sidebar's own drawer; one at a time.
    if (open) $('#mux-scrim')?.click();
    document.body.classList.toggle('tasks-open', open);
    opener.setAttribute('aria-expanded', String(open));
    drawer.inert = !open;
    clearInterval(timer);
    if (open) {
      cpu.clear(); // what was read before it closed would average over all that time
      refresh().then(() => setTimeout(() => { if (open && !ending) refresh(); }, FIRST_CPU_MS));
      timer = setInterval(() => { if (document.visibilityState === 'visible' && !ending) refresh(); }, POLL_MS);
      $('#mux-tasks-close').focus();
    } else {
      opener.focus();
    }
  }

  opener.addEventListener('click', () => setOpen(!open));
  $('#mux-tasks-close').addEventListener('click', () => setOpen(false));
  $('#mux-tasks-scrim').addEventListener('click', () => setOpen(false));
  endAllBtn.addEventListener('click', endAll);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) setOpen(false); });
})();
