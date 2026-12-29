/**
 * Every agent and terminal running on this box, as something a Mux pane can hold.
 *
 * Most are tmux sessions already, and a pane is one more client of one. The rest are
 * `claude` processes somewhere a pane cannot reach: an SSH shell, the editor's panel,
 * its terminal. A process cannot be moved between terminals, but its conversation is
 * on disk, so what a pane gets is a new `claude --resume` in a tmux session:
 *
 *   - with the original still running, a copy (`--fork-session`), because two
 *     processes appending to one transcript diverge — see the fork finding in admin.js;
 *   - with it gone, the conversation itself, carried on.
 *
 * Nothing here stops anything.
 */
import { readdir, readFile, stat } from 'fs/promises';
import { basename, isAbsolute, join } from 'path';
import { fileURLToPath } from 'url';
import { processStatus } from './claude-status.js';
import { parseClaudeArgs } from './admin.js';
import { CLAUDE_HOME, USER_HOME } from './host.js';
import { agentProcesses } from './slots.js';
import { LIMITS } from './limits.js';
import { agentOfCommand, terminalTarget, tmux, tmuxServerPid, tmuxSessions } from './terminal.js';

const ACCOUNTS = process.env.CLAUDE_ACCOUNTS_SCRIPT || fileURLToPath(new URL('../scripts/claude-accounts.py', import.meta.url));
const SESSION_ID = /^[0-9a-fA-F-]{8,64}$/;

const refuse = (message, status = 400) => Object.assign(new Error(message), { status });

async function parentOf(pid) {
  const text = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
  // The command sits in parentheses and may hold anything, so count from the last one.
  return Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[1]) || 0;
}

async function ancestorsOf(pid) {
  const out = [];
  for (let p = await parentOf(pid); p > 1 && out.length < 40; p = await parentOf(p)) out.push(p);
  return out;
}

/** What the CLI's own registry says a pid is running; argv's `--resume` when it says nothing. */
async function conversationOf(pid) {
  let entry = null;
  try {
    entry = JSON.parse(await readFile(join(CLAUDE_HOME, 'sessions', `${pid}.json`), 'utf8'));
  } catch {
    /* none yet, or a CLI that keeps none */
  }
  if (Number(entry?.pid) === pid && SESSION_ID.test(entry.sessionId || '')) {
    return { sessionId: entry.sessionId, cwd: entry.cwd, name: entry.name || '', status: entry.status || null };
  }
  const argv = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
  const { resume } = parseClaudeArgs(argv.split('\0').join(' '));
  return SESSION_ID.test(resume || '') ? { sessionId: resume, cwd: null, name: '', status: null } : null;
}

/** The project and slot a session is the terminal of, when it is one the Mux knows. */
async function placeOf(session) {
  const m = /^(claude|shell)-([^/]+)(?:\/slot-(\d+))?$/.exec(session);
  if (!m) return null;
  try {
    const target = terminalTarget(m[2], m[3] || 0, m[1]);
    return (await stat(target.dir)).isDirectory() ? { project: target.project, slot: target.slot, dir: target.dir } : null;
  } catch {
    return null; // no such project: the session is attached to by its own name
  }
}

async function describe(pid) {
  const talk = pid ? await conversationOf(pid) : null;
  const status = talk ? await processStatus(pid).catch(() => null) : null;
  const known = status?.state && status.state !== 'unknown' ? status.state : null;
  return {
    pid: pid || null,
    sessionId: talk?.sessionId || null,
    title: status?.title || talk?.name || '',
    // A directory outside the projects has no transcript answer; the CLI's own word
    // for it is coarser and still right about busy.
    state: known || (talk?.status === 'busy' ? 'working' : talk?.status ? 'idle' : null),
    cwd: talk?.cwd || null,
  };
}

/** A session's tmux windows, when it has more than one: a pane shows only the active one. */
async function windowsOf(session) {
  if (!LIMITS.features.windows || session.windows.size < 2) return [];
  return Promise.all([...session.windows.values()].map(async ({ id, name, active, claude }) => (
    { id, name, active, claude: Boolean(claude), title: claude ? (await describe(claude)).title : '' })));
}

/** Show another of a session's windows, to everything attached to it. */
export async function showWindow({ session, window } = {}) {
  if (typeof window !== 'string' || !/^@\d+$/.test(window)) throw refuse('window is not a tmux window id');
  if (typeof session !== 'string' || !(await tmuxSessions()).has(session)) throw refuse('that session has ended', 404);
  const has = await tmux(['list-windows', '-t', `=${session}:`, '-F', '#{window_id}']);
  if (!has.ok || !has.out.split('\n').includes(window)) throw refuse('that window has been closed', 404);
  const res = await tmux(['select-window', '-t', `=${session}:${window}`]);
  if (!res.ok) throw refuse(`tmux refused: ${res.err || 'no reason given'}`, 500);
}

