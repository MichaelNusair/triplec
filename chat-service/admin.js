/**
 * What is actually running on this box, and how to stop one of it.
 *
 * Every hard-won note in AGENTS.md was found the same way: an SSM shell, `ps`,
 * and `journalctl`. Ten never-spoken-to probe processes at ~205 MB each, 2.0 GB of
 * 7.8 GB. Three `claude` processes against one project, two devices telling
 * different stories. A tmux server in the wrong cgroup, discovered only when a
 * deploy killed the work it was supposed to protect. None of those were visible
 * from any of the app's own surfaces, and all of them are visible from `ps`.
 *
 * So this file is that shell, on a phone. It is read-only apart from three
 * explicit kills, and it deliberately does not become a monitoring system: no
 * history, no storage, no alerting. It answers "what is running right now" and
 * "why does this box feel wrong", which are the two questions that have actually
 * come up.
 *
 * THE BROKER GETS NO NEW OP, ON PURPOSE. Adding a list/kill op to
 * `claude-broker/broker.js` would be the obvious way to enumerate its sessions,
 * and it would be the wrong one: the conversations are children of that process,
 * so a change to it only takes effect at a restart, and a restart ends every live
 * conversation — the exact failure the broker exists to prevent. Its children are
 * ordinary processes owned by the same user as this service, so `ps` and `/proc`
 * answer most of this for free, and a SIGTERM to one of them is handled by the
 * broker's own exit handler, which tells the attached pages and unregisters the
 * session.
 *
 * What `ps` cannot answer is which conversation a process IS. Argv names one only
 * when the editor resumed it; a conversation started fresh is named by the CLI at
 * runtime, in an init event that only the broker sees — five of nine live
 * processes on the box, unnameable from outside. So the id comes from the READ-ONLY
 * `op: 'status'` the broker already answers, which is why this still needs no
 * change to `broker.js` and no restart: `chat-service/claude-status.js` has spoken
 * that op since it shipped. It is asked for a name, never for authority — every
 * stop still goes through a freshly-read process table and a parent we expected —
 * and an unanswered ask degrades to what argv says, never to a blank page.
 *
 * Security: this adds no authority. Every route in front of it sits behind the
 * same gate as `/ws`, which already hands the caller a shell with
 * `bypassPermissions`. What it must never do is turn a caller-supplied string
 * into a signal for an arbitrary process, so a pid is only ever signalled after
 * being found in a freshly-read process table under a parent we expected.
 */
import { readFile, readlink } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import os from 'os';
import { dirname } from 'path';
import { parseCpu } from './load.js';
import { brokerSessions as liveBrokerSessions, processStatus } from './claude-status.js';
import { buildInfo } from './build.js';
import { HOST_MODE, PROJECTS_ROOT, WORKSPACE_USER, feature } from './host.js';
import { projectLabel } from './projects.js';

const execFileAsync = promisify(execFile);

/**
 * The units the deployment is made of. Order is the order they are shown in.
 *
 * A host install names its own (deploy/host/install.sh) so they cannot be mistaken
 * for the workspace box's, and has the editor's two only when the editor is part
 * of it — a unit that was never installed is not a unit that is down.
 */
const UNIT = HOST_MODE
  ? { chat: 'triplec-chat', editor: 'triplec-editor', broker: 'triplec-broker', tmux: 'triplec-tmux' }
  : { chat: 'claude-chat', editor: 'code-server', broker: 'claude-broker', tmux: 'claude-tmux' };
const UNITS = [
  UNIT.chat,
  ...(HOST_MODE && !feature('editor') ? [] : [UNIT.editor, UNIT.broker]),
  ...(HOST_MODE && !feature('mux') ? [] : [UNIT.tmux]),
  'nginx',
];

const DATA_MOUNT = PROJECTS_ROOT;

/**
 * The updater, asked for `status --json` (scripts/triplec-update.mjs). It owns the
 * settings, the paths and the state file, so this reads none of them itself: a
 * second reader of state.json would be a second definition of what "up to date"
 * means. On AWS bootstrap.sh installs the wrapper; a host install says where its
 * own is (deploy/host/config.mjs). Read-only, and needs no privilege.
 */
const UPDATE_BIN = process.env.TRIPLEC_UPDATE_BIN || (HOST_MODE ? '' : '/usr/local/bin/triplec-update');
const UPDATE_TIMER = 'triplec-update.timer';
/**
 * Every other setting, the same way: `triplec-config` (scripts/box-config.mjs) owns
 * the store, the catalogue of keys and their validation, and this passes the page's
 * edits to it as one argv element, never through a shell.
 */
const CONFIG_BIN = process.env.TRIPLEC_CONFIG_BIN || (HOST_MODE ? '' : '/usr/local/bin/triplec-config');

async function configStatus(deps, args = ['status']) {
  if (!CONFIG_BIN) return null;
  const res = await deps.run(CONFIG_BIN, args, { timeout: 30_000 });
  if (!res.ok) {
    const why = (res.err || res.out || '').trim().split('\n').pop() || 'no answer';
    return { error: /ENOENT/.test(why) ? `${CONFIG_BIN} is not installed on this box yet` : why.replace(/^box-config: /, '') };
  }
  try {
    return JSON.parse(res.out);
  } catch {
    return { error: 'triplec-config did not answer JSON' };
  }
}

