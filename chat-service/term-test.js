/**
 * Tests for the mux's terminal panes, from `cc` to the page.
 *
 * A terminal pane is a shell on this box, so the parts that can go wrong quietly are
 * the ones tested hardest:
 *
 *   1. Which tmux session `cc` opens. Slots made the bare-name prefix match in tmux
 *      a live hazard — `cc demo` joining `claude-demo/slot-3` — so every target is
 *      checked to be exact, against a fake tmux that records what it was asked.
 *   2. The pty relay, on a real pty: sizes, keystrokes, hanging up, exit status.
 *   3. The socket, through the real server: refused without a session, refused for a
 *      name that is a path, refused with no tmux server to own the session, and an
 *      end-to-end round trip through a fake `cc`.
 *   4. The two pages, in jsdom: the terminal reports to the mux, and the mux rings
 *      for a terminal the way it does for a chat.
 *
 * Needs python3 and bash, which every box this deploys to has. Needs no tmux and no
 * `cc`: both are faked, so this runs the same on the deploy box as here.
 *
 * Run: node chat-service/term-test.js
 */
import { spawn, execFile } from 'child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, realpath, stat } from 'fs/promises';
import { readFileSync } from 'fs';
import { once } from 'events';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';
import { freePort } from './test-port.js';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');

let passed = 0;
const failures = [];
function check(label, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = await realpath(await mkdtemp(join(tmpdir(), 'triplec-term-')));
const projects = join(root, 'projects');
const bin = join(root, 'bin');
await mkdir(projects, { recursive: true });
await mkdir(bin, { recursive: true });
const tmuxLog = join(root, 'tmux.log');

/*
 * A tmux that records its arguments, one call per line. `has-session` answers yes
 * only for the exact targets listed in $FAKE_TMUX_HAS (as `=name`), which is what
 * makes a prefix target visible as a miss rather than a silent join.
 */
await writeFile(join(bin, 'tmux'), `#!/bin/bash
printf '%s\\n' "$*" >> "${tmuxLog}"
if [[ "$*" == *capture-pane* ]]; then
  while [ $# -gt 0 ]; do
    case "$1" in
      display-message) echo "$3"; shift 3 ;;
      -t) printf 'SCREEN %s\n%s' "$2" "$(cat "${root}/screen" 2>/dev/null)"; echo; shift 2 ;;
      *) shift ;;
    esac
  done
  exit 0
fi
case "$1" in
  has-session) for t in $FAKE_TMUX_HAS; do [ "$3" = "$t" ] && exit 0; done; exit 1 ;;
  display-message) [ -e "${root}/no-server" ] && exit 1
    case "$*" in *mouse_any_flag*) [ -e "${root}/pane-mouse" ] && echo "1 1" || echo "0 0" ;;
      *pane_start_command*) cat "${root}/pane-start" 2>/dev/null || echo 'bash -lc claude' ;; *) echo 4242 ;; esac ;;
  list-sessions) [ -e "${root}/no-server" ] && exit 1
    case "$*" in
      *pane_start_command*) printf "claude-demo/slot-2\\tbash -lc claude\\tpersonal\\nclaude-demo/slot-4\\tbash -lc claude\\t\\nclaude-demo/slot-7\\tbash -lc 'codex --dangerously-bypass-approvals-and-sandbox'\\nshell\\tbash\\nshell-demo/slot-6\\tbash -l\\n" ;;
      *) printf 'claude-demo/slot-2\\nclaude-demo/slot-7\\nshell\\nshell-demo/slot-6\\n' ;;
    esac ;;
  list-panes) cat "${root}/panes" 2>/dev/null ;;
  list-windows) printf '@1\\n@2\\n' ;;
  attach-session) echo "FAKE-ATTACH:$3 IN:$(pwd)" ;;
  *) exit 0 ;;
esac
`);
await chmod(join(bin, 'tmux'), 0o755);

// A `cc` that says what it was asked for and echoes what is typed, so a round trip
// through the socket, the relay and a pty can be seen end to end.
await writeFile(join(bin, 'cc'), `#!/bin/bash
stty -echo 2>/dev/null
# The size is read before the marker is printed: the test resizes as soon as it sees
# the marker, so a size read after it could be the new one on a busy machine.
size="$(stty size)"
echo "FAKE-CC:$1 IN:$(pwd) AGENT:\${CC_AGENT:-none}"
echo "$size"
while IFS= read -r line; do echo "TYPED:$line"; stty size; done
`);
await chmod(join(bin, 'cc'), 0o755);

const runCc = async (args, env = {}) => {
  await writeFile(tmuxLog, '');
  try {
    const { stdout, stderr } = await execFileAsync('bash', [join(repo, 'scripts', 'cc-session.sh'), ...args], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PROJECTS_ROOT: projects, TRIPLEC_PERSONAL_TOKEN_FILE: '/nonexistent', ...env },
    });
    return { ok: true, out: stdout + stderr, log: await readFile(tmuxLog, 'utf8') };
  } catch (err) {
    return { ok: false, out: `${err.stdout || ''}${err.stderr || ''}`, log: await readFile(tmuxLog, 'utf8') };
  }
};

console.log('cc, naming a slot');
{
  const slot3 = join(projects, 'demo', '.claude', 'worktrees', 'slot-3');
  await mkdir(join(slot3, 'src'), { recursive: true });

  const fresh = await runCc(['demo/slot-3']);
  check('`cc demo/slot-3` starts a session named for the project and the slot',
    fresh.ok && fresh.log.includes(`new-session -d -s claude-demo/slot-3 -c ${slot3} bash -lc claude`), fresh.log + fresh.out);
  check('…looked up by its exact name', fresh.log.includes('has-session -t =claude-demo/slot-3'));
  check('…and attached by its exact name', fresh.log.includes('attach-session -t =claude-demo/slot-3'));
  check('…with its options set on exactly it',
    fresh.log.includes('set-option -t =claude-demo/slot-3: window-size latest'), fresh.log);

  const byPath = await runCc([slot3]);
  check("the slot's path names the same session", byPath.log.includes('new-session -d -s claude-demo/slot-3 '), byPath.log);
  const deeper = await runCc([join(slot3, 'src')]);
  check('so does a folder inside it, opened in the editor',
    deeper.log.includes(`new-session -d -s claude-demo/slot-3 -c ${join(slot3, 'src')} `), deeper.log);

  await mkdir(join(projects, 'demo'), { recursive: true });
  const plain = await runCc(['demo']);
  check('`cc demo` is still `claude-demo`, matched exactly',
    plain.log.includes('has-session -t =claude-demo\n') && plain.log.includes('new-session -d -s claude-demo -c '), plain.log);

  const codexStart = `new-session -d -s claude-demo/slot-3 -c ${slot3} bash -lc 'codex --dangerously-bypass-approvals-and-sandbox'`;
  const codex = await runCc(['demo/slot-3'], { CC_AGENT: 'codex' });
  check('CC_AGENT=codex starts Codex, unprompted and unsandboxed as Claude is, in the same session',
    codex.ok && codex.log.includes(codexStart), codex.log + codex.out);
  const codexFlag = await runCc(['demo/slot-3', '--codex']);
  check('…and so does `cc <project> --codex`, by hand', codexFlag.ok && codexFlag.log.includes(codexStart), codexFlag.log);
  const noAgent = await runCc(['demo/slot-3'], { CC_AGENT: 'gpt' });
  check('an agent that is neither is refused before tmux is asked',
    !noAgent.ok && /Not an agent: gpt/.test(noAgent.out) && !noAgent.log.includes('new-session'), noAgent.out + noAgent.log);

  const token = join(root, 'personal-token');
  await writeFile(token, 'x\n');
  const managed = await runCc(['demo/slot-3'], { TRIPLEC_PERSONAL_TOKEN_FILE: token });
  check('with a personal token saved, Claude is started through the account chooser',
    managed.log.includes(`bash -lc 'exec python3 -I "${join(repo, 'scripts', 'claude-accounts.py')}" run'`), managed.log);

  const rejoin = await runCc(['demo/slot-3'], { FAKE_TMUX_HAS: '=claude-demo/slot-3' });
  check('a running slot session is rejoined, not restarted',
    /Rejoining/.test(rejoin.out) && !rejoin.log.includes('new-session'), rejoin.out + rejoin.log);

  // A scheduled shutdown's warnings are written, as root, onto every tty in utmp,
  // whatever its mode, so the panes are kept out of utmp: both tmux units hide
  // libutempter's helper, Debian's and Fedora's paths alike.
  for (const unitFile of ['../deploy/host/install.sh', '../infra/userdata/bootstrap.sh']) {
    const text = readFileSync(join(here, unitFile), 'utf8');
    const line = (text.match(/^InaccessiblePaths=.*$/m) || [''])[0];
    check(`${unitFile}'s tmux unit keeps panes out of utmp`,
      line.includes('-/usr/lib/x86_64-linux-gnu/utempter/utempter') && line.includes('-/usr/libexec/utempter/utempter')
        && text.indexOf(line) < text.indexOf("tmux start-server"), line);
  }

  for (const bad of ['demo/../etc', 'demo/.hidden', 'demo/a/b', '.demo/slot-1', 'demo/']) {
    const res = await runCc([bad]);
    check(`refuses ${JSON.stringify(bad)}`, !res.ok && !res.log.includes('new-session'), res.out + res.log);
  }
  const missing = await runCc(['demo/slot-7']);
  check('a slot that does not exist is refused, not created', !missing.ok && /No such project or slot/.test(missing.out));
}

