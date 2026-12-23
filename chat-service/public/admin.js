/*
 * The operations page: what is running on this box, and how to stop one of it.
 *
 * Dependency-free and separate from mux.js on purpose. This is the page you open
 * when the mux is misbehaving, so it must not share a bundle with it — a load-time
 * error in one would otherwise take the other with it, and this is the surface you
 * would be using to find out why.
 *
 * Everything it shows comes from GET /api/admin/overview. See chat-service/admin.js
 * for where the numbers come from and why the broker is inspected from outside.
 */

const $ = (sel) => document.querySelector(sel);

// A deliberate copy of the other pages' helper rather than a shared module: these pages
// load as plain scripts, and any session can expire while this one is polling. The
// failure it prevents — a dashboard showing stale rows forever after the cookie
// died — is the same one, so the handling is the same.
let redirecting = false;
async function api(url, options) {
  const res = await fetch(url, options);
  if (res.status === 401 && !redirecting) {
    redirecting = true;
    location.replace(`/login?next=${encodeURIComponent(location.pathname)}`);
    throw new Error('not signed in');
  }
  return res;
}

function toast(message, ms = 3600) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add('hidden'), ms);
}

const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Both of these take kilobytes, which is what /proc, `df` and os.totalmem() all
// deal in. The thresholds are in kilobytes too: comparing against 1024 read as "a
// megabyte" and printed this box's 7.7 GB of memory as "7715 GB".
const mb = (kb) => (kb == null
  ? '—'
  : kb >= 1024 * 1024
    ? `${(kb / (1024 * 1024)).toFixed(kb >= 10 * 1024 * 1024 ? 0 : 1)} GB`
    : `${Math.round(kb / 1024)} MB`);
const rss = (kb) => (kb == null ? '—' : `${Math.round(kb / 1024)} MB`);

