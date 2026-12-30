/**
 * Terminals for the mux: the real Claude Code CLI, in a browser pane.
 *
 * A terminal pane is the `cc` surface, not a new one. The relay runs `cc` itself —
 * `cc demo` for a project's own checkout, `cc demo/slot-3` for a slot — on a
 * pseudo-terminal, and `cc` does what it always does: start the tmux session if it
 * is missing, then attach. So the session belongs to claude-tmux.service, not to
 * this process and not to the browser. Close the laptop and the Claude in it keeps
 * going; attach from a phone, from the editor's terminal or from another pane and
 * it is the same session, the same screen, the same process.
 *
 * What this module owns is the part between: which session a pane may ask for, the
 * relay (term-relay.py, because Node has no pty without a native module), and the
 * socket. It never builds a shell command — the project name is validated by
 * `projectPathFor` and the slot is a number, and both reach `cc` as argv.
 *
 * A pane can also be a bare shell (`kind=shell`): `bash -l` in the same directory, in
 * a tmux session of its own, `shell-<project>[/slot-N]`, beside Claude's rather than
 * in it. It is started here rather than by `cc` — `cc` only ever starts Claude — but
 * in the same tmux server, so it is claude-tmux.service's too and outlives a deploy.
 * Exiting it ends only it: a slot is reset when its Claude exits, never its shell.
 *
 * And a pane can be any session already on the tmux server, by name (`session=`): one
 * somebody made by hand, or that tasks.js started. Joined only, never started.
 *
 * Socket protocol, at /ws/term?project=<name>&slot=<0-10>&kind=<claude|shell>&cols=&rows=
 * (and `join=1` to be shown a session only if it is running: {type:'exit', absent:true}
 * when it is not):
 *   browser → here: JSON text — {type:'input', data}, {type:'resize', cols, rows},
 *                   {type:'scroll', lines} (negative is up), {type:'ping'}
 *   here → browser: binary frames, the terminal's bytes; JSON text for state —
 *                   {type:'attached', session, existed}, {type:'exit', code},
 *                   {type:'error', message}, {type:'pong'}
 *
 * And POST /api/term/paste?project=&slot=[&name=], a file as the body: see savePaste.
 */
import { spawn, execFile } from 'child_process';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'fs/promises';
import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { getGithubToken, projectPathFor } from './session-manager.js';
import { LIMITS, workspaceWords } from './limits.js';
import { canHaveSlots, ensureSlot, parseSlot, resetSlot, slotPath } from './slots.js';
import { HOST_MODE, USER_HOME } from './host.js';
import { hasRegistry, slotConfigFor } from './projects.js';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

// Overridable for term-test.js, which has no tmux and no `cc` on the deploy box.
const RELAY = process.env.TERM_RELAY || join(here, 'term-relay.py');
const PYTHON = process.env.TERM_PYTHON || 'python3';
// Where the installer put `cc`: /usr/local/bin on the workspace box, ~/.local/bin on
// a host install, which says so in CC_SCRIPT.
const CC = process.env.CC_SCRIPT || (HOST_MODE ? join(process.env.HOME || '', '.local', 'bin', 'cc') : '/usr/local/bin/cc');
const TMUX = process.env.TMUX_BIN || 'tmux';

/**
 * The session a pane asks for: a project, and a slot in it or 0 for its own checkout.
 *
 * The names are `cc`'s, and have to stay so: `claude-<project>` for the checkout is
 * the session the editor's Claude button opens, and `claude-<project>/slot-N` is
 * what `cc <project>/slot-N` opens from any other terminal.
 */
export const TERMINAL_KINDS = ['claude', 'shell'];

/**
 * What a `claude` kind of pane runs: Claude Code, or OpenAI's Codex CLI. Both are
 * the slot's agent session, `claude-<name>`, started by `cc` (CC_AGENT); the name is
 * kept so that every check of whether a slot is in use, and the reset when its
 * agent exits, holds for either. Only a session being *started* is asked: one
 * already running is rejoined as whatever it is.
 */
export const AGENTS = ['claude', 'codex'];