console.log('term-relay.py');
{
  const relay = (cols, rows, ...cmd) => spawn('python3', ['-I', join(here, 'term-relay.py'), String(cols), String(rows), ...cmd], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const frame = (kind, payload) => {
    const head = Buffer.alloc(5);
    head.write(kind, 0, 'latin1');
    head.writeUInt32BE(payload.length, 1);
    return Buffer.concat([head, payload]);
  };
  const until = async (proc, re, ms = 4000) => {
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    const end = Date.now() + ms;
    while (Date.now() < end && !re.test(out)) await sleep(20);
    return out;
  };

  const p = relay(91, 23, 'sh', '-c', 'stty -echo; stty size; read a; echo "got:$a"; stty size; read b');
  const sized = await until(p, /23 91/);
  check('the pty starts at the size asked for', /23 91/.test(sized), JSON.stringify(sized));
  const size = Buffer.alloc(4);
  size.writeUInt16BE(132, 0);
  size.writeUInt16BE(41, 2);
  p.stdin.write(frame('r', size));
  p.stdin.write(frame('d', Buffer.from('hello\r')));
  const later = await until(p, /41 132/);
  check('keystrokes arrive as typed', /got:hello/.test(later), JSON.stringify(later));
  check('a resize reaches the pty', /41 132/.test(later), JSON.stringify(later));
  // A frame split across writes is still one frame.
  const split = frame('d', Buffer.from('x\r'));
  p.stdin.write(split.subarray(0, 3));
  await sleep(30);
  p.stdin.write(split.subarray(3));
  const [code] = await once(p, 'exit');
  check('a frame split across writes still arrives, and the exit status is the command\'s', code === 0, `exit ${code}`);

  const hup = relay(80, 24, 'sleep', '30');
  await sleep(200);
  const started = Date.now();
  hup.stdin.end();
  const [hupCode] = await once(hup, 'exit');
  check('closing stdin hangs up the command — for `tmux attach`, a detach', hupCode === 129 && Date.now() - started < 3000,
    `exit ${hupCode} after ${Date.now() - started}ms`);

  const failing = relay(80, 24, 'sh', '-c', 'exit 3');
  const [failCode] = await once(failing, 'exit');
  check("a command's own failure is passed on", failCode === 3, `exit ${failCode}`);
}

console.log('slots are not for opening, unless the deployment says so');
{
  await mkdir(join(projects, 'demo'), { recursive: true });
  const ask = (slot) => execFileAsync(process.execPath, ['-e', `import('./terminal.js').then((t) => t.runInTerminal('demo', ${slot}, 'claude'))
    .then((r) => console.log(JSON.stringify(r)), (e) => console.log(e.status, e.message)).then(() => process.exit(0))`], {
    cwd: here,
    env: { ...process.env, PROJECTS_ROOT: projects, TMUX_BIN: join(bin, 'tmux'), TRIPLEC_MUX_SLOT_TERMINALS: '' },
  }).then((r) => r.stdout.trim());
  const [closed, running] = await Promise.all([ask(3), ask(2)]);
  check('a slot nothing runs in is refused by the server too, not only by the page', /^409 slots are for Claude/.test(closed), closed);
  check('…and one whose terminal is still running is not', !/slots are for Claude/.test(running), running);
}

console.log('the socket, through the server');
{
  // A project with slots, so the slot routes have something real to answer about.
  const demo = join(projects, 'demo');
  await rm(demo, { recursive: true, force: true });
  await mkdir(demo, { recursive: true });
  const git = (...args) => execFileAsync('git', args, { cwd: demo, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' } });
  await git('init', '-q', '-b', 'main');
  await writeFile(join(demo, 'README.md'), '# demo\n');
  await git('add', '-A');
  await git('commit', '-q', '-m', 'first');

  await writeFile(join(root, '.claude.json'), JSON.stringify({ oauthAccount: { organizationType: 'claude_team' } }));
  const PORT = await freePort();
  const PASSWORD = 'term-test-password-long-enough-ok';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: here,
    env: {
      ...process.env,
      PORT: String(PORT),
      CW_INSECURE_COOKIES: '1',
      // Pinned, because this box's own shell says `oidc` and the child inherits it.
      CW_AUTH_MODE: 'password',
      AUTH_PASSWORD: PASSWORD,
      SESSION_SECRET: 'term-test-session-secret-0123456789abcdef0123456789',
      PROJECTS_ROOT: projects,
      TRIPLEC_MUX_SLOT_TERMINALS: '1',
      TRIPLEC_PERSONAL_TOKEN_FILE: join(root, 'personal-token'),
      CLAUDE_CONFIG_DIR: root,
      CW_PUSH_DIR: join(root, 'push'),
      CC_SCRIPT: join(bin, 'cc'),
      TMUX_BIN: join(bin, 'tmux'),
      TERM_PASTE_DIR: join(root, 'pastes'),
      CLAUDE_HOME: join(root, 'claude-home'),
      CLAUDE_ACCOUNTS_SCRIPT: '/nonexistent',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  child.stderr.on('data', (d) => { serverErr += d.toString(); });
  const BASE = `http://127.0.0.1:${PORT}`;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try {
      up = (await fetch(`${BASE}/healthz`)).ok;
    } catch {
      await sleep(100);
    }
  }
  check('the server starts', up, serverErr.slice(0, 300));

  const login = await fetch(`${BASE}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }),
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  check('signed in', login.status === 204 && cookie.startsWith('cw_session='), `status ${login.status}`);

  /** Open a terminal socket and collect everything it says until it closes or `ms` passes. */
  const open = (query, { ms = 3000, auth = true, onOpen } = {}) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/term?${query}`, auth ? { headers: { Cookie: cookie } } : {});
    const got = { json: [], text: '', status: null, closed: false, ws };
    const done = () => {
      clearTimeout(timer);
      resolve(got);
    };
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* gone */ } done(); }, ms);
    ws.on('unexpected-response', (_req, res) => { got.status = res.statusCode; done(); });
    ws.on('error', () => done());
    ws.on('open', () => onOpen?.(ws, got));
    ws.on('message', (data, isBinary) => {
      if (isBinary) got.text += data.toString();
      else got.json.push(JSON.parse(data.toString()));
    });
    ws.on('close', () => { got.closed = true; done(); });
  });

  const anon = await open('project=demo&slot=3', { auth: false });
  check('no session, no terminal: 401 at the handshake', anon.status === 401, `status ${anon.status}`);

  const traversal = await open('project=..%2Fetc&slot=1');
  check('a project name that is a path is refused',
    traversal.json.some((m) => m.type === 'error') && !traversal.text, JSON.stringify(traversal.json));
  const nine = await open('project=demo&slot=11');
  check('slot 11 is refused', nine.json.some((m) => m.type === 'error' && /slot/.test(m.message)), JSON.stringify(nine.json));
  const nowhere = await open('project=nope&slot=0');
  check('a project that does not exist is refused', nowhere.json.some((m) => m.type === 'error' && /no project/.test(m.message)));

  await writeFile(join(root, 'no-server'), '');
  const orphan = await open('project=demo&slot=1');
  check('with no tmux server, nothing is started — it would die with this service',
    orphan.json.some((m) => m.type === 'error' && /tmux server/.test(m.message)) && !orphan.text, JSON.stringify(orphan.json));
  await rm(join(root, 'no-server'));

  // `join=1`: a pane put back on screen. Nothing running, nothing started.
  await writeFile(tmuxLog, '');
  const absent = await open('project=demo&slot=3&join=1');
  check('asked only to join, a slot with no session starts none',
    absent.closed && absent.json.length === 1 && absent.json[0].type === 'exit' && absent.json[0].absent === true && !absent.text,
    JSON.stringify([absent.json, absent.text]));
  check('and the slot is not made for it', !(await stat(join(demo, '.claude', 'worktrees', 'slot-3')).catch(() => null)));
  const rejoined = await open('project=demo&slot=2&join=1', { ms: 1500 });
  check('asked only to join, a running session is joined',
    rejoined.json.some((m) => m.type === 'attached' && m.session === 'claude-demo/slot-2' && m.existed === true), JSON.stringify(rejoined.json));

  await writeFile(tmuxLog, '');
  const live = await open('project=demo&slot=3&cols=90&rows=20', {
    ms: 5000,
    onOpen: (ws, got) => {
      const poll = setInterval(() => {
        if (!/FAKE-CC/.test(got.text)) return;
        clearInterval(poll);
        ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 33 }));
        setTimeout(() => {
          ws.send(JSON.stringify({ type: 'input', data: 'hi there\r' }));
          ws.send(JSON.stringify({ type: 'scroll', lines: -3, id: 7 }));
        }, 150);
        setTimeout(() => ws.close(), 1500);
      }, 30);
    },
  });
  const attached = live.json.find((m) => m.type === 'attached');
  check('the pane is attached to the slot\'s session', attached?.session === 'claude-demo/slot-3' && attached.existed === false,
    JSON.stringify(live.json));
  check('`cc` is run for that slot, in that slot', live.text.includes(`FAKE-CC:demo/slot-3 IN:${join(demo, '.claude', 'worktrees', 'slot-3')}`),
    JSON.stringify(live.text.slice(0, 300)));
  check('the slot was created on first use', await stat(join(demo, '.claude', 'worktrees', 'slot-3', '.git')).then(() => true, () => false));
  check('the terminal starts at the size the page asked for', /20 90/.test(live.text), JSON.stringify(live.text.slice(0, 300)));
  check('typing reaches it, after a resize the pty saw', /TYPED:hi there/.test(live.text) && /33 120/.test(live.text),
    JSON.stringify(live.text.slice(0, 400)));
  const log = await readFile(tmuxLog, 'utf8');
  check('and the page is told when it is done', live.json.some((m) => m.type === 'scrolled' && m.id === 7), JSON.stringify(live.json));
  check('scrolling is tmux copy mode, on exactly that session',
    log.includes('copy-mode -e -t =claude-demo/slot-3:') && log.includes('send-keys -t =claude-demo/slot-3: -X -N 3 scroll-up'), log);

  // A full-screen program that asked for the mouse, as Claude Code does, has no
  // tmux history to scroll: it gets wheel events instead, and no copy mode.
  await writeFile(join(root, 'pane-mouse'), '');
  await writeFile(tmuxLog, '');
  await open('project=demo&slot=3&cols=90&rows=20', {
    ms: 3000,
    onOpen: (ws) => {
      setTimeout(() => ws.send(JSON.stringify({ type: 'scroll', lines: -3 })), 300);
      setTimeout(() => ws.close(), 1200);
    },
  });
  await rm(join(root, 'pane-mouse'));
  const wheelLog = await readFile(tmuxLog, 'utf8');
  check('a pane that asked for the mouse is sent three SGR wheel-up events, not copy mode',
    wheelLog.includes('send-keys -t =claude-demo/slot-3: -l \x1b[<64;1;1M\x1b[<64;1;1M\x1b[<64;1;1M') &&
      !wheelLog.includes('copy-mode'), JSON.stringify(wheelLog));

  const slotsRes = await fetch(`${BASE}/api/slots?project=demo`, { headers: { Cookie: cookie } });
  const slots = await slotsRes.json();
  check('/api/slots says which slot has a terminal session',
    slots.slots.find((s) => s.n === 2)?.terminal === true && slots.slots.find((s) => s.n === 3)?.terminal === false
      && slots.rootTerminal === false, JSON.stringify(slots.slots?.map((s) => [s.n, s.terminal])));

  const accountOf = (n) => slots.slots.find((s) => s.n === n)?.account;
  check('…and the account of each Claude: its own, or the saved login\'s for one nothing manages; Codex has none',
    accountOf(2) === 'personal' && accountOf(4) === 'organization' && accountOf(7) === undefined,
    JSON.stringify([2, 4, 7].map(accountOf)));

  check('…and which has a bare shell, apart from its Claude',
    slots.slots.find((s) => s.n === 6)?.shell === true && slots.slots.find((s) => s.n === 6)?.terminal === false
      && slots.slots.find((s) => s.n === 2)?.shell === false && slots.rootShell === false,
    JSON.stringify(slots.slots?.map((s) => [s.n, s.terminal, s.shell])));

  // A bare shell: its own session, started here in the tmux server, never `cc`.
  await writeFile(tmuxLog, '');
  const shell = await open('project=demo&slot=5&kind=shell&cols=90&rows=20', { ms: 3000 });
  const shellLog = await readFile(tmuxLog, 'utf8');
  const slot5 = join(demo, '.claude', 'worktrees', 'slot-5');
  const shellAttached = shell.json.find((m) => m.type === 'attached');
  check('a shell pane is attached to a session of its own, not Claude\'s',
    shellAttached?.session === 'shell-demo/slot-5' && shellAttached.kind === 'shell', JSON.stringify(shell.json));
  check('…started detached as a login bash in the slot, with `cc`\'s options',
    shellLog.includes(`new-session -d -s shell-demo/slot-5 -c ${slot5} bash -l`)
      && shellLog.includes('set-option -t =shell-demo/slot-5: window-size latest'), shellLog);
  check('…with tmux told the page can take OSC 8 links, so a hidden URL is not dropped',
    shellLog.includes('set-option -s terminal-features[90] xterm-256color:hyperlinks'), shellLog);
  check('…and attached by its exact name, with no `cc` in it',
    shell.text.includes(`FAKE-ATTACH:=shell-demo/slot-5 IN:${slot5}`) && !shell.text.includes('FAKE-CC'), JSON.stringify(shell.text.slice(0, 300)));
  check('…in a slot made on first use', await stat(join(slot5, '.git')).then(() => true, () => false));
  const badKind = await open('project=demo&slot=5&kind=root');
  check('a kind that is neither claude nor shell is refused',
    badKind.json.some((m) => m.type === 'error' && /kind/.test(m.message)) && !badKind.text, JSON.stringify(badKind.json));

  // Codex: the same agent session, started by `cc` with CC_AGENT.
  const codexPane = await open('project=demo&slot=4&agent=codex&cols=90&rows=20', { ms: 3000 });
  const codexAttached = codexPane.json.find((m) => m.type === 'attached');
  check('a Codex pane is the slot\'s agent session, started by `cc` with CC_AGENT=codex',
    codexAttached?.session === 'claude-demo/slot-4' && codexAttached.agent === 'codex'
      && codexPane.text.includes('FAKE-CC:demo/slot-4') && codexPane.text.includes('AGENT:codex'),
    JSON.stringify(codexPane.json) + JSON.stringify(codexPane.text.slice(0, 300)));
  const claudePane = await open('project=demo&slot=4&cols=90&rows=20', { ms: 3000 });
  check('…and a pane that names no agent still starts Claude',
    claudePane.text.includes('AGENT:claude') && claudePane.json.find((m) => m.type === 'attached')?.agent === 'claude',
    JSON.stringify(claudePane.text.slice(0, 300)));
  const badAgent = await open('project=demo&slot=4&agent=gpt');
  check('an agent that is neither claude nor codex is refused',
    badAgent.json.some((m) => m.type === 'error' && /agent/.test(m.message)) && !badAgent.text, JSON.stringify(badAgent.json));
  await writeFile(join(root, 'pane-start'), "bash -lc 'codex --dangerously-bypass-approvals-and-sandbox'\n");
  const rejoinCodex = await open('project=demo&slot=2&cols=90&rows=20', { ms: 3000 });
  await rm(join(root, 'pane-start'));
  check('a running session is rejoined as the agent it runs, whatever was asked for',
    rejoinCodex.json.find((m) => m.type === 'attached')?.agent === 'codex', JSON.stringify(rejoinCodex.json));
  const agentSlots = await (await fetch(`${BASE}/api/slots?project=demo`, { headers: { Cookie: cookie } })).json();
  check('/api/slots says which agent each terminal session runs',
    agentSlots.slots.find((s) => s.n === 7)?.agent === 'codex' && agentSlots.slots.find((s) => s.n === 2)?.agent === 'claude'
      && !('agent' in agentSlots.slots.find((s) => s.n === 3)), JSON.stringify(agentSlots.slots?.map((s) => [s.n, s.agent])));

  // A command line of your own, in place of `claude`: the session's program is
  // replaced and the session kept, and the line reaches tmux as argv, never a shell.
  const run = (body, auth = true) => fetch(`${BASE}/api/term/run`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  const runAnon = await run({ project: 'demo', slot: 2, command: 'claude' }, false);
  check('no session, no command line: 401', runAnon.status === 401, `status ${runAnon.status}`);

  await writeFile(tmuxLog, '');
  const resumed = await run({ project: 'demo', slot: 2, command: `CLAUDE_DESIGN_LINK_GATE=off claude --resume 8de8f98d-a76a 'two words'` });
  const resumedBody = await resumed.json();
  const runLog = await readFile(tmuxLog, 'utf8');
  const slot2 = join(demo, '.claude', 'worktrees', 'slot-2');
  check('a running session has its program replaced, through a login shell, as argv',
    resumed.status === 200 && resumedBody.existed === true
      && runLog.includes(`respawn-pane -k -t =claude-demo/slot-2: -c ${slot2} bash -lc exec "$@" bash env CLAUDE_DESIGN_LINK_GATE=off claude --resume 8de8f98d-a76a two words`),
    `${resumed.status} ${JSON.stringify(resumedBody)} ${runLog}`);
  check('…and the session is kept, not started again', !runLog.includes('new-session') && !runLog.includes('kill-session'), runLog);

  await writeFile(tmuxLog, '');
  const startedRun = await run({ project: 'demo', slot: 4, command: 'claude --resume abc' });
  const startedLog = await readFile(tmuxLog, 'utf8');
  check('with no session yet, one is started with it, under `cc`\'s name and options',
    startedRun.status === 200 && startedLog.includes(`new-session -d -s claude-demo/slot-4 -c ${join(demo, '.claude', 'worktrees', 'slot-4')} bash -lc exec "$@" bash env claude --resume abc`)
      && startedLog.includes('set-option -t =claude-demo/slot-4: window-size latest'), startedLog);

  for (const [label, command] of [
    ['a pipe', 'claude | tee x'], ['a `$`', 'claude --resume $ID'], ['a `;`', 'claude; rm -rf ~'],
    ['backticks in quotes', 'claude "`id`"'], ['an open quote', "claude 'oops"], ['only an environment', 'A=1'],
  ]) {
    await writeFile(tmuxLog, '');
    const refused = await run({ project: 'demo', slot: 2, command });
    const refusedLog = await readFile(tmuxLog, 'utf8');
    check(`a line with ${label} is refused, and tmux not asked`,
      refused.status === 400 && !/respawn-pane|new-session/.test(refusedLog), `${refused.status} ${refusedLog}`);
  }
  const badSlot = await run({ project: '../etc', slot: 1, command: 'claude' });
  check('a project name that is a path is refused here too', badSlot.status >= 400, `status ${badSlot.status}`);

  const xterm = await fetch(`${BASE}/vendor/xterm.js`, { headers: { Cookie: cookie } });
  const body = await xterm.text();
  check('the emulator is served from its package', xterm.status === 200 && /javascript/.test(xterm.headers.get('content-type'))
    && body.length > 100000, `status ${xterm.status}`);
  const again = await fetch(`${BASE}/vendor/xterm.js`, { headers: { Cookie: cookie, 'If-None-Match': xterm.headers.get('etag') } });
  check('…and a second ask is a 304, not half a megabyte', again.status === 304, `status ${again.status}`);
  for (const path of ['/vendor/package.json', '/vendor/..%2Fpackage.json']) {
    const res = await fetch(`${BASE}${path}`, { headers: { Cookie: cookie } });
    check(`only named files: ${path} is not served`, res.status === 404, `status ${res.status}`);
  }
  // `%2e%2e` is normalised to `..` by the URL parser, so this one never reaches the
  // vendor route at all — it is `/server.js`, which is not in public/ and gets the app
  // shell like any unknown path. What matters is that it is not the source.
  const dotted = await (await fetch(`${BASE}/vendor/%2e%2e/server.js`, { headers: { Cookie: cookie } })).text();
  check('a dotted path does not reach the source', !dotted.includes('createServer') && !dotted.includes('import '), dotted.slice(0, 120));
  // An image pasted into a pane: kept for that session, and its path handed back.
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const paste = (query, type, body, auth = true) => fetch(`${BASE}/api/term/paste?${query}`, {
    method: 'POST', headers: { 'Content-Type': type, ...(auth ? { Cookie: cookie } : {}) }, body,
  });
  const pasted = await paste('project=demo&slot=3', 'image/png', png);
  const { path: pastedPath } = await pasted.json();
  check('a pasted image is saved, and its path answered', pasted.status === 200
    && pastedPath.startsWith(join(root, 'pastes', 'demo_slot-3') + '/') && pastedPath.endsWith('.png')
    && (await readFile(pastedPath)).equals(png), `${pasted.status} ${pastedPath}`);
  check('…readable by its owner only', ((await stat(pastedPath)).mode & 0o777) === 0o600);
  const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  const pdfPasted = await paste('project=demo&slot=3&name=' + encodeURIComponent('My Report (v2).pdf'), 'application/pdf', pdf);
  const { path: pdfPath } = await pdfPasted.json();
  check('any other file is saved under its own name, cut to a bare path', pdfPasted.status === 200
    && pdfPath.startsWith(join(root, 'pastes', 'demo_slot-3') + '/') && pdfPath.endsWith('-My_Report_v2_.pdf')
    && !/\s/.test(pdfPath) && (await readFile(pdfPath)).equals(pdf), `${pdfPasted.status} ${pdfPath}`);
  const sneaky = await (await paste('project=demo&slot=3&name=' + encodeURIComponent('../../etc/passwd'), 'text/plain', 'x')).json();
  check('…and a name cannot climb out of the session\'s directory',
    sneaky.path?.startsWith(join(root, 'pastes', 'demo_slot-3') + '/') && sneaky.path.endsWith('-passwd'), sneaky.path);
  check('a file other than an image needs its name', (await paste('project=demo&slot=3', 'text/html', '<b>x</b>')).status === 415);
  check('an empty file is refused', (await paste('project=demo&slot=3&name=a.pdf', 'application/pdf', '')).status === 400);
  check('not for a name that is a path', (await paste('project=..%2Fetc&slot=1', 'image/png', png)).status === 400);
  check('not without a session', (await paste('project=demo&slot=3', 'image/png', png, false)).status === 401);

  // The screens a pane draws while it connects.
  const screensOf = async (since = '') => (await fetch(`${BASE}/api/term/screens?since=${since}`, { headers: { Cookie: cookie } })).json();
  const all = await screensOf();
  check('every session\'s screen is given, each its own', all.changed.length === 4
    && all.changed.every((s) => s.text.startsWith(`SCREEN =${s.session}:\n`)), JSON.stringify(all));
  const none = await screensOf(all.next);
  check('and only what changed after that, with every session still named', none.changed.length === 0 && none.sessions.length === 4, JSON.stringify(none));
  await writeFile(join(root, 'screen'), 'more');
  await sleep(2100);
  const redrawn = await screensOf(all.next);
  check('a screen that changed is sent again', redrawn.changed.length === 4 && redrawn.changed[0].text.includes('more'), JSON.stringify(redrawn));
  check('a page from before a restart is sent everything', (await screensOf('00000000:99')).changed.length === 4);

  // Tasks: what is running, and a pane for any of it. Two agents of our own stand in —
  // one inside a tmux pane, one nowhere a pane can reach.
  const elsewhere = join(root, 'elsewhere');
  await mkdir(join(root, 'claude-home', 'sessions'), { recursive: true });
  await mkdir(join(root, 'claude-home', 'projects', 'x'), { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  const ids = { inside: '11111111-aaaa-4aaa-8aaa-000000000001', outside: '22222222-aaaa-4aaa-8aaa-000000000002', ended: '33333333-aaaa-4aaa-8aaa-000000000003', empty: '44444444-aaaa-4aaa-8aaa-000000000004' };
  const agent = async (sessionId, name) => {
    // Orphaned at once, or a suite run by a Claude would have it as that one's helper.
    const { stdout } = await execFileAsync('bash', ['-c', '(exec -a claude sleep 60) >/dev/null 2>&1 & echo $!'], { cwd: elsewhere });
    const pid = Number(stdout);
    await writeFile(join(root, 'claude-home', 'sessions', `${pid}.json`),
      JSON.stringify({ pid, sessionId, cwd: elsewhere, name, status: 'busy' }));
    return { pid, kill: () => process.kill(pid) };
  };
  const inside = await agent(ids.inside, 'in a pane');
  const outside = await agent(ids.outside, 'over ssh');
  for (const id of [ids.outside, ids.ended]) await writeFile(join(root, 'claude-home', 'projects', 'x', `${id}.jsonl`), '{}\n');
  await writeFile(join(root, 'panes'), [
    `shell\t${inside.pid}\t${elsewhere}\t@1\t0\tclaude\tbash`, `shell\t999998\t${elsewhere}\t@2\t1\tzsh\tzsh`,
    `shell-demo/slot-6\t999999\t${demo}\t@3\t1\tbash\tbash -l`, '',
  ].join('\n'));
  const tasks = (await (await fetch(`${BASE}/api/tasks`, { headers: { Cookie: cookie } })).json()).tasks;
  const own = tasks.find((t) => t.session === 'shell');
  check('a session that is no project\'s is listed by name, with the conversation in it',
    own?.sessionId === ids.inside && !own.project && own.title === 'in a pane' && own.state === 'working' && own.shell === false, JSON.stringify(own));
  check('its windows are listed, with the one it shows', own?.windows.map((w) => `${w.id} ${w.name} ${w.active}`).join() === '@1 claude false,@2 zsh true', JSON.stringify(own));
  if (process.platform === 'linux') check('and which of them has the Claude', own.windows[0].title === 'in a pane' && own.windows[0].claude && !own.windows[1].claude, JSON.stringify(own));
  check('a session with one window has no choice to list', tasks.find((t) => t.session === 'shell-demo/slot-6')?.windows.length === 0);
  const show = async (body) => {
    await writeFile(tmuxLog, '');
    const res = await fetch(`${BASE}/api/tasks/window`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
    });
    return { status: res.status, log: await readFile(tmuxLog, 'utf8') };
  };
  const shown = await show({ session: 'shell', window: '@1' });
  check('another window is shown, of exactly that session', shown.status === 200 && shown.log.includes('select-window -t =shell:@1\n'), JSON.stringify(shown));
  for (const [label, body] of [['a window of another session', { session: 'shell', window: '@9' }], ['a session that is not running', { session: 'nope', window: '@1' }],
    ['a window that is a target', { session: 'shell', window: '@1:x' }], ['nothing', null]]) {
    const refused = await show(body);
    check(`${label} is refused, and nothing switched`, refused.status >= 400 && refused.status < 500 && !refused.log.includes('select-window'), JSON.stringify(refused));
  }
  const stray = tasks.find((t) => t.sessionId === ids.outside);
  check('a claude outside tmux is listed too', stray && stray.session === null && stray.cwd === elsewhere, JSON.stringify(tasks));
  const openTask = async (body) => {
    await writeFile(tmuxLog, '');
    const res = await fetch(`${BASE}/api/tasks/open`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), log: await readFile(tmuxLog, 'utf8') };
  };
  const joined = await openTask({ sessionId: ids.inside });
  check('one a session already holds is joined, and nothing started',
    joined.body.how === 'joined' && joined.body.task.session === 'shell' && !joined.log.includes('new-session'), JSON.stringify(joined));
  const copied = await openTask({ sessionId: ids.outside });
  check('one still running elsewhere is copied: two writers of one transcript would diverge',
    copied.body.how === 'copied' && copied.log.includes(`new-session -d -s claude-elsewhere-22222222 -c ${elsewhere} bash -lc exec "$@" bash claude --resume ${ids.outside} --fork-session`),
    JSON.stringify(copied));
  const revived = await openTask({ sessionId: ids.ended, cwd: elsewhere });
  check('one whose process is gone is carried on, as itself', revived.body.how === 'resumed'
    && revived.log.includes(`claude --resume ${ids.ended}\n`), JSON.stringify(revived));
  for (const [label, body] of [
    ['an id that is a flag', { sessionId: '--help', cwd: elsewhere }], ['a relative directory', { sessionId: ids.ended, cwd: 'x' }],
    ['a directory that is gone', { sessionId: ids.ended, cwd: join(root, 'gone') }], ['a conversation nothing was said in', { sessionId: ids.empty, cwd: elsewhere }],
  ]) {
    const refused = await openTask(body);
    check(`${label} is refused, and nothing started`, refused.status >= 400 && refused.status < 500 && !refused.log.includes('new-session'), JSON.stringify(refused));
  }
  inside.kill();
  outside.kill();
  const byName = await open('session=shell&cols=90&rows=20', { ms: 3000 });
  check('a pane can join a session by its own name, exactly', byName.text.includes('FAKE-ATTACH:=shell ')
    && byName.json.some((m) => m.type === 'attached' && m.session === 'shell'), JSON.stringify([byName.json, byName.text]));
  const noName = await open('session=nope');
  check('…and one that is not running is refused, not started', noName.json.some((m) => m.type === 'error' && /ended/.test(m.message)) && !noName.text);
  const namedPaste = await paste('session=shell', 'image/png', png);
  check('a file can be attached there too', namedPaste.status === 200);

  const page = await fetch(`${BASE}/term?project=demo&slot=3`, { headers: { Cookie: cookie } });
  check('the terminal page is served', page.status === 200 && (await page.text()).includes('term.js'));

  child.kill('SIGKILL');
  await once(child, 'exit').catch(() => {});
}