function duration(seconds) {
  if (seconds == null) return '—';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

/** Rendered into style.css's `.row` shape, so it reads as one app. */
function row({ title, sub, badges = [], action = null }) {
  const el = document.createElement('div');
  el.className = 'row admin-row';
  el.innerHTML = `
    <div class="row-main">
      <div class="row-title">${escapeHtml(title)}</div>
      <div class="row-sub">${sub}</div>
    </div>
    <div class="row-badges">${badges.join('')}</div>`;
  if (action) {
    const btn = document.createElement('button');
    btn.className = 'kill-btn';
    btn.textContent = action.label;
    btn.addEventListener('click', action.onClick);
    el.appendChild(btn);
  }
  return el;
}

const badge = (text, kind = '') => `<span class="pill ${kind}">${escapeHtml(text)}</span>`;

/**
 * What a session is grouped and titled by. One expression, used by the rows, the
 * headings and the bulk stop, because a group whose name does not match the rows
 * under it would stop the wrong set.
 */
const groupKey = (s) =>
  s.project || s.cwd || (s.pid ? `pid ${s.pid}` : s.name) || 'unknown';

/**
 * Sessions banded by project, biggest band first.
 *
 * This is how the box actually gets into the state worth acting on: one project's
 * panel left open across a day, eight sessions deep, interleaved with another's.
 * Grouping them is what makes "stop that project's sessions" one tap.
 *
 * Biggest first, so the bands that get a heading come before the projects with a
 * single session — which are left as bare rows, because a heading over one row
 * only repeats the project name the row already carries.
 */
function byProject(sessions) {
  const groups = new Map();
  for (const s of sessions) {
    const key = groupKey(s);
    groups.set(key, [...(groups.get(key) || []), s]);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}

/**
 * A project's heading inside a surface. Quieter than a row on purpose: it is a
 * place to act on the group, not another session.
 *
 * The button appears only from two sessions up. With one, the row's own Stop does
 * the same thing, and two buttons for one outcome is how you tap the wrong one.
 */
function groupHeading(kind, name, sessions) {
  const el = document.createElement('div');
  el.className = 'group-head';
  const stoppable = SURFACES[kind].targets(sessions).length;
  const totalKb = sessions.reduce((sum, s) => sum + (s.rssKb || 0), 0);
  el.innerHTML =
    `<span class="group-name">${escapeHtml(name)}</span>`
    + `<span class="group-note">${sessions.length} · ${mb(totalKb)}</span>`;
  if (stoppable > 1) {
    const btn = document.createElement('button');
    btn.className = 'kill-btn group-btn';
    btn.textContent = `${SURFACES[kind].verb} all ${stoppable}`;
    btn.addEventListener('click', () => stopAll(kind, name));
    el.appendChild(btn);
  }
  return el;
}

function empty(text) {
  const el = document.createElement('div');
  el.className = 'empty small';
  el.textContent = text;
  return el;
}

/**
 * Stop something.
 *
 * The two-step is the point, not friction to be smoothed away: the server refuses
 * anything that might hold a turn in flight and says why, and that reason becomes
 * the question. `force` is only ever sent as the answer to a refusal the user has
 * actually read.
 */
async function kill(kind, target, label) {
  const send = async (force) => {
    const res = await api('/api/admin/kill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, target, force }),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  try {
    const first = await send(false);
    if (first.status === 200) {
      toast(`Stopped ${label}.`);
      refresh();
      return;
    }
    if (first.status !== 409) {
      toast(first.body.error || `Server returned ${first.status}`);
      return;
    }
    // The refusal, verbatim, as the question. It names what would be lost, which
    // is the only thing that makes the answer meaningful.
    if (!confirm(`${first.body.error}\n\nStop it anyway?`)) return;
    const forced = await send(true);
    if (forced.status === 200) {
      toast(`Stopped ${label}.`);
      refresh();
    } else {
      toast(forced.body.error || `Server returned ${forced.status}`);
    }
  } catch (err) {
    if (!redirecting) toast(err.message);
  }
}

/**
 * The three surfaces, as the bulk stop needs to see them: what one of these is
 * called, which group it belongs to, and what the server would refuse it for.
 *
 * That last field is the one that earns this table. A bulk stop cannot ask per row
 * — asking fifteen times is the thing it exists to avoid — so it aggregates the
 * same facts the fifteen refusals would have carried and puts them in the single
 * question it does ask. These reasons therefore mirror the rules in
 * `chat-service/admin.js`'s `kill()`, and must not drift from them: the server
 * still enforces them, and still refuses anything this page gets wrong.
 */
const SURFACES = {
  broker: {
    noun: 'editor panel session',
    verb: 'Stop',
    risk: 'a turn in flight cannot be recovered',
    targets: (list) => list.map((s) => ({
      target: s.pid,
      group: groupKey(s),
      // A probe has no reason at all, which is why a page full of them asks the
      // short question. `working` is null when the broker could not be asked, and
      // null is not a reason to claim anything.
      //
      // Waiting on an answer is named first and separately, because it is the one
      // reason the confirmation can talk you out of: "working right now" is a
      // machine you would be interrupting, "waiting for you" is a machine that
      // would still be there when you get back to it.
      live: s.awaiting
        ? 'waiting for an answer from you'
        : s.working ? 'working right now' : s.clients ? 'open on a device' : null,
    })),
  },
  tmux: {
    noun: 'terminal session',
    verb: 'End',
    risk: 'scrollback cannot come back',
    // Only what `cc` or a Mux shell pane started, matching the row buttons: the
    // server refuses the rest, and a bulk action must not quietly try things that
    // cannot work.
    targets: (list) => list.filter((s) => s.isClaudeSession || s.isShell).map((s) => ({
      target: s.name,
      group: groupKey(s),
      live: s.awaiting
        ? 'waiting for an answer from you'
        : s.working ? 'working right now' : s.attachedClients ? 'open on a device' : 'holding its scrollback',
    })),
  },
};

/** "2 working right now, 1 open on a device" — the refusals, counted. */
function liveSummary(targets) {
  const counts = new Map();
  for (const t of targets) if (t.live) counts.set(t.live, (counts.get(t.live) || 0) + 1);
  return [...counts].map(([reason, n]) => `${n} ${reason}`).join(', ');
}

let stopping = false;

/**
 * Stop a whole surface, or one project's sessions on it.
 *
 * The list comes from a fresh `overview()` rather than from the rows on screen.
 * Polling stops while the tab is hidden, so what is rendered can be minutes old,
 * and this is the one place where acting on a stale list means killing a turn that
 * started after it was drawn.
 *
 * Then it is the ordinary per-item kill, N times, with `force` — the answer the
 * user just gave to the aggregate question. No new route: `kill()` re-reads the
 * process table and re-checks parentage for every pid it signals, and a bulk stop
 * is not a reason to give up the one check that keeps a pid from the client from
 * becoming a signal to an arbitrary process.
 */
async function stopAll(kind, group = null) {
  const surface = SURFACES[kind];
  if (!surface || stopping) return;
  try {
    const res = await api('/api/admin/overview');
    if (!res.ok) throw new Error(`server returned ${res.status}`);
    const data = await res.json();
    const targets = surface.targets(data.surfaces[kind] || [])
      .filter((t) => group === null || t.group === group);
    if (!targets.length) {
      toast('Nothing left to stop.');
      refresh();
      return;
    }

    const plural = targets.length === 1 ? '' : 's';
    const summary = liveSummary(targets);
    const question =
      `${surface.verb} all ${targets.length} ${group ? `${group} ` : ''}${surface.noun}${plural}?`
      + (summary ? `\n\n${summary} — ${surface.risk}.` : '');
    if (!confirm(question)) return;

    stopping = true;
    toast(`Stopping ${targets.length} ${surface.noun}${plural}…`, 60_000);
    let stopped = 0;
    let lastError = null;
    for (const t of targets) {
      const one = await api('/api/admin/kill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, target: t.target, force: true }),
      });
      if (one.status === 200) stopped += 1;
      else lastError = (await one.json().catch(() => ({}))).error || `server returned ${one.status}`;
    }
    // Partial is the normal outcome, not an error: something on this list can exit
    // on its own between the overview and its turn in the loop.
    toast(stopped === targets.length
      ? `Stopped ${stopped} ${surface.noun}${plural}.`
      : `Stopped ${stopped} of ${targets.length} — ${lastError}`);
    refresh();
  } catch (err) {
    if (!redirecting) toast(err.message);
  } finally {
    stopping = false;
  }
}

async function reap() {
  try {
    const res = await api('/api/admin/reap', { method: 'POST' });
    const { stopped, freedKb } = await res.json();
    toast(stopped ? `Stopped ${stopped} probe${stopped === 1 ? '' : 's'}, freed ${rss(freedKb)}.` : 'No probes to stop.');
    refresh();
  } catch (err) {
    if (!redirecting) toast(err.message);
  }
}

function renderFindings(findings) {
  const host = $('#findings');
  host.innerHTML = '';
  for (const f of findings) {
    const el = document.createElement('div');
    el.className = `finding ${f.level}`;
    el.innerHTML =
      `<div class="finding-text">${escapeHtml(f.text)}</div>` +
      (f.detail ? `<div class="finding-detail">${escapeHtml(f.detail)}</div>` : '');
    if (f.action === 'reap') {
      const btn = document.createElement('button');
      btn.className = 'kill-btn';
      btn.textContent = 'Reap';
      btn.addEventListener('click', reap);
      el.appendChild(btn);
    }
    host.appendChild(el);
  }
}

function renderHost(host) {
  const el = $('#host');
  const memPct = host.memory.percent ?? 0;
  const diskPct = host.disk?.percent ?? 0;
  el.innerHTML = `
    <div class="card">
      <div class="card-label">Memory</div>
      <div class="card-value">${memPct}%</div>
      <div class="meter"><span style="width:${Math.min(memPct, 100)}%" class="${memPct >= 85 ? 'hot' : ''}"></span></div>
      <div class="card-note">${mb(host.memory.totalKb - host.memory.freeKb)} of ${mb(host.memory.totalKb)}</div>
    </div>
    <div class="card">
      <div class="card-label">Disk</div>
      <div class="card-value">${host.disk ? `${diskPct}%` : '—'}</div>
      <div class="meter"><span style="width:${Math.min(diskPct, 100)}%" class="${diskPct >= 85 ? 'hot' : ''}"></span></div>
      <div class="card-note">${host.disk ? `${mb(host.disk.usedKb)} of ${mb(host.disk.totalKb)}` : 'unknown'}</div>
    </div>
    ${loadCard(host.load, host.cpus)}
    <div class="card">
      <div class="card-label">Uptime</div>
      <div class="card-value">${duration(host.uptimeSeconds)}</div>
      <div class="card-note">${escapeHtml(host.hostname)}</div>
    </div>
    ${buildCard(host.build)}`;
}

/**
 * The load average, against the cores it is shared between — a bare 3 says
 * nothing until you know whether the box has 2 cores or 32. The meter is full when
 * every core is busy; past that, work is waiting for a CPU. Green while there is
 * room, amber from 70% of the cores, red from all of them.
 *
 * The note never says more than 100%: a load of 23 on 8 cores is not "292% busy",
 * it is every core in use and about 15 tasks queued behind them, so that is what
 * it says.
 *
 * An older server sends no `cpus`; then it is the bare number, as it always was.
 */
function loadLevel(perCore) {
  if (perCore >= 1) return 'over';
  if (perCore >= 0.7) return 'busy';
  return 'calm';
}
function loadCard(load, cpus) {
  const [now, five, fifteen] = load;
  const later = `5m ${five} · 15m ${fifteen}`;
  if (!cpus) {
    return `
    <div class="card">
      <div class="card-label">Load</div>
      <div class="card-value">${now}</div>
      <div class="card-note">1m · ${later}</div>
    </div>`;
  }
  const pct = Math.round((now / cpus) * 100);
  const level = loadLevel(now / cpus);
  const waiting = Math.round(now - cpus);
  const share = pct < 100 ? `${pct}% of the cores`
    : waiting >= 1 ? `all cores busy, ~${waiting} waiting`
    : 'all cores busy';
  return `
    <div class="card load ${level}">
      <div class="card-label">Load</div>
      <div class="card-value">${now}<span class="card-of"> / ${cpus} cores</span></div>
      <div class="meter"><span style="width:${Math.min(pct, 100)}%" class="${level}"></span></div>
      <div class="card-note">${share} · ${later}</div>
    </div>`;
}

/**
 * Which payload this box is running, as the last card in the Host row.
 *
 * Here because the two questions are the same one: half of "why is this box
 * behaving oddly" is "is it even running what I think it is", and the answer used
 * to require an SSM shell. A deploy that reported success while shipping a stale
 * tree looks exactly like a feature that does not work.
 *
 * Tolerant of a `build` that is not there at all: this page polls a server that a
 * deploy is in the middle of restarting, and an older one does not send this
 * field. A missing card beats a dashboard that throws in its first render.
 */
function buildCard(build) {
  if (!build) return '';
  const id = build.commit ? `${build.commit}${build.dirty ? '+' : ''}` : 'unstamped';
  const note = [
    build.version ? `v${build.version}` : '',
    build.builtAt ? `deployed ${duration((Date.now() - build.builtAt) / 1000)} ago` : '',
    build.dirty ? 'from a tree with uncommitted changes' : '',
    build.subject,
  ]
    .filter(Boolean)
    .join(' · ');
  return `
    <div class="card full">
      <div class="card-label">Build</div>
      <div class="card-value">${escapeHtml(id)}</div>
      <div class="card-note">${escapeHtml(note)}</div>
    </div>`;
}

/**
 * The `autoUpdate` setting and what it has done, from the updater's own
 * `status --json` (scripts/triplec-update.mjs, via chat-service/admin.js), and a
 * form to change it.
 *
 * A change made here is saved on the box, beside the updater's state, not in the
 * deployment's config file: a deploy rewrites the box's copy of that file, and would
 * undo it. It lasts until someone changes `autoUpdate` in the config file itself,
 * which then wins (applyBoxSettings in the updater). The form says which values
 * are the box's own and offers the config's back.
 */
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const when = (ms) => {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? clock(ms)
    : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${clock(ms)}`;
};
const ago = (ms) => `${duration((Date.now() - ms) / 1000)} ago`;
const repoName = (url) => String(url || '').replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
const MODE_NOTE = {
  off: 'updates are by hand',
  notify: 'pushes a notification when one is ready; never installs',
  install: 'installs by itself, tests first, rolls back on failure',
};

function updatesCards(u) {
  if (u.error) {
    return `
    <div class="card full">
      <div class="card-label">Auto-update</div>
      <div class="card-value">unknown</div>
      <div class="card-note">${escapeHtml(u.error)}</div>
    </div>`;
  }
  const s = u.settings || {};
  const on = s.mode !== 'off';

  // Where things stand, in one line: the question this section exists to answer.
  const installed = u.installed ? `${u.installed.commit}${u.installed.dirty ? '+' : ''}` : 'unknown';
  let state;
  let stateNote;
  if (u.current) {
    state = `up to date at ${installed}`;
    stateNote = u.tip?.seenAt ? `${s.branch} tip, seen ${ago(u.tip.seenAt)}` : '';
  } else if (u.tip) {
    state = `${installed} → ${u.tip.sha.slice(0, 7)}`;
    stateNote = u.soakingUntil
      ? `soaking until ${when(u.soakingUntil)}`
      : u.last?.outcome === 'waiting' || u.last?.outcome === 'ready' ? u.last.detail : `${s.branch} has moved on`;
  } else {
    state = installed;
    stateNote = 'the branch has not been checked yet';
  }
  const last = u.last
    ? `last run ${ago(u.last.at)}: ${u.last.outcome}${u.last.outcome === 'installed' ? ` ${u.last.detail}` : ''}`
    : 'no update has run on this box';

  return `
    <div class="card full">
      <div class="card-label">Auto-update</div>
      <div class="card-value">${escapeHtml(s.mode)}</div>
      <div class="card-note">${escapeHtml([
        MODE_NOTE[s.mode],
        `follows ${s.branch} of ${repoName(s.repo)}`,
        on ? `checks every ${s.checkMinutes} min, timer ${u.timer?.active ? 'running' : u.timer?.state || 'unknown'}` : '',
        on && u.nextCheckAt ? `next ${clock(u.nextCheckAt)}` : '',
      ].filter(Boolean).join(' · '))}</div>
    </div>
    <div class="card full update-status">
      <div class="card-label">Status</div>
      <div class="card-value">${escapeHtml(state)}</div>
      <div class="card-note">${escapeHtml([stateNote, last].filter(Boolean).join(' · '))}</div>
      <button type="button" class="update-now"${updating.since ? ' disabled' : ''}>${
        updating.since ? 'Updating…' : u.current ? 'Check now' : 'Update now'}</button>
    </div>`;
}

/**
 * The Update now button: `triplec-update run --now` (updateNow in admin.js), which
 * skips the soak, the window and the wait for quiet. In flight until the updater
 * records a run newer than the press, or ten minutes, whichever comes first.
 */
const updating = { since: 0, lastAt: null };

async function updateNow() {
  if (!confirm('Update this box now?\n\nThis fetches the branch, runs the tests and installs if there is anything new, without waiting for quiet. Installing restarts the chat service, which ends any chat turn in progress; terminals and the editor keep running.')) return;
  updating.since = Date.now();
  refreshUpdateButton();
  try {
    const res = await api('/api/admin/update', { method: 'POST' });
    const result = await res.json().catch(() => ({}));
    if (!res.ok) {
      updating.since = 0;
      toast(result.error || `Server returned ${res.status}`, 10000);
    } else {
      toast('Updating. This page reconnects if the chat service restarts.', 8000);
    }
  } catch (err) {
    updating.since = 0;
    if (!redirecting) toast(err.message);
  }
  refreshUpdateButton();
}

function refreshUpdateButton() {
  const btn = $('#updates .update-now');
  if (!btn) return;
  btn.disabled = Boolean(updating.since);
  if (updating.since) btn.textContent = 'Updating…';
}

/**
 * Every setting of this deployment, editable: the Settings section.
 *
 * The list comes from the server (`triplec-config status`, scripts/box-config.mjs):
 * every key of the config, its value in the config file, what applies now, and
 * where a change to it takes effect. So a key added to the config later appears
 * here without this page changing.
 *
 * A save is kept on the box, not in the config file — a deploy rewrites the box's
 * copy of the file and would undo it — and lasts until that key changes in the
 * file itself. Where it takes effect depends on the key:
 *   timer  auto-update: on the updater's next run
 *   box    when Apply is pressed, which reinstalls and restarts the chat service
 *   stack  on AWS, at the next full ./deploy.sh, which reads it from this box
 */
const SCOPE_NOTE = {
  timer: 'applies on the next update check',
  box: 'applies when you press Apply',
  stack: 'needs a full deploy',
};
/*
 * The menu. Each tab takes the keys that match and are not taken by a tab above it;
 * the last takes whatever is left, so a key nobody described here still has a place.
 * A tab with no key in this deployment (AWS and a host install differ) is not drawn.
 */
const TABS = [
  { id: 'mux', title: 'Sessions', about: 'How work is laid out on the Mux.', match: /^(mux\.(slotTerminals|workspaces|slots|panes))$/ },
  { id: 'messages', title: 'Messages', about: 'What the Mux tells you. Errors are always shown.', match: /^mux\./ },
  { id: 'claude', title: 'Claude', about: 'The model and how much it may do by itself.', match: /^(claude\..*|defaultModel|permissionMode|effortLevel)$/ },
  { id: 'updates', title: 'Updates', about: 'How this box keeps itself up to date.', match: /^autoUpdate\./ },
  { id: 'features', title: 'Features', about: 'Parts of TripleC this box has.', match: /^features\./ },
  { id: 'browser', title: 'Browser', about: 'The Chrome that runs on this box.', match: /^browser\./ },
  { id: 'signin', title: 'Sign-in', about: 'Who can open this box. A mistake here can lock you out.', match: /^(auth|oidc)\.|^(authMode|allowedCidrs|instanceAdminAccess)$/ },
  { id: 'identity', title: 'Name & projects', about: 'What the app and its commits are called, and the projects it lists.', match: /^(pwa\..*|gitUser.*|projects|projectsRoot)$/ },
  { id: 'site', title: 'Site & security', about: 'The landing site and the security stack.', match: /^(landing|security|deployFrom)\./ },
  { id: 'machine', title: 'Machine', about: 'Addresses, sizes and folders. Rarely changed.', match: /./ },
];
const tabOf = (p) => TABS.find((t) => t.match.test(p)).id;

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The values a key may have, as [value, words]; the current one is added if missing. */
const CHOICES = {
  'autoUpdate.mode': [['off', 'Off'], ['notify', 'Tell me, don\'t install'], ['install', 'Install by itself']],
  'mux.slotTerminals': [[false, 'Its own clone (recommended)'], [true, 'A worktree slot']],
  'claude.authMode': [['login', 'Claude login'], ['bedrock', 'Amazon Bedrock'], ['vertex', 'Google Vertex AI'], ['apiKey', 'API key']],
  'claude.permissionMode': ['manual', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions'].map((v) => [v, v]),
  permissionMode: ['default', 'acceptEdits', 'plan', 'bypassPermissions'].map((v) => [v, v]),
  'claude.effort': EFFORTS.map((v) => [v, v]),
  authMode: [['password', 'Password'], ['oidc', 'Company sign-in (OIDC)']],
  'browser.scale': [[1, '1× (smooth)'], [2, '2× (sharp, slower)']],
};

/** What each key is, in words. One not here is shown by its own name. */
const WORDS = {
  'mux.slotTerminals': ['A second session opens in', 'Features keep people\'s sessions apart and leave worktrees to Claude. Slots are the older way: numbered worktrees you open yourself.'],
  'mux.workspaces': ['Clones per repository', 'The project itself plus its features.'],
  'mux.slots': ['Slots per project', 'Only used when a second session opens in a slot.'],
  'mux.panes': ['Panes', 'How many terminals the Mux can hold, across all its windows.'],
  maxLiveSessions: ['Live sessions', 'No longer used.'],
  'mux.show.lag': ['Waiting for the server', 'The banner that explains a slow answer.'],
  'mux.lagSeconds': ['Show that banner after', 'Seconds without an answer.'],
  'mux.show.progress': ['Progress', 'Short messages that something started or finished.'],
  'mux.show.notes': ['Notes in a pane', 'What a new session was started on.'],
  'mux.show.details': ['Sidebar details', 'Branch, changed files and unpushed commits under each row.'],
  'mux.show.account': ['Claude account', 'Whether a terminal is on the personal or the organization account.'],
  'claude.authMode': ['How Claude signs in', ''],
  'claude.defaultModel': ['Default model', 'Empty is Claude Code\'s own choice.'],
  defaultModel: ['Default model', ''],
  'claude.permissionMode': ['Permission mode', 'No longer used: terminals take ~/.claude/settings.json.'],
  permissionMode: ['Permission mode', 'What Claude may do without asking.'],
  'claude.effort': ['Effort', 'No longer used: terminals take ~/.claude/settings.json.'],
  effortLevel: ['Effort', ''],
  'claude.loginShellPath': ['Use my shell\'s PATH', 'So tools installed for your shell are found.'],
  'claude.vertex.projectId': ['Vertex project', 'Only with Google Vertex AI.'],
  'claude.vertex.region': ['Vertex region', 'Only with Google Vertex AI.'],
  'autoUpdate.mode': ['When there is an update', ''],
  'autoUpdate.repo': ['Repository', ''],
  'autoUpdate.branch': ['Branch', ''],
  'autoUpdate.soakHours': ['Wait before installing', 'Hours a new version must be out first.'],
  'autoUpdate.window': ['Only between', 'A daily time window. Empty is any time.'],
  'autoUpdate.idleMinutes': ['Only when quiet for', 'Minutes with nobody using the app.'],
  'autoUpdate.checkMinutes': ['Check every', 'Minutes.'],
  'autoUpdate.push': ['Notify my devices', ''],
  'features.editor': ['Editor', 'VS Code in the browser.'],
  'features.voice': ['Voice', 'Dictation on this box.'],
  'features.polish': ['Tidy dictation', 'Needs Amazon Bedrock.'],
  'features.push': ['Notifications', 'Tell your devices when a turn ends.'],
  'features.mux': ['Mux', 'The main view.'],
  'features.admin': ['This page', 'Turning it off removes this page. Only the config file brings it back.'],
  'features.retire': ['Delete projects', 'Push and delete a project from the Mux.'],
  'features.browser': ['Browser', 'A Chrome that Claude can drive.'],
  'browser.enabled': ['Browser', 'A Chrome that Claude can drive.'],
  'browser.account': ['Google account', 'Whose Chrome profile opens. Empty is the last one used.'],
  'browser.scale': ['Sharpness', ''],
  'browser.fps': ['Frames per second', '60 is smoother and uses more CPU.'],
  'pwa.name': ['App name', 'Shown in titles and on the home screen.'],
  gitUserName: ['Git name', 'Who commits are from.'],
  gitUserEmail: ['Git email', ''],
  projects: ['Projects', 'The repositories on this box, as JSON.'],
  projectsRoot: ['Projects folder', 'Where new projects are cloned.'],
  allowedCidrs: ['Allowed networks', 'Address ranges that can reach the box.'],
};

const settings = { built: false, dirty: new Map(), saving: false, last: null, fieldsKey: '', tab: null, filter: '' };
const TAB_KEY = 'triplec-settings-tab';

const labelOf = (p) => WORDS[p]?.[0] || (p.includes('.') ? p.split('.').slice(1).join('.') : p);
const choicesOf = (f) => {
  const known = CHOICES[f.path];
  if (!known) return null;
  return known.some(([v]) => v === f.value) ? known : [...known, [f.value, String(f.value)]];
};

function kindOf(f) {
  if (CHOICES[f.path]) return 'enum';
  const v = f.file ?? f.value;
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return 'number';
  if (Array.isArray(v)) return v.every((x) => typeof x === 'string') ? 'list' : 'json';
  if (v !== null && typeof v === 'object') return 'json';
  return 'text';
}

function inputFor(f) {
  const kind = kindOf(f);
  const name = escapeHtml(f.path);
  // A choice's value is its JSON, so true, 2 and "2" stay what they are.
  if (kind === 'enum') return `<select name="${name}">${choicesOf(f).map(([v, words]) => `<option value="${escapeHtml(JSON.stringify(v))}">${escapeHtml(words)}</option>`).join('')}</select>`;
  if (kind === 'bool') return `<input type="checkbox" class="switch" name="${name}">`;
  if (kind === 'number') return `<input type="number" name="${name}" step="1">`;
  if (kind === 'list') return `<textarea name="${name}" rows="2" placeholder="one per line"></textarea>`;
  if (kind === 'json') return `<textarea name="${name}" rows="3" spellcheck="false"></textarea>`;
  return `<input type="text" name="${name}" spellcheck="false">`;
}

function readField(form, f) {
  const el = form.elements[f.path];
  const kind = kindOf(f);
  if (kind === 'enum') return JSON.parse(el.value);
  if (kind === 'bool') return el.checked;
  if (kind === 'number') return el.value === '' ? null : Number(el.value);
  if (kind === 'list') return el.value.split('\n').map((x) => x.trim()).filter(Boolean);
  if (kind === 'json') {
    try {
      return JSON.parse(el.value);
    } catch {
      return el.value; // refused by the server, with the reason
    }
  }
  return el.value;
}

function writeField(form, f) {
  const el = form.elements[f.path];
  const kind = kindOf(f);
  const v = f.value;
  if (kind === 'enum') el.value = JSON.stringify(v);
  else if (kind === 'bool') el.checked = Boolean(v);
  else if (kind === 'list') el.value = (v || []).join('\n');
  else if (kind === 'json') el.value = JSON.stringify(v, null, 1);
  else el.value = v ?? '';
}

function buildSettings(form, config) {
  // In the order WORDS has them, which puts what people change first; the rest after.
  const order = Object.keys(WORDS);
  const rank = (f) => (order.indexOf(f.path) + 1 || order.length + 1);
  const groups = TABS.map((t) => ({ ...t, fields: config.fields.filter((f) => tabOf(f.path) === t.id).sort((a, b) => rank(a) - rank(b)) }))
    .filter((t) => t.fields.length);
  form.innerHTML = `
    <div class="settings-intro"></div>
    <input type="search" class="settings-search" placeholder="Search all settings" aria-label="Search all settings">
    <div class="settings-body">
      <div class="settings-tabs" role="tablist" aria-label="Settings">
        ${groups.map((t) => `<button type="button" role="tab" id="tab-${t.id}" aria-controls="panel-${t.id}" data-tab="${t.id}">
          <span>${escapeHtml(t.title)}</span><span class="settings-count"></span></button>`).join('')}
      </div>
      <div class="settings-panels">
        ${groups.map((t) => `
        <section class="settings-group" role="tabpanel" id="panel-${t.id}" aria-labelledby="tab-${t.id}" data-section="${t.id}">
          <h3>${escapeHtml(t.title)}</h3>
          <p class="settings-about">${escapeHtml(t.about)}</p>
          ${t.fields.map((f) => `
          <label class="setting kind-${kindOf(f)}" data-key="${escapeHtml(f.path)}">
            <span class="setting-label">${escapeHtml(labelOf(f.path))}<span class="setting-origin"></span></span>
            <span class="setting-input">${inputFor(f)}</span>
            <span class="setting-note">${WORDS[f.path]?.[1] ? `<span class="setting-help">${escapeHtml(WORDS[f.path][1])}</span>` : ''}
              <span class="setting-meta"><code>${escapeHtml(f.path)}</code> <span class="setting-scope ${f.scope}">${SCOPE_NOTE[f.scope]}</span><span class="setting-file"></span>
              <button type="button" class="setting-reset hidden" data-reset="${escapeHtml(f.path)}">use the file's</button></span></span>
          </label>`).join('')}
        </section>`).join('')}
        <p class="settings-none hidden">No setting matches.</p>
      </div>
    </div>
    <div class="settings-bar">
      <p class="settings-status" role="status"></p>
      <div class="settings-actions">
        <button type="submit" class="settings-save">Save</button>
        <button type="button" class="settings-revert hidden">Undo changes</button>
        <button type="button" class="settings-apply hidden">Apply now</button>
      </div>
      <p class="settings-pending hidden"></p>
    </div>`;
  let wanted = settings.tab;
  try {
    wanted ||= localStorage.getItem(TAB_KEY);
  } catch {
    /* storage blocked: the first tab */
  }
  settings.tab = groups.some((t) => t.id === wanted) ? wanted : groups[0].id;
  settings.filter = '';
  showTab(form);
  if (settings.built) {
    settings.fieldsKey = config.fields.map((f) => f.path).join('|');
    return; // the form's own listeners are already on it
  }
  form.addEventListener('click', (e) => {
    const tab = e.target?.closest?.('[data-tab]')?.dataset.tab;
    if (tab) pickTab(form, tab);
    if (e.target?.classList?.contains('settings-revert')) {
      settings.dirty.clear();
      for (const f of settings.last.fields) writeField(form, f);
      paintSettings(form);
    }
    if (e.target?.classList?.contains('settings-apply')) applySettings();
  });
  // As a tab list is expected to work: the arrows move along it.
  form.addEventListener('keydown', (e) => {
    if (!e.target?.dataset?.tab) return;
    const tabs = [...form.querySelectorAll('[data-tab]')];
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = tabs[(tabs.indexOf(e.target) + step + tabs.length) % tabs.length];
    pickTab(form, next.dataset.tab);
    next.focus();
  });
  form.addEventListener('input', (e) => {
    if (e.target?.classList?.contains('settings-search')) {
      settings.filter = e.target.value.trim().toLowerCase();
      showTab(form);
      return;
    }
    const p = e.target?.name;
    if (!p) return;
    settings.dirty.set(p, true);
    paintSettings(form);
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const changes = {};
    for (const p of settings.dirty.keys()) {
      const f = settings.last.fields.find((x) => x.path === p);
      if (f) changes[p] = readField(form, f);
    }
    postSettings(form, { changes });
  });
  form.addEventListener('click', (e) => {
    const p = e.target?.dataset?.reset;
    if (!p) return;
    e.preventDefault();
    postSettings(form, { reset: [p] });
  });
  settings.built = true;
  settings.fieldsKey = config.fields.map((f) => f.path).join('|');
}

function pickTab(form, tab) {
  settings.tab = tab;
  settings.filter = '';
  form.querySelector('.settings-search').value = '';
  try {
    localStorage.setItem(TAB_KEY, tab);
  } catch {
    /* not remembered */
  }
  showTab(form);
}

/** One tab's settings, or, with something typed in the search, every match. */
function showTab(form) {
  const words = settings.filter.split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const panel of form.querySelectorAll('.settings-group')) {
    let here = 0;
    for (const row of panel.querySelectorAll('.setting')) {
      const p = row.dataset.key;
      const text = `${p} ${labelOf(p)} ${WORDS[p]?.[1] || ''}`.toLowerCase();
      const hit = words.every((w) => text.includes(w));
      row.classList.toggle('hidden', !hit);
      here += hit;
    }
    const on = words.length ? here > 0 : panel.dataset.section === settings.tab;
    panel.classList.toggle('hidden', !on);
    if (on) shown += here;
  }
  form.querySelector('.settings-none').classList.toggle('hidden', shown > 0);
  for (const tab of form.querySelectorAll('[data-tab]')) {
    const on = !words.length && tab.dataset.tab === settings.tab;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = tab.dataset.tab === settings.tab ? 0 : -1;
  }
}

function paintSettings(form) {
  const c = settings.last;
  if (!c?.fields) return;
  for (const f of c.fields) {
    const row = form.querySelector(`[data-key="${CSS.escape(f.path)}"]`);
    if (!row) continue;
    row.classList.toggle('changed', f.changed);
    row.classList.toggle('dirty', settings.dirty.has(f.path));
    row.querySelector('.setting-origin').textContent = f.changed ? ' · set here' : f.superseded ? ' · replaced by the file' : '';
    const shown = (v) => (Array.isArray(v) ? v.join(', ') || '(none)' : v === '' ? '(empty)' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    row.querySelector('.setting-file').textContent = f.changed ? ` · the file says ${shown(f.file)}` : '';
    row.querySelector('.setting-reset').classList.toggle('hidden', !f.changed);
  }
  for (const tab of form.querySelectorAll('[data-tab]')) {
    const panel = form.querySelector(`#panel-${tab.dataset.tab}`);
    const unsaved = panel.querySelectorAll('.setting.dirty').length;
    const n = panel.querySelectorAll('.setting.changed').length;
    const count = tab.querySelector('.settings-count');
    count.textContent = unsaved ? '●' : n || '';
    count.title = unsaved ? 'Not saved yet' : n ? `${n} set here` : '';
  }
  const dirty = settings.dirty.size;
  form.querySelector('.settings-save').disabled = !dirty || settings.saving;
  form.querySelector('.settings-save').textContent = dirty ? `Save ${dirty} change${dirty === 1 ? '' : 's'}` : 'Save';
  form.querySelector('.settings-revert').classList.toggle('hidden', !dirty);

  const applyPaths = c.pendingApply || [];
  const apply = form.querySelector('.settings-apply');
  apply.classList.toggle('hidden', !applyPaths.length || dirty > 0);
  apply.disabled = settings.applying;
  apply.textContent = settings.applying ? 'Applying…' : `Apply ${applyPaths.length} setting${applyPaths.length === 1 ? '' : 's'}`;

  const status = form.querySelector('.settings-status');
  const applied = settings.applied;
  if (dirty) status.textContent = 'Not saved yet.';
  else if (applyPaths.length) status.textContent = `Saved, not installed yet: ${applyPaths.map(labelOf).join(', ')}. Apply restarts the chat service; terminals and the editor keep running.`;
  else if (applied?.outcome === 'failed') status.textContent = `The last apply failed: ${applied.detail}`;
  else status.textContent = 'Saved here, a setting lasts across deploys until that key changes in the config file, which then wins.';

  const pending = form.querySelector('.settings-pending');
  const stack = c.pending?.stack || [];
  pending.classList.toggle('hidden', !stack.length);
  pending.textContent = stack.length
    ? `Waiting for a full deploy: ${stack.join(', ')}. This box cannot redeploy its own stack. From a machine with AWS credentials, run ./deploy.sh in a checkout of this repository; it reads these settings from this box before it deploys.`
    : '';
  form.querySelector('.settings-intro').textContent = c.superseded?.length
    ? `The config file has changed ${c.superseded.join(', ')} since it was set here, so the file's value applies.`
    : '';
}

async function postSettings(form, body) {
  settings.saving = true;
  paintSettings(form);
  try {
    const res = await api('/api/admin/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(result.error || `Server returned ${res.status}`, 10000);
      return;
    }
    if (body.changes) for (const p of Object.keys(body.changes)) settings.dirty.delete(p);
    toast(body.reset ? 'Back to the config file’s value.' : 'Saved.');
    renderSettings({ ...result, pendingApply: result.pendingApply ?? settings.last?.pendingApply }, settings.applied);
    refresh();
  } catch (err) {
    if (!redirecting) toast(err.message);
  } finally {
    settings.saving = false;
    paintSettings(form);
  }
}

async function applySettings() {
  const paths = settings.last?.pendingApply || [];
  if (!confirm(`Install ${paths.map(labelOf).join(', ')} on this box now?\n\nThis restarts the chat service, which serves these pages. Terminals and the editor keep running.`)) return;
  settings.applying = true;
  paintSettings($('#settings-form'));
  try {
    const res = await api('/api/admin/config/apply', { method: 'POST' });
    const result = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(result.error || `Server returned ${res.status}`, 10000);
      settings.applying = false;
    } else {
      toast('Applying. This page reconnects when the chat service is back.', 8000);
    }
  } catch (err) {
    settings.applying = false;
    if (!redirecting) toast(err.message);
  }
  paintSettings($('#settings-form'));
}