export function agentFor(value) {
  const agent = value == null || value === '' ? 'claude' : value;
  if (!AGENTS.includes(agent)) throw new Error(`agent must be ${AGENTS.join(' or ')}`);
  return agent;
}

/** Which agent a running session holds, from the command tmux started it with. */
export function agentOfCommand(command) {
  return /\bcodex\b/.test(String(command || '')) ? 'codex' : 'claude';
}

/** Why a slot is not opened, with `mux.slotTerminals` off. */
export const SLOTS_CLOSED = 'slots are for Claude\'s own worktrees here, not for opening a terminal in. '
  + `Make ${workspaceWords().an} for a second conversation, or turn on mux.slotTerminals on the box page`;

/** A running session by its own name, for one that is no project's. Never starts it. */
async function sessionTarget(name) {
  // Listed, so it is a session and not tmux target syntax; and always used as `=name`.
  if (!(await tmuxSessions()).has(name)) throw Object.assign(new Error('that session has ended'), { status: 404 });
  const at = await tmux(['display-message', '-p', '-t', `=${name}:`, '#{pane_current_path}']);
  const dir = at.ok && (await stat(at.out).catch(() => null))?.isDirectory() ? at.out : '/';
  return { project: null, slot: 0, kind: name.startsWith('shell-') ? 'shell' : 'claude', projectPath: dir, dir, name, session: name, joinOnly: true };
}

/**
 * Whether a target is a slot nobody may start something in. One that is already
 * running, from before the setting changed or from `cc` by hand, can still be joined.
 */
async function slotClosed(target) {
  return Boolean(target.slot) && !LIMITS.slotTerminals && !(await tmuxSessions()).has(target.session);
}

export function terminalTarget(project, slotValue, kindValue = 'claude') {
  const kind = kindValue == null || kindValue === '' ? 'claude' : kindValue;
  if (!TERMINAL_KINDS.includes(kind)) throw new Error('kind must be claude or shell');
  const path = projectPathFor(project);
  const { count } = slotConfigFor(path);
  const slot = Number(slotValue) === 0 || slotValue === '0' ? 0 : parseSlot(slotValue, count);
  if (slot === null) throw new Error(`slot must be 0, for the project itself, or 1 to ${count}`);
  const name = slot ? `${project}/slot-${slot}` : project;
  return {
    project, slot, kind, projectPath: path, dir: slot ? slotPath(path, slot) : path, name,
    session: `${kind === 'shell' ? 'shell' : 'claude'}-${name}`,
  };
}

export async function tmux(args) {
  try {
    const { stdout } = await execFileAsync(TMUX, args, { timeout: 5000 });
    return { ok: true, out: (stdout || '').trim() };
  } catch (err) {
    return { ok: false, out: '', err: (err.stderr || err.message || '').toString().trim() };
  }
}

/**
 * Which kind of account Claude Code's saved login is, on a box that manages two; null
 * on any other, where there is nothing to tell apart. The CLI's own file is a few
 * hundred kilobytes and this is polled, so it is read again only when it changes.
 */
let savedLogin = { mtimeMs: null, account: null };
async function savedAccount() {
  const token = process.env.TRIPLEC_PERSONAL_TOKEN_FILE || join(USER_HOME, '.config', 'triplec', 'claude-personal-token');
  if (!(await stat(token).catch(() => null))?.size) return null;
  const file = join(process.env.CLAUDE_CONFIG_DIR || USER_HOME, '.claude.json');
  try {
    const { mtimeMs } = await stat(file);
    if (mtimeMs !== savedLogin.mtimeMs) {
      const type = JSON.parse(await readFile(file, 'utf8')).oauthAccount?.organizationType;
      savedLogin = { mtimeMs, account: !type ? null : /team|enterprise/.test(type) ? 'organization' : 'personal' };
    }
  } catch {
    /* being rewritten: the last answer stands */
  }
  return savedLogin.account;
}

/**
 * Mark which of a project's places — its own checkout and each slot — has a terminal
 * session alive, on an answer from `manager.slots`. A live session is a terminal
 * pane's to rejoin, and the reason a slot reads as taken.
 */