console.log('terminal page');
{
  const html = readFileSync(join(here, 'public', 'term.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'term.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/term?embed=1&project=demo&slot=3' });
  const w = dom.window;
  const posted = [];
  const askedFor = [];
  let muxWindow = null;
  const muxScreen = (session) => { askedFor.push(session); return 'LAST SEEN\n❯ 1. Yes\n'; };
  Object.defineProperty(w, 'parent', { get: () => muxWindow });
  muxWindow = { postMessage: (m) => posted.push(m), muxScreen };
  // A stand-in for xterm.js: what the page asks of it, and a way to type into it.
  const fake = { written: [], handlers: {}, cols: 100, rows: 30, focused: 0, resets: 0 };
  w.Terminal = function Terminal() {
    Object.assign(this, {
      cols: fake.cols, rows: fake.rows,
      loadAddon() {}, open() {}, focus() { fake.focused++; }, reset() { fake.resets++; },
      write(d) { fake.written.push(d); }, paste(text) { fake.pasted = text; },
      onData(f) { fake.handlers.data = f; }, onBinary(f) { fake.handlers.binary = f; },
      onBell(f) { fake.handlers.bell = f; }, onResize(f) { fake.handlers.resize = f; },
      onRender(f) { fake.handlers.render = f; },
      registerLinkProvider() {}, attachCustomKeyEventHandler(f) { fake.handlers.key = f; },
      hasSelection: () => false,
      parser: { registerOscHandler(code, f) { fake.handlers[`osc${code}`] = f; } },
    });
  };
  let fits = 0;
  let resized = () => {};
  w.FitAddon = { FitAddon: function FitAddon() { this.fit = () => { fits++; }; } };
  w.ResizeObserver = function ResizeObserver(f) { resized = f; this.observe = () => {}; };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  const sockets = [];
  w.WebSocket = function FakeSocket(url) {
    this.url = url;
    this.readyState = 1;
    this.sent = [];
    this.listeners = {};
    this.addEventListener = (type, f) => { (this.listeners[type] ||= []).push(f); };
    this.send = (m) => this.sent.push(m);
    this.fire = (type, event = {}) => (this.listeners[type] || []).forEach((f) => f(event));
    sockets.push(this);
  };
  w.WebSocket.OPEN = 1;
  w.WebSocket.CLOSED = 3;
  w.WebSocket.CLOSING = 2;
  w.fetch = () => Promise.resolve({ status: 204 });
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);

  const ws = sockets[0];
  check('the page boots without an error', errors.length === 0, errors.join('; '));
  const url = new URL(ws?.url || 'ws://x');
  check('it asks for that slot\'s terminal, at its own size',
    url.pathname === '/ws/term' && url.searchParams.get('project') === 'demo' && url.searchParams.get('slot') === '3'
      && url.searchParams.get('cols') === '100', ws?.url);
  check('inside the mux it has no bar of its own', w.document.documentElement.classList.contains('embed'));
  const keep = (kept) => w.dispatchEvent(Object.assign(new w.Event('message'), { data: { type: 'kept', kept }, origin: 'https://claude.example.com', source: muxWindow }));
  keep(true);
  let fitted = fits;
  resized();
  check('out of sight in the mux it leaves its session\'s size alone', fits === fitted);
  keep(false);
  check('and back on screen it fits its pane, and says it is shown', fits > fitted && ws.sent.some((m) => JSON.parse(m).type === 'shown'), JSON.stringify(ws.sent));
  fitted = fits;
  resized();
  check('…and follows the pane\'s size again', fits > fitted);

  // xterm.js has no bidi, and its inline-block spans keep the browser's from reordering
  // a row: Hebrew would read backwards. A drawn row with right-to-left text is tagged.
  const drawn = w.document.createElement('div');
  drawn.className = 'xterm-rows';
  for (const text of ['│ > hello world', '│ > שלום עולם', 'مرحبا', '﻿plain']) {
    const row = w.document.createElement('div');
    row.innerHTML = `<span>${text}</span>`;
    drawn.append(row);
  }
  w.document.querySelector('#term').append(drawn);
  fake.handlers.render?.({ start: 0, end: 3 });
  const tagged = () => [...drawn.children].map((r) => r.classList.contains('bidi'));
  check('a drawn row holding Hebrew or Arabic is tagged for bidi, and no other',
    JSON.stringify(tagged()) === '[false,true,true,false]', JSON.stringify(tagged()));
  drawn.children[1].innerHTML = '<span>│ > back to English</span>';
  fake.handlers.render?.({ start: 1, end: 1 });
  check('a row redrawn without it loses the tag', !tagged()[1]);
  const css = readFileSync(join(here, 'public', 'term.css'), 'utf8');
  check('a tagged row\'s spans go back to inline, so the browser reorders them',
    /\.xterm-rows > div\.bidi span \{ display: inline; \}/.test(css));

  const bar = w.document.querySelector('#term-status');
  const busy = () => bar.classList.contains('busy') && posted.filter((m) => m.type === 'term-state').at(-1).busy;
  check('while it connects the last screen is drawn, and the status and the mux say it is loading', askedFor.join() === 'claude-demo/slot-3'
    && fake.written.some((d) => String(d).includes('LAST SEEN\r\n❯ 1. Yes')) && busy() && /Loading/.test(bar.textContent), bar.textContent);
  fake.handlers.data('1');
  check('and nothing typed at that old screen is sent', !ws.sent.some((m) => JSON.parse(m).type === 'input'));
  ws.fire('message', { data: JSON.stringify({ type: 'attached', session: 'claude-demo/slot-3', existed: true }) });
  check('attached is not yet drawn, so it still says so', busy());
  check('the mux is told it is attached', posted.some((m) => m.source === 'triplec-term' && m.type === 'term-state' && m.status === 'attached'));
  ws.fire('message', { data: new Uint8Array([104, 105]).buffer });
  check('the first live bytes take that and the old screen away', !busy() && bar.textContent === 'rejoined' && String(fake.written.at(-2)).includes('\x1b[2J'));
  check('the terminal\'s bytes are drawn', fake.written.some((d) => d instanceof w.Uint8Array || d?.length === 2));
  fake.handlers.data('ls\r');
  check('typing is sent as input', ws.sent.some((m) => typeof m === 'string' && JSON.parse(m).type === 'input' && JSON.parse(m).data === 'ls\r'));
  fake.handlers.bell();
  check('the bell is passed to the mux', posted.some((m) => m.type === 'term-bell'));
  w.document.querySelector('#term').dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
  check('a click inside it is reported', posted.some((m) => m.type === 'pane-focus'));

  // A drag in Claude Code copies through tmux, which sends it here as OSC 52.
  const clip = [];
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async (t) => { clip.push(t); } }, configurable: true });
  const osc = fake.handlers.osc52;
  const handled = osc?.(`;${Buffer.from('gh auth refresh — ✓').toString('base64')}`);
  osc?.('c;?');
  await sleep(10);
  check('a copy made inside the terminal (OSC 52) reaches the clipboard, and a read is refused',
    handled === true && clip.length === 1 && clip[0] === 'gh auth refresh — ✓', JSON.stringify(clip));

  // Alt+I: the phone's compose line, on a desktop.
  const root = w.document.documentElement;
  const box = w.document.querySelector('#term-line');
  const key = (el, init) => {
    const e = new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    el.dispatchEvent(e);
    return e;
  };
  const altI = { code: 'KeyI', key: 'ˆ', altKey: true };
  const inputs = () => ws.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m)).filter((m) => m.type === 'input').map((m) => m.data);
  check('the message box is closed until asked for', !root.classList.contains('composing'));
  let reached = false;
  w.document.querySelector('#term').addEventListener('keydown', () => { reached = true; });
  const opened = key(w.document.querySelector('#term'), altI);
  check('Alt+I in the terminal opens it with the keyboard in it, and the terminal never sees the key',
    root.classList.contains('composing') && w.document.activeElement === box && opened.defaultPrevented && !reached);
  const quiet = inputs().length;
  box.value = 'run the tests';
  key(box, { key: 'Enter', shiftKey: true });
  key(box, { key: 'Enter', isComposing: true });
  await sleep(120);
  check('typing, Shift+Enter and an input method\'s Enter send nothing', inputs().length === quiet && box.value === 'run the tests');
  key(box, { key: 'Enter' });
  await sleep(150);
  check('Enter sends the message, then Enter, apart', inputs().slice(quiet).join('|') === 'run the tests|\r', inputs().join('|'));
  check('…and the box is emptied and stays open', box.value === '' && root.classList.contains('composing'));
  box.value = 'one\ntwo';
  key(box, { key: 'Enter' });
  await sleep(300);
  check('several lines go as one paste, then Enter', fake.pasted === 'one\ntwo' && inputs().at(-1) === '\r' && !inputs().includes('one\ntwo'));
  box.value = 'a draft';
  const focusedBefore = fake.focused;
  key(box, { key: 'Escape' });
  check('Esc closes it, gives the terminal the keyboard, and keeps the draft',
    !root.classList.contains('composing') && fake.focused === focusedBefore + 1 && box.value === 'a draft');
  key(w.document.body, altI);
  key(box, altI);
  check('Alt+I in the box closes it too', !root.classList.contains('composing'));
  const cmdA = { code: 'KeyA', key: 'a', metaKey: true, shiftKey: true };
  const viaCmd = key(w.document.body, cmdA);
  const cmdOpened = root.classList.contains('composing') && viaCmd.defaultPrevented;
  key(box, cmdA);
  check('Cmd+Shift+A opens and closes it as well', cmdOpened && !root.classList.contains('composing'));
  check('…and Cmd+A alone is left to select all', !key(box, { code: 'KeyA', key: 'a', metaKey: true }).defaultPrevented);
  ws.readyState = 3;
  key(w.document.body, altI);
  key(box, { key: 'Enter' });
  check('with the connection down the message is kept, not dropped', /a draft/.test(w.document.querySelector('#term-outbox').textContent));
  ws.readyState = 1;

  ws.fire('message', { data: JSON.stringify({ type: 'exit', code: 0 }) });
  ws.fire('close');
  await sleep(20);
  check('a session that ended says so, and offers to start again',
    !w.document.querySelector('#term-ended').classList.contains('hidden') && sockets.length === 1);
  w.document.querySelector('#term-restart').click();
  check('starting again is a new socket, on a cleared terminal', sockets.length === 2 && fake.resets === 1);

  sockets[1].fire('message', { data: JSON.stringify({ type: 'error', message: 'no tmux server is running' }) });
  sockets[1].fire('close');
  await sleep(700);
  check('a refusal is not retried in a loop', sockets.length === 2);
  w.close();
}