function renderSettings(config, applied) {
  const form = $('#settings-form');
  const show = Boolean(config?.fields?.length);
  form.classList.toggle('hidden', !show);
  $('#settings-label').classList.toggle('hidden', !config);
  $('#btn-settings').classList.toggle('hidden', !config);
  $('#settings-error').classList.toggle('hidden', !config?.error);
  $('#settings-error').textContent = config?.error ? `Settings could not be read: ${config.error}` : '';
  if (!show) return;
  // An apply in flight finishes when the updater records one newer than it started.
  if (settings.applying && applied && applied.at !== settings.applied?.at) settings.applying = false;
  settings.last = config;
  settings.applied = applied;
  const key = config.fields.map((f) => f.path).join('|');
  if (!settings.built || key !== settings.fieldsKey) {
    settings.dirty.clear();
    buildSettings(form, config);
  }
  // Never under someone's fingers: a field being edited keeps what was typed.
  for (const f of config.fields) if (!settings.dirty.has(f.path)) writeField(form, f);
  paintSettings(form);
}

function renderUpdates(updates) {
  const el = $('#updates');
  const show = Boolean(updates);
  el.classList.toggle('hidden', !show);
  $('#updates-label').classList.toggle('hidden', !show);
  if (updating.since && (Date.now() - updating.since > 10 * 60_000 || (updates?.last?.at && updates.last.at > updating.since))) {
    updating.since = 0;
  }
  el.innerHTML = show ? updatesCards(updates) : '';
  el.querySelector('.update-now')?.addEventListener('click', updateNow);
}

