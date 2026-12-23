/**
 * Worktree slots: standing checkouts per project (`mux.slots`, ten by default), one
 * agent each.
 *
 * Every project used to be one working tree shared by every session in it, and
 * AGENTS.md spends a section on what that costs — `git add -A` sweeping up another
 * session's half-written file, a checkout reverting work that was never yours. The
 * answer there is "enter a worktree when the work will sit", which each session has
 * to remember to do and then clean up after.
 *
 * A slot makes that the default instead of a discipline. `<project>/.claude/
 * worktrees/slot-1` … `slot-N` (N is the deployment's `mux.slots`, ten by default)
 * are ordinary linked worktrees, each on a branch of the same name, created when a project arrives (clone or new) and on first use for
 * one that predates this. The path is the one Claude Code's own EnterWorktree uses,
 * which is not a coincidence: `projectPlaces` in session-manager.js already finds a
 * conversation in `.claude/worktrees/*`, so a slot's chats show up in the phone's
 * list, labelled with the slot, with nothing else changed.
 *
 * The mux surface (/chat/mux) is the reason there are several of them: it is the
 * desktop view with several agents side by side, and ten agents in one checkout is
 * the collision above times ten.
 *
 * Nothing here ever discards work. A slot is created if missing, and refreshed —
 * fast-forwarded to the default branch — only when it is clean and holds no commit
 * of its own. A slot with anything in it is left exactly as it is, and says so.
 */
import { execFile, spawn } from 'child_process';
import { appendFile, mkdir, readFile, readdir, readlink, stat, writeFile } from 'fs/promises';
import { dirname, isAbsolute, join, resolve } from 'path';
import { promisify } from 'util';
import { MAX_SLOTS, hasRegistry, projectFor, slotConfigFor } from './projects.js';
import { readWorkspace } from './workspaces.js';

const execFileAsync = promisify(execFile);

// The most a project can have, which is what the mux has panes for. A project can be
// configured with fewer (`slots.count` in a registry); see slotConfigFor.
export const SLOT_COUNT = MAX_SLOTS;
const WORKTREES = ['.claude', 'worktrees'];

export const slotName = (n) => `slot-${n}`;

/** A slot number from anything a client sends, or null. */
export function parseSlot(value, count = SLOT_COUNT) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= Math.min(count, SLOT_COUNT) ? n : null;
}

export function slotPath(projectPath, n) {
  return join(projectPath, ...WORKTREES, slotName(n));
}

/**
 * The project and slot a directory is, or null when it is not exactly a slot of a
 * project directly under `root`.
 */
export function slotOf(cwd, root) {
  const m = /^(.+)\/\.claude\/worktrees\/slot-([1-9][0-9]?)$/.exec(String(cwd || ''));
  if (!m) return null;
  const n = Number(m[2]);
  if (n > SLOT_COUNT) return null;
  // With a registry a project is wherever it was registered, not a child of a root.
  if (hasRegistry()) {
    const project = projectFor(m[1]);
    if (!project || project.path !== m[1] || n > project.slots.count) return null;
    return { projectPath: m[1], n };
  }
  if (dirname(m[1]) !== root) return null;
  return { projectPath: m[1], n };
}

// Same contract as the helper in session-manager.js: report, never throw, and never
// let git wait on a terminal nobody is attached to.
async function git(cwd, args, { timeout = 60_000, env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    });
    return { ok: true, out: (stdout || '').trim(), err: (stderr || '').trim() };
  } catch (err) {
    return {
      ok: false,
      out: (err.stdout || '').toString().trim(),
      err: (err.stderr || err.message || '').toString().trim(),
    };
  }
}

const exists = async (path) => Boolean(await stat(path).catch(() => null));

/**
 * Whether a project can have slots: a repository at its root, with a commit.
 *
 * `.git` has to be a directory, for the reason `findRepos` gives — a file means the
 * project is itself somebody's worktree or submodule. A project of several repos
 * side by side has nothing at its root to branch from, and an empty repo has no
 * commit to put a worktree on; both are simply run without slots.
 */
export async function canHaveSlots(projectPath) {
  const dotGit = await stat(join(projectPath, '.git')).catch(() => null);
  if (!dotGit?.isDirectory()) return false;
  return (await git(projectPath, ['rev-parse', '--verify', 'HEAD'])).ok;
}

/**
 * What a slot is branched from and refreshed to: the remote's default branch when
 * there is one, else whatever the project's own checkout is on.
 */