console.log('typing shown ahead of the echo');
{
  const dom = new JSDOM('<div id="t"><div class="xterm-screen"></div></div>', { runScripts: 'outside-only' });
  const w = dom.window;
  w.eval(readFileSync(join(here, 'public', 'predict.js'), 'utf8'));
  let clock = 1000;
  // Ten pixels a cell, at 40 columns.
  Object.defineProperty(w.document.querySelector('.xterm-screen'), 'clientWidth', { value: 400 });
  /** A screen holding one line, `dim` from a column on, and what the page draws over it. */
  const at = (first, { cols = 40, dim = Infinity } = {}) => {
    const s = { text: first, x: first.length, dim, hidden: false };
    const on = {};
    const line = {
      translateToString: (trim, from = 0, to = cols) => (trim ? s.text.trimEnd() : s.text.padEnd(cols)).slice(from, to),
      getCell: (x) => ({ isDim: () => x >= s.dim && x < s.text.length }),
    };
    const term = {
      cols, rows: 10, element: w.document.querySelector('#t'), options: { fontFamily: 'm', fontSize: 12 },
      buffer: { active: { baseY: 0, cursorY: 3, get cursorX() { return s.x; }, getLine: () => line } },
      _core: { coreService: { get isCursorHidden() { return s.hidden; } } },
      onWriteParsed(f) { on.write = f; }, onRender(f) { on.render = f; }, onResize() {},
    };
    const p = w.createPredictor({ term, now: () => clock, colors: { background: '#000', foreground: '#fff', cursor: '#f00' } });
    const screen = (text, x = text.length) => { clock += 100; Object.assign(s, { text, x, dim: Infinity }); on.write(); };
    on.write();
    return { p, screen, s, on, type: (keys) => { for (const k of keys) p.sent(k); return p.shown(); } };
  };

  let t = at('❯ Try "x"', { dim: 2 });
  t.s.x = 2;
  t.on.write();
  check('at an empty Claude prompt the first key shows at once, over the placeholder', t.type('/') === '/ ', JSON.stringify(t.p.shown()));
  check('…and so do the next ones', t.type('mod') === '/mod ', JSON.stringify(t.p.shown()));
  t.screen('❯ /m');
  check('what has come back is the terminal\'s to draw; the rest stays', t.p.shown() === 'od ', JSON.stringify(t.p.shown()));
  t.type(['\x7f']);
  check('Backspace shows at once', t.p.shown() === 'o ', JSON.stringify(t.p.shown()));
  t.screen('❯ /mo');
  check('all of it back, nothing is drawn', t.p.shown() === null);
  t = at('❯ ab');
  check('Backspace never eats the prompt', t.type(['\x7f', '\x7f', '\x7f']) === null || !t.p.shown().includes('❯'));
  t = at('❯ helo');
  t.s.x = 5;
  t.on.write();
  check('a letter typed inside a line pushes the rest along', t.type('l') === 'lo', JSON.stringify(t.p.shown()));
  t = at('❯ ');
  t.s.hidden = true;
  t.s.text = 'spinner';
  t.on.write();
  check('a screen caught mid-redraw is not taken for the line', t.type('a') === 'a ');

  t = at('$ ');
  check('a prompt not known to echo shows nothing until it has', t.type('s') === null);
  t.screen('$ s');
  check('…and then does', t.type('udo') === 'udo ');
  t.screen('$ sudo');
  t.type('\r');
  t.screen('Password: ');
  await sleep(500);
  check('a password is never drawn', t.type('hunter2') === null && t.type('x') === null);
  t = at('❯ 1. Yes');
  check('nor a number pressed in a menu', t.type('2') === null);
  t = at('❯ ');
  check('nor Hebrew, which is laid out by other rules', t.type('ש') === null);
  t = at('❯ hello ');
  t.type('wor');
  const box = [...w.document.querySelectorAll('#t .term-predict')].at(-1);
  check('what is typed covers its row to the end', box.style.left === '80px' && box.style.width === '320px', `${box.style.left} ${box.style.width}`);
  // The terminal's letters are a hair wider than its cells: here, 10.5 pixels to 10.
  const rowsEl = w.document.createElement('div');
  rowsEl.className = 'xterm-rows';
  rowsEl.style.letterSpacing = '0.5px';
  rowsEl.innerHTML = '<div></div><div></div><div></div><div><span>❯</span><span> hello </span></div>';
  w.document.querySelector('.xterm-screen').prepend(rowsEl);
  let ends = 0;
  w.Range.prototype.setEnd = function setEnd(node, n) { ends = n + (node.parentNode.previousSibling ? 1 : 0); };
  w.Range.prototype.getBoundingClientRect = () => ({ right: ends * 10.5 });
  t.on.render();
  check('and starts where the terminal\'s own letters end, spaced as they are', box.style.left === '84px' && box.style.letterSpacing === '0.5px', `${box.style.left} ${box.style.letterSpacing}`);
  rowsEl.remove();
  t.screen('some output', 4);
  check('when output takes the row the guesses are off it', t.p.shown() === null, JSON.stringify(t.p.shown()));
  t.screen('❯ hello w');
  check('…and back where the line is found', t.p.shown() === 'or ', JSON.stringify(t.p.shown()));
  t = at('❯ ');
  t.type('q');
  clock += 5000;
  await sleep(1100);
  check('a guess that never comes true is taken back, and the next is not shown until one does',
    t.p.shown() === null && t.type('w') === null);
  t = at('❯ the quick bro', { cols: 17 });
  t.type('wn');
  t.screen('  brow');
  check('after a wrap the guesses carry on from the new row', t.p.shown() === 'n ', JSON.stringify(t.p.shown()));
  t = at('❯ ');
  t.type('a');
  t.p.sent('\x1b[<35;10;10M');
  t.p.sent('\x1b[I');
  check('a mouse passing over is not a key', t.type('b') === 'ab ');
  w.close();
}