function renderUnits(units) {
  const el = $('#units');
  el.innerHTML = units
    .map(
      (u) => `
      <div class="unit ${u.active ? '' : 'down'}">
        <span class="dot"></span>
        <span class="unit-name">${escapeHtml(u.name)}</span>
        <span class="unit-state">${escapeHtml(u.active ? u.sub || 'active' : u.state)}</span>
        <span class="unit-mem">${u.memoryBytes ? rss(u.memoryBytes / 1024) : ''}</span>
      </div>`,
    )
    .join('');
}

function renderBroker(sessions) {
  const el = $('#surface-broker');
  el.innerHTML = '';
  if (!sessions.length) {
    el.appendChild(empty('No editor conversations running.'));
    return;
  }
  for (const [name, group] of byProject(sessions)) {
    if (group.length > 1) el.appendChild(groupHeading('broker', name, group));
    // Probes last, within the project: they are noise until you want to reap them,
    // and a live conversation is what you came here to look at.
    const sorted = [...group].sort((a, b) => Number(a.probe) - Number(b.probe));
    for (const s of sorted) el.appendChild(brokerRow(s));
  }
}

/**
 * What the wait is about, in the words the person answering it will recognise.
 *
 * A permission prompt is best named by its tool — "needs you · Bash" is the whole
 * story. A question is not: the broker names it `AskUserQuestion` because that is
 * what the tool is called, which tells a reader nothing they want, so it is spelled
 * out instead. Never the request's input, here or in the API: this page is visible
 * to anyone who can reach it, and a tool's arguments are the conversation's content.
 */