async function baseRef(projectPath) {
  // A workspace made for a branch: its slots branch from that branch, and refresh
  // to it, so what an agent in slot 3 builds starts from what the task has so far.
  const workspace = await readWorkspace(projectPath);
  if (workspace?.branch && (await git(projectPath, ['rev-parse', '--verify', '-q', `refs/heads/${workspace.branch}`])).ok) {
    return workspace.branch;
  }
  const head = await git(projectPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head.ok && head.out) return head.out;
  for (const candidate of ['origin/main', 'origin/master']) {
    if ((await git(projectPath, ['rev-parse', '--verify', candidate])).ok) return candidate;
  }
  const local = await git(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return local.ok && local.out !== 'HEAD' ? local.out : 'HEAD';
}

/**
 * Keep the slots out of the project's own `git status`.
 *
 * `.git/info/exclude` rather than the project's .gitignore: this is a fact about
 * this machine, not about the repository, and editing .gitignore would leave every
 * project with an uncommitted change the moment it was cloned. Without it the main
 * checkout shows `.claude/` as untracked, and a `git add -A` there records every slot's
 * nested checkouts — the worst thing a sweep can pick up.
 */
export async function excludeSlots(projectPath) {
  const file = join(projectPath, '.git', 'info', 'exclude');
  const line = '/.claude/worktrees/';
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current.split('\n').some((l) => l.trim() === line)) return;
  await mkdir(join(projectPath, '.git', 'info'), { recursive: true });
  await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
}

/**
 * Create one slot if it is missing. Returns `{ ok, created, error? }`.
 *
 * A branch can outlive its worktree — someone ran `git worktree remove` — so an
 * existing `slot-N` branch is checked out again rather than recreated from the base,
 * which would fail, and which would also be the wrong answer: that branch may hold
 * the commits of whoever worked there last.
 */
export async function ensureSlot(projectPath, n, { base = null, postCreate = true } = {}) {
  const path = slotPath(projectPath, n);
  if (await exists(join(path, '.git'))) return { ok: true, created: false };
  if (await exists(path)) {
    // A directory with no checkout in it is not ours to fill or to delete.
    return { ok: false, created: false, error: `${path} exists but is not a worktree` };
  }
  // A worktree deleted by hand is still registered, and git refuses to reuse its path.
  await git(projectPath, ['worktree', 'prune']);
  await mkdir(join(projectPath, ...WORKTREES), { recursive: true });
  const branch = slotName(n);
  const hasBranch = (await git(projectPath, ['rev-parse', '--verify', `refs/heads/${branch}`])).ok;
  const add = hasBranch
    ? await git(projectPath, ['worktree', 'add', path, branch])
    : await git(projectPath, ['worktree', 'add', '--no-track', '-b', branch, path,
      base || (await baseRef(projectPath))]);
  if (!add.ok) return { ok: false, created: false, error: add.err.slice(0, 300) };
  // A new checkout of a repository that needs installing before it builds, or before
  // its own commit hooks will run, gets the project's set-up command. In the
  // background: the slot is usable the moment it exists, and prepareSlot is what
  // waits for the command when a person is about to start working there.
  if (postCreate) startPostCreate(projectPath, n);
  return { ok: true, created: true };
}

// --- the set-up command a new slot runs ------------------------------------------

const POST_CREATE_TIMEOUT_MS = Number(process.env.TRIPLEC_POST_CREATE_TIMEOUT_MS || 30 * 60 * 1000);
const OUTPUT_TAIL = 4000;
// One chain per project, so a project created with ten slots installs its
// dependencies ten times in a row rather than ten times at once.
const queues = new Map();
const runs = new Map();

/**
 * Where a slot's set-up result is kept: in the worktree's own administrative
 * directory inside the repository's .git, which git deletes when the worktree is
 * pruned. So a slot recreated after a removal runs its command again, which is the
 * right answer — it is a new checkout.
 */
async function postCreateFile(projectPath, n) {
  const dotGit = await readFile(join(slotPath(projectPath, n), '.git'), 'utf8').catch(() => '');
  const m = /^gitdir:\s*(.+)$/m.exec(dotGit);
  if (!m) return null;
  const dir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(slotPath(projectPath, n), m[1].trim());
  return join(dir, 'triplec-post-create.json');
}