console.log('the wheel, ahead of the program');
{
  const dom = new JSDOM('<div id="t"><div class="xterm-screen"><div class="xterm-rows"></div></div></div>', { runScripts: 'outside-only' });
  const w = dom.window;
  w.eval(readFileSync(join(here, 'public', 'glide.js'), 'utf8'));
  const ROWS = 30;
  Object.defineProperty(w.document.querySelector('.xterm-screen'), 'clientHeight', { value: ROWS * 10 });
  /** A program a round trip away that scrolls `history`, further when asked for more at once. */
  const far = ({ history = 200, scrolls = true, busy = 0, balks = false } = {}) => {
    let went = -1;
    let top = history - 26;
    let lines = [];
    const on = {};
    const asked = [];
    const el = w.document.querySelector('#t');
    const draw = () => {
      lines = ['❯ the prompt', ...Array.from({ length: 26 }, (_, i) => `line ${top + i}`), '─'.repeat(20), '❯ ', '  footer'];
      if (!scrolls) lines = lines.map((_, i) => `other ${i} ${asked.length}`);
      on.write?.();
      el.querySelector('.xterm-rows').replaceChildren(...lines.map((l) => Object.assign(w.document.createElement('div'), { textContent: l })));
      on.render?.();
    };
    draw();
    const term = {
      cols: 40, rows: ROWS, element: el, options: {},
      buffer: { active: { baseY: 0, getLine: (y) => ({ translateToString: () => lines[y] }) } },
      onWriteParsed(f) { on.write = f; }, onRender(f) { on.render = f; }, onResize() {},
    };
    const g = w.createGlide({
      term, frame: (f) => setTimeout(f, 4), now: () => performance.now(),
      scroll: (n, id) => {
        asked.push(n);
        setTimeout(() => {
          const turned = balks && Math.sign(n) !== went;
          went = Math.sign(n);
          setTimeout(() => {
            if (turned && Math.abs(n) <= 3) return;
            top = Math.max(0, Math.min(history - 26, top + (Math.abs(n) > 3 ? Math.round(n * 1.6) : n)));
            draw();
          }, busy);
          setTimeout(() => g.done(id), 15);
        }, 60);
      },
    });
    const shown = () => el.querySelector('.term-glide');
    return { g, asked, shown, top: () => top, stream: () => {
      const follows = top === history - 26;
      history += 1;
      if (follows) top += 1;
      draw();
    }, below: () => history - 26 - top };
  };
  const settled = async (f) => { for (let i = 0; i < 100 && f.g.state().on; i++) await sleep(30); };

  let f = far();
  const from = f.top();
  f.g.wheel(-25);
  await sleep(20);
  check('the text moves before the program has answered', f.top() === from && f.shown() && f.g.state().view === -2.5
    && /translateY/.test(f.shown().firstChild.style.transform), JSON.stringify(f.g.state()));
  for (let i = 0; i < 40; i++) { f.g.wheel(-12); await sleep(8); }
  const wanted = Math.round(f.g.state().want);
  check('the program is driven ahead of it, for the rows to come', f.top() < from + f.g.state().view, `${f.top()} ${f.g.state().view}`);
  await settled(f);
  check('and is left on the row the wheel stopped at', !f.shown() && Math.abs(f.top() - from - wanted) <= 1, `${f.top() - from} ${wanted}`);
  for (let i = 0; i < 110; i++) { f.g.wheel(-60); await sleep(8); }
  await settled(f);
  check('at the start of the history it stops', f.top() === 0 && !f.shown(), String(f.top()));

  f = far({ balks: true });
  const high = f.top();
  for (let i = 0; i < 30; i++) { f.g.wheel(-13); await sleep(8); }
  await settled(f);
  check('a program that ignores the first event of a turn is still left there', Math.abs(high - f.top() - 39) <= 1, `${high} ${f.top()}`);

  f = far();
  const began = f.top();
  for (let i = 0; i < 40; i++) {
    f.g.wheel(-12);
    if (i % 8 === 0) f.stream();
    await sleep(8);
  }
  const row = Math.round(f.g.state().want);
  await settled(f);
  check('output coming in meanwhile does not lose the place', !f.shown() && Math.abs(f.top() - began - row) <= 1, `${f.top() - began} ${row}`);

  // Claude, while it writes, draws well after the wheel event has been handed to it.
  f = far({ busy: 150 });
  const start = f.top();
  for (let i = 0; i < 5; i++) { f.g.wheel(-6); await sleep(8); }
  await settled(f);
  const landed = f.top();
  await sleep(400);
  check('a program that draws late moves nothing once the layer is off', landed === f.top() && Math.abs(start - landed - 3) <= 1, `${start} ${landed} ${f.top()}`);
  for (let i = 0; i < 30; i++) { f.g.wheel(-14); await sleep(8); }
  await settled(f);
  check('…nor is it taken for the start of the history', Math.abs(landed - f.top() - 42) <= 1, `${landed} ${f.top()}`);
  const read = f.top();
  for (let i = 0; i < 10; i++) { f.stream(); await sleep(10); }
  check('…and what is being read stays put while more is written', f.top() === read, `${read} ${f.top()}`);
  const writing = setInterval(f.stream, 60);
  for (let i = 0; i < 40; i++) { f.g.wheel(60); await sleep(8); }
  await settled(f);
  await sleep(200);
  clearInterval(writing);
  check('a flick to the bottom gets there, and stays with the newest line', !f.shown() && f.below() === 0, String(f.below()));

  f = far();
  f.g.wheel(-60);
  await sleep(30);
  f.g.stop();
  check('typing shows the real screen at once', !f.shown() && !f.g.state().on);

  f = far({ scrolls: false });
  for (let i = 0; i < 2; i++) {
    f.g.wheel(-60);
    await sleep(600);
    f.g.stop();
  }
  check('a screen that does not scroll as rows gets the plain wheel', !f.shown() && f.g.wheel(-60) === false, JSON.stringify(f.g.state()));
  await sleep(100);
  w.close();
}