function askedAbout(s) {
  if (s.awaiting === 'question') return 'a question';
  return s.awaitingName || 'a tool';
}

function brokerRow(s) {
  const badges = [];
  if (s.probe) badges.push(badge('idle probe', 'warn'));
  // Only the broker can say any of these, and only about a process it still holds.
  // They are absent rather than false when it could not be asked.
  //
  // `awaiting` replaces `working` rather than sitting beside it. Both are true — a
  // conversation stopped at a permission prompt is mid-turn, and the broker is right
  // to keep saying so — but a row badged "working" and "needs you" at once makes the
  // reader pick which one to believe, and the answer they came for is the second.
  if (s.awaiting) badges.push(badge(`needs you · ${askedAbout(s)}`, 'ask'));
  else if (s.working) badges.push(badge('working', 'hot'));
  if (s.clients) badges.push(badge(`${s.clients} attached`));
  return row({
    title: groupKey(s),
    sub:
      `${escapeHtml(s.sessionId ? `${s.sessionId.slice(0, 8)}…` : 'no session')} · ` +
      `pid ${s.pid} · ${rss(s.rssKb)} · ${duration(s.ageSeconds)}` +
      // How long it has been stuck, next to how long it has been alive: an hour-old
      // session waiting ten seconds is fine, a ten-minute wait is someone's tab.
      (s.awaiting ? ` · waiting ${duration(s.awaitingMs == null ? null : s.awaitingMs / 1000)}` : ''),
    badges,
    action: {
      label: 'Stop',
      onClick: () => kill('broker', s.pid, s.probe ? 'the probe' : `the ${s.project} panel session`),
    },
  });
}