/** Everything a pane could show: tmux sessions first, then each `claude` outside them. */
export async function listTasks() {
  const [res, agents] = await Promise.all([
    tmux(['list-panes', '-a', '-F', ['session_name', 'pane_pid', 'pane_current_path', 'window_id', 'window_active', 'window_name',
      'pane_start_command'].map((f) => `#{${f}}`).join('\t')]),
    agentProcesses(),
  ]);
  const sessions = new Map();
  for (const line of res.ok && res.out ? res.out.split('\n') : []) {
    const [name, pid, cwd = '', id = '', active = '', label = '', command = ''] = line.split('\t');
    if (!name) continue;
    if (!sessions.has(name)) sessions.set(name, { name, cwd, command, panes: new Map(), windows: new Map(), claude: null, depth: Infinity });
    const session = sessions.get(name);
    if (!session.windows.has(id)) session.windows.set(id, { id, name: label, active: active === '1', claude: null, depth: Infinity });
    session.panes.set(Number(pid), session.windows.get(id));
  }

  const pids = new Set(agents.map((a) => a.pid));
  const strays = [];
  await Promise.all(agents.map(async (agent) => {
    const chain = [agent.pid, ...await ancestorsOf(agent.pid)];
    for (const session of sessions.values()) {
      const depth = chain.findIndex((p) => session.panes.has(p));
      if (depth < 0) continue;
      // The nearest the pane is the one on screen; deeper is one it started itself.
      if (agent.agent === 'claude') {
        for (const at of [session, session.panes.get(chain[depth])]) if (depth < at.depth) Object.assign(at, { claude: agent.pid, depth });
      }
      return;
    }
    // Codex keeps its conversations its own way, and a helper of another claude is
    // not a task of its own.
    if (agent.agent === 'claude' && !chain.slice(1).some((p) => pids.has(p))) strays.push(agent);
  }));

  const inTmux = await Promise.all([...sessions.values()].map(async (s) => {
    const about = await describe(s.claude);
    return {
      session: s.name, shell: s.name.startsWith('shell-') || (!s.claude && !s.name.startsWith('claude-')),
      windows: await windowsOf(s), agent: agentOfCommand(s.command), ...about, cwd: about.cwd || s.cwd, ...(await placeOf(s.name) || {}),
    };
  }));
  const outside = await Promise.all(strays.map(async (a) => {
    const about = await describe(a.pid);
    return { session: null, shell: false, agent: 'claude', ...about, cwd: about.cwd || a.cwd };
  }));
  return [...inTmux, ...outside.filter((t) => t.sessionId)]; // unnamed: the panel's idle probe
}

async function hasTranscript(sessionId) {
  const dir = join(CLAUDE_HOME, 'projects');
  for (const name of await readdir(dir).catch(() => [])) {
    if ((await stat(join(dir, name, `${sessionId}.jsonl`)).catch(() => null))?.size) return true;
  }
  return false;
}

/** `claude`, through the account switcher where `cc` would use it. */
async function claudeArgv() {
  const token = process.env.TRIPLEC_PERSONAL_TOKEN_FILE || join(USER_HOME, '.config', 'triplec', 'claude-personal-token');
  const managed = (await stat(token).catch(() => null))?.size && (await stat(ACCOUNTS).catch(() => null));
  return managed ? ['python3', '-I', ACCOUNTS, 'run'] : ['claude'];
}

/**
 * A conversation, somewhere a pane can attach to: `how` is `joined` when a tmux
 * session already holds it, `copied` or `resumed` when one was started for it.
 */
export async function openTask({ sessionId, cwd } = {}) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw refuse('sessionId is not a session id');
  const running = (await listTasks()).filter((t) => t.sessionId === sessionId);
  const joined = running.find((t) => t.session);
  if (joined) return { task: joined, how: 'joined' };

  // `--resume` finds a conversation only from the directory it was had in.
  const dir = running[0]?.cwd || cwd;
  if (typeof dir !== 'string' || !isAbsolute(dir)) throw refuse('cwd must be the directory the conversation was in');
  if (!(await stat(dir).catch(() => null))?.isDirectory()) throw refuse(`its directory is gone: ${dir}`, 409);
  if (!(await hasTranscript(sessionId))) throw refuse('nothing has been said in that conversation yet, so there is nothing to carry over', 409);
  // As for any pane: a server started from here would end with this service.
  if (!(await tmuxServerPid())) throw refuse('no tmux server is running, so there is nowhere to open it', 503);

  const how = running.length ? 'copied' : 'resumed';
  // `claude-`, so the task manager may end it. The id keeps it apart from a project's.
  let name = `claude-${basename(dir).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+/, '') || 'task'}-${sessionId.slice(0, 8)}`;
  if ((await tmuxSessions()).has(name)) {
    // A copy made earlier has an id of its own, so its name is what says whose it is.
    if (how === 'copied') return { task: await taskIn(name), how: 'joined' };
    name += `-${Date.now().toString(36)}`; // it has moved on to another conversation
  }
  const made = await tmux(['new-session', '-d', '-s', name, '-c', dir, 'bash', '-lc', 'exec "$@"', 'bash',
    ...await claudeArgv(), '--resume', sessionId, ...(how === 'copied' ? ['--fork-session'] : [])]);
  // Two devices asking at once: the second finds the first one's.
  if (!made.ok && !(await tmuxSessions()).has(name)) throw refuse(`tmux refused: ${made.err || 'no reason given'}`, 500);
  await tmux(['set-option', '-t', `=${name}:`, 'remain-on-exit', 'off']);
  await tmux(['set-option', '-t', `=${name}:`, 'window-size', 'latest']);
  return { task: { session: name, shell: false, agent: 'claude', cwd: dir, title: '', sessionId: null, state: null }, how };
}

const taskIn = async (name) => (await listTasks()).find((t) => t.session === name)
  || { session: name, shell: false, agent: 'claude', cwd: null, title: '', sessionId: null, state: null };