console.log('mux.features.outbox off: typing with no connection is not kept');
{
  const { applyLimits, DEFAULTS } = await import('./limits.js');
  const html = applyLimits(readFileSync(join(here, 'public', 'term.html'), 'utf8'), { ...DEFAULTS, features: { ...DEFAULTS.features, outbox: false } });
  const dom = new JSDOM(html, { pretendToBeVisual: true, runScripts: 'outside-only', url: 'https://claude.example.com/chat/term?embed=1&session=work' });
  const w = dom.window;
  Object.defineProperty(w, 'parent', { get: () => ({ postMessage() {} }) });
  const RULE = '─'.repeat(40);
  const screen = ['● Done.', '', RULE, '❯ ', RULE];
  const on = {};
  w.Terminal = function Terminal() {
    Object.assign(this, {
      cols: 80, rows: 12, loadAddon() {}, open() {}, focus() {}, reset() {}, write() {}, paste(text) { on.data(text); },
      onData(f) { on.data = f; }, onBinary() {}, onBell() {}, onResize() {}, registerLinkProvider() {}, attachCustomKeyEventHandler() {},
      hasSelection: () => false, parser: { registerOscHandler() {} },
      buffer: { active: { baseY: 0, viewportY: 0, getLine: (y) => (screen[y] === undefined ? undefined : { translateToString: () => screen[y] }) } },
    });
  };
  w.FitAddon = { FitAddon: function FitAddon() { this.fit = () => {}; } };
  w.ResizeObserver = function ResizeObserver() { this.observe = () => {}; };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  const slow = w.setTimeout.bind(w);
  w.setTimeout = (f, ms = 0) => slow(f, ms / 40);
  const sockets = [];
  w.WebSocket = function FakeSocket() {
    Object.assign(this, { readyState: 1, sent: [], listeners: {} });
    this.addEventListener = (type, f) => { (this.listeners[type] ||= []).push(f); };
    this.send = (m) => this.sent.push(JSON.parse(m));
    this.fire = (type, event = {}) => (this.listeners[type] || []).forEach((f) => f(event));
    this.close = () => { this.readyState = 2; };
    sockets.push(this);
  };
  Object.assign(w.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  w.fetch = () => Promise.reject(new Error('offline'));
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(readFileSync(join(here, 'public', 'term.js'), 'utf8'));
  const join_ = () => {
    sockets.at(-1).fire('message', { data: JSON.stringify({ type: 'attached', session: 'work', existed: true }) });
    sockets.at(-1).fire('message', { data: new Uint8Array([104]).buffer });
  };
  const typed = () => sockets.flatMap((s) => s.sent).filter((m) => m.type === 'input').map((m) => m.data);
  const box = w.document.querySelector('#term-line');
  const waiting = w.document.querySelector('#term-outbox');
  join_();
  await sleep(100);
  on.data('hel');
  sockets.at(-1).readyState = 3;
  sockets.at(-1).fire('close');
  on.data('fix it');
  check('outbox off: what is typed offline does not go in the box', box.value === '' && !w.document.documentElement.classList.contains('composing'), box.value);
  check('…nor does what was typed and never answered', !/hel/.test(box.value));
  box.value = 'later';
  box.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  check('…and Send keeps the text in the box, waiting for nothing', box.value === 'later' && waiting.classList.contains('hidden')
    && /Not connected/.test(w.document.querySelector('#term-toast')?.textContent || ''), w.document.querySelector('#term-toast')?.textContent);
  const before = typed().length;
  const had = sockets.length;
  for (let i = 0; i < 100 && sockets.length === had; i++) await sleep(10);
  join_();
  await sleep(300);
  check('…so nothing is sent when the session is back', typed().length === before, JSON.stringify(typed()));
  check('no errors', errors.length === 0, errors.join('; '));
  w.close();
}

console.log('terminal page, with no connection');
{
  const js = readFileSync(join(here, 'public', 'term.js'), 'utf8');
  const dom = new JSDOM(readFileSync(join(here, 'public', 'term.html'), 'utf8'), { pretendToBeVisual: true, runScripts: 'outside-only', url: 'https://claude.example.com/chat/term?embed=1&session=work' });
  const w = dom.window;
  const posted = [];
  const parent = { postMessage: (m) => posted.push(m) };
  Object.defineProperty(w, 'parent', { get: () => parent });
  const RULE = '─'.repeat(40);
  const PROMPT = ['● Done.', '', RULE, '❯ ', RULE, '  auto mode on'];
  const MENU = ['Do you want to proceed?', '❯ 1. Yes', '  2. No'];
  let screen = PROMPT;
  const on = {};
  w.Terminal = function Terminal() {
    Object.assign(this, {
      cols: 80, rows: 12, loadAddon() {}, open() {}, focus() {}, reset() {}, write() {}, paste(text) { on.data(text); },
      onData(f) { on.data = f; }, onBinary() {}, onBell() {}, onResize() {}, registerLinkProvider() {}, attachCustomKeyEventHandler() {},
      hasSelection: () => false, parser: { registerOscHandler() {} },
      buffer: { active: { baseY: 0, viewportY: 0, getLine: (y) => (screen[y] === undefined ? undefined : { translateToString: () => screen[y] }) } },
    });
  };
  w.FitAddon = { FitAddon: function FitAddon() { this.fit = () => {}; } };
  w.ResizeObserver = function ResizeObserver() { this.observe = () => {}; };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  // Its long waits, forty times as fast.
  const slow = w.setTimeout.bind(w);
  w.setTimeout = (f, ms = 0) => slow(f, ms / 40);
  const sockets = [];
  w.WebSocket = function FakeSocket() {
    Object.assign(this, { readyState: 1, sent: [], listeners: {} });
    this.addEventListener = (type, f) => { (this.listeners[type] ||= []).push(f); };
    this.send = (m) => this.sent.push(JSON.parse(m));
    this.fire = (type, event = {}) => (this.listeners[type] || []).forEach((f) => f(event));
    this.close = () => { this.readyState = 2; };
    sockets.push(this);
  };
  Object.assign(w.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  w.fetch = () => Promise.reject(new Error('offline'));
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  const tell = (msg) => sockets.at(-1).fire('message', { data: JSON.stringify(msg) });
  const join_ = (existed = true) => {
    tell({ type: 'attached', session: 'work', existed });
    sockets.at(-1).fire('message', { data: new Uint8Array([104]).buffer });
  };
  const lose = () => { sockets.at(-1).readyState = 3; sockets.at(-1).fire('close'); };
  const typed = () => sockets.at(-1).sent.filter((m) => m.type === 'input').map((m) => m.data);
  const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await sleep(10); return f(); };
  const box = () => w.document.querySelector('#term-line');
  const waiting = w.document.querySelector('#term-outbox');
  const enter = () => box().dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  const buttons = (label) => [...waiting.querySelectorAll('button')].filter((b) => b.textContent === label);

  join_();
  await sleep(400);
  check('a box that never answers a ping is not taken for a dead one', sockets.length === 1);
  lose();
  check('a lost connection is said to the mux, and nothing is laid over the terminal',
    posted.at(-1).busy && posted.at(-1).status === 'reconnecting' && !w.document.querySelector('#term-loading'), JSON.stringify(posted.at(-1)));
  on.data('\x1b[A');
  check('an arrow does not open the message box', !w.document.documentElement.classList.contains('composing'));
  on.data('f');
  on.data('ix it');
  check('what is typed goes in the message box', box().value === 'fix it' && w.document.activeElement === box(), box().value);
  enter();
  check('Enter keeps it for later, and it can be seen', box().value === '' && !waiting.classList.contains('hidden')
    && /fix it/.test(waiting.textContent) && buttons('Send')[0].disabled);
  await until(() => sockets.length > 1);
  check('nothing is sent before the session is back', !typed().length);
  join_();
  await until(() => typed().length === 2);
  check('and it is sent once it is, then Enter', typed().join('|') === 'fix it|\r' && waiting.classList.contains('hidden'), JSON.stringify(typed()));

  sockets.at(-1).fire('message', { data: new Uint8Array([104]).buffer }); // its echo
  lose();
  on.data('yes');
  enter();
  const had = sockets.length;
  await until(() => sockets.length > had);
  screen = MENU;
  join_();
  await sleep(300);
  check('back at a menu, it is not sent: its Enter would answer it', !typed().length && /Not sent/.test(waiting.textContent), JSON.stringify(typed()));
  buttons('Edit')[0].click();
  check('it can be taken back into the box', box().value === 'yes' && waiting.classList.contains('hidden'));
  box().value = '';
  screen = PROMPT;

  tell({ type: 'pong' });
  on.data('hel');
  on.data('\x7flo');
  const open = sockets.length;
  await until(() => sockets.length > open);
  check('no answer is a lost connection, though the browser says nothing', sockets.length > open);
  check('what was typed and never answered is in the box, to look over', box().value === 'helo' && waiting.classList.contains('hidden'), box().value);
  box().value = '';
  join_();
  tell({ type: 'pong' });
  screen = ['[sudo] password for me:'];
  on.data('hunter2');
  const now_ = sockets.length;
  await until(() => sockets.length > now_);
  check('except away from Claude\'s prompt, where it may be a password', box().value === '', box().value);
  check('no errors', errors.length === 0, errors.join('; '));
  w.close();
}

console.log('terminal page, on a phone');
{
  const html = readFileSync(join(here, 'public', 'term.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'term.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/term?embed=1&project=demo&slot=3' });
  const w = dom.window;
  Object.defineProperty(w, 'parent', { get: () => ({ postMessage() {} }) });
  // What Claude Code draws for a permission prompt, as the buffer holds it.
  const screen = [
    'Claude wants to run: npm test',
    '',
    '│ Do you want to proceed?            │',
    '│ ❯ 1. Yes                           │',
    "│   2. Yes, and don't ask again      │",
    '│   3. No, and tell Claude what to do │',
    '',
    'Steps:',
    '1. First install the tools',
    '2. Then run them',
    // A URL longer than the pane, broken by the screen and indented under the margin.
    `  See https://example.com/${'a'.repeat(54)}`,
    `  ${'b'.repeat(40)}/end. Then go.`,
    // An OSC 8 link, as Claude Code writes one: the word on screen, the URL behind it.
    'Replied in the thread (message).',
  ];
  const hidden = { row: 12, from: 23, to: 30, id: 7, uri: 'https://chat.example.com/archives/C1/p123' };
  const fake = { focused: 0 };
  w.Terminal = function Terminal() {
    Object.assign(this, {
      cols: 80, rows: 30,
      loadAddon() {}, open() {}, focus() { fake.focused++; }, reset() {}, write() {}, paste(text) { fake.pasted = text; },
      onData() {}, onBinary() {}, onBell() {}, onResize() {},
      buffer: { active: { viewportY: 0, length: 30, getLine: (i) => (i < screen.length ? {
        translateToString: () => screen[i],
        length: screen[i].length,
        getCell: (x) => ({ extended: { urlId: i === hidden.row && x >= hidden.from && x < hidden.to ? hidden.id : 0 } }),
      } : undefined) } },
      _core: { _oscLinkService: { getLinkData: (id) => (id === hidden.id ? { uri: hidden.uri } : undefined) } },
      element: { querySelector: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: 300, height: 300, left: 0, width: 800 }) }) },
      registerLinkProvider() {}, attachCustomKeyEventHandler() {}, hasSelection: () => false, clearSelection() {},
      parser: { registerOscHandler() {} },
      getSelectionPosition: () => fake.selection,
    });
  };
  w.FitAddon = { FitAddon: function FitAddon() { this.fit = () => {}; } };
  w.ResizeObserver = function ResizeObserver() { this.observe = () => {}; };
  w.matchMedia = (q) => ({ matches: /coarse/.test(q), addEventListener() {} });
  const sockets = [];
  w.WebSocket = function FakeSocket() {
    this.readyState = 1;
    this.sent = [];
    this.addEventListener = () => {};
    this.send = (m) => this.sent.push(m);
    sockets.push(this);
  };
  w.WebSocket.OPEN = 1;
  w.fetch = () => Promise.resolve({ status: 204 });
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  const t = w.__termForTest;
  const inputs = () => sockets[0].sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m)).filter((m) => m.type === 'input').map((m) => m.data);

  check('the page boots without an error', errors.length === 0, errors.join('; '));
  check('it does not open the keyboard by itself', fake.focused === 0);
  // Rows are 10px tall: 300px over 30 rows.
  check("a tap on a menu's numbered line is that number", t.choiceAt(45) === '2' && t.choiceAt(35) === '1');
  check('a tap on a numbered list in prose is not', t.choiceAt(85) === null);
  check('a tap on any other line is not', t.choiceAt(5) === null);

  w.document.querySelector('[data-key="enter"]').dispatchEvent(new w.Event('pointerdown', { bubbles: true, cancelable: true }));
  check('the keys have an Enter', inputs().at(-1) === '\r');
  check('…and pressing one leaves the keyboard alone', fake.focused === 0);

  const press = (sel) => w.document.querySelector(sel).dispatchEvent(new w.Event('pointerdown', { bubbles: true, cancelable: true }));
  // The keyboard put away while the compose line still has the focus: a key must not
  // bring it back, which on Android any tap does while a text field is focused.
  const compose = w.document.querySelector('#term-line');
  compose.focus();
  press('[data-key="esc"]');
  check('a key tapped with the keyboard down lets go of a focused text field, so it does not reopen',
    w.document.activeElement !== compose && inputs().at(-1) === '\x1b');
  const fullHeight = w.innerHeight;
  Object.defineProperty(w, 'innerHeight', { value: fullHeight - 300, configurable: true });
  w.dispatchEvent(new w.Event('resize'));
  compose.focus();
  press('[data-key="up"]');
  check('…but with the keyboard up, the field keeps it, and the keyboard stays',
    w.document.activeElement === compose && inputs().at(-1) === '\x1b[A');
  compose.blur();
  Object.defineProperty(w, 'innerHeight', { value: fullHeight, configurable: true });
  w.dispatchEvent(new w.Event('resize'));
  press('[data-key="sendnow"]');
  await sleep(100);
  check('^X^S is the two keys, apart', inputs().slice(-2).join('|') === '\x18|\x13', JSON.stringify(inputs().slice(-2)));
  press('[data-key="ctrlbb"]');
  check('^B^B gets one Ctrl-B past the tmux prefix', inputs().at(-1) === '\x02\x02');
  press('[data-text="/"]');
  check('a symbol key types itself', inputs().at(-1) === '/');
  press('[data-mod="ctrl"]');
  check('Ctrl shows that it is held', w.document.querySelector('[data-mod="ctrl"]').classList.contains('on'));
  press('[data-key="left"]');
  check('Ctrl then ← is a word left', inputs().at(-1) === '\x1b[1;5D', JSON.stringify(inputs().at(-1)));
  check('…and Ctrl lets go after one key', !w.document.querySelector('[data-mod="ctrl"]').classList.contains('on'));
  press('[data-mod="ctrl"]');
  const line = w.document.querySelector('#term-line');
  line.value = 'abz';
  line.setSelectionRange(3, 3);
  const typed = new w.Event('input', { bubbles: true });
  Object.assign(typed, { data: 'z', inputType: 'insertText' });
  line.dispatchEvent(typed);
  check('Ctrl then z on the compose line is ^Z, taken back out of the line', inputs().at(-1) === '\x1a' && line.value === 'ab',
    JSON.stringify([inputs().at(-1), line.value]));
  line.value = '';
  press('[data-mod="alt"]');
  press('[data-mod="alt"]');
  press('[data-text="?"]');
  check('a modifier tapped twice lets go', inputs().at(-1) === '?');

  w.document.querySelector('#term-line').value = 'run the tests';
  w.document.querySelector('#term-compose').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await sleep(150);
  check('the compose line is typed, then Enter, apart', inputs().slice(-2).join('|') === 'run the tests|\r', inputs().join('|'));
  check('…and is emptied', w.document.querySelector('#term-line').value === '');

  const url = `https://example.com/${'a'.repeat(54)}${'b'.repeat(40)}/end`;
  const links = t.linksIn(10);
  check('a URL broken across rows is one link, on both rows', links.length === 1 && links[0].url === url
    && links[0].first.y === 10 && links[0].last.y === 11 && t.linksIn(11)[0]?.url === url, JSON.stringify(links));
  check('…and the prose before it is not joined to anything', t.linksIn(9).length === 0);
  fake.selection = { start: { x: 2, y: 10 }, end: { x: 56, y: 11 } };
  check('a selection across it copies the URL whole, without the margin',
    t.selectionText() === `See ${url}. Then go.`, JSON.stringify(t.selectionText()));
  fake.selection = { start: { x: 0, y: 7 }, end: { x: 26, y: 8 } };
  check('…and ordinary rows keep their line breaks', t.selectionText() === 'Steps:\n1. First install the tools',
    JSON.stringify(t.selectionText()));

  const touch = (type, x, y) => {
    const e = new w.Event(type, { bubbles: true, cancelable: true });
    e.touches = type === 'touchend' ? [] : [{ clientX: x, clientY: y }];
    w.document.querySelector('#term').dispatchEvent(e);
  };
  const sheet = w.document.querySelector('#term-copy');
  check('the Copy key is the first one in the row, not off the end of it',
    w.document.querySelector('#term-keys button')?.dataset.act === 'copy');
  touch('touchstart', 20, 45);
  touch('touchend', 20, 45);
  await sleep(600);
  check('a quick tap does not open the copy sheet', sheet.classList.contains('hidden'));
  const before = inputs().length;
  touch('touchstart', 20, 45);
  await sleep(600);
  check('a finger held still opens the screen as selectable text',
    !sheet.classList.contains('hidden') && /Steps:/.test(w.document.querySelector('#term-copy-text').value));
  const sheetLinks = [...w.document.querySelectorAll('#term-copy-links a')].map((a) => a.href);
  check('…with the links on it, a hidden OSC 8 one too, by its real URL',
    sheetLinks.includes(hidden.uri) && sheetLinks.some((u) => u.endsWith('/end')), JSON.stringify(sheetLinks));
  touch('touchend', 20, 45);
  check('…and lifting it is not also a tap on the menu line under it', inputs().length === before);
  w.document.querySelector('#term-copy-close').click();
  touch('touchstart', 20, 45);
  touch('touchmove', 20, 120);
  await sleep(600);
  check('a finger that moves is scrolling, not a long-press', sheet.classList.contains('hidden'));
  touch('touchend', 20, 120);

  // 📎, or a drop: a PDF goes up under its own name, and its path is pasted.
  let upload = null;
  w.fetch = (u, options) => {
    upload = { url: new URL(u, 'https://box.test'), options };
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ path: '/tmp/p/paste-1-ab-My_Report.pdf' }) });
  };
  check('the key row has 📎, and its picker takes any file, not only images',
    !!w.document.querySelector('#term-keys [data-act="attach"]') && !w.document.querySelector('#term-file').accept);
  await t.pasteFiles([new w.File(['%PDF-1.4'], 'My Report.pdf', { type: 'application/pdf' })]);
  check('a PDF is uploaded with its name and type', upload?.url.pathname === '/api/term/paste'
    && upload.url.searchParams.get('name') === 'My Report.pdf' && upload.options.headers['Content-Type'] === 'application/pdf',
    upload && upload.url.href);
  check('…and its path is pasted for Claude to read', fake.pasted === '/tmp/p/paste-1-ab-My_Report.pdf ');
  w.close();
}