function renderTmux(sessions) {
  const el = $('#surface-tmux');
  el.innerHTML = '';
  if (!sessions.length) {
    el.appendChild(empty('No tmux sessions.'));
    return;
  }
  for (const s of sessions) {
    const badges = [];
    // The same words and colours as the chat and editor rows, and for the same
    // reason `awaiting` replaces `working` there — see brokerRow. No badge is idle;
    // `working: null` (nothing could be asked) also shows none rather than a guess.
    if (s.awaiting) badges.push(badge('needs you · a question', 'ask'));
    else if (s.working) badges.push(badge('working', 'hot'));
    // Plain, like the editor's: orange is kept for a turn in flight, and an
    // attached client used to wear it, which made every open terminal look busy.
    if (s.attachedClients) badges.push(badge(`${s.attachedClients} attached`));
    if (s.hasClaude) badges.push(badge('claude'));
    // A shell's title is its project, the same as the Claude beside it, so this is
    // what tells the two rows apart.
    if (s.isShell) badges.push(badge('shell'));
    if (s.serverInOwnUnit === false) badges.push(badge('wrong cgroup', 'warn'));
    el.appendChild(
      row({
        title: s.project || s.name,
        sub: `${rss(s.rssKb)} · ${s.createdAt ? duration((Date.now() - s.createdAt) / 1000) : '—'} old`,
        badges,
        // Only what `cc` or a Mux shell pane started. Someone's own session on
        // this server is shown because memory is memory, but the server refuses to
        // kill it and there is no reason to offer a button that cannot work.
        action: s.isClaudeSession || s.isShell
          ? {
            label: 'End',
            onClick: () => kill('tmux', s.name, `the ${s.project} ${s.isShell ? 'shell' : 'session'}`),
          }
          : null,
      }),
    );
  }
}