/**
 * Which saved box-scope settings are not installed yet: what is saved now, against
 * what the last apply installed (state.applied in the updater). A setting the
 * config file has since superseded counts too, since the box still runs it.
 */
function pendingApply(config, updates) {
  if (!config?.fields) return [];
  const installed = updates?.applied?.values || {};
  return config.fields
    .filter((f) => f.scope === 'box')
    .filter((f) => JSON.stringify(f.changed ? f.value : undefined) !== JSON.stringify(installed[f.path]))
    .map((f) => f.path);
}
// The timer fires on the wall clock's five-minute marks (OnCalendar=*:0/5), so the
// first run at or after "due" is the next such mark, give or take its 30 s jitter.
const TIMER_MS = 5 * 60_000;

/** What the updater answered, with its timer, for the page. Shared by reading and saving. */
async function updateStatus(deps, args = ['status', '--json']) {
  if (!UPDATE_BIN) return null;
  const res = await deps.run(UPDATE_BIN, args);
  if (!res.ok) {
    const why = (res.err || res.out || '').trim().split('\n').pop() || 'no answer';
    return { error: /ENOENT/.test(why) ? `${UPDATE_BIN} is not installed on this box` : why };
  }
  let status;
  try {
    status = JSON.parse(res.out);
  } catch {
    return { error: 'triplec-update status --json did not answer JSON' };
  }
  const timer = await unitState(deps, UPDATE_TIMER);
  return {
    ...status,
    timer: { name: UPDATE_TIMER, active: timer.active, state: timer.state },
    nextCheckAt: Number.isFinite(status.nextCheckAt) ? Math.ceil(status.nextCheckAt / TIMER_MS) * TIMER_MS : null,
  };
}

/**
 * A refusal the UI can act on, rather than a crash. Same shape as the one
 * `session-manager.js` throws for a project removal, and for the same reason:
 * stopping a process that may hold a turn in flight is a question for the user,
 * and the honest answer has a reason attached.
 */
export class AdminBlocked extends Error {
  constructor(message, { target = null } = {}) {
    super(message);
    this.name = 'AdminBlocked';
    this.blocked = true;
    this.target = target;
  }
}

async function defaultRun(cmd, args, { timeout = 10_000 } = {}) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, out: (stdout || '').trim() };
  } catch (err) {
    return { ok: false, out: (err.stdout || '').toString().trim(), err: (err.stderr || err.message || '').toString() };
  }
}

const defaultDeps = {
  run: defaultRun,
  readProcFile: (path) => readFile(path, 'utf8'),
  readProcLink: (path) => readlink(path),
  sendSignal: (pid, signal) => process.kill(pid, signal),
  // Null for every kind of "cannot say", and this page must stay useful when it
  // is: the broker being down is one of the things you come here to find out.
  liveSessions: () => liveBrokerSessions(),
  // What a terminal's `claude` is doing, the way the Mux asks about the same pane.
  // Null when it cannot be said.
  claudeStatus: (pid) => processStatus(pid),
  // Which payload is running. It belongs on this page more than anywhere else:
  // "the box is behaving oddly" and "the box is running something older than I
  // think" are the same question asked twice, and until this was here the second
  // one could only be answered from a shell. See build.js.
  build: () => buildInfo(),
  memory: () => ({ total: os.totalmem(), free: os.freemem() }),
  load: () => os.loadavg(),
  // What a load average is measured against. 3 is a quarter of a 12-core box and
  // more than all of a 2-core one, so the number means nothing without this.
  cpus: () => os.availableParallelism?.() ?? os.cpus().length,
  uptime: () => os.uptime(),
  now: () => Date.now(),
  slowMs: 10_000, // how long overview() reuses what barely changes; see slow()
};

/**
 * One `ps` call for the whole box, rather than a walk of /proc per question.
 *
 * `args` goes last because it contains spaces; everything before it is a single
 * field. `etimes` is elapsed seconds, which avoids parsing a locale-formatted
 * start date only to subtract it from now again.
 */
async function processTable(deps) {
  const res = await deps.run('ps', ['-eo', 'pid=,ppid=,rss=,etimes=,cgroup:300=,args=']);
  if (!res.ok) return [];
  const rows = [];
  for (const line of res.out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 6) continue;
    const [pid, ppid, rss, etimes, cgroup] = parts;
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      rssKb: Number(rss),
      ageSeconds: Number(etimes),
      cgroup, // `-` for a kernel thread; its own column width, or `ps` cuts it short
      args: parts.slice(5).join(' '),
    });
  }
  return rows.filter((r) => Number.isFinite(r.pid));
}

/**
 * Pull the interesting flags out of a `claude` command line.
 *
 * The probe classification is the one that earns this function. The extension
 * starts two processes per page load and only ever speaks to one: the other is a
 * probe with `--permission-mode default` and no `--resume`, which it never writes
 * a byte to. Through the broker each of those became a resident process that
 * nothing could name — ten of them, 2.0 GB. From outside, argv is exactly what
 * tells them apart, and being able to name them is what makes them reapable.
 */