console.log('terminal page, its font');
{
  const html = readFileSync(join(here, 'public', 'term.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'term.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/term?embed=1&project=demo&slot=3' });
  const w = dom.window;
  const parent = { postMessage() {} };
  Object.defineProperty(w, 'parent', { get: () => parent });
  // A choice this browser made before: the page starts in it.
  w.localStorage.setItem('triplec.termFont', JSON.stringify({ family: 'JetBrains Mono', size: 15 }));
  let made = null;
  let fits = 0;
  w.Terminal = function Terminal(options) {
    made = this;
    Object.assign(this, {
      options: { ...options }, cols: 80, rows: 30,
      loadAddon() {}, open() {}, focus() {}, reset() {}, write() {},
      onData() {}, onBinary() {}, onBell() {}, onResize() {}, onRender() {},
      registerLinkProvider() {}, attachCustomKeyEventHandler() {}, hasSelection: () => false,
      parser: { registerOscHandler() {} },
    });
  };
  w.FitAddon = { FitAddon: function FitAddon() { this.fit = () => { fits++; }; } };
  w.ResizeObserver = function ResizeObserver() { this.observe = () => {}; };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.WebSocket = function FakeSocket() { this.readyState = 1; this.addEventListener = () => {}; this.send = () => {}; };
  w.WebSocket.OPEN = 1;
  w.fetch = () => Promise.resolve({ status: 204 });
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  const $ = (sel) => w.document.querySelector(sel);
  const saved = () => JSON.parse(w.localStorage.getItem('triplec.termFont') || 'null');

  check('the page boots without an error', errors.length === 0, errors.join('; '));
  check('it starts in the font this browser chose, the default stack behind it',
    /^"JetBrains Mono", ui-monospace/.test(made.options.fontFamily) && made.options.fontSize === 15, JSON.stringify(made.options));

  const menu = $('#term-font');
  check('the font menu starts closed', menu.classList.contains('hidden'));
  w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'font' }, origin: 'https://claude.example.com', source: parent }));
  check("the mux pane's Aa opens it", !menu.classList.contains('hidden'));
  w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'font' }, origin: 'https://evil.example', source: parent }));
  check('…and a message from another origin does nothing', !menu.classList.contains('hidden'));
  const family = $('#term-font-family');
  check('it shows the font in use', family.value === 'JetBrains Mono' && $('#term-font-size').textContent === '15px');

  const before = fits;
  menu.querySelector('[data-size="1"]').click();
  check('+ makes it a size larger, saved, and the screen refitted',
    made.options.fontSize === 16 && saved()?.size === 16 && fits > before, JSON.stringify(saved()));
  for (let i = 0; i < 40; i++) menu.querySelector('[data-size="1"]').click();
  check('…up to a limit', made.options.fontSize === 28);

  family.value = '';
  family.dispatchEvent(new w.Event('change'));
  check('choosing the default keeps the size and drops the family',
    made.options.fontFamily.startsWith('ui-monospace') && saved()?.family === '' && saved()?.size === 28, JSON.stringify(saved()));

  family.value = '<other>';
  family.dispatchEvent(new w.Event('change'));
  const custom = $('#term-font-custom');
  check('another font asks for its name', !custom.classList.contains('hidden'));
  custom.value = 'Iosevka"; } body { x';
  custom.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter' }));
  check('a typed name is used, with nothing that could break out of the quotes',
    saved()?.family === 'Iosevka  body  x' && made.options.fontFamily.startsWith('"Iosevka  body  x", ui-monospace'),
    JSON.stringify([saved(), made.options.fontFamily]));
  check('…and the menu then shows it chosen', family.value === 'Iosevka  body  x' && custom.classList.contains('hidden'));

  // Another pane of this browser changed it: this one follows.
  w.localStorage.setItem('triplec.termFont', JSON.stringify({ family: 'Menlo', size: 11 }));
  w.dispatchEvent(new w.StorageEvent('storage', { key: 'triplec.termFont' }));
  check('a change made in another pane is taken up here', /^"Menlo"/.test(made.options.fontFamily) && made.options.fontSize === 11);

  $('#term-font-reset').click();
  check('Default puts it back and forgets the choice',
    made.options.fontFamily.startsWith('ui-monospace') && made.options.fontSize === 13 && saved() === null);
  menu.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  check('Escape closes it', menu.classList.contains('hidden'));

  w.localStorage.setItem('triplec.termFont', '{not json');
  w.dispatchEvent(new w.StorageEvent('storage', { key: 'triplec.termFont' }));
  check('a spoilt saved value is the default, not an error', made.options.fontSize === 13 && errors.length === 0);
  w.close();
}

console.log('terminal page, on its own: the pane header\'s controls');
{
  const html = readFileSync(join(here, 'public', 'term.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'term.js'), 'utf8');
  const boot = (query) => {
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: `https://claude.example.com/chat/term?${query}` });
    const w = dom.window;
    w.Terminal = function Terminal() {
      Object.assign(this, {
        cols: 80, rows: 30, options: {},
        loadAddon() {}, open() {}, focus() {}, reset() {}, write() {}, paste() {},
        onData() {}, onBinary() {}, onBell() {}, onResize() {}, onRender() {},
        registerLinkProvider() {}, attachCustomKeyEventHandler() {}, hasSelection: () => false,
        parser: { registerOscHandler() {} },
      });
    };
    w.FitAddon = { FitAddon: function FitAddon() { this.fit = () => {}; } };
    w.ResizeObserver = function ResizeObserver() { this.observe = () => {}; };
    w.matchMedia = () => ({ matches: false, addEventListener() {} });
    const sockets = [];
    w.WebSocket = function FakeSocket(url) {
      Object.assign(this, { url, readyState: 1, sent: [], listeners: {} });
      this.addEventListener = (type, f) => { (this.listeners[type] ||= []).push(f); };
      this.send = (m) => this.sent.push(m);
      this.fire = (type, event = {}) => (this.listeners[type] || []).forEach((f) => f(event));
      sockets.push(this);
    };
    w.WebSocket.OPEN = 1;
    const calls = [];
    const answers = {
      '/api/projects': { projects: [{ name: 'demo', path: '/w/demo', sessions: [
        { sessionId: 'OLD', cwd: '/w/demo/.claude/worktrees/slot-3', mtime: 100, title: 'before the reset' },
        { sessionId: 'NEW', cwd: '/w/demo/.claude/worktrees/slot-3', mtime: 300, title: 'Exam prep' },
        { sessionId: 'MAIN', mtime: 900 },
      ] }] },
      '/api/slots': { slots: [{ n: 3, cwd: '/w/demo/.claude/worktrees/slot-3', resetAt: 200 }] },
      '/api/term/run': { ok: true, existed: true },
    };
    w.fetch = (url, options = {}) => {
      const u = new URL(url, 'https://claude.example.com');
      calls.push({ path: u.pathname, options });
      const body = answers[u.pathname];
      return Promise.resolve({ ok: Boolean(body), status: body ? 200 : 204, json: async () => body || {} });
    };
    const errors = [];
    w.addEventListener('error', (e) => errors.push(e.message));
    w.eval(js);
    sockets[0]?.fire('message', { data: JSON.stringify({ type: 'attached', session: 'claude-demo/slot-3', existed: true, dir: '/w/demo/.claude/worktrees/slot-3' }) });
    const act = (name) => w.document.querySelector(`.term-acts [data-act="${name}"]`);
    return { w, act, calls, errors };
  };

  {
    const { w, act, calls, errors } = boot('project=demo&slot=3');
    check('the page on its own boots without an error', errors.length === 0, errors.join('; '));
    const shown = ['kind', 'codex', 'shell', 'listen', 'attach', 'run'].filter((n) => act(n) && !act(n).hidden);
    check('on its own, the bar has the pane header\'s $ Shell, 🔊, 📎 and ❯…, and no way to a chat',
      shown.join(',') === 'shell,listen,attach,run', shown.join(','));
    const shell = new URL(act('shell').href);
    check('$ Shell links to this slot\'s shell', shell.pathname === '/chat/term'
      && shell.searchParams.get('project') === 'demo' && shell.searchParams.get('slot') === '3'
      && shell.searchParams.get('kind') === 'shell', act('shell').href);

    w.prompt = () => 'CLAUDE_X=1 claude --resume NEW';
    act('run').click();
    await sleep(20);
    const run = calls.find((c) => c.path === '/api/term/run');
    const sent = run && JSON.parse(run.options.body);
    check('❯… runs the line typed in this slot\'s terminal',
      sent?.project === 'demo' && sent?.slot === 3 && sent?.command === 'CLAUDE_X=1 claude --resume NEW', run?.options.body);

    let opened = null;
    w.cmoHost = { name: 'mux', open: (t) => { opened = t; return Promise.resolve(); } };
    act('listen').click();
    await sleep(10);
    check('🔊 opens Read aloud on this slot', opened?.cwd === '/w/demo/.claude/worktrees/slot-3' && opened?.sessionId === null,
      JSON.stringify(opened));
    w.close();
  }
  {
    const { act, w } = boot('project=demo&slot=3&kind=shell');
    const shown = ['kind', 'codex', 'shell', 'listen', 'attach', 'run'].filter((n) => !act(n).hidden);
    const back = new URL(act('kind').href);
    const codex = new URL(act('codex').href);
    check('a shell\'s bar has Claude and Codex to go back and 📎, nothing that needs an agent',
      shown.join(',') === 'kind,codex,attach' && act('kind').textContent === 'Claude' && act('codex').textContent === 'Codex'
        && back.pathname === '/chat/term' && !back.searchParams.has('kind') && !back.searchParams.has('agent'),
      `${shown.join(',')} ${act('kind').href}`);
    check('…and Codex goes to the slot\'s terminal asking for Codex',
      codex.pathname === '/chat/term' && !codex.searchParams.has('kind') && codex.searchParams.get('agent') === 'codex', act('codex').href);
    w.close();
  }
  const muxCss = readFileSync(join(here, 'public', 'mux.css'), 'utf8');
  check('a pane header\'s buttons never wrap or shrink, and $ Shell is as wide as its words',
    /\.mux-pane-btn \{[^}]*flex: 0 0 auto;[^}]*white-space: nowrap;/.test(muxCss)
      && /\.mux-pane-btn\[data-act="shell"\] \{ width: auto;/.test(muxCss));
}