/**
 * The whole-surface button, in that surface's label.
 *
 * Shown only for two or more sessions spread across two or more projects. With one
 * session the row's own button is the same action; with one project the band
 * heading's is — and two buttons that do the same thing, a thumb-width apart, is
 * how you stop the wrong set.
 */
function setStopAll(kind, sessions) {
  const btn = $(`#stop-all-${kind}`);
  const targets = SURFACES[kind].targets(sessions);
  const projects = new Set(targets.map((t) => t.group));
  btn.classList.toggle('hidden', targets.length < 2 || projects.size < 2);
  btn.textContent = `${SURFACES[kind].verb} all ${targets.length}`;
}

let failures = 0;

async function refresh() {
  try {
    const res = await api('/api/admin/overview');
    if (!res.ok) throw new Error(`server returned ${res.status}`);
    const data = await res.json();
    failures = 0;

    renderFindings(data.findings);
    renderHost(data.host);
    renderUpdates(data.updates);
    renderSettings(data.config, data.updates?.applied || null);
    renderUnits(data.units);
    renderBroker(data.surfaces.broker);
    renderTmux(data.surfaces.tmux);
    for (const kind of Object.keys(SURFACES)) setStopAll(kind, data.surfaces[kind]);

    const total =
      data.surfaces.broker.length + data.surfaces.tmux.length;
    $('#admin-sub').textContent = `${total} session${total === 1 ? '' : 's'} · updated ${new Date(data.generatedAt).toLocaleTimeString()}`;
    $('#admin-footer').textContent =
      'Stopping a conversation here does not delete its transcript, so it can be '
      + 'resumed afterwards (claude --resume). A deploy restarts the chat service, '
      + 'which serves these pages; the editor and terminal sessions survive it.';
  } catch (err) {
    if (redirecting) return;
    failures += 1;
    $('#admin-sub').textContent = `couldn't load — ${err.message}`;
    // One failed poll on a phone is a tunnel, not an outage. Say so quietly, and
    // only shout once it is clearly not coming back.
    if (failures === 3) toast("Can't reach the server.");
  }
}