/** What the last set-up run in a slot did, or null when there is none to report. */
export async function postCreateStatus(projectPath, n) {
  const live = runs.get(slotPath(projectPath, n));
  if (live) return live.status;
  const file = await postCreateFile(projectPath, n);
  if (!file) return null;
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function startPostCreate(projectPath, n) {
  const { postCreate: command } = slotConfigFor(projectPath);
  const path = slotPath(projectPath, n);
  if (!command || runs.has(path)) return runs.get(path)?.promise || null;
  const status = { state: 'queued', command, startedAt: null, finishedAt: null, exitCode: null, output: '' };
  const previous = queues.get(projectPath) || Promise.resolve();
  const promise = previous.then(() => runPostCreate(projectPath, n, command, status));
  queues.set(projectPath, promise.catch(() => {}));
  runs.set(path, { status, promise });
  promise.finally(() => runs.delete(path)).catch(() => {});
  return promise;
}

/**
 * Run the command in the slot with the service's own environment — which in host
 * mode carries the developer's login-shell PATH — and record what happened.
 *
 * Never rejects. A set-up command that fails leaves a slot that is still a working
 * checkout, and the person about to use it is the one who should decide whether it
 * matters; the pane says what failed and shows the end of its output.
 */
async function runPostCreate(projectPath, n, command, status) {
  const path = slotPath(projectPath, n);
  status.state = 'running';
  status.startedAt = new Date().toISOString();
  const result = await new Promise((done) => {
    let output = '';
    const keep = (chunk) => {
      output = (output + chunk.toString()).slice(-OUTPUT_TAIL);
    };
    let child;
    try {
      child = spawn('/bin/sh', ['-c', command], {
        cwd: path,
        env: { ...process.env, TRIPLEC_SLOT: String(n), TRIPLEC_PROJECT_PATH: projectPath, GIT_TERMINAL_PROMPT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      done({ code: null, output: err.message });
      return;
    }
    const timer = setTimeout(() => {
      keep(`\n[timed out after ${Math.round(POST_CREATE_TIMEOUT_MS / 1000)}s]`);
      child.kill('SIGTERM');
    }, POST_CREATE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (err) => keep(`\n${err.message}`));
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, output });
    });
  });
  status.state = result.code === 0 ? 'ok' : 'failed';
  status.exitCode = result.code;
  status.output = result.output;
  status.finishedAt = new Date().toISOString();
  console.log(`slots: set-up command in ${path} ${status.state} (exit ${result.code})`);
  const file = await postCreateFile(projectPath, n);
  if (file) await writeFile(file, `${JSON.stringify(status)}\n`).catch(() => {});
  return status;
}

/**
 * Every slot a project should have. Reported per slot rather than thrown, because a
 * project with seven slots is a working project — the caller adds it as a step.
 */
export async function ensureSlots(projectPath, { count = slotConfigFor(projectPath).count } = {}) {
  if (!(await canHaveSlots(projectPath))) return { ok: false, skipped: true, created: 0 };
  await excludeSlots(projectPath);
  const base = await baseRef(projectPath);
  let created = 0;
  const errors = [];
  for (let n = 1; n <= count; n++) {
    const result = await ensureSlot(projectPath, n, { base });
    if (result.created) created++;
    if (!result.ok) errors.push(`${slotName(n)}: ${result.error}`);
  }
  return { ok: errors.length === 0, created, errors };
}

/**
 * slotState for the slot list, shared between callers for a few seconds.
 *
 * Every open mux tab, on every device, polls every expanded project's slots, and
 * slotState is a full `git status` plus a walk of every commit no remote has. On a
 * big repository that is seconds per slot, so polls from several tabs overlapped,
 * piled up behind each other and kept the box's cores busy with git, while every
 * other request — the page's own scripts included — waited behind them. A poll
 * now joins a scan already running for that slot, or reuses one from the last
 * few seconds. Anything that changes a slot (prepare, reset) calls slotState
 * directly and forgets the shared answer, so an action never reads a stale one.
 */
const SLOT_STATE_TTL_MS = 10_000;
const sharedSlotState = new Map(); // slot path -> { at, promise }

function listedSlotState(path) {
  const hit = sharedSlotState.get(path);
  if (hit && (hit.at === null || Date.now() - hit.at < SLOT_STATE_TTL_MS)) return hit.promise;
  const entry = { at: null, promise: null };
  entry.promise = slotState(path).finally(() => {
    entry.at = Date.now();
  });
  sharedSlotState.set(path, entry);
  return entry.promise;
}