export function parseClaudeArgs(args) {
  const tokens = String(args || '').split(/\s+/);
  /*
   * Both spellings of every flag, because the choice is not ours to make and it
   * is not even consistent within one command line: extension 2.1.278 launches
   * `--resume=<id>` joined and `--permission-mode <mode>` spaced, in the same
   * argv. Reading only the spaced form meant `resume` was ALWAYS null, so every
   * conversation on the box read "no session" — and, far worse, the fork finding
   * below groups by this id and therefore silently matched nothing, on the one
   * page that exists to catch a fork. Measured before this fix: 9 live broker
   * children, 8 of them nameable from argv, 0 named.
   *
   * `claude-broker/wrapper` has read both spellings since it shipped; this is
   * the same rule, and the two must not disagree about what is being resumed.
   */
  const valueOf = (flag) => {
    const joined = tokens.find((t) => t.startsWith(`${flag}=`));
    if (joined !== undefined) return joined.slice(flag.length + 1) || null;
    const i = tokens.indexOf(flag);
    if (i < 0) return null;
    const next = tokens[i + 1];
    // A flag with no value: `--resume` alone means "pick one interactively",
    // which names no session. Taking the next token regardless turned that into
    // a session id of `--permission-mode`.
    return next !== undefined && !next.startsWith('-') ? next : null;
  };
  const isClaude = tokens.some((t) => t === 'claude' || t.endsWith('/claude'));
  const resume = valueOf('--resume');
  const permissionMode = valueOf('--permission-mode');
  return {
    isClaude,
    resume,
    permissionMode,
    model: valueOf('--model'),
    // No conversation to resume and the default permission mode: the panel's
    // probe. A real conversation either resumes an id or was started with this
    // deployment's own permission mode, which is never `default`.
    probe: isClaude && !resume && permissionMode === 'default',
  };
}

/** A process and everything below it, nearest first. */
function treeOf(table, pid) {
  const out = table.filter((p) => p.pid === pid);
  for (let i = 0; i < out.length; i++) out.push(...table.filter((p) => p.ppid === out[i].pid));
  return out;
}

/**
 * CPU time every process has used so far, in ms by pid. A total and not a percentage:
 * `ps` only knows the average since each process started, and what is busy *now* is the
 * difference between two of these, which the page asking takes.
 *
 * Each process counts the children it has reaped (cutime, cstime) as well as itself,
 * so a command that starts and ends between two readings is still in the second one.
 * Kernel threads are left out: a hundred reads for what the box's own total covers.
 */
async function cpuTimes(deps, table) {
  const ms = new Map();
  await Promise.all(table.filter((p) => p.cgroup !== '-').map(async ({ pid }) => {
    try {
      const text = await deps.readProcFile(`/proc/${pid}/stat`);
      // The command sits in parentheses and may hold anything, so count from the last one.
      const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
      const sum = fields.slice(11, 15).reduce((n, f) => n + Number(f), 0);
      // USER_HZ, which is 100 on every Linux this runs on.
      if (Number.isFinite(sum)) ms.set(pid, sum * 10);
    } catch {
      // gone since the `ps`: its parent's total has it now
    }
  }));
  return { ms, at: deps.now() };
}

/** The total for some of those processes, or null when none of them could be read. */
function cpuMsOf(times, procs) {
  const known = procs.filter((p) => times.ms.has(p.pid));
  return known.length ? known.reduce((n, p) => n + times.ms.get(p.pid), 0) : null;
}

const isChrome = (p) => /(^|\/)(google-chrome(-stable)?|chrome|chromium(-browser)?|chrome-headless-shell|headless_shell|chrome_crashpad_handler)$/
  .test(p.args.split(' ')[0]);

const BROWSER_UNIT = 'triplec-browser';

/**
 * Which part of the system a process outside every terminal belongs to. By systemd unit,
 * except that Chrome is picked out wherever it runs: a headless one a test started and
 * detached is in the tmux server's unit, and would otherwise hide there.
 */