export async function withTerminals(answer) {
  const accounts = new Map();
  const agents = await tmuxAgents(accounts);
  // One started without claude-accounts.py — before it was set up, or by a command
  // line of your own — is on the saved login.
  const saved = await savedAccount();
  for (const [session, agent] of agents) {
    if (saved && agent === 'claude' && session.startsWith('claude-') && !accounts.has(session)) accounts.set(session, saved);
  }
  const sessions = new Set(agents.keys());
  const agentIn = (session) => ({
    ...(agents.has(session) ? { agent: agents.get(session) } : {}),
    ...(accounts.has(session) ? { account: accounts.get(session) } : {}),
  });
  return {
    ...answer,
    rootTerminal: sessions.has(`claude-${answer.name}`),
    ...(agents.has(`claude-${answer.name}`) ? { rootAgent: agents.get(`claude-${answer.name}`) } : {}),
    ...(accounts.has(`claude-${answer.name}`) ? { rootAccount: accounts.get(`claude-${answer.name}`) } : {}),
    rootShell: sessions.has(`shell-${answer.name}`),
    slots: (answer.slots || []).map((s) => ({
      ...s,
      terminal: sessions.has(`claude-${answer.name}/slot-${s.n}`),
      ...agentIn(`claude-${answer.name}/slot-${s.n}`),
      shell: sessions.has(`shell-${answer.name}/slot-${s.n}`),
    })),
  };
}

/**
 * Every tmux session on this box, by name, with the agent an agent session runs.
 * Read from the command tmux started its pane with, which is `cc`'s: see AGENTS.
 *
 * `accounts`, a Map, is filled with the Claude account of each session that has one:
 * scripts/claude-accounts.py puts it on the session, and changes it when it moves.
 */
export async function tmuxAgents(accounts = null) {
  const res = await tmux(['list-sessions', '-F', '#{session_name}\t#{pane_start_command}\t#{@claude_account}']);
  const out = new Map();
  for (const line of res.ok && res.out ? res.out.split('\n') : []) {
    const [name, command = '', account = ''] = line.split('\t');
    if (name) out.set(name, agentOfCommand(command));
    if (name && accounts && ['personal', 'organization'].includes(account)) accounts.set(name, account);
  }
  return out;
}

/** Every tmux session on this box, by name. Empty when there is no server. */
export async function tmuxSessions() {
  const res = await tmux(['list-sessions', '-F', '#{session_name}']);
  return new Set(res.ok && res.out ? res.out.split('\n') : []);
}

/*
 * What every session's screen shows, for a pane to draw while it connects.
 *
 * Read when a page asks, never on a timer of its own, in one tmux call for all of
 * them. Each screen carries the number of the read it last changed in, so a page that
 * sends back the `next` it was given gets only the screens that changed since. Kept in
 * memory only, here and in the page: a screen can have anything on it.
 */
const SCREENS_FRESH_MS = 2000;
const screens = new Map(); // session -> { text, seq }
const screensBoot = randomBytes(4).toString('hex'); // a restart counts from nothing again
let screensSeq = 0;
let screensAt = 0;
let screensReading = null;

async function readScreens() {
  const names = [...await tmuxSessions()];
  for (const name of screens.keys()) if (!names.includes(name)) screens.delete(name);
  screensAt = Date.now();
  if (!names.length) return;
  // Not guessable, so nothing printed on a screen can pass for the line between two.
  const mark = randomBytes(12).toString('hex');
  const args = names.flatMap((name, i) => [
    ...(i ? [';'] : []), 'display-message', '-p', `${mark} ${i}`, ';', 'capture-pane', '-p', '-e', '-t', `=${name}:`,
  ]);
  // A session that ends midway stops tmux there. What it had printed still counts,
  // and the rest keep the screen they had until the next read.
  const out = await execFileAsync(TMUX, args, { timeout: 5000, maxBuffer: 64 * 1024 * 1024 })
    .then((r) => r.stdout, (err) => String(err.stdout || ''));
  screensSeq += 1;
  for (const part of out.split(`${mark} `).slice(1)) {
    const eol = part.indexOf('\n');
    const name = names[Number(part.slice(0, eol))];
    const text = part.slice(eol + 1);
    if (name && text.trim() && screens.get(name)?.text !== text) screens.set(name, { text, seq: screensSeq });
  }
}