/** For tests. */
export function forgetSharedSlotStates() {
  sharedSlotState.clear();
}

/**
 * What one slot holds that would make refreshing it, or deleting it, lose work.
 */
async function slotState(path) {
  sharedSlotState.delete(path);
  const branch = await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const porcelain = await git(path, ['status', '--porcelain']);
  const dirty = porcelain.out ? porcelain.out.split('\n').length : 0;
  // Commits on this slot's HEAD that no remote-tracking ref has: work that exists
  // only here, whether or not it has been merged into the local main. Not asked of a
  // project with no remote, where every commit would count and the number would
  // say nothing.
  const remotes = await git(path, ['remote']);
  const local = remotes.out
    ? await git(path, ['log', '--oneline', 'HEAD', '--not', '--remotes'])
    : { ok: false, out: '' };
  const unpushed = local.ok && local.out ? local.out.split('\n').length : 0;
  return { branch: branch.ok ? branch.out : null, dirty, unpushed };
}

const isAgentArgv = (exe, script) => exe === 'claude' || exe === 'codex'
  || (exe === 'node' && /\/claude(-code)?\/|\/claude$|\/codex(\.js)?$/.test(script));

/**
 * The live agent processes — `claude`, or `codex` — on this box and the directory each runs in.
 *
 * From `/proc`, for the reason claude-status.js gives — a pid cannot go stale. This
 * is how a slot held by the editor's panel or a tmux session reads as taken, which
 * this service's own list of conversations cannot see.
 */
export async function claudeCwds(options) {
  return (await agentProcesses(options)).map(({ pid, cwd }) => ({ pid, cwd }));
}

/** The same processes, each with which of the two it is. */
export async function agentProcesses({ proc = '/proc' } = {}) {
  const found = [];
  for (const entry of await readdir(proc).catch(() => [])) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const argv = (await readFile(join(proc, entry, 'cmdline'), 'utf8')).split('\0');
      const exe = argv[0]?.split('/').pop();
      // The CLI runs as `claude`, or as node with the CLI's entry script. Codex, the
      // other agent a slot can hold, is a native `codex` under a node `codex.js`.
      if (!isAgentArgv(exe, argv[1] || '')) continue;
      const codex = exe === 'codex' || (exe === 'node' && /\/codex(\.js)?$/.test(argv[1] || ''));
      // Codex starts a background server that outlives its terminal and keeps, as its
      // directory, the slot it was first started in. It is no agent in that slot:
      // counted, it would read as taken for as long as the box is up.
      if (codex && argv.includes('app-server')) continue;
      found.push({
        pid: Number(entry), cwd: await readlink(join(proc, entry, 'cwd')), agent: codex ? 'codex' : 'claude',
      });
    } catch {
      /* gone between readdir and read, or not ours to see */
    }
  }
  return found;
}

/**
 * Every slot of a project, with what is in it and who is working there.
 *
 * `others` is the output of `claudeCwds`: every agent process on the box, since this
 * service runs none of its own (the chat that did was removed on 2026-12-17). A slot
 * is `held` when anyone has a process in it — a terminal, the editor. `sessions` and
 * `busy` are what this service's own conversations used to fill; they stay in the
 * shape, always empty and false, so a cached client reads them without breaking.
 * Whether a terminal's Claude is working is the pane's to say (claude-status).
 *
 * `only`, a function of the slot number, leaves the rest out without reading them:
 * with `mux.slotTerminals` off, the list is just the slots something still runs in.
 */
export async function listSlots(projectPath, { others = [], only = null } = {}) {
  if (!(await canHaveSlots(projectPath))) return { enabled: false, slots: [] };
  const slots = [];
  const { count } = slotConfigFor(projectPath);
  for (let n = 1; n <= count; n++) {
    if (only && !only(n)) continue;
    const path = slotPath(projectPath, n);
    const inside = (cwd) => cwd === path || String(cwd).startsWith(`${path}/`);
    const created = await exists(join(path, '.git'));
    const theirs = others.filter((p) => inside(p.cwd));
    slots.push({
      n,
      name: slotName(n),
      cwd: path,
      created,
      ...(created ? await listedSlotState(path) : { branch: null, dirty: 0, unpushed: 0 }),
      sessions: [],
      busy: false,
      held: theirs.length > 0,
      elsewhere: theirs.length,
      postCreate: created ? await postCreateStatus(projectPath, n) : null,
      // When the slot was last reset — its Claude exited — so a conversation from
      // before then is not what the slot is called any more. See resetSlot.
      resetAt: created ? await resetAtOf(path) : null,
    });
  }
  return { enabled: true, count, slots };
}

