/**
 * The workspace's projects: listing them and their past Claude sessions, creating,
 * cloning, retiring, their slots and workspaces.
 *
 * This file used to own the chat's long-lived `claude` processes too — one per
 * conversation, driven over stream-json — and is still named for them. The chat was
 * removed on 2026-12-17 (only the mux is used), so this process starts no Claude at
 * all: every agent on the box is a tmux session's, the broker's, or the editor's.
 */
import { execFile } from 'child_process';
import { readdir, readFile, stat, mkdir, realpath, writeFile, rm } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { hostname, userInfo } from 'os';
import { promisify } from 'util';
import { LIMITS, workspaceWords } from './limits.js';
import { customTitle } from './titles.js';
import { ensureSlots, excludeSlots, listSlots, prepareSlot, claudeCwds, parseSlot, slotPath } from './slots.js';
import { MAX_WORKSPACES, readWorkspace, workspaceDirName, workspaceSlug, writeWorkspace } from './workspaces.js';
import {
  PROJECTS_ROOT,
  CLAUDE_HOME,
  audit,
  feature,
} from './host.js';
import {
  assertSafeName,
  hasRegistry,
  listProjectDirs,
  projectPathFor,
  newProjectPathFor,
  registerProject,
  slotConfigFor,
} from './projects.js';

const execFileAsync = promisify(execFile);

/**
 * Who a new repository commits as, when git has no identity for it — or null when
 * it does. Without one the initial commit fails outright ("Author identity
 * unknown"), and so would every commit a chat makes there later, so the answer is
 * written to the repository's own config rather than used once.
 *
 * The GitHub account the workspace token belongs to is the first choice, with its
 * noreply address, so commits are attributed to the person who pushes them. A
 * machine with no token falls back to the local account.
 */
export async function commitIdentity(dir) {
  const get = (key) => execFileAsync('git', ['config', '--get', key], { cwd: dir })
    .then(({ stdout }) => stdout.trim(), () => '');
  if ((await get('user.name')) && (await get('user.email'))) return null;
  try {
    const token = await getGithubToken();
    const { stdout } = await execFileAsync('gh', ['api', 'user'], {
      timeout: 20_000,
      env: { ...process.env, ...(token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {}) },
    });
    const u = JSON.parse(stdout);
    if (u?.login && u?.id) {
      // Profile names can carry invisible direction marks; git keeps them verbatim.
      const name = String(u.name || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
      return { name: name || u.login, email: `${u.id}+${u.login}@users.noreply.github.com` };
    }
  } catch { /* no gh, no token, or no network: the local account below */ }
  const user = userInfo().username;
  return { name: user, email: `${user}@${hostname()}` };
}

// Resolved on demand and cached: `gh` needs the token in its environment, and
// keeping it out of any file means nothing in the workspace can read it back.
//
// Only where GITHUB_SECRET_ARN is set, which is the AWS deployment. Everywhere else
// git and gh use the machine's own login — `gh auth login`, an SSH key — and the SDK
// is never loaded, so a host with no AWS account has no AWS call to fail.
let cachedGithubToken = null;
export async function getGithubToken() {
  if (cachedGithubToken !== null) return cachedGithubToken;
  const arn = process.env.GITHUB_SECRET_ARN;
  if (!arn) {
    cachedGithubToken = '';
    return cachedGithubToken;
  }
  try {
    const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
    const client = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' });
    const res = await client.send(new GetSecretValueCommand({ SecretId: arn }));
    cachedGithubToken = JSON.parse(res.SecretString || '{}').token || '';
  } catch {
    cachedGithubToken = '';
  }
  return cachedGithubToken;
}

// Claude Code stores transcripts under a path-mangled directory name:
// /workspace/projects/foo -> -workspace-projects-foo
//
// It mangles the *resolved* path, so any symlink in the path (on macOS, /tmp ->
// /private/tmp) changes the directory name. Resolve before mangling or the
// lookup silently finds nothing.
async function mangleCwd(cwd) {
  return (await resolvedPath(cwd)).replace(/[/.]/g, '-');
}

/**
 * `realpath`, for a directory that may not exist: the nearest ancestor that does is
 * resolved and the rest is appended. A slot the VM's worktree reaper removed is the
 * case — its transcripts are still recorded under its resolved path, and a symlink
 * anywhere above it would otherwise change the name they are looked up by.
 */
async function resolvedPath(cwd) {
  const tail = [];
  let dir = cwd;
  for (;;) {
    try {
      return join(await realpath(dir), ...tail.reverse());
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return cwd;
      tail.push(basename(dir));
      dir = parent;
    }
  }
}

/** Where Claude Code records the conversations held in a directory. */
async function transcriptDir(cwd) {
  return join(CLAUDE_HOME, 'projects', await mangleCwd(cwd));
}

/** Where a session moved into a worktree ends up — see projectPlaces. */
const WORKTREES = ['.claude', 'worktrees'];

/**
 * Every directory a project's conversations are recorded under: the project
 * itself, then each of its worktrees.
 *
 * A project is a directory, and its conversations used to run in exactly that
 * directory — one mangled path named every transcript belonging to it. A worktree
 * breaks that assumption without announcing it. `EnterWorktree` moves a session
 * into `<project>/.claude/worktrees/<name>`, which is what this box's own
 * instructions ask for whenever several sessions share one checkout, and from that
 * moment Claude Code writes the conversation's transcript under the *worktree's*
 * mangled path instead. Nothing moves it back.
 *
 * Measured here on 2026-10-23: `personal-site` had a conversation live in the
 * broker, mid-turn, with nobody watching it — the exact case every status surface
 * in this repository exists for — and it appeared in no list of that project's
 * chats and in no status answer about it, because its transcript had moved to
 * `-workspace-projects-personal-site--claude-worktrees-drop-azure-bedrock-chat`
 * and every reader was still looking at `-workspace-projects-personal-site`.
 *
 * So anything that means "the conversations in this project" asks this, and each
 * answer carries the cwd the conversation really runs in. That cwd is not
 * decoration: it is what a client sends back to resume, and resuming a worktree's
 * conversation against the project root would start a second process on one
 * transcript, which is the fork claude-broker exists to prevent.
 *
 * One level, and only `.claude/worktrees/*`, deliberately. That is the path the
 * tool creates; a general walk of a project is a walk of its node_modules.
 */
async function projectPlaces(cwd) {
  const places = [{ cwd, dir: await transcriptDir(cwd), worktree: null }];
  const root = join(cwd, ...WORKTREES);
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    // `isDirectory()` is false for a symlink, which is what keeps this from
    // following one out of the project — the same rule `findRepos` follows.
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    places.push({ cwd: path, dir: await transcriptDir(path), worktree: entry.name });
  }
  /*
   * And the slots that are not there right now. A machine can remove a clean,
   * pushed worktree on its own schedule — a reaper for idle ones — and a slot is
   * recreated the moment it is opened again, but its conversations were recorded
   * while it existed and are still on disk. Listing only the directories that exist
   * would make a slot's history vanish whenever the reaper ran, and reappear when
   * somebody happened to open that slot.
   */
  const { count } = slotConfigFor(cwd);
  for (let n = 1; n <= count; n++) {
    const path = slotPath(cwd, n);
    if (places.some((p) => p.cwd === path)) continue;
    const dir = await transcriptDir(path);
    if (await stat(dir).catch(() => null)) places.push({ cwd: path, dir, worktree: basename(path) });
  }
  return places;
}