console.log('terminal panes in the mux');
{
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const path = '/workspace/projects/demo';
  const slotCwd = (n) => `${path}/.claude/worktrees/slot-${n}`;
  const calls = [];
  let status = { state: 'idle', worktree: null, title: null };
  w.fetch = (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET' });
    const reply = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (String(url).startsWith('/api/projects')) return reply({ projects: [{ name: 'demo', path, sessions: [] }] });
    if (String(url).startsWith('/api/slots/prepare')) {
      return reply({ ok: true, cwd: slotCwd(JSON.parse(options.body).slot), base: 'main', fetched: false, refreshed: true });
    }
    if (String(url).startsWith('/api/slots')) {
      return reply({ name: 'demo', path, enabled: true, rootTerminal: false, slots: Array.from({ length: 8 }, (_, i) => ({
        n: i + 1, cwd: slotCwd(i + 1), created: true, branch: `slot-${i + 1}`, dirty: 0, unpushed: 0,
        sessions: [], busy: false, held: i === 1, elsewhere: i === 1 ? 1 : 0, terminal: i === 1,
      })) });
    }
    if (String(url).startsWith('/api/claude-status')) return reply(status);
    return reply({ sessions: [] });
  };
  w.Notification = undefined;
  w.localStorage.setItem('triplec-mux', JSON.stringify({
    layout: 2, expanded: ['demo'],
    // Saved before terminals existed — no `kind` on the pane — and so a chat, which
    // was removed on 2026-12-17.
    panes: [{ project: 'demo', slot: 4, cwd: slotCwd(4), sessionId: 's4', title: 'old chat' }],
  }));
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  await sleep(100);
  const mux = w.__muxForTest;
  const doc = w.document;

  check('the mux boots', errors.length === 0, errors.join('; '));
  check('a layout from before terminals loads as that slot\'s terminal, the chat being gone',
    mux.state.panes[0].kind === 'terminal' && new URL(mux.state.panes[0].frame.src).pathname === '/chat/term'
      && new URL(mux.state.panes[0].frame.src).searchParams.get('slot') === '4', mux.state.panes[0].frame?.src);
  const row2 = doc.querySelector(`.mux-slot[data-cwd="${slotCwd(2)}"]`);
  check('a slot with a terminal session says so, and is not "somewhere else"',
    /terminal/.test(row2?.querySelector('.mux-slot-facts')?.textContent || '')
      && !/another terminal/.test(row2?.querySelector('.mux-slot-facts')?.textContent || '') && row2.classList.contains('is-live'),
    row2?.outerHTML.slice(0, 400));

  // Clicking that row joins its terminal: no prepare, no question.
  w.confirm = () => { throw new Error('asked'); };
  row2.querySelector('.mux-slot-main').click();
  await sleep(20);
  const pane0 = mux.state.panes[0];
  const src = new URL(pane0.frame.src);
  check('a running terminal is joined, in a terminal frame',
    pane0.kind === 'terminal' && src.pathname === '/chat/term' && src.searchParams.get('slot') === '2' && src.searchParams.get('embed') === '1',
    pane0.frame.src);
  check('…without refreshing its slot', !calls.some((c) => c.url === '/api/slots/prepare'));
  check('a terminal frame gets no microphone', !/microphone/.test(pane0.frame.allow), pane0.frame.allow);

  // New panes as terminals, then + on the project: a free clean slot, prepared first.
  doc.querySelector('[data-kind="terminal"]').click();
  mux.focusPane(1);
  await mux.newInFreeSlot('demo');
  await sleep(20);
  const pane1 = mux.state.panes[1];
  check('with "New: Terminal", + prepares a free slot and opens its terminal',
    calls.some((c) => c.url === '/api/slots/prepare') && pane1.kind === 'terminal' && pane1.slot === 1, JSON.stringify({ kind: pane1.kind, slot: pane1.slot }));
  check('the choice is remembered', JSON.parse(w.localStorage.getItem('triplec-mux')).newKind === 'terminal');
  check('…and a terminal starts Claude unless Codex is chosen',
    pane1.agent === 'claude' && !new URL(pane1.frame.src).searchParams.has('agent'), pane1.frame.src);

  doc.querySelector('[data-kind="terminal"][data-agent="codex"]').click();
  check('"New: Codex" is a terminal that starts Codex, and is what is shown as chosen',
    mux.state.newKind === 'terminal' && mux.state.newAgent === 'codex'
      && doc.querySelector('[data-agent="codex"]').classList.contains('active')
      && !doc.querySelector('[data-agent="claude"]').classList.contains('active'));
  await mux.newInFreeSlot('demo');
  await sleep(20);
  const codexPane = mux.state.panes[1];
  check('…so + opens a terminal frame asking for Codex',
    codexPane.kind === 'terminal' && codexPane.agent === 'codex' && new URL(codexPane.frame.src).searchParams.get('agent') === 'codex',
    JSON.stringify({ kind: codexPane.kind, agent: codexPane.agent, slot: codexPane.slot, src: codexPane.src, focus: mux.state.focus }));
  check('…titled for it', /Codex in a terminal/.test(codexPane.el.querySelector('.mux-pane-title').textContent));
  const stored = JSON.parse(w.localStorage.getItem('triplec-mux'));
  check('…and both the choice and the pane\'s agent are remembered',
    stored.newAgent === 'codex' && stored.panes[1].agent === 'codex', JSON.stringify(stored.panes[1]));
  w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-term', type: 'term-state', status: 'attached', text: 'rejoined', agent: 'claude' },
    origin: 'https://claude.example.com', source: codexPane.frame.contentWindow,
  }));
  check('a pane that rejoined a running Claude says Claude, whatever it asked for',
    codexPane.agent === 'claude' && JSON.parse(w.localStorage.getItem('triplec-mux')).panes[1].agent === 'claude', codexPane.agent);
  doc.querySelector('[data-kind="terminal"][data-agent="claude"]').click();

  // The ring, from the bell and from the transcript.
  const fromTerm = (frameWin, data) => w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-term', ...data }, origin: 'https://claude.example.com', source: frameWin,
  }));
  fromTerm(pane0.frame.contentWindow, { type: 'term-bell' });
  check('a bell in an unwatched terminal lights its ring', pane0.attention && /^\(1\) /.test(doc.title), doc.title);
  mux.focusPane(0);
  check('looking at it clears it', !pane0.attention);
  mux.focusPane(1);
  status = { state: 'working', worktree: null, title: 'fix the flaky test' };
  await mux.pollTerminals();
  check('a terminal whose Claude is working reads as working', pane0.busy && pane0.title === 'fix the flaky test');
  status = { state: 'idle', worktree: null, title: 'fix the flaky test' };
  await mux.pollTerminals();
  check('and when it stops, unwatched, its ring lights', !pane0.busy && pane0.attention);

  check('a terminal pane has 📎', !pane0.el.querySelector('[data-act="attach"]').hidden);
  check('the layout saves each pane\'s kind', JSON.parse(w.localStorage.getItem('triplec-mux')).panes[1].kind === 'terminal');

  // A bare shell on a slot: from the row's $, beside a running Claude, asking nothing.
  w.confirm = () => { throw new Error('asked'); };
  const beforeShell = calls.length;
  mux.focusPane(0);
  doc.querySelector(`.mux-slot[data-cwd="${slotCwd(2)}"] .mux-shell`).click();
  await sleep(20);
  const shellSrc = new URL(pane0.frame.src);
  check("a slot row's $ opens a shell in the focused pane",
    pane0.kind === 'shell' && shellSrc.pathname === '/chat/term' && shellSrc.searchParams.get('kind') === 'shell'
      && shellSrc.searchParams.get('slot') === '2', pane0.frame.src);
  check('…without preparing the slot or asking about the Claude in it',
    !calls.slice(beforeShell).some((c) => c.url === '/api/slots/prepare'));
  check("…and its header offers the Claude running there, not a chat, and nothing that is Claude's",
    pane0.el.querySelector('[data-act="kind"]').textContent === 'Claude'
      && pane0.el.querySelector('[data-act="codex"]').hidden
      && pane0.el.querySelector('[data-act="run"]').hidden && pane0.el.querySelector('[data-act="listen"]').hidden
      && pane0.el.querySelector('[data-act="shell"]').hidden);
  check('…but a shell still takes a file', !pane0.el.querySelector('[data-act="attach"]').hidden);
  pane0.el.querySelector('[data-act="kind"]').click();
  await sleep(20);
  check("the header switch puts the slot's Claude terminal back",
    pane0.kind === 'terminal' && !new URL(pane0.frame.src).searchParams.has('kind'), pane0.frame.src);
  pane0.el.querySelector('[data-act="shell"]').click();
  await sleep(20);
  check("a terminal pane's $ Shell puts the slot's shell in it", pane0.kind === 'shell' && pane0.slot === 2);

  // A shell where no agent runs offers both, and Codex starts Codex.
  doc.querySelector(`.mux-slot[data-cwd="${slotCwd(5)}"] .mux-shell`).click();
  await sleep(20);
  check('a shell in a slot with no agent offers Claude and Codex',
    pane0.kind === 'shell' && pane0.slot === 5 && pane0.el.querySelector('[data-act="kind"]').textContent === 'Claude'
      && !pane0.el.querySelector('[data-act="kind"]').hidden && !pane0.el.querySelector('[data-act="codex"]').hidden);
  pane0.el.querySelector('[data-act="codex"]').click();
  await sleep(20);
  check("…and its Codex puts the slot's terminal back, starting Codex",
    pane0.kind === 'terminal' && pane0.agent === 'codex' && new URL(pane0.frame.src).searchParams.get('agent') === 'codex', pane0.frame?.src);
  check('a terminal pane has no way to a chat', pane0.el.querySelector('[data-act="kind"]').hidden
    && pane0.el.querySelector('[data-act="codex"]').hidden && !pane0.el.querySelector('[data-act="new"]'));
  w.close();
}

await rm(root, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
process.exit(0);