/**
 * Get a slot ready for a new conversation: create it if missing, and bring it up to
 * date if — and only if — nothing in it would be lost.
 *
 * Up to date means a fast-forward to the default branch, after a fetch. `--ff-only`
 * is the whole safety argument: it cannot succeed if the slot has a commit the base
 * does not, so a slot somebody committed in and never merged is left alone. The
 * count of those commits is asked first only so the answer can say why. The clean
 * check is there for the other case — uncommitted
 * edits a merge might happily carry across, into a chat that did not make them.
 *
 * A fetch that fails (offline, no remote, no credential) is not an error: the slot
 * is refreshed to what this machine already knows.
 */
export async function prepareSlot(projectPath, n, { env = {}, fetch = true } = {}) {
  if (!(await canHaveSlots(projectPath))) {
    return { ok: false, error: 'this project has no git repository at its root, so it has no slots' };
  }
  await excludeSlots(projectPath);
  const made = await ensureSlot(projectPath, n);
  if (!made.ok) return { ok: false, error: made.error };
  const path = slotPath(projectPath, n);
  const base = await baseRef(projectPath);

  // Someone is about to work here, so a set-up command still running — this one, or
  // one started when the project arrived — is waited for. Its failure is reported,
  // not raised: the slot is a checkout either way.
  const pending = runs.get(path)?.promise;
  if (pending) await pending;
  const postCreate = await postCreateStatus(projectPath, n);

  let fetched = false;
  if (fetch && base.startsWith('origin/')) {
    fetched = (await git(path, ['fetch', '--quiet', 'origin'], { timeout: 30_000, env })).ok;
  }

  const state = await slotState(path);
  let refreshed = false;
  let kept = null;
  // Commits here that the base does not have. Asked of the base rather than of the
  // remotes, so a project with no remote at all can still be refreshed.
  const ahead = await git(path, ['rev-list', '--count', `${base}..HEAD`]);
  const own = ahead.ok ? Number(ahead.out) || 0 : 0;
  if (state.dirty) {
    kept = `${state.dirty} uncommitted change${state.dirty === 1 ? '' : 's'}`;
  } else if (own) {
    kept = `${own} commit${own === 1 ? '' : 's'} of its own that ${base} does not have`;
  } else {
    refreshed = (await git(path, ['merge', '--ff-only', '--quiet', base])).ok;
    if (!refreshed) kept = `${state.branch || 'its branch'} could not be fast-forwarded to ${base}`;
  }
  return { ok: true, cwd: path, created: made.created, base, fetched, refreshed, kept, postCreate, ...(await slotState(path)) };
}

/*
 * A slot reset: what `/exit` in a slot's terminal means. The conversation that was
 * there is finished, so the slot goes back to being free — refreshed exactly as
 * prepareSlot would (a fast-forward, only when nothing would be lost; never a hard
 * reset), and marked with the time, so the sidebar stops calling it by the title of
 * a conversation that has ended.
 *
 * The mark lives in the worktree's own git directory (`.git/worktrees/slot-N`), not
 * in the checkout, so it never shows in `git status` and goes away with the slot.
 */
const RESET_MARK = 'triplec-reset';

async function markPath(path) {
  const dir = await git(path, ['rev-parse', '--git-dir']);
  if (!dir.ok || !dir.out) return null;
  return join(dir.out.startsWith('/') ? '' : path, dir.out, RESET_MARK);
}

/** When a slot was last reset, in ms since the epoch, or null if never. */
export async function resetAtOf(path) {
  const mark = await markPath(path);
  if (!mark) return null;
  const text = await readFile(mark, 'utf8').catch(() => '');
  const at = Number(text.trim());
  return Number.isFinite(at) && at > 0 ? at : null;
}

export async function resetSlot(projectPath, n, options = {}) {
  const result = await prepareSlot(projectPath, n, options);
  if (!result.ok) return result;
  const mark = await markPath(result.cwd);
  const resetAt = Date.now();
  if (mark) await writeFile(mark, `${resetAt}\n`);
  return { ...result, resetAt };
}