/**
 * Not everything stored as a `user` turn was typed by the user. The CLI injects
 * skill loaders, interrupt markers, compaction preambles, command output and
 * system reminders through the same channel — rendering those as chat bubbles
 * shows people "messages they never sent".
 */
const SYNTHETIC_USER_PATTERNS = [
  /^\[Request interrupted/i,
  /^\[No response requested/i,
  /^Caveat: The messages below were generated/i,
  /^This session is being continued from a previous conversation/i,
  /^Base directory for this skill:/i,
  /^<(command-name|command-message|command-args|local-command|bash-input|bash-stdout|bash-stderr|system-reminder|user-prompt-submit-hook|session-start-hook|ide_selection|task-notification)/i,
  /^Your task is to create a detailed summary of the conversation/i,
  /^Please continue the conversation from where we left it off/i,
  /^\s*$/,
];

// Exported for claude-status.js, which asks the same question of the *first* user
// entry in a transcript rather than of every one: what did a person actually type.
export function isSyntheticUserText(text) {
  const trimmed = text.trim();
  return SYNTHETIC_USER_PATTERNS.some((re) => re.test(trimmed));
}

/** One line, short enough for a row title on a phone. */
function truncate(text, max = 70) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

// Project names, and the directory each one is, are projects.js's: a projects root
// on the workspace box, a registry on a host that had its repositories first. One of
// the callers below deletes a directory tree by name, so the name it is handed has
// been through assertSafeName and, with a registry, must be a registered one.

/**
 * Accept the forms people actually paste — `owner/repo`, a browser URL, an SSH
 * remote — and normalise them to one slug.
 *
 * Deliberately GitHub-only. The workspace's git credential helper answers with
 * the PAT for whatever host git asks it about, so cloning a caller-supplied URL
 * from some other host would hand that host the token. Restricting the input to
 * github.com is what keeps this endpoint from being a credential exfiltrator.
 */
function parseGithubRepo(input) {
  const raw = String(input || '').trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const match =
    /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/
      .exec(raw);
  if (!match) throw new Error('expected owner/repo, or a github.com URL');
  const [, owner, repo] = match;
  if (repo === '.' || repo === '..') throw new Error('expected owner/repo, or a github.com URL');
  return { owner, repo, slug: `${owner}/${repo}` };
}

/**
 * Run git and report the outcome instead of throwing.
 *
 * Inspecting a repository means asking questions that legitimately fail — "is
 * there an origin remote?" answers itself with a non-zero exit — so the caller
 * decides what a failure means.
 *
 * `GIT_TERMINAL_PROMPT=0` matters more than it looks: without it a repository
 * whose credentials cannot be resolved makes git sit waiting for a username on
 * a stdin nobody is attached to, and the HTTP request hangs until the timeout
 * rather than returning a usable error.
 */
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

// Directories a repository is never kept in, and which are large enough that
// walking them is the difference between a status call costing milliseconds and
// costing seconds. A dependency tree holds other people's code by definition.
const NEVER_A_PROJECT_REPO = new Set(['node_modules', 'vendor', '__pycache__']);

/**
 * Every git repository inside a project, the project root included.
 *
 * A project here is a *directory*, not a repository — the same shape as a VS
 * Code workspace — so `api/` and `web/` side by side is one project with two
 * repos and nothing at its root. Anything that inspects or deletes a project has
 * to see all of them: the version of this that only looked at the root would
 * push the root, report a verified success, and then `rm -rf` a sibling repo's
 * unpushed commits.
 *
 * Deliberately a filesystem walk rather than asking git. A repo the outer
 * `.gitignore` hides is invisible to `git status`, and that is precisely the
 * case that loses work without anyone noticing.
 *
 * `.git` has to be a *directory*. When it is a file the checkout belongs to some
 * other repository — a submodule, or a linked worktree — and pushing it from
 * here would mean pushing another repo's detached HEAD. Submodules already
 * travel with their superproject, which is why `cloneProject` recurses them.
 *
 * Returned root-first, parents before their descendants, which is the order
 * `removeProject` reverses to save an embedded repo before the repo embedding it.
 */
async function findRepos(root, { maxDepth = 3, limit = 25 } = {}) {
  const found = [];

  const walk = async (dir, rel, depth) => {
    if (found.length >= limit) return;
    const dotGit = await stat(join(dir, '.git')).catch(() => null);
    if (dotGit?.isDirectory()) found.push(rel);
    if (depth >= maxDepth) return;

    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      // `isDirectory()` is false for a symlink, which is what keeps this walk
      // from following one out of the project or around in a circle.
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (NEVER_A_PROJECT_REPO.has(entry.name)) continue;
      await walk(join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
    }
  };

  await walk(root, '', 0);
  return found;
}

/**
 * How to name a repository in a sentence the user reads.
 *
 * A project with one repo at its root is the common case and should read exactly
 * as it did when that was the only case — `"koinespace"`, not
 * `"koinespace" (the project root)`. Only a project with more than one repo needs
 * the subdirectory said out loud.
 */
function label(project, repo) {
  return repo.dir ? `"${project}/${repo.dir}"` : `"${project}"`;
}

/** The path a `git status --porcelain` line refers to, without its status flags. */
function porcelainPath(line) {
  return line.slice(3).replace(/^"|"$/g, '').replace(/\/$/, '');
}

/**
 * What one repository still holds that nothing else has.
 *
 * `nested` names the repos that live *inside* this one, relative to it. They are
 * dropped from this repo's own dirty and ignored lists, because they get a block
 * of their own: without this, a project whose root repo contains `web/` reports
 * "1 uncommitted change: web/" for what is actually a whole second repository,
 * and the number the user is deciding from is describing the wrong thing.
 */
async function repoStatus(dir, rel, nested = []) {
  const repo = {
    dir: rel,
    path: dir,
    hasCommits: false,
    branch: null,
    remote: null,
    dirty: 0,
    dirtySample: [],
    unpushed: 0,
    unpushedBranches: [],
    stashes: 0,
    // Present in the directory but invisible to git: an .env or a local build
    // that no push can preserve. Almost always fine to lose, occasionally the
    // only copy of a credential, so it is shown rather than assumed.
    ignored: [],
    // How many more there are than the list shows.
    ignoredMore: 0,
  };

  const isNested = (line) => nested.includes(porcelainPath(line));

  const branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  repo.branch = branch.ok ? branch.out : null;
  repo.hasCommits = (await git(dir, ['rev-parse', '--verify', 'HEAD'])).ok;

  const remote = await git(dir, ['remote', 'get-url', 'origin']);
  repo.remote = remote.ok ? remote.out : null;

  // One status for both questions, and `matching` rather than plain `--ignored`,
  // which walks every ignored directory to the bottom: in a monorepo that is every
  // node_modules, and tens of seconds on a cold disk.
  const porcelain = await git(dir, ['status', '--porcelain', '--ignored=matching']);
  const lines = (porcelain.out ? porcelain.out.split('\n') : []).filter((l) => !isNested(l));
  const changes = lines.filter((l) => !l.startsWith('!! '));
  repo.dirty = changes.length;
  repo.dirtySample = changes.slice(0, 8).map((l) => l.slice(3));

  // An ignored directory is one entry, so this is "dist/, .env" rather than forty
  // thousand paths.
  //
  // Dependency trees and the worktrees directory are left out *before* the cut: a
  // monorepo has a node_modules per package, and twelve of those would be the whole
  // list, with the .env it exists to show cut off the end. The worktrees are the
  // slots, whose uncommitted work is reported separately (`status.worktrees`).
  const unsaved = lines
    .filter((l) => l.startsWith('!! '))
    .filter((l) => {
      const p = porcelainPath(l);
      return p !== '.claude/worktrees' && !NEVER_A_PROJECT_REPO.has(p.split('/').pop());
    })
    .map((l) => l.slice(3));
  repo.ignored = unsaved.slice(0, 12);
  repo.ignoredMore = unsaved.length - repo.ignored.length;

  const stashes = await git(dir, ['stash', 'list']);
  repo.stashes = stashes.out ? stashes.out.split('\n').length : 0;

  // Per branch, not just the current one: the directory is about to stop
  // existing, so a side branch nobody pushed is a side branch that is gone.
  const heads = await git(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  for (const head of heads.out ? heads.out.split('\n') : []) {
    const log = await git(dir, ['log', '--oneline', head, '--not', '--remotes']);
    const commits = log.ok && log.out ? log.out.split('\n').length : 0;
    if (commits) repo.unpushedBranches.push({ dir: rel, branch: head, commits });
  }
  // Counted once over all of them, not summed: stacked branches share commits, and
  // the sum counts a shared one once per branch it is on.
  if (repo.unpushedBranches.length) {
    const all = await git(dir, ['rev-list', '--count', '--branches', '--not', '--remotes']);
    repo.unpushed = all.ok ? Number(all.out) : repo.unpushedBranches.reduce((n, b) => n + b.commits, 0);
  }

  return repo;
}

/**
 * A new project's standing slots, when people open terminals in them. When they do
 * not (`mux.slotTerminals` off) a worktree is made by whoever needs one, and only
 * kept out of the checkout's `git status`.
 */
async function addSlots(steps, path) {
  if (LIMITS.slotTerminals) steps.push(slotStep(await ensureSlots(path)));
  else if ((await stat(join(path, '.git')).catch(() => null))?.isDirectory()) await excludeSlots(path);
}

/** `ensureSlots`'s answer as one of the steps project creation reports. */
function slotStep(result) {
  if (result.skipped) return { step: 'slots', ok: true, note: 'no repository at the root, so no slots' };
  return result.ok
    ? { step: 'slots', ok: true, created: result.created }
    : { step: 'slots', ok: false, created: result.created, error: result.errors.join('; ').slice(0, 300) };
}

/**
 * A refusal the UI can act on, as opposed to a crash.
 *
 * Removing a project deletes a directory tree, so every check that says "this
 * work only exists here" has to be able to stop the operation *and* explain
 * itself well enough that the user can decide to override. A bare Error would
 * arrive at the client as a 500 with a sentence, and the honest answer here has
 * structure: what blocked it, and what the repository looked like at the time.
 */
class Blocked extends Error {
  constructor(message, { status = null, steps = [] } = {}) {
    super(message);
    this.name = 'Blocked';
    this.blocked = true;
    this.status = status;
    this.steps = steps;
  }
}

export class SessionManager {
  async listProjects() {
    if (!hasRegistry()) await mkdir(PROJECTS_ROOT, { recursive: true });
    const projects = [];

    for (const entry of await listProjectDirs()) {
      // A registered project whose directory is not there (yet) is not listed: there
      // is nothing to open, and creating it is what POST /api/projects is for.
      if (hasRegistry() && !(await stat(entry.path).catch(() => null))?.isDirectory()) continue;
      const workspace = await readWorkspace(entry.path);
      projects.push({
        name: entry.name,
        path: entry.path,
        sessions: await this.listSessions(entry.path),
        // A second (third…) full clone of another project, shown nested under it.
        ...(workspace ? { workspace } : {}),
      });
    }
    projects.sort((a, b) => {
      const at = a.sessions[0]?.mtime || 0;
      const bt = b.sessions[0]?.mtime || 0;
      return bt - at || a.name.localeCompare(b.name);
    });
    return projects;
  }

  /**
   * Past conversations for a project, newest first, with a title preview.
   *
   * Every directory the project's conversations are recorded in, not just the
   * project's own — see projectPlaces for what a worktree does to that. Each row
   * therefore says which cwd it belongs to, and a client that opens one has to
   * send that cwd back: it is where the conversation runs.
   */
  async listSessions(cwd) {
    const places = await projectPlaces(cwd);
    const sessions = [];

    for (const place of places) {
      let files;
      try {
        files = await readdir(place.dir);
      } catch {
        continue; // nothing recorded here yet
      }

      for (const file of files) {
        // `._*` are macOS AppleDouble metadata stubs, not real transcripts.
        if (!file.endsWith('.jsonl') || file.startsWith('._')) continue;
        const full = join(place.dir, file);
        try {
          const info = await stat(full);
          const sessionId = file.replace(/\.jsonl$/, '');
          sessions.push({
            sessionId,
            // Where this conversation ran: the project's own directory for all but
            // a worktree's.
            cwd: place.cwd,
            // Which worktree it is in, or null for the project itself: a row has
            // to be able to say where it is, now that a project has more than one
            // place to be.
            worktree: place.worktree,
            mtime: info.mtimeMs,
            title: await this.#titleOf(full),
          });
        } catch {
          /* transcript vanished mid-scan */
        }
      }
    }

    sessions.sort((a, b) => b.mtime - a.mtime);
    return sessions.slice(0, 50);
  }

  /**
   * What to call a conversation in the list.
   *
   * The CLI names its own sessions: it writes `{"type":"ai-title","aiTitle":…}`
   * into the transcript, rewriting it as the conversation changes subject, and
   * that name is what the editor and the terminal show. So it is what this shows
   * too — a list where one row reads "Empty and lingering sessions" and the next
   * "PostHog tracking on the landing page" is scannable in a way that a row
   * reading "Now wire it into server.js:" is not.
   *
   * Last one wins: the name is regenerated as the conversation moves on, and the
   * current subject is the useful one. A transcript from before the CLI wrote
   * these, or one too young to have been named yet, falls back to its opening
   * message, which is what this always used.
   */
  async #titleOf(file) {
    const named = await customTitle(file);
    if (named) return truncate(named);
    try {
      const raw = await readFile(file, 'utf8');
      const lines = raw.split('\n');
      // Backwards, and only parsing the lines that can possibly be one. These
      // transcripts reach tens of MB and this runs once per conversation in the
      // list, so the whole-file JSON.parse this would otherwise be is the
      // difference between a list that opens and one that hangs.
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (!lines[i].includes('"ai-title"')) continue;
        try {
          const title = JSON.parse(lines[i]).aiTitle;
          if (typeof title === 'string' && title.trim()) return truncate(title);
        } catch {
          /* torn line at the tail of a transcript being written */
        }
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry.type !== 'user') continue;
        const content = entry.message?.content;
        const text = typeof content === 'string'
          ? content
          : (content || []).find((b) => b.type === 'text')?.text;
        // A skill loader or resume preamble makes a useless title.
        if (text?.trim() && !isSyntheticUserText(text)) return truncate(text);
      }
    } catch {
      /* unreadable transcript */
    }
    return 'Untitled conversation';
  }

  /**
   * Create a project: a folder, a git repo, and optionally a GitHub remote.
   *
   * Everything runs as the workspace user so file ownership and git identity
   * match the rest of the tree. `gh` authenticates from the same Secrets Manager
   * token as the git credential helper, so no token is written to disk.
   *
   * Each step is reported back rather than silently skipped — a project that
   * exists locally but failed to reach GitHub is a materially different outcome
   * from a fully wired one, and the UI says which happened.
   */
  async createProject(name, { github = false, private: isPrivate = true, description = '' } = {}) {
    // With a registry, a registered name is created at its declared path and a new
    // name in PROJECTS_ROOT, joining the registry once it is a repository.
    const path = newProjectPathFor(name);
    try {
      await stat(path);
      throw new Error(`"${name}" already exists`);
    } catch (err) {
      if (!/already exists/.test(err.message) && err.code !== 'ENOENT') throw err;
      if (/already exists/.test(err.message)) throw err;
    }

    await mkdir(path, { recursive: true });
    const steps = [];

    // Registered as soon as the folder exists, so a project whose git step fails is
    // still one the app lists and can open, not a stray directory nothing names.
    const reg = await registerProject(name);
    if (reg) steps.push(reg);

    // Seed a README so the first commit isn't empty (GitHub shows an empty repo
    // as unusable, and `gh repo create --push` needs a commit to push).
    await writeFile(
      join(path, 'README.md'),
      `# ${name}\n\n${description || 'Created from the Claude workspace.'}\n`,
      'utf8',
    );

    const run = async (cmd, args, opts = {}) => {
      const { stdout } = await execFileAsync(cmd, args, {
        cwd: path,
        timeout: 120_000,
        env: { ...process.env, ...(opts.env || {}) },
      });
      return (stdout || '').trim();
    };

    // This service already runs as the workspace user, so commands run directly.
    // Going through sudo both was unnecessary and failed outright: that account
    // is deliberately not in sudoers.
    const asUser = ([cmd, ...args], env) => run(cmd, args, { env });

    try {
      await asUser(['git', 'init', '-b', 'main']);
      const who = await commitIdentity(path);
      if (who) {
        await asUser(['git', 'config', 'user.name', who.name]);
        await asUser(['git', 'config', 'user.email', who.email]);
        steps.push({ step: 'git identity', ok: true, note: `none configured on this machine; this repository commits as ${who.name} <${who.email}>` });
      }
      await asUser(['git', 'add', '-A']);
      await asUser(['git', 'commit', '-m', 'Initial commit']);
      steps.push({ step: 'git init', ok: true });
    } catch (err) {
      steps.push({ step: 'git init', ok: false, error: err.message.slice(0, 200) });
      return { name, path, sessions: [], steps };
    }

    // Before GitHub, so a project whose remote failed still gets its slots: they
    // need a commit to branch from, not a remote.
    await addSlots(steps, path);

    if (!github) return { name, path, sessions: [], steps };

    try {
      // No workspace token is a host install, where gh uses the machine's own
      // `gh auth login`; gh says so itself if there is none.
      const token = await getGithubToken();
      const out = await asUser(
        [
          'gh', 'repo', 'create', name,
          isPrivate ? '--private' : '--public',
          '--source', '.', '--remote', 'origin', '--push',
          ...(description ? ['--description', description] : []),
        ],
        token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {},
      );
      const url = (out.match(/https:\/\/github\.com\/\S+/) || [])[0] || '';
      steps.push({ step: 'github', ok: true, url });
    } catch (err) {
      // The folder and local repo are already usable; surface the failure
      // instead of pretending the remote exists.
      steps.push({
        step: 'github',
        ok: false,
        error: (err.stderr || err.message || '').toString().slice(0, 300),
      });
    }

    return { name, path, sessions: [], steps };
  }

  /**
   * Agent processes — `claude` or `codex`, from any surface — running in a project,
   * so it isn't deleted from under one.
   *
   * Anywhere inside the directory, not only at its root: an agent in a slot is an
   * agent in this project, and the caller is about to `rm -rf` the tree it is
   * standing in. Read from /proc, so it costs a directory scan and no git.
   */
  async #agentsIn(cwd) {
    const inside = (c) => c === cwd || String(c).startsWith(`${cwd}/`);
    return (await claudeCwds()).filter((p) => inside(p.cwd));
  }

  /**
   * What would be lost if this project were deleted right now.
   *
   * The removal flow is irreversible, so the client asks this first and shows the
   * answer before offering the button. Every field here exists because it names a
   * way work can live *only* on this machine: uncommitted edits, commits no
   * remote has, stashes, and files git was told to ignore.
   *
   * `repos` is the real answer — one entry per repository in the project, root
   * first — because a project may hold several, or none at its root. The flat
   * fields beside it are kept for two reasons: the root repository is what the
   * single-repo majority of projects means by "the repo", and a client cached
   * from before this existed still reads them. So `isRepo`, `branch`, `remote`,
   * `hasCommits` and `dirtySample` describe the *root*, while the counters —
   * `dirty`, `unpushed`, `stashes`, `ignored` — are totals across every repo.
   * Totals are the safe direction for an old client to be wrong in: it warns
   * about work it cannot attribute, rather than missing it.
   */
  async projectStatus(name) {
    const path = projectPathFor(name);
    const info = await stat(path).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`no project named "${name}"`);

    const status = {
      name,
      path,
      repos: [],
      isRepo: false,
      hasCommits: false,
      branch: null,
      remote: null,
      dirty: 0,
      dirtySample: [],
      unpushed: 0,
      unpushedBranches: [],
      stashes: 0,
      ignored: [],
      agents: (await this.#agentsIn(path)).length,
      transcripts: (await this.listSessions(path)).length,
    };

    const dirs = await findRepos(path);
    for (const rel of dirs) {
      // The repos directly under this one, named the way its own `git status`
      // names them, so this repo's counts describe this repo.
      const prefix = rel ? `${rel}/` : '';
      const nested = dirs
        .filter((other) => other !== rel && other.startsWith(prefix))
        .map((other) => other.slice(prefix.length));
      status.repos.push(await repoStatus(join(path, rel), rel, nested));
    }

    const root = status.repos.find((r) => r.dir === '');
    if (root) {
      status.isRepo = true;
      status.hasCommits = root.hasCommits;
      status.branch = root.branch;
      status.remote = root.remote;
      status.dirtySample = root.dirtySample;
    }

    for (const repo of status.repos) {
      status.dirty += repo.dirty;
      status.unpushed += repo.unpushed;
      status.stashes += repo.stashes;
      status.unpushedBranches.push(...repo.unpushedBranches);
      // Prefixed so "not in git" still says *where*, now that it can come from
      // more than one repository.
      status.ignored.push(...repo.ignored.map((f) => (repo.dir ? `${repo.dir}/${f}` : f)));
    }
    status.ignored = status.ignored.slice(0, 12);

    /*
     * Uncommitted work in the project's worktrees — its slots, and any a session
     * made for itself.
     *
     * `findRepos` cannot see these, and that is by design: a worktree's `.git` is a
     * file, and it skips dot-directories. But the directory delete below takes them
     * with it, and with eight slots per project that stopped being an edge case.
     * Their *commits* are already covered — a worktree's branch is a branch of the
     * root repository, so the per-branch unpushed count and `push --all` include it.
     * Their working trees are not, and nothing commits them on the way out: an edit
     * left in a slot is somebody's half-finished turn, not a save point.
     */
    // Four at a time: a monorepo's status is a third of a second warm and several cold,
    // and thirty worktrees asked in turn kept the sheet waiting for half a minute.
    const trees = (await projectPlaces(path)).filter((place) => place.worktree);
    const found = new Array(trees.length).fill(null);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, trees.length) }, async () => {
      while (next < trees.length) {
        const i = next++;
        const porcelain = await git(trees[i].cwd, ['status', '--porcelain']);
        const changes = porcelain.ok && porcelain.out ? porcelain.out.split('\n') : [];
        if (changes.length) {
          found[i] = {
            name: trees[i].worktree,
            dirty: changes.length,
            dirtySample: changes.slice(0, 4).map((l) => l.slice(3)),
          };
        }
      }
    }));
    status.worktrees = found.filter(Boolean);

    return status;
  }

  /**
   * A project's slots and who is in each one. See slots.js. Every agent process is
   * another surface's — this service runs none — so all of them count as holding
   * the slot they are in.
   *
   * `sessions`, the tmux sessions alive, is given when slots are not for opening: the
   * answer then holds only the slots one of them is still in.
   */
  async slots(name, { sessions = null } = {}) {
    const path = projectPathFor(name);
    const info = await stat(path).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`no project named "${name}"`);
    return { name, path, ...(await listSlots(path, {
      others: await claudeCwds(),
      only: sessions && ((n) => sessions.has(`claude-${name}/slot-${n}`) || sessions.has(`shell-${name}/slot-${n}`)),
    })) };
  }

  /** Create a slot if it is missing and refresh it if that is safe. See slots.js. */
  async prepareSlot(name, slot) {
    const path = projectPathFor(name);
    const { count } = slotConfigFor(path);
    const n = parseSlot(slot, count);
    if (!n) throw new Error(`slot must be a number from 1 to ${count}`);
    const info = await stat(path).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`no project named "${name}"`);
    const token = await getGithubToken();
    return prepareSlot(path, n, { env: token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {} });
  }

  /**
   * Commit, push, verify the push actually landed, then delete the directory.
   *
   * "Verify" is the whole point. A `git push` that exits 0 is not proof: the
   * remote-tracking ref it updated is a local file, and this operation deletes
   * the only other copy of the work. So the commit on disk is compared against
   * what the remote reports over the network, and anything short of a match
   * refuses to delete.
   *
   * Chat transcripts under CLAUDE_HOME are deliberately left in place. They are
   * small, they are the record of what was done here, and keeping them means
   * cloning the repo back later lands next to its own history.
   *
   * Every repository in the project goes through this, not just the one at the
   * root. A project holding two repos has two sets of commits to save, and the
   * outer repo cannot stand in for the inner one: `git add -A` records an
   * embedded repository as a gitlink, so pushing the outer repo sends a *pointer*
   * to a commit that then gets deleted along with the only repository that has it.
   *
   * `discard` is the other way out: delete without committing or pushing anything,
   * for a project whose work is already merged or no longer wanted (a workspace
   * cloned for one feature, say). It skips every git step on purpose, so it is only
   * ever an explicit choice the client confirms. A chat still working in the
   * directory still refuses it, unless `force` too — that is not git state, it is
   * a process about to lose its working directory.
   */
  async removeProject(name, { force = false, discard = false } = {}) {
    // The route is not there when retire is off; this is the same refusal one layer
    // down, so nothing that calls the manager directly can delete a project either.
    if (!feature('retire')) throw new Error('removing projects is not enabled on this machine');
    const status = await this.projectStatus(name);
    const { path } = status;
    const steps = [];
    const block = (message) => {
      throw new Blocked(message, { status, steps });
    };

    if (!force && status.agents) {
      block(`${status.agents} agent session${status.agents === 1 ? ' is' : 's are'} still running in this project — end ${status.agents === 1 ? 'it' : 'them'} first (exit Claude in its pane), or force the removal`);
    }

    // Everything below protects work from being deleted unsaved, which is exactly
    // what `discard` asked for.
    if (!force && !discard) {
      if (!status.repos.length) {
        block(`"${name}" is not a git repository, so there is nowhere to push it — deleting it would lose the files outright`);
      }
      if (status.worktrees.length) {
        const total = status.worktrees.reduce((n, w) => n + w.dirty, 0);
        const where = status.worktrees.length === 1
          ? `the ${status.worktrees[0].name} worktree`
          : `${status.worktrees.length} worktrees (${status.worktrees.map((w) => w.name).join(', ')})`;
        block(`${total} uncommitted change${total === 1 ? '' : 's'} in ${where} would be lost — nothing commits a worktree on the way out`);
      }
      for (const repo of status.repos) {
        if (repo.stashes) {
          block(`${repo.stashes} stashed change${repo.stashes === 1 ? '' : 's'} in ${label(name, repo)} would be lost — a stash is not pushed by anything`);
        }
      }
    }

    /**
     * Save one repository: commit what is loose, push every branch and tag, then
     * ask the remote whether it really has the commit.
     */
    const save = async (repo) => {
      const dir = repo.path;
      const where = label(name, repo);
      const at = (step, rest) => steps.push({ step, dir: repo.dir, ...rest });

      if (repo.hasCommits && repo.branch === 'HEAD' && !force) {
        block(`HEAD is detached in ${where} — check out a branch so there is something to push`);
      }

      if (repo.dirty) {
        const add = await git(dir, ['add', '-A'], { timeout: 300_000 });
        if (!add.ok && !force) block(`git add failed in ${where}: ${add.err}`);
        const commit = await git(
          dir,
          ['commit', '-m', 'Save work before removing this project from the workspace'],
          { timeout: 300_000 },
        );
        // "nothing to commit" is a success here: it means everything still
        // showing as dirty was ignored, which the ignored-files list covers.
        const empty = /nothing to commit|nothing added to commit/i.test(`${commit.out}\n${commit.err}`);
        if (!commit.ok && !empty && !force) block(`git commit failed in ${where}: ${commit.err || commit.out}`);
        at('commit', { ok: commit.ok || empty, error: commit.ok || empty ? undefined : commit.err });
      }

      // Re-read after the commit: an empty repository that had uncommitted files
      // has a HEAD (and a branch) now, and both are what the push verifies.
      const hasCommits = (await git(dir, ['rev-parse', '--verify', 'HEAD'])).ok;
      const branch = hasCommits
        ? (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).out
        : null;

      if (!hasCommits) {
        // A git repo with no commits holds nothing a push could preserve.
        at('push', { ok: true, note: 'no commits to push' });
      } else if (!repo.remote && !force) {
        block(`${where} has no git remote — there is nothing to push to, so deleting it would lose the commits`);
      } else if (repo.remote) {
        // Every branch and every tag, because none of them survive the delete.
        const all = await git(dir, ['push', '--all', 'origin'], { timeout: 900_000 });
        if (all.ok) {
          at('push', { ok: true });
        } else {
          // One branch failing (a diverged side branch, a protected ref) must not
          // stop the current branch from being saved. The verification below is
          // what decides whether pushing only HEAD was good enough.
          const head = await git(dir, ['push', '-u', 'origin', 'HEAD'], { timeout: 900_000 });
          at('push', {
            ok: head.ok,
            note: head.ok ? `some branches were not pushed: ${all.err.slice(0, 200)}` : undefined,
            error: head.ok ? undefined : head.err.slice(0, 300),
          });
        }
        const tags = await git(dir, ['push', '--tags', 'origin'], { timeout: 300_000 });
        if (!tags.ok) at('push tags', { ok: false, error: tags.err.slice(0, 200) });
      }

      if (hasCommits && !force) {
        const leftover = await git(dir, ['log', '--oneline', '--branches', '--not', '--remotes']);
        if (leftover.out) {
          const n = leftover.out.split('\n').length;
          block(`${n} commit${n === 1 ? '' : 's'} in ${where} still exist only on this machine after pushing — refusing to delete`);
        }

        // Ask the remote directly. The check above trusts remote-tracking refs,
        // which are local files and can be stale or hand-edited; this one cannot.
        const local = await git(dir, ['rev-parse', 'HEAD']);
        const remoteRef = await git(dir, ['ls-remote', 'origin', `refs/heads/${branch}`], {
          timeout: 120_000,
        });
        if (!remoteRef.ok) block(`could not reach the remote of ${where} to verify the push: ${remoteRef.err}`);
        if (!remoteRef.out.startsWith(local.out)) {
          block(`the remote's ${branch} for ${where} is not at the commit on this machine — refusing to delete`);
        }
        at('verify', { ok: true, commit: local.out.slice(0, 12), branch });
      }
    };

    if (discard) {
      steps.push({ step: 'push', ok: true, note: 'skipped — deleted without pushing' });
    } else {
      // Deepest first. An embedded repo has to reach its own remote before the repo
      // containing it commits the gitlink pointing at it, or the outer repo's
      // history references a commit that only this disk has.
      for (const repo of [...status.repos].reverse()) await save(repo);
    }

    await rm(path, { recursive: true, force: true });
    steps.push({ step: 'delete', ok: true });

    return { name, removed: true, steps, transcriptsKept: status.transcripts, forced: force, discarded: discard };
  }

  /**
   * Clone a repository that already exists on GitHub into the workspace.
   *
   * `gh` is preferred when a token is available — it is what `createProject`
   * already uses, and it authenticates private clones without depending on the
   * credential helper being configured. Plain `git clone` is the fallback, which
   * is what works on a box provisioned with the helper but no gh.
   */
  async cloneProject({ repo, name, into } = {}) {
    const { slug, repo: repoName } = parseGithubRepo(repo);
    const target = name ? name : repoName;

    // `into` is what makes a project able to hold more than one repository: the
    // clone lands in a subdirectory of an existing project instead of becoming a
    // project of its own. Both names go through the same validation, because both
    // are caller-supplied and both end up as a path component.
    let parent = PROJECTS_ROOT;
    let path;
    if (into) {
      parent = projectPathFor(into);
      const info = await stat(parent).catch(() => null);
      if (!info?.isDirectory()) throw new Error(`no project named "${into}"`);
      // Reuses the project-name rules deliberately: no slash and no leading dot is
      // exactly what keeps `join` from writing outside the directory chosen above.
      path = join(parent, assertSafeName(target));
    } else if (hasRegistry()) {
      // A registered name clones to its declared path; a new one to PROJECTS_ROOT,
      // and is registered once the clone has succeeded.
      path = newProjectPathFor(target);
      parent = dirname(path);
    } else {
      path = join(parent, assertSafeName(target));
    }

    if (await stat(path).catch(() => null)) {
      throw new Error(
        into
          ? `"${into}" already has a ${target} directory`
          : `"${target}" already exists in the workspace`,
      );
    }
    await mkdir(parent, { recursive: true });

    const steps = [];
    const token = await getGithubToken();
    const url = `https://github.com/${slug}.git`;
    // A big repository on a small instance is minutes, not seconds. nginx and the
    // ALB both allow an hour, so the ceiling here is the real one.
    const timeout = 900_000;

    let clone;
    if (token) {
      clone = await git(parent, ['clone', '--recurse-submodules', url, basename(path)], {
        timeout,
        env: { GH_TOKEN: token, GITHUB_TOKEN: token },
      });
      if (!clone.ok) {
        // gh knows how to turn a token into git credentials on its own.
        const viaGh = await execFileAsync('gh', ['repo', 'clone', slug, path, '--', '--recurse-submodules'], {
          timeout,
          maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: token, GIT_TERMINAL_PROMPT: '0' },
        }).then(
          () => ({ ok: true, out: '', err: '' }),
          (err) => ({ ok: false, out: '', err: (err.stderr || err.message || '').toString().trim() }),
        );
        if (viaGh.ok) clone = viaGh;
      }
    } else {
      clone = await git(parent, ['clone', '--recurse-submodules', url, basename(path)], { timeout });
    }

    if (!clone.ok) {
      // A failed clone can leave a partial directory behind, and a half-repo in
      // the project list is worse than no project at all. `path` and never
      // `parent`: cloning into an existing project must not be able to delete the
      // project it was cloning into.
      await rm(path, { recursive: true, force: true }).catch(() => {});
      const hint = /not found|repository .* does not exist|could not read Username/i.test(clone.err)
        ? ' — check the name, and that the workspace token can see it'
        : '';
      throw new Error(`clone failed: ${clone.err.slice(0, 400)}${hint}`);
    }
    steps.push({ step: 'clone', ok: true, url: `https://github.com/${slug}`, dir: into ? target : '' });

    // A repository cloned *into* a project is not a project of its own, so it gets
    // no slots; the project it joined has its own, or none if its root is no repo.
    if (!into) {
      const reg = await registerProject(target);
      if (reg) steps.push(reg);
      await addSlots(steps, path);
    }

    // The project is what the client opens, so when the clone went *into* one, the
    // answer is that project and not the directory just created inside it.
    if (into) {
      return { name: into, path: parent, repo: target, sessions: await this.listSessions(parent), steps };
    }
    return { name: target, path, sessions: [], steps };
  }

  /**
   * A workspace: another full clone of a project, with its own main checkout and its
   * own slots, for one orchestrated task — `app` on main, `app · Feature A` on
   * feat/a, each with ten agents of its own. Up to MAX_WORKSPACES per repository,
   * the original included.
   *
   * It is an ordinary project as far as everything else knows (a directory under the
   * projects root, `<project>--<slug>`), so terminals, slots, notifications and the
   * auth checks treat it exactly as they treat any project. What makes it a
   * workspace is a note in its `.git` naming the project it belongs to, read by
   * listProjects so the mux can nest it.
   *
   * Cloned from the project's own checkout, which is quick and needs no network for
   * the objects, then pointed at the project's real remote and fetched from there.
   */
  async createWorkspace({ project, name, branch } = {}) {
    const parentPath = projectPathFor(project);
    if (!(await stat(parentPath).catch(() => null))?.isDirectory()) throw new Error(`no project named "${project}"`);
    if (await readWorkspace(parentPath)) throw new Error(`"${project}" is ${workspaceWords().an} itself; add one to the project it belongs to`);
    if (!(await stat(join(parentPath, '.git')).catch(() => null))?.isDirectory()) {
      throw new Error(`"${project}" is not a git repository at its root, so it cannot be cloned into ${workspaceWords().an}`);
    }
    const label = String(name || '').trim().replace(/\s+/g, ' ');
    if (!label || label.length > 40) throw new Error(`${workspaceWords().an} needs a name of 1 to 40 characters`);
    const slug = workspaceSlug(label);
    if (!slug) throw new Error(`${workspaceWords().an} name needs a letter or a digit in it`);
    const wanted = String(branch || '').trim();
    if (wanted) {
      const ok = await git(parentPath, ['check-ref-format', '--branch', wanted]);
      if (!ok.ok || wanted.startsWith('-')) throw new Error(`"${wanted}" is not a branch name git accepts`);
    }

    const siblings = [];
    for (const entry of await listProjectDirs()) {
      const ws = await readWorkspace(entry.path);
      if (ws?.parent === project) siblings.push(ws);
    }
    if (siblings.length + 1 >= MAX_WORKSPACES) {
      const n = siblings.length;
      throw new Error(`"${project}" already has ${n} feature${n === 1 ? '' : 's'}. With the project itself that is ${
        siblings.length + 1} clones, and the limit here is ${MAX_WORKSPACES} — remove ${workspaceWords().an}, or raise mux.workspaces on the box page`);
    }
    const target = assertSafeName(workspaceDirName(project, slug));
    const path = hasRegistry() ? newProjectPathFor(target) : join(PROJECTS_ROOT, target);
    if (await stat(path).catch(() => null)) throw new Error(`"${project}" already has ${workspaceWords().an} called ${label}`);
    await mkdir(dirname(path), { recursive: true });

    const steps = [];
    const timeout = 900_000;
    const clone = await git(dirname(path), ['clone', '--no-checkout', parentPath, basename(path)], { timeout });
    if (!clone.ok) {
      await rm(path, { recursive: true, force: true }).catch(() => {});
      throw new Error(`clone failed: ${clone.err.slice(0, 400)}`);
    }
    steps.push({ step: 'clone', ok: true, from: project });

    // The project's real remote, so the workspace pushes where the project does
    // and is not a clone of a folder on this machine.
    const remote = await git(parentPath, ['remote', 'get-url', 'origin']);
    if (remote.ok && remote.out) {
      await git(path, ['remote', 'set-url', 'origin', remote.out]);
      const token = await getGithubToken();
      const fetched = await git(path, ['fetch', '--prune', 'origin'], {
        timeout, env: token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {},
      });
      steps.push(fetched.ok ? { step: 'fetch', ok: true } : { step: 'fetch', ok: false, error: fetched.err.slice(0, 300) });
      await git(path, ['remote', 'set-head', 'origin', '--auto']);
    }

    // On the branch asked for: the remote's when there is one, else a new one from
    // the default branch. With none asked for, the default branch.
    const head = await git(path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const base = head.ok && head.out ? head.out : 'HEAD';
    let checkout;
    if (!wanted) checkout = await git(path, ['checkout', '-q', ...(base === 'HEAD' ? [] : ['-B', base.replace(/^origin\//, ''), base])]);
    else if ((await git(path, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${wanted}`])).ok) {
      checkout = await git(path, ['checkout', '-q', '-B', wanted, '--track', `origin/${wanted}`]);
    } else {
      checkout = await git(path, ['checkout', '-q', '-b', wanted, base]);
    }
    if (!checkout.ok) {
      await rm(path, { recursive: true, force: true }).catch(() => {});
      throw new Error(`checkout failed: ${checkout.err.slice(0, 400)}`);
    }
    const on = await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']);
    steps.push({ step: 'checkout', ok: true, branch: on.out });
    if ((await stat(join(path, '.gitmodules')).catch(() => null))) {
      const subs = await git(path, ['submodule', 'update', '--init', '--recursive'], { timeout });
      steps.push(subs.ok ? { step: 'submodules', ok: true } : { step: 'submodules', ok: false, error: subs.err.slice(0, 300) });
    }

    const workspace = { parent: project, name: label, branch: wanted || null };
    await writeWorkspace(path, workspace);
    const reg = await registerProject(target);
    if (reg) steps.push(reg);
    await addSlots(steps, path);
    audit('workspace', { project, workspace: target, branch: on.out });
    return { name: target, path, sessions: [], workspace, steps };
  }

  /**
   * The repositories this workspace's token can see, so cloning is a tap rather
   * than typing `owner/repo` on a phone keyboard.
   */
  async listGithubRepos({ limit = 60 } = {}) {
    // As in createProject: with no workspace token, gh's own login.
    const token = await getGithubToken();

    const { stdout } = await execFileAsync(
      'gh',
      [
        'repo', 'list',
        '--limit', String(Math.min(Math.max(Number(limit) || 60, 1), 200)),
        '--json', 'nameWithOwner,description,isPrivate,updatedAt',
      ],
      {
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, ...(token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {}) },
      },
    );

    const present = new Set((await listProjectDirs()).map((p) => p.name));

    return JSON.parse(stdout || '[]').map((r) => ({
      slug: r.nameWithOwner,
      name: r.nameWithOwner.split('/')[1],
      description: r.description || '',
      private: Boolean(r.isPrivate),
      updatedAt: r.updatedAt,
      // Already here: the UI labels these instead of offering a clone that would
      // fail on the "already exists" check.
      present: present.has(r.nameWithOwner.split('/')[1]),
    }));
  }
}

// mangleCwd and CLAUDE_HOME are exported for claude-status.js, which reads the
// same transcripts from the other end. Shared rather than copied: the symlink
// resolution above is the kind of detail that silently stops finding anything
// when two copies drift. projectPlaces is there for the same reason and more so —
// "which directories hold this project's conversations" is answered by three files
// now, and a reader that misses a worktree loses a live conversation silently.
export {
  PROJECTS_ROOT,
  CLAUDE_HOME,
  mangleCwd,
  transcriptDir,
  projectPlaces,
  parseGithubRepo,
  projectPathFor,
};