$('#btn-refresh').addEventListener('click', refresh);
$('#btn-settings').addEventListener('click', () => $('#settings-label').scrollIntoView({ behavior: 'smooth', block: 'start' }));
for (const kind of Object.keys(SURFACES)) {
  $(`#stop-all-${kind}`).addEventListener('click', () => stopAll(kind));
}

// Polled rather than pushed, once a second, so what is on screen is what the box
// is doing now. The numbers here are cheap (one `ps`, one `df`, five
// `systemctl show`) but they are not free, so this only runs while the page is
// actually being looked at — a phone in a pocket with this tab open must not keep
// waking the box. And a tick never stacks on one still in flight: on a loaded box
// an overview can take longer than the interval, and a queue of them is the load.
const POLL_MS = 1000;
let timer = null;
let polling = null;
function tick() {
  if (document.visibilityState !== 'visible' || polling) return;
  polling = refresh().finally(() => { polling = null; });
}
function startPolling() {
  stopPolling();
  timer = setInterval(tick, POLL_MS);
}
function stopPolling() {
  if (timer) clearInterval(timer);
  timer = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refresh();
    startPolling();
  } else {
    stopPolling();
  }
});

// Exposed for admin-test.js, which boots this file in jsdom for the same reason
// smoke-test.js boots app.js: a runtime error at load leaves a page that looks
// like the server is down, and this is the page you would be checking.
window.__adminForTest = { refresh, kill, stopAll, reap, renderFindings, buildCard, updatesCards, renderUpdates, renderSettings, duration, rss };

refresh();
startPolling();