function partOf(proc) {
  const unit = /([^/]+)\.(?:service|scope)(?:\/[^/]*)?$/.exec(proc.cgroup)?.[1] || null;
  if (unit === BROWSER_UNIT) return { label: 'Chrome (Browser pane)', hint: 'The Chrome in the Mux, and the screen it draws on', chrome: true };
  if (isChrome(proc)) return { label: 'Chrome (background)', hint: 'Started by a terminal or a tool, and no longer under it', chrome: true };
  if (unit === UNIT.tmux) return { label: 'Detached from terminals', hint: 'Started in a terminal and no longer under it, and the tmux server itself' };
  if (unit === UNIT.chat) return { label: 'TripleC', hint: 'The service behind these pages' };
  if (unit === UNIT.editor) return { label: 'Editor', hint: 'VS Code' };
  if (unit === UNIT.broker) return { label: 'Editor panel', hint: 'The Claude conversations in the editor' };
  if (/^(docker|containerd)\b/.test(unit || '') || /\/docker\//.test(proc.cgroup)) return { label: 'Docker', hint: 'The daemon and every container' };
  return { label: unit || 'Other processes', hint: unit ? `The ${unit} service` : 'In no service' };
}

/** Everything that is not under a terminal, by the part of the system it belongs to. */
function systemParts(table, times, inTerminals) {
  const parts = new Map();
  for (const proc of table) {
    if (proc.cgroup === '-' || inTerminals.has(proc.pid)) continue;
    const part = partOf(proc);
    if (!parts.has(part.label)) parts.set(part.label, { chrome: false, ...part, procs: [] });
    parts.get(part.label).procs.push(proc);
  }
  return [...parts.values()].map(({ procs, ...part }) => ({
    ...part,
    processes: procs.length,
    rssKb: procs.reduce((sum, p) => sum + p.rssKb, 0),
    cpuMs: cpuMsOf(times, procs),
    cpuAt: times.at,
  }));
}

/**
 * The same total for the whole box, so a page can say how much of what is in use the
 * terminals account for. Not the load average, which counts waiting tasks as well.
 */
async function boxCpu(deps) {
  const cpu = parseCpu(await deps.readProcFile('/proc/stat').catch(() => null));
  return { cpuMs: cpu ? (cpu.total - cpu.idle) * 10 : null, cpuAt: deps.now() };
}

/** `systemctl show` for one unit. Read-only, and needs no privilege. */
async function unitState(deps, name) {
  const res = await deps.run('systemctl', [
    'show', name,
    '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'MemoryCurrent',
  ]);
  const fields = {};
  for (const line of (res.out || '').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) fields[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const memory = Number(fields.MemoryCurrent);
  return {
    name,
    active: fields.ActiveState === 'active',
    state: fields.ActiveState || 'unknown',
    sub: fields.SubState || '',
    mainPid: Number(fields.MainPID) || null,
    // systemd reports `[not set]` for a unit with no accounting, which is not 0.
    memoryBytes: Number.isFinite(memory) && memory > 0 ? memory : null,
  };
}

/** Where a process's working directory is, or null when it has gone away. */
async function cwdOf(deps, pid) {
  try {
    return await deps.readProcLink(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

const projectOf = (cwd) => (cwd ? projectLabel(cwd) : null);

/**
 * The editor panel's conversations: children of the broker, one per conversation.
 *
 * Named from two places, because neither is enough on its own. Argv names a
 * conversation the editor RESUMED. A conversation started fresh in the panel was
 * launched with no id to carry — the CLI invents one and announces it in an init
 * event — so argv cannot name it however carefully it is read, and five of the nine
 * processes on the box were that kind. The broker heard those events, so it is
 * asked; when it cannot answer, argv is still the answer it always was.
 *
 * Asked once for the whole page rather than per process: it is one socket
 * round-trip, and `op: 'status'` deliberately does not count the asker as a client,
 * so opening this page cannot keep a conversation alive.
 */
async function brokerSessions(deps, table, brokerPid) {
  if (!brokerPid) return [];
  const live = (await deps.liveSessions()) || [];
  const livePid = new Map(live.filter((s) => s && s.pid).map((s) => [s.pid, s]));
  const out = [];
  for (const proc of table) {
    if (proc.ppid !== brokerPid) continue;
    const parsed = parseClaudeArgs(proc.args);
    if (!parsed.isClaude) continue;
    const cwd = await cwdOf(deps, proc.pid);
    const known = livePid.get(proc.pid);
    out.push({
      kind: 'broker',
      pid: proc.pid,
      // Argv first: it is what the editor asked for, and it is true even when the
      // broker has been replaced under these processes.
      sessionId: parsed.resume || known?.sessionId || null,
      cwd,
      project: projectOf(cwd),
      model: parsed.model,
      permissionMode: parsed.permissionMode,
      probe: parsed.probe,
      // Null rather than false when the broker did not say, because "not working"
      // and "nobody could tell me" are different answers and only one of them is
      // safe to act on. Not used to decide anything here — the stop path asks the
      // manager, never this — but shown, because it is the question the page is
      // most often opened to answer.
      working: known ? known.working : null,
      /*
       * What it is waiting for a person to answer, when it is waiting for one:
       * `'permission'` for a tool approval, `'question'` for an `AskUserQuestion`,
       * plus what it is about and how long it has been sitting there.
       *
       * This is the half of `working` that made the badge worth so little. A
       * conversation stopped at a permission prompt is working by every definition the
       * broker can defend, and nothing will happen in it until somebody clicks — which
       * is the one thing a page full of "working" rows could not tell you. Only the
       * broker sees it: the prompt goes out on the CLI's stdout and the answer comes
       * back up its stdin, and neither is written to the transcript.
       *
       * Null for all three when nothing is waiting, when the broker could not be asked,
       * and when it is too old to have an opinion — the same conflation `working` makes
       * above, and safe for the same reason: no client acts on this, it only reads.
       */
      awaiting: known ? known.awaiting ?? null : null,
      awaitingName: known ? known.awaitingName ?? null : null,
      awaitingMs: known ? known.awaitingMs ?? null : null,
      clients: known ? known.clients : null,
      rssKb: proc.rssKb,
      ageSeconds: proc.ageSeconds,
    });
  }
  return out;
}

/**
 * The tmux surface. `cc` names its sessions `claude-<project>`, and a Mux shell
 * pane names its own `shell-<project>` (see terminal.js); both are this app's, and
 * both can be ended here. Anything else on this server is someone's own shell —
 * shown, because a stray session holding memory is exactly the sort of thing this
 * page is for, but never offered for ending.
 */
async function tmuxSessions(deps, table, times, tmuxServerPid, inTerminals) {
  const res = await deps.run('tmux', [
    'list-sessions', '-F', '#{session_name}\t#{session_created}\t#{session_attached}\t#{pane_pid}',
  ]);
  // A server with no sessions exits non-zero with "no server running"; that is an
  // answer, not a failure.
  if (!res.ok) return [];

  const sessions = [];
  for (const line of res.out.split('\n')) {
    if (!line.trim()) continue;
    const [name, created, attached, panePid] = line.split('\t');
    const pid = Number(panePid);
    // Everything under the pane: the shell, the Claude inside it, and the builds and
    // tests that Claude started, which is where most of the CPU goes.
    const tree = treeOf(table, pid);
    // Only the pane's own, though: a claude deeper down is one a command started.
    const claude = tree.find((p) => (p.pid === pid || p.ppid === pid) && parseClaudeArgs(p.args).isClaude) || null;
    for (const p of tree) inTerminals.add(p.pid);
    sessions.push({
      kind: 'tmux',
      name,
      project: name.startsWith('claude-') ? name.slice('claude-'.length)
        : name.startsWith('shell-') ? name.slice('shell-'.length) : null,
      isClaudeSession: name.startsWith('claude-'),
      isShell: name.startsWith('shell-'),
      attachedClients: Number(attached) || 0,
      createdAt: Number(created) * 1000 || null,
      pid: Number.isFinite(pid) ? pid : null,
      rssKb: tree.reduce((sum, p) => sum + p.rssKb, 0),
      hasClaude: Boolean(claude),
      claudePid: claude?.pid ?? null,
      cpuMs: cpuMsOf(times, tree),
      chromeMs: cpuMsOf(times, tree.filter(isChrome)), // of that, a browser it is driving
      cpuAt: times.at,
    });
  }

  /*
   * Whether the Claude in each pane is mid-turn: the one thing the chat and editor
   * rows always said and these never did, so a page of terminals read the same
   * whether all of them were working or none was.
   *
   * The CLI in a pane reports to nobody — no broker holds its stdout — so this is
   * the transcript-backed answer the Mux gives about the same terminal (see
   * processStatus). `agents` is a turn waiting on its own background sub-agents and
   * carries on by itself, so it counts as working; `question` is an
   * `AskUserQuestion` nobody has answered, which is the row's real news. Null for all
   * of it where nothing could be asked, which is not the same as idle.
   */
  await Promise.all(sessions.map(async (session) => {
    const status = session.claudePid ? await deps.claudeStatus(session.claudePid).catch(() => null) : null;
    const state = status?.state && status.state !== 'unknown' ? status.state : null;
    session.state = state;
    session.working = state ? state === 'working' || state === 'agents' : null;
    session.awaiting = state === 'question' ? 'question' : null;
  }));
  // The durability of every one of these depends on the server's cgroup, so it is
  // reported alongside them rather than left to be discovered by a deploy.
  const cgroup = tmuxServerPid ? await readCgroup(deps, tmuxServerPid) : null;
  for (const session of sessions) session.serverInOwnUnit = cgroup === null ? null : cgroup.includes(UNIT.tmux);
  return sessions;
}

async function readCgroup(deps, pid) {
  try {
    return await deps.readProcFile(`/proc/${pid}/cgroup`);
  } catch {
    return null;
  }
}

/**
 * `df` of the data directory, or of its nearest ancestor that exists. A host
 * install creates PROJECTS_ROOT on first use, not at install time, and a fresh VM
 * with no projects yet still has a disk worth showing — it is the same filesystem.
 */
async function diskUsage(deps, path) {
  let target = path;
  let res = await deps.run('df', ['-kP', target]);
  while (!res.ok && target !== dirname(target)) {
    target = dirname(target);
    res = await deps.run('df', ['-kP', target]);
  }
  if (!res.ok) return null;
  const line = res.out.split('\n').slice(1)[0];
  if (!line) return null;
  const parts = line.trim().split(/\s+/);
  const totalKb = Number(parts[1]);
  const usedKb = Number(parts[2]);
  if (!Number.isFinite(totalKb) || !Number.isFinite(usedKb)) return null;
  return { path: target, totalKb, usedKb, percent: totalKb ? Math.round((usedKb / totalKb) * 100) : null };
}

/**
 * The findings. This is the part worth having: each one is a failure this project
 * has already had, phrased as the thing you would want to be told.
 */
function findings({ units, broker, others = [], tmux, memory, disk, updates = null }) {
  const out = [];
  const unit = (name) => units.find((u) => u.name === name);

  for (const name of UNITS) {
    const u = unit(name);
    if (u && !u.active) {
      out.push({
        level: 'error',
        text: `${name} is ${u.state}${u.sub ? ` (${u.sub})` : ''}`,
        // The broker being down is not a visible failure — it is a silent
        // regression to one Claude per browser page, which is why it is called out
        // rather than left to be inferred from a dot.
        detail: name === UNIT.broker
          ? 'the editor panel forks a separate Claude per page load while this is down'
          : name === UNIT.tmux
            ? 'the next `cc` will start a tmux server inside code-server, and a deploy will kill its sessions'
            : null,
      });
    }
  }

  // The fork. Two processes resuming one session id, both appending to one
  // transcript — what the user sees is two devices telling different stories, and
  // until now the only way to find it was to count processes by hand on the box.
  // The broker's conversations against every other `claude` on the box: a terminal
  // that ran `claude --resume <id>` on a conversation the panel holds is the fork
  // that is left now the chat is gone.
  const byResume = new Map();
  for (const proc of [...broker, ...others]) {
    if (!proc.sessionId) continue;
    const list = byResume.get(proc.sessionId) || [];
    list.push(proc);
    byResume.set(proc.sessionId, list);
  }
  for (const [sessionId, procs] of byResume) {
    if (procs.length < 2) continue;
    out.push({
      level: 'error',
      text: `${procs.length} processes are resuming session ${sessionId.slice(0, 8)}…`,
      detail: 'they append to one transcript and will diverge; stop all but the one you are using',
    });
  }

  /*
   * Waiting on a person. Not a fault, and the only finding here that is not — it is
   * the thing this page could not say at all before, and the answer to the question
   * that brings someone to it: which of these rows is actually moving. A conversation
   * parked on a permission prompt is indistinguishable from a busy one by every other
   * number we have, and it will sit there until it is clicked, so the wait is the
   * headline. Raised out of `info` once it has been long enough that whoever started
   * it has plainly walked away.
   */
  const waiting = broker.filter((s) => s.awaiting);
  if (waiting.length) {
    const longest = waiting.reduce((a, b) => ((b.awaitingMs ?? 0) > (a.awaitingMs ?? 0) ? b : a));
    const minutes = Math.round((longest.awaitingMs ?? 0) / 60_000);
    const how = minutes >= 1 ? `${minutes} minute${minutes === 1 ? '' : 's'}` : null;
    out.push({
      level: minutes >= 30 ? 'warn' : 'info',
      text: waiting.length === 1
        ? 'a conversation is waiting for an answer from you'
        : `${waiting.length} conversations are waiting for an answer from you`,
      detail: [
        how && (waiting.length === 1 ? `it has sat there ${how}` : `the longest has sat there ${how}`),
        'answer it in the editor panel; nothing moves in it until you do',
      ].filter(Boolean).join(' — '),
    });
  }

  const probes = broker.filter((s) => s.probe);
  if (probes.length) {
    const mb = Math.round(probes.reduce((sum, p) => sum + p.rssKb, 0) / 1024);
    out.push({
      level: probes.length > 2 ? 'warn' : 'info',
      text: `${probes.length} idle probe${probes.length === 1 ? '' : 's'} holding ${mb} MB`,
      detail: 'the editor panel starts one per page load and never speaks to it; safe to reap',
      action: 'reap',
    });
  }

  const strayTmux = tmux.find((s) => s.serverInOwnUnit === false);
  if (strayTmux) {
    out.push({
      level: 'error',
      text: `the tmux server is not ${UNIT.tmux}.service`,
      detail: 'its sessions are in code-server\'s cgroup, so the next deploy will kill them',
    });
  }

  if (memory.percent >= 85) {
    out.push({
      level: memory.percent >= 93 ? 'error' : 'warn',
      text: `memory is ${memory.percent}% used`,
      detail: 'each Claude holds ~200 MB; reaping probes is the cheapest thing to try first',
    });
  }
  if (disk && disk.percent >= 85) {
    out.push({ level: disk.percent >= 93 ? 'error' : 'warn', text: `${disk.path} is ${disk.percent}% full` });
  }

  // Updates. Only what needs a person: a timer that is not there while the setting
  // says it should run, a failed update, or one that is held. Being behind while a
  // commit soaks is the setting doing its job, and stays in the Updates section.
  const au = updates?.settings;
  if (au && au.mode !== 'off' && updates.timer && !updates.timer.active) {
    out.push({
      level: 'error',
      text: `autoUpdate is "${au.mode}", but ${updates.timer.name} is ${updates.timer.state}`,
      detail: 'nothing will check for updates until it runs',
    });
  }
  if (updates?.last?.outcome === 'failed' || updates?.last?.outcome === 'error') {
    out.push({ level: 'warn', text: 'the last update failed', detail: updates.last.detail });
  } else if (updates?.last?.outcome === 'held') {
    out.push({ level: 'info', text: 'updates are held', detail: updates.last.detail });
  }

  return out;
}

/**
 * Every `claude` resuming a conversation that is not one of the broker's children.
 * Not the broker's wrapper either: an editor page's wrapper carries the real claude
 * path and the extension's `--resume` in its own argv, and is the front end of a
 * broker child rather than a second writer.
 */
function resumingElsewhere(table, brokerPid) {
  return table
    .filter((p) => p.ppid !== brokerPid && !/claude-broker\/wrapper/.test(p.args || ''))
    .map((p) => ({ pid: p.pid, sessionId: parseClaudeArgs(p.args).resume, isClaude: parseClaudeArgs(p.args).isClaude }))
    .filter((p) => p.isClaude && p.sessionId);
}

export function createAdmin({ deps: overrides = {} } = {}) {
  const deps = { ...defaultDeps, ...overrides };

  /**
   * The parts of an overview that barely change: units, disk, updates, settings. Each is
   * a program started, two of them a whole node, and a page asks every second or two.
   * Read every time, they made the page that shows the load a good part of it. The
   * terminals, the processes and the CPU are always fresh, and so is anything that is
   * about to be acted on. `forget` is for after a change made here.
   */
  const kept = new Map();
  const forget = () => kept.clear();
  function slow(name, read) {
    const had = kept.get(name);
    if (had && Date.now() - had.at < deps.slowMs) return had.value;
    const value = read();
    kept.set(name, { at: Date.now(), value });
    value.catch(() => kept.delete(name));
    return value;
  }

  /** Everything the dashboard shows, in one round trip. */
  async function overview() {
    const [table, units] = await Promise.all([
      processTable(deps),
      slow('units', () => Promise.all(UNITS.map((name) => unitState(deps, name)))),
    ]);
    const brokerUnit = units.find((u) => u.name === UNIT.broker) || { name: UNIT.broker, active: false, state: 'not installed' };
    const tmuxUnit = units.find((u) => u.name === UNIT.tmux) || { name: UNIT.tmux, active: false, state: 'not installed' };

    const inTerminals = new Set();
    const [times, cpu] = await Promise.all([cpuTimes(deps, table), boxCpu(deps)]);
    const [broker, tmux, disk, build, updates, config] = await Promise.all([
      brokerSessions(deps, table, brokerUnit?.mainPid || null),
      tmuxSessions(deps, table, times, tmuxUnit?.mainPid || null, inTerminals),
      slow('disk', () => diskUsage(deps, DATA_MOUNT)),
      deps.build(),
      slow('updates', () => updateStatus(deps)),
      slow('config', () => configStatus(deps)),
    ]);
    if (config && !config.error) config.pendingApply = pendingApply(config, updates);

    const mem = deps.memory();
    const memory = {
      totalKb: Math.round(mem.total / 1024),
      freeKb: Math.round(mem.free / 1024),
      percent: mem.total ? Math.round(((mem.total - mem.free) / mem.total) * 100) : null,
    };

    return {
      generatedAt: deps.now(),
      host: {
        hostname: os.hostname(),
        uptimeSeconds: Math.round(deps.uptime()),
        load: deps.load().map((n) => Math.round(n * 100) / 100),
        cpus: deps.cpus(),
        ...cpu,
        memory,
        disk,
        build,
      },
      units,
      updates,
      config,
      surfaces: { broker, tmux },
      system: systemParts(table, times, inTerminals),
      findings: findings({ units, broker, others: resumingElsewhere(table, brokerUnit?.mainPid || null), tmux, memory, disk, updates }),
    };
  }

  /**
   * Stop one thing.
   *
   * The refusals are the design. Everything here may hold a turn in flight, and a
   * killed turn is not recoverable — so anything that could be live comes back as
   * a refusal carrying the reason, and `force` is the answer to that specific
   * question rather than a flag the client sets by habit. Only a probe, which by
   * definition has never been spoken to, goes on one tap.
   */
  async function kill({ kind, target, force = false, any = false } = {}) {
    if (kind === 'broker') {
      const pid = Number(target);
      if (!Number.isInteger(pid) || pid <= 1) throw new AdminBlocked('not a pid', { target });
      // Re-read the table and re-check the parent. A pid from the client is a
      // number, and the process wearing it now may not be the one the page was
      // looking at when it rendered — so membership is proved again here, against
      // the broker we expect, immediately before the signal.
      const [table, unit] = await Promise.all([processTable(deps), unitState(deps, UNIT.broker)]);
      const proc = table.find((p) => p.pid === pid);
      if (!proc) throw new AdminBlocked('that process has already gone', { target });
      if (!unit.mainPid || proc.ppid !== unit.mainPid) {
        throw new AdminBlocked('that pid is not a broker conversation', { target });
      }
      const parsed = parseClaudeArgs(proc.args);
      if (!parsed.isClaude) throw new AdminBlocked('that pid is not a claude process', { target });
      if (!parsed.probe && !force) {
        throw new AdminBlocked(
          'that is a live conversation — a device may be mid-turn in it',
          { target },
        );
      }
      deps.sendSignal(pid, 'SIGTERM');
      return { stopped: true, kind, target: pid, wasProbe: parsed.probe };
    }

    if (kind === 'tmux') {
      const name = String(target || '');
      // Goes to `tmux kill-session -t`, so it is validated rather than trusted:
      // tmux target syntax has its own sigils, and a name is not a place to find
      // out which ones. One `/` is allowed, for a worktree slot's session —
      // `claude-<project>/slot-3`, see scripts/cc-session.sh — and neither half may
      // start with a dot, so nothing here reads like a path.
      //
      // `any` is the x on one row of the Mux's sidebar, which lists every session, so
      // it may name one somebody made by hand. Such a name can hold spaces and more,
      // so it is not matched against a pattern but has to be, exactly, one of the
      // names tmux lists. Nothing that ends sessions in bulk sends it.
      if (any) {
        const listed = await deps.run('tmux', ['list-sessions', '-F', '#{session_name}']);
        if (!name || !listed.ok || !listed.out.split('\n').includes(name)) {
          throw new AdminBlocked('that session has already ended', { target });
        }
      } else if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)?$/.test(name)) {
        throw new AdminBlocked('not a session name', { target });
      }
      // `shell-` is a Mux shell pane's (terminal.js); anything else is someone's own.
      if (!any && !name.startsWith('claude-') && !name.startsWith('shell-')) {
        throw new AdminBlocked('only sessions started by `cc` or a Mux shell can be stopped here', { target });
      }
      if (!force) {
        throw new AdminBlocked(
          'a tmux session holds a real terminal and its scrollback — ending it cannot be undone',
          { target },
        );
      }
      // `=`: exactly this session. A bare name is a prefix match when no session has
      // exactly that name — a session that ended a moment ago would make this stop
      // `claude-demo/slot-3` in place of `claude-demo`.
      const res = await deps.run('tmux', ['kill-session', '-t', `=${name}`]);
      if (!res.ok) throw new AdminBlocked(`tmux refused: ${(res.err || '').slice(0, 200)}`, { target });
      return { stopped: true, kind, target: name };
    }

    throw new AdminBlocked(`unknown target kind "${kind}"`, { target });
  }

  /**
   * Stop every probe the broker is holding.
   *
   * The one-tap answer to the 2.0 GB story. Safe because a probe has never been
   * written to — no conversation, no transcript, nothing in flight — and because
   * the classification comes from argv rather than from a guess about age or size.
   */
  async function reap() {
    const [table, unit] = await Promise.all([processTable(deps), unitState(deps, UNIT.broker)]);
    if (!unit.mainPid) return { stopped: 0, freedKb: 0 };
    let stopped = 0;
    let freedKb = 0;
    for (const proc of table) {
      if (proc.ppid !== unit.mainPid) continue;
      if (!parseClaudeArgs(proc.args).probe) continue;
      try {
        deps.sendSignal(proc.pid, 'SIGTERM');
        stopped += 1;
        freedKb += proc.rssKb;
      } catch {
        /* it exited between the table and the signal, which is the outcome anyway */
      }
    }
    return { stopped, freedKb };
  }

  /**
   * Save the page's edits ({ "dotted.path": value }), or drop some (`reset`, a list
   * of paths; empty for all). triplec-config validates the whole result the way the
   * config file is validated, and refuses with the reason.
   */
  async function saveConfig({ changes = null, reset = null } = {}) {
    if (!CONFIG_BIN) throw new AdminBlocked('this install has no settings store');
    let args;
    if (Array.isArray(reset)) {
      args = ['reset', ...reset.filter((p) => typeof p === 'string' && /^[A-Za-z0-9_.]+$/.test(p)).flatMap((p) => ['--path', p])];
    } else {
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new AdminBlocked('changes must be an object of { "dotted.path": value }');
      args = ['set', '--value', JSON.stringify(changes)];
    }
    const result = await configStatus(deps, args);
    if (result?.error) throw new AdminBlocked(result.error);
    forget();
    return result;
  }

  /**
   * Install the saved settings: `triplec-update apply`, as root on AWS, in a unit of
   * its own. Its own unit because it restarts this service, and a child of this
   * service would die with it halfway through. The page follows it through the
   * updater's status (state.applied) on its next polls.
   */
  async function applyConfig() {
    if (!UPDATE_BIN) throw new AdminBlocked('this install has no updater to apply settings with');
    const unit = `triplec-apply-${deps.now()}`;
    const args = HOST_MODE
      ? ['-n', 'systemd-run', `--uid=${WORKSPACE_USER}`, '--collect', '--quiet', `--unit=${unit}`, UPDATE_BIN, 'apply']
      : ['-n', 'systemd-run', '--collect', '--quiet', `--unit=${unit}`, UPDATE_BIN, 'apply'];
    const res = await deps.run('sudo', args, { timeout: 15_000 });
    if (!res.ok) {
      const why = (res.err || res.out || '').trim().split('\n').pop() || 'no answer';
      throw new AdminBlocked(/password/.test(why)
        ? 'applying installs as root, and sudo here asks for a password; run triplec-update apply from a terminal instead'
        : `could not start the apply: ${why}`);
    }
    forget();
    return { started: unit };
  }

  /**
   * Update now: `triplec-update run --now`, the button for what the Status card
   * would otherwise tell you to type. `--now` is a person asking, so it skips the
   * soak, the window and the wait for quiet (scripts/triplec-update.mjs). Its own
   * unit for the same reason as applyConfig: an install restarts this service.
   * The page follows it through the updater's `last` on its next polls.
   */
  async function updateNow() {
    if (!UPDATE_BIN) throw new AdminBlocked('this install has no updater');
    const unit = `triplec-update-now-${deps.now()}`;
    const args = HOST_MODE
      ? ['-n', 'systemd-run', `--uid=${WORKSPACE_USER}`, ...(process.env.HOME ? [`--setenv=HOME=${process.env.HOME}`] : []), '--collect', '--quiet', `--unit=${unit}`, UPDATE_BIN, 'run', '--now']
      : ['-n', 'systemd-run', '--collect', '--quiet', `--unit=${unit}`, UPDATE_BIN, 'run', '--now'];
    const res = await deps.run('sudo', args, { timeout: 15_000 });
    if (!res.ok) {
      const why = (res.err || res.out || '').trim().split('\n').pop() || 'no answer';
      throw new AdminBlocked(/password/.test(why)
        ? 'updating installs as root, and sudo here asks for a password; run triplec-update run --now from a terminal instead'
        : `could not start the update: ${why}`);
    }
    forget();
    return { started: unit };
  }

  return { overview, kill, reap, saveConfig, applyConfig, updateNow };
}