export async function terminalScreens(since = '') {
  if (Date.now() - screensAt > SCREENS_FRESH_MS) {
    screensReading ||= readScreens().finally(() => { screensReading = null; });
  }
  await screensReading;
  const [boot, seq] = String(since || '').split(':');
  const from = boot === screensBoot ? Number(seq) || 0 : 0;
  return {
    next: `${screensBoot}:${screensSeq}`,
    sessions: [...screens.keys()],
    changed: [...screens].filter(([, s]) => s.seq > from).map(([session, s]) => ({ session, text: s.text })),
  };
}

/**
 * The tmux server's pid, or null when there is none.
 *
 * Asked before every terminal, because the answer decides whether one may start. With
 * no server, `cc` would start one — and a server started from here is a child of
 * claude-chat.service, in its cgroup, so the next restart of this service (every
 * deploy) would end every session in it. That is the failure claude-tmux.service
 * exists to prevent; see AGENTS.md on the tmux cgroup.
 */
export async function tmuxServerPid() {
  const res = await tmux(['display-message', '-p', '#{pid}']);
  const pid = Number(res.out);
  return res.ok && Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Scroll a session: the program's own view, or tmux's history.
 *
 * The browser's terminal has no history of its own to scroll: tmux draws on the
 * alternate screen, so the scrollback lives in tmux. Doing this here rather than
 * turning on tmux's mouse mode leaves the session's options exactly as `cc` set
 * them, for every other terminal attached to it. `-e` leaves copy mode on its own
 * once scrolled back to the bottom.
 *
 * Except when the program in the pane asked for the mouse. Claude Code runs full
 * screen, on the pane's own alternate screen, so tmux keeps no history of it at
 * all (history_size 0) and copy mode scrolls through nothing. It does ask for
 * mouse reporting, to scroll its transcript itself on the wheel. So a pane that
 * asked is sent wheel events, in the encoding it asked for, and the copy-mode path
 * is left for programs that did not.
 */
const MAX_WHEEL_EVENTS = 50;
const REDRAW_MS = 40;
const WHEEL_MS = 7;
async function scroll(session, lines) {
  const n = Math.max(1, Math.min(Math.abs(Math.trunc(lines)) || 1, 200));
  const target = `=${session}:`;
  const flags = await tmux(['display-message', '-p', '-t', target, '#{mouse_any_flag} #{mouse_sgr_flag}']);
  const [wantsMouse, sgr] = flags.ok ? flags.out.split(' ') : [];
  if (wantsMouse === '1') {
    const button = lines < 0 ? 64 : 65; // wheel up, wheel down
    const event = sgr === '1'
      ? `\x1b[<${button};1;1M`
      : `\x1b[M${String.fromCharCode(32 + button, 33, 33)}`;
    await tmux(['send-keys', '-t', target, '-l', event.repeat(Math.min(n, MAX_WHEEL_EVENTS))]);
    return;
  }
  if (lines < 0) await tmux(['copy-mode', '-e', '-t', target]);
  await tmux(['send-keys', '-t', target, '-X', '-N', String(n), lines < 0 ? 'scroll-up' : 'scroll-down']);
}

function frame(kind, payload) {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

const clampSize = (value, fallback) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 2 && n <= 1000 ? n : fallback;
};

/*
 * The sessions a socket here is starting or showing, by name and how many. Between a
 * socket asking for a session and tmux having it there is a slot to make and `cc` to
 * run, and a `join=1` that looked only at tmux in that time would call it gone.
 */
const starting = new Map();
function holdStarting(session) {
  starting.set(session, (starting.get(session) || 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = starting.get(session) - 1;
    if (left > 0) starting.set(session, left);
    else starting.delete(session);
  };
}

/**
 * Serve one terminal socket. `query` is the upgrade request's URLSearchParams.
 */
export async function serveTerminal(ws, query) {
  const sendJson = (msg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const fail = (message) => {
    sendJson({ type: 'error', message });
    ws.close();
  };

  let target;
  try {
    target = query.get('session') ? await sessionTarget(query.get('session'))
      : terminalTarget(query.get('project'), query.get('slot'), query.get('kind'));
    target.agent = agentFor(query.get('agent'));
  } catch (err) {
    fail(err.message);
    return;
  }

  if (!(await stat(target.projectPath).catch(() => null))?.isDirectory()) {
    fail(`no project named "${target.project}"`);
    return;
  }
  // A pane that was not just opened by somebody: one a reload, a larger layout or
  // another page of panes put back on screen. It is there to show what is running,
  // so with nothing running it is told so and starts nothing — no session, no slot.
  // One being started for another socket this moment counts as running.
  if (query.get('join') === '1' && !target.joinOnly
    && !starting.has(target.session) && !(await tmuxSessions()).has(target.session)) {
    sendJson({ type: 'exit', absent: true });
    ws.close();
    return;
  }
  const release = holdStarting(target.session);
  ws.once('close', release);
  if (await slotClosed(target)) {
    fail(SLOTS_CLOSED);
    return;
  }
  if (target.slot && !(await stat(join(target.dir, '.git')).catch(() => null))) {
    // A slot nobody has used yet. Made here rather than refused, because the pane
    // asking is the first use; refreshing it is the mux's job, before it asks.
    if (!(await canHaveSlots(target.projectPath))) {
      fail('this project has no git repository at its root, so it has no slots');
      return;
    }
    const made = await ensureSlot(target.projectPath, target.slot);
    if (!made.ok) {
      fail(made.error);
      return;
    }
  }

  if (!(await tmuxServerPid())) {
    fail('no tmux server is running, so a terminal started now would end at the next deploy — '
      + 'check `systemctl status claude-tmux`');
    return;
  }

  const existed = (await tmuxSessions()).has(target.session);
  if (existed && target.kind === 'claude') {
    const started = await tmux(['display-message', '-p', '-t', `=${target.session}:`, '#{pane_start_command}']);
    if (started.ok) target.agent = agentOfCommand(started.out);
  }
  // Claude Code writes links as OSC 8 — a word on screen with the URL out of sight —
  // and tmux drops the URL for any outer terminal it is not told can take one, which
  // left a link with nothing behind it. The page's xterm.js takes them. A fixed index
  // in the array, so setting it at every attach replaces it rather than piling up.
  await tmux(['set-option', '-s', 'terminal-features[90]', 'xterm-256color:hyperlinks']);
  const cols = clampSize(query.get('cols'), 100);
  const rows = clampSize(query.get('rows'), 30);
  // `-I`: the relay is ours, and nothing in the environment or the working directory
  // gets to change which Python modules it loads.
  // With a registry a project's directory is not `$PROJECTS_ROOT/<name>`, so `cc` is
  // handed the directory itself and told the name to give the session — the same
  // `claude-<name>` this side looks for, rather than one built from the path.
  let command;
  if (target.joinOnly) {
    command = [TMUX, 'attach-session', '-t', `=${target.session}`];
  } else if (target.kind === 'shell') {
    // A shell is started here, as `cc` starts Claude: detached first, with `cc`'s
    // options, then attached by its exact name — never a prefix match onto another.
    if (!existed) {
      const made = await tmux(['new-session', '-d', '-s', target.session, '-c', target.dir, 'bash', '-l']);
      if (!made.ok) {
        fail(`tmux refused: ${made.err || 'no reason given'}`);
        return;
      }
      await tmux(['set-option', '-t', `=${target.session}:`, 'remain-on-exit', 'off']);
      await tmux(['set-option', '-t', `=${target.session}:`, 'window-size', 'latest']);
    }
    command = [TMUX, 'attach-session', '-t', `=${target.session}`];
  } else {
    command = [CC, hasRegistry() ? target.dir : target.name];
  }
  const relay = spawn(PYTHON, ['-I', RELAY, String(cols), String(rows), ...command], {
    cwd: target.dir,
    env: {
      ...process.env,
      ...(target.kind === 'claude' ? { CC_SESSION_NAME: target.name, CC_AGENT: target.agent } : {}),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: process.env.LANG || 'C.UTF-8',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  sendJson({
    type: 'attached', session: target.session, kind: target.kind, existed, dir: target.dir,
    ...(target.kind === 'claude' ? { agent: target.agent } : {}),
  });

  relay.stdout.on('data', (chunk) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(chunk, { binary: true });
    // A page that cannot keep up — a phone on a bad network, a tab in the
    // background — is let to fall behind by a few megabytes, not without limit.
    if (ws.bufferedAmount > 8 * 1024 * 1024 && !relay.stdout.isPaused()) {
      relay.stdout.pause();
      const resume = setInterval(() => {
        if (ws.readyState !== ws.OPEN || ws.bufferedAmount < 1024 * 1024) {
          clearInterval(resume);
          relay.stdout.resume();
        }
      }, 100);
    }
  });
  let stderr = '';
  relay.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
  relay.stdin.on('error', () => { /* the relay is gone; its exit says why */ });

  relay.on('exit', async (code) => {
    if (code && stderr.trim()) console.error(`terminal ${target.session}: relay exited ${code}: ${stderr.trim()}`);
    // The relay also exits when the page detaches, and then the session is still
    // there. Gone means Claude exited — `/exit` — which in a slot is a reset: see
    // resetSlot. Done before saying so, so the page's next look at the slot sees it.
    // A shell's exit is only its own; the slot is Claude's to reset.
    if (target.kind === 'claude' && target.slot && !(await tmuxSessions()).has(target.session)) {
      try {
        const token = await getGithubToken();
        const result = await resetSlot(target.projectPath, target.slot, {
          env: token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {},
        });
        if (!result.ok) console.error(`terminal ${target.session}: reset failed: ${result.error}`);
      } catch (err) {
        console.error(`terminal ${target.session}: reset failed: ${err.message}`);
      }
    }
    sendJson({ type: 'exit', code });
    ws.close();
  });
  relay.on('error', (err) => fail(`could not start the terminal: ${err.message}`));

  let size = [cols, rows];
  let scrolls = Promise.resolve(); // one at a time, so they arrive in order
  const resize = (c, r) => {
    const payload = Buffer.alloc(4);
    payload.writeUInt16BE(c, 0);
    payload.writeUInt16BE(r, 2);
    if (!relay.stdin.destroyed) relay.stdin.write(frame('r', payload));
  };
  /*
   * A page kept connected in the background is on screen again. If another client has
   * sized the session since, take it back: tmux follows the client that changed last, and
   * a size sent again unchanged is no change, so it goes by way of one row less.
   */
  const shown = async () => {
    const out = await tmux(['display-message', '-p', '-t', `=${target.session}:`, '#{window_width} #{window_height}']);
    const [w, h] = out.out.split(' ').map(Number);
    // The status line is up to five rows of the client's that the window has not got.
    if (!w || !h || (w === size[0] && h <= size[1] && h >= size[1] - 5)) return;
    resize(size[0], size[1] - 1);
    setTimeout(() => resize(...size), 60);
  };

  ws.on('message', (raw, isBinary) => {
    if (relay.exitCode !== null || relay.stdin.destroyed) return;
    if (isBinary) {
      relay.stdin.write(frame('d', Buffer.from(raw)));
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === 'input' && typeof msg.data === 'string') {
      relay.stdin.write(frame('d', Buffer.from(msg.data, 'utf8')));
    } else if (msg.type === 'ping') {
      sendJson({ type: 'pong' }); // for a page to know the network is still there
    } else if (msg.type === 'resize') {
      size = [clampSize(msg.cols, cols), clampSize(msg.rows, rows)];
      resize(...size);
    } else if (msg.type === 'shown') {
      size = [clampSize(msg.cols, cols), clampSize(msg.rows, rows)];
      shown().catch(() => {});
    } else if (msg.type === 'scroll' && Number.isFinite(msg.lines) && msg.lines !== 0) {
      const { id, lines } = msg;
      scrolls = scrolls.then(async () => {
        await scroll(target.session, lines);
        if (!Number.isInteger(id)) return;
        // Said once the program has had time to redraw, so the page knows that what it has
        // seen by now is all that came of this one: see glide.js. The next waits its turn,
        // because Claude goes further the faster wheel events come, and the network
        // delivers them in bunches.
        setTimeout(() => sendJson({ type: 'scrolled', id }), REDRAW_MS);
        await new Promise((next) => { setTimeout(next, Math.min(Math.abs(lines), 10) * WHEEL_MS); });
      }).catch(() => {});
    }
  });

  // The page went away: close the relay's stdin, which hangs up `tmux attach`. That is
  // a detach — the session and the Claude in it carry on.
  ws.on('close', () => {
    if (!relay.stdin.destroyed) relay.stdin.end();
  });
}

/** Read a file of the vendored terminal emulator, for the static routes. */
export async function vendorFile(name) {
  const files = {
    'xterm.js': ['@xterm/xterm/lib/xterm.js', 'text/javascript; charset=utf-8'],
    'xterm.css': ['@xterm/xterm/css/xterm.css', 'text/css; charset=utf-8'],
    'addon-fit.js': ['@xterm/addon-fit/lib/addon-fit.js', 'text/javascript; charset=utf-8'],
  };
  const entry = files[name];
  if (!entry) return null;
  const path = join(here, 'node_modules', entry[0]);
  const info = await stat(path);
  return { body: await readFile(path), type: entry[1], etag: `"${info.size}-${Math.floor(info.mtimeMs)}"` };
}

/*
 * A file pasted, dropped or attached into a terminal pane — an image, a PDF, anything.
 *
 * Claude Code's own image paste reads the clipboard of the machine it runs on, which
 * is this box, not the browser — so in a pane it finds nothing. What the CLI does take
 * is a path, the way a terminal hands it a dropped file: an image's path it attaches
 * as an image, and any other path Claude reads with its tools. So the page uploads the
 * file here, and pastes the path it gets back.
 *
 * An image is named by its type. Anything else keeps its own name, cut down to
 * characters a shell and Claude Code's path detection take without quoting, so a PDF
 * still reads as `report.pdf` in the prompt.
 *
 * Kept under the temp directory, apart per session, and only for a day: the path is
 * read when the message is sent, and nothing needs it after.
 */
const PASTE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const PASTE_LIMIT = 20 * 1024 * 1024;
const PASTE_ROOT = process.env.TERM_PASTE_DIR || join(tmpdir(), 'triplec-term-paste');
const PASTE_KEEP_MS = 24 * 60 * 60 * 1000;

/** A file's own name, safe to paste bare into a prompt: `My Report (v2).pdf` → `My_Report_v2_.pdf`. */
export function pasteName(name) {
  const base = String(name || '').split(/[\\/]/).pop();
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(-100);
  return clean || 'file';
}

export async function savePaste(project, slotValue, type, body, name, session = null) {
  const target = session ? await sessionTarget(session) : terminalTarget(project, slotValue);
  const ext = PASTE_TYPES[String(type || '').split(';')[0].trim().toLowerCase()];
  if (!ext && !name) throw Object.assign(new Error('a file other than an image needs its name'), { status: 415 });
  if (!body?.length) throw Object.assign(new Error('the file is empty'), { status: 400 });
  // The session name has a slash in it for a slot; the directory does not.
  const dir = join(PASTE_ROOT, target.name.replace(/[^A-Za-z0-9._-]/g, '_'));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await prunePastes(dir);
  const stamp = `paste-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const path = join(dir, ext ? `${stamp}.${ext}` : `${stamp}-${pasteName(name)}`);
  await writeFile(path, body, { mode: 0o600 });
  return path;
}

async function prunePastes(dir) {
  const now = Date.now();
  for (const name of await readdir(dir).catch(() => [])) {
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (info?.isFile() && now - info.mtimeMs > PASTE_KEEP_MS) await unlink(path).catch(() => {});
  }
}

/*
 * Run a command line of your own in a pane's session, in place of `claude`.
 *
 * A pane always starts `bash -lc claude`, so there is nowhere in it to put an
 * environment variable or a flag — `CLAUDE_X=off claude --resume <id>` — and
 * `/exit`, the way out to a shell anywhere else, resets a slot. So this restarts
 * the program in the session's pane with tmux's respawn-pane, which keeps the
 * session itself: every attached pane, the phone's included, just sees the new
 * program, and nothing is reset. With no session yet it is started, the way `cc`
 * starts one.
 *
 * Still never a shell command. The line is split into words here, quotes honoured
 * and nothing else interpreted — no pipes, no `$`, no globs — and reaches tmux as
 * argv, run as `bash -lc 'exec "$@"'` so the login profile (Bedrock, the GitHub
 * token resolver) is read first, as for `claude` itself. Leading NAME=value words
 * are its environment.
 */
export const RUN_LIMIT = 4096;

/** Split a command line into words, shell-style but with nothing expanded. */
export function splitCommandLine(line) {
  const text = String(line ?? '');
  if (text.length > RUN_LIMIT) throw new Error(`the command line is longer than ${RUN_LIMIT} characters`);
  const words = [];
  let word = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) throw new Error('a quote is not closed');
      word = (word ?? '') + text.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word = word ?? '';
      for (i++; ; i++) {
        if (i >= text.length) throw new Error('a quote is not closed');
        if (text[i] === '"') break;
        if (text[i] === '\\' && '"\\$`'.includes(text[i + 1] ?? '')) i++;
        else if (text[i] === '$' || text[i] === '`') throw new Error('`$` and backticks are not expanded here — write the value itself');
        word += text[i];
      }
    } else if (c === '\\') {
      if (i + 1 >= text.length) throw new Error('the line ends in a backslash');
      word = (word ?? '') + text[++i];
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else if ('|&;<>()$`*?[]{}~#'.includes(c)) {
      throw new Error(`\`${c}\` is not interpreted here: this runs one program, not a shell line — quote it if it is part of an argument`);
    } else {
      word = (word ?? '') + c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** The argv to hand tmux for a command line: its environment, then its program. */
export function runArgv(line) {
  const words = splitCommandLine(line);
  const env = [];
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) env.push(words.shift());
  if (!words.length) throw new Error('say what to run — `claude`, with whatever flags, for instance');
  if (words.some((w) => w.includes('\0'))) throw new Error('a word has a NUL in it');
  return ['bash', '-lc', 'exec "$@"', 'bash', 'env', ...env, ...words];
}

export async function runInTerminal(project, slotValue, line) {
  const target = terminalTarget(project, slotValue);
  const argv = runArgv(line);
  if (!(await stat(target.projectPath).catch(() => null))?.isDirectory()) {
    throw Object.assign(new Error(`no project named "${target.project}"`), { status: 404 });
  }
  if (await slotClosed(target)) throw Object.assign(new Error(SLOTS_CLOSED), { status: 409 });
  if (target.slot && !(await stat(join(target.dir, '.git')).catch(() => null))) {
    if (!(await canHaveSlots(target.projectPath))) throw new Error('this project has no git repository at its root, so it has no slots');
    const made = await ensureSlot(target.projectPath, target.slot);
    if (!made.ok) throw new Error(made.error);
  }
  // As for a pane: a session started with no server would belong to this service.
  if (!(await tmuxServerPid())) {
    throw Object.assign(new Error('no tmux server is running — check `systemctl status claude-tmux`'), { status: 503 });
  }
  const existed = (await tmuxSessions()).has(target.session);
  const res = existed
    ? await tmux(['respawn-pane', '-k', '-t', `=${target.session}:`, '-c', target.dir, ...argv])
    : await tmux(['new-session', '-d', '-s', target.session, '-c', target.dir, ...argv]);
  if (!res.ok) throw new Error(`tmux refused: ${res.err || 'no reason given'}`);
  // What claude-accounts.py said of the program this replaced.
  if (existed) await tmux(['set-option', '-u', '-t', `=${target.session}:`, '@claude_account']);
  if (!existed) {
    // `cc`'s options, so it reads the same as a session `cc` started.
    await tmux(['set-option', '-t', `=${target.session}:`, 'remain-on-exit', 'off']);
    await tmux(['set-option', '-t', `=${target.session}:`, 'window-size', 'latest']);
  }
  return { session: target.session, existed, dir: target.dir };
}
