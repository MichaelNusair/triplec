/**
 * Tests for the mux surface and the worktree slots under it.
 *
 * Three layers, because each can fail on its own and quietly:
 *
 *   1. slots.js, against real repositories in a temp directory. A slot is a git
 *      worktree, and the promise is that preparing one never loses work — a fast-
 *      forward or nothing. That is only proved by real commits and real edits.
 *   2. session-manager's use of it: projects arrive with eight slots, and removing a
 *      project refuses while a slot holds uncommitted work, since the delete takes
 *      the slots with it and nothing commits them.
 *   3. The mux page, in jsdom. What has to hold is that a pane is a frame on the
 *      slot's terminal (so any other device or `cc` joins the same session), that a
 *      turn ending unwatched lights the ring, that closing a pane stops nothing,
 *      and that the chat it once offered is gone.
 *
 * Run: node chat-service/mux-test.js
 */
import { execFile } from 'child_process';
import { mkdtemp, mkdir, writeFile, readFile, stat, rm, realpath, symlink } from 'fs/promises';
import { readFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { JSDOM } from 'jsdom';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

const root = await realpath(await mkdtemp(join(tmpdir(), 'triplec-mux-')));
const remotes = await realpath(await mkdtemp(join(tmpdir(), 'triplec-mux-remotes-')));

// session-manager reads these at import time, so they are set before it loads.
process.env.PROJECTS_ROOT = root;
// The standing slots, which is the older of the two ways; the other has its own part below.
process.env.TRIPLEC_MUX_SLOT_TERMINALS = '1';
process.env.CLAUDE_HOME = join(root, '.claude-home');
process.env.GIT_AUTHOR_NAME = 'Test';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = 'Test';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

const slots = await import('./slots.js');
const { SessionManager } = await import('./session-manager.js');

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

const git = async (cwd, ...args) =>
  (await execFileAsync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
const exists = async (path) => Boolean(await stat(path).catch(() => null));

/** A project with one commit, pushed to a bare remote so `origin/main` exists. */
async function makeProject(name, { remote = true } = {}) {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  await git(path, 'init', '-q', '-b', 'main');
  await writeFile(join(path, 'README.md'), `# ${name}\n`);
  await git(path, 'add', '-A');
  await git(path, 'commit', '-q', '-m', 'first');
  if (remote) {
    const bare = join(remotes, `${name}.git`);
    await execFileAsync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    await git(path, 'remote', 'add', 'origin', bare);
    await git(path, 'push', '-q', '-u', 'origin', 'main');
    await git(path, 'remote', 'set-head', 'origin', 'main');
  }
  return path;
}

console.log('slots.js');
{
  check('parseSlot accepts 1..10 only',
    slots.parseSlot(1) === 1 && slots.parseSlot('10') === 10 && slots.parseSlot(0) === null
      && slots.parseSlot(11) === null && slots.parseSlot('1; rm -rf') === null && slots.parseSlot(2.5) === null);

  const plain = join(root, 'not-a-repo');
  await mkdir(plain, { recursive: true });
  const none = await slots.ensureSlots(plain);
  check('a directory with no repository gets no slots, and no error', none.skipped === true && !(await exists(join(plain, '.claude'))));

  const empty = join(root, 'empty-repo');
  await mkdir(empty, { recursive: true });
  await git(empty, 'init', '-q', '-b', 'main');
  check('a repository with no commit gets no slots', (await slots.ensureSlots(empty)).skipped === true);

  const p = await makeProject('alpha');
  const made = await slots.ensureSlots(p);
  check('ten slots are created', made.ok && made.created === 10, JSON.stringify(made));
  const branches = (await git(p, 'branch', '--format=%(refname:short)')).split('\n').sort();
  check('each slot is on its own branch', ['main', ...Array.from({ length: 10 }, (_, i) => `slot-${i + 1}`)]
    .sort().every((b) => branches.includes(b)), branches.join(','));
  check('the slots are where projectPlaces looks for worktrees',
    await exists(join(p, '.claude', 'worktrees', 'slot-3', 'README.md')));
  check("the main checkout's status is clean — the slots are excluded, not untracked",
    (await git(p, 'status', '--porcelain')) === '');
  check('the exclusion is in .git/info/exclude, not in the repository',
    (await readFile(join(p, '.git', 'info', 'exclude'), 'utf8')).includes('/.claude/worktrees/')
      && !(await exists(join(p, '.gitignore'))));
  check('a second call creates nothing', (await slots.ensureSlots(p)).created === 0);

  // A slot whose worktree was removed but whose branch kept a commit.
  const s2 = slots.slotPath(p, 2);
  await writeFile(join(s2, 'work.txt'), 'from slot 2\n');
  await git(s2, 'add', '-A');
  await git(s2, 'commit', '-q', '-m', 'slot 2 work');
  await git(p, 'worktree', 'remove', s2);
  const again = await slots.ensureSlot(p, 2);
  check('a removed slot comes back on its old branch, with its commit',
    again.ok && again.created && (await exists(join(s2, 'work.txt'))), JSON.stringify(again));

  // Main moves on; a clean slot follows it, a dirty one and one with its own commit do not.
  const upstream = join(root, 'alpha-other-clone');
  await execFileAsync('git', ['clone', '-q', join(remotes, 'alpha.git'), upstream]);
  await writeFile(join(upstream, 'new.txt'), 'upstream\n');
  await git(upstream, 'add', '-A');
  await git(upstream, 'commit', '-q', '-m', 'upstream moved');
  await git(upstream, 'push', '-q', 'origin', 'main');

  const fresh = await slots.prepareSlot(p, 1);
  check('a clean slot is fetched and fast-forwarded to origin/main',
    fresh.ok && fresh.fetched && fresh.refreshed && !fresh.kept && (await exists(join(slots.slotPath(p, 1), 'new.txt'))),
    JSON.stringify(fresh));

  const s3 = slots.slotPath(p, 3);
  await writeFile(join(s3, 'README.md'), '# half-written\n');
  const dirty = await slots.prepareSlot(p, 3);
  check('a slot with uncommitted edits is left exactly as it is',
    dirty.ok && !dirty.refreshed && /uncommitted/.test(dirty.kept || '')
      && (await readFile(join(s3, 'README.md'), 'utf8')) === '# half-written\n'
      && !(await exists(join(s3, 'new.txt'))), JSON.stringify(dirty));

  const own = await slots.prepareSlot(p, 2);
  check('a slot with a commit of its own is not moved',
    own.ok && !own.refreshed && /commit/.test(own.kept || '') && (await exists(join(s2, 'work.txt'))),
    JSON.stringify(own));

  const local = await makeProject('no-remote', { remote: false });
  await slots.ensureSlots(local);
  await writeFile(join(local, 'later.txt'), 'later\n');
  await git(local, 'add', '-A');
  await git(local, 'commit', '-q', '-m', 'later');
  const offline = await slots.prepareSlot(local, 1);
  check('a project with no remote refreshes to its own branch',
    offline.ok && offline.refreshed && !offline.fetched && (await exists(join(slots.slotPath(local, 1), 'later.txt'))),
    JSON.stringify(offline));

  const listed = await slots.listSlots(p, {
    others: [{ pid: 1, cwd: join(slots.slotPath(p, 5), 'src') }],
  });
  const at = (n) => listed.slots.find((s) => s.n === n);
  check('listSlots reports all ten', listed.enabled && listed.slots.length === 10);
  // This service runs no agents since the chat went: `sessions` and `busy` stay in
  // the shape, empty, and whether a terminal is working is its pane's to say.
  check('no slot carries a conversation of this service\'s own', listed.slots.every((s) => !s.busy && s.sessions.length === 0));
  check('a slot with a process from another surface is held, and says where', at(5).held && at(5).elsewhere === 1 && !at(5).busy);
  check('a free slot is neither', !at(6).held && !at(6).busy);
  check('a dirty slot says how much is in it', at(3).dirty === 1);

  // Polls share one git scan per slot for a few seconds, so tabs on several devices
  // do not each run `git status` over a big repository. Anything that changes a
  // slot goes through slotState directly and drops the shared answer.
  await writeFile(join(slots.slotPath(p, 3), 'second.txt'), 'more\n');
  const [pollA, pollB] = await Promise.all([slots.listSlots(p), slots.listSlots(p)]);
  check('polls a moment apart share one answer for a slot',
    pollA.slots.find((s) => s.n === 3).dirty === 1 && pollB.slots.find((s) => s.n === 3).dirty === 1);
  slots.forgetSharedSlotStates();
  check('a forgotten answer is scanned again', (await slots.listSlots(p)).slots.find((s) => s.n === 3).dirty === 2);
  await writeFile(join(slots.slotPath(p, 8), 'scratch.txt'), 'x\n');
  await slots.prepareSlot(p, 8, { fetch: false });
  check('preparing a slot drops its shared answer', (await slots.listSlots(p)).slots.find((s) => s.n === 8).dirty === 1);
  await rm(join(slots.slotPath(p, 3), 'second.txt'));
  await rm(join(slots.slotPath(p, 8), 'scratch.txt'));
  slots.forgetSharedSlotStates();

  // `/exit` in a slot's terminal resets it: refreshed as prepareSlot would, and
  // marked with the time, outside the checkout.
  const reset = await slots.resetSlot(p, 7, { fetch: false });
  check('resetSlot refreshes the slot and says when', reset.ok && Number.isFinite(reset.resetAt), JSON.stringify(reset));
  const afterReset = await slots.listSlots(p);
  check('listSlots reports when a slot was reset', afterReset.slots.find((s) => s.n === 7).resetAt === reset.resetAt
    && afterReset.slots.find((s) => s.n === 6).resetAt === null);
  check("the reset mark is not in the slot's git status",
    (await git(slots.slotPath(p, 7), 'status', '--porcelain')) === '');

  const cwds = await slots.claudeCwds({ proc: join(root, 'no-proc-here') });
  check('the process scan survives a /proc it cannot read', Array.isArray(cwds) && cwds.length === 0);

  // Either agent holds a slot: Claude, or Codex — its native binary, or the node
  // wrapper npm installs in front of it. Anything else does not.
  const fakeProc = join(root, 'fake-proc');
  const procs = {
    101: ['/home/u/.local/bin/claude', '--resume', 'x'],
    102: ['/usr/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex', '--dangerously-bypass-approvals-and-sandbox'],
    103: ['node', '/usr/bin/codex'],
    104: ['vim', 'codex.md'],
    // Codex's background server, which outlives its terminal: not an agent in the slot.
    105: ['/home/u/.codex/packages/app-server-daemon/releases/0.179.0/bin/codex', 'app-server', '--listen', 'unix://', '--managed-daemon'],
  };
  for (const [pid, argv] of Object.entries(procs)) {
    await mkdir(join(fakeProc, pid), { recursive: true });
    await writeFile(join(fakeProc, pid, 'cmdline'), `${argv.join('\0')}\0`);
    await symlink(slots.slotPath(p, Number(pid) - 100), join(fakeProc, pid, 'cwd'));
  }
  const agents = (await slots.claudeCwds({ proc: fakeProc })).map((c) => c.pid).sort();
  const kinds = (await slots.agentProcesses({ proc: fakeProc })).sort((a, b) => a.pid - b.pid).map((c) => c.agent).join();
  check('…and each says which of the two it is', kinds === 'claude,codex,codex', kinds);
  check('a slot running Codex reads as held, as one running Claude does, and its background server does not', JSON.stringify(agents) === '[101,102,103]', JSON.stringify(agents));
}

console.log('session-manager');
{
  const manager = new SessionManager();
  const created = await manager.createProject('fresh-one');
  const step = created.steps.find((s) => s.step === 'slots');
  check('a new project arrives with its ten slots', step?.ok && step.created === 10, JSON.stringify(created.steps));

  const status = await manager.slots('alpha');
  check('the slots route reports a project\'s slots', status.enabled && status.slots.length === 10);

  const prepared = await manager.prepareSlot('alpha', 6);
  check('prepareSlot through the manager answers with the directory to start in',
    prepared.ok && prepared.cwd === slots.slotPath(join(root, 'alpha'), 6));
  let refused = null;
  try {
    await manager.prepareSlot('alpha', 12);
  } catch (err) {
    refused = err;
  }
  check('an out-of-range slot is refused', /slot must be/.test(refused?.message || ''));
  refused = null;
  try {
    await manager.prepareSlot('../etc', 1);
  } catch (err) {
    refused = err;
  }
  check('a project name that is a path is refused', Boolean(refused));

  // alpha's slot-3 still holds the uncommitted README edit from above.
  const before = await manager.projectStatus('alpha');
  check('project status names a slot with uncommitted work',
    before.worktrees.some((w) => w.name === 'slot-3' && w.dirty === 1), JSON.stringify(before.worktrees));
  let blocked = null;
  try {
    await manager.removeProject('alpha');
  } catch (err) {
    blocked = err;
  }
  check('removing a project refuses while a slot holds uncommitted work',
    blocked?.blocked && /slot-3/.test(blocked.message), blocked?.message);
  check('…and the project is still there', await exists(join(root, 'alpha', '.claude', 'worktrees', 'slot-3', 'README.md')));
}

console.log('mux page');
{
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const calls = [];
  const projectPath = '/workspace/projects/demo';
  const slotCwd = (n) => `${projectPath}/.claude/worktrees/slot-${n}`;
  let status = { state: 'idle', worktree: null, title: null };
  let renameFails = false;
  w.fetch = (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body });
    const reply = (body, code = 200) => Promise.resolve({ ok: code < 400, status: code, json: () => Promise.resolve(body) });
    if (String(url).startsWith('/api/projects')) {
      return reply({ projects: [{ name: 'demo', path: projectPath, sessions: [
        { sessionId: 'old-2', cwd: slotCwd(2), worktree: 'slot-2', title: 'slot two chat', mtime: 5 },
      ] }] });
    }
    if (url === '/api/claude-rename' && renameFails) return reply({ error: 'no' }, 400);
    if (String(url).startsWith('/api/slots/prepare')) {
      const { slot } = JSON.parse(options.body);
      return reply({ ok: true, cwd: slotCwd(slot), base: 'origin/main', fetched: true, refreshed: true, kept: null, branch: `slot-${slot}` });
    }
    if (String(url).startsWith('/api/slots')) {
      return reply({ name: 'demo', path: projectPath, enabled: true, slots: Array.from({ length: 8 }, (_, i) => ({
        n: i + 1, name: `slot-${i + 1}`, cwd: slotCwd(i + 1), created: true, branch: `slot-${i + 1}`,
        dirty: i === 0 ? 2 : 0, unpushed: 0, sessions: [], busy: false, held: i === 1, elsewhere: 0,
      })) });
    }
    // Slot 3's Claude is the one this drives; every other terminal is idle and untitled.
    if (String(url).startsWith('/api/claude-status')) {
      return reply(String(url).includes(encodeURIComponent(slotCwd(3))) ? status : { state: 'idle', worktree: null, title: null });
    }
    return reply({});
  };
  w.Notification = undefined;
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2, expanded: ['demo'] }));
  w.eval(js);
  await new Promise((r) => setTimeout(r, 100));
  const mux = w.__muxForTest;
  const doc = w.document;

  check('the mux boots without an error', errors.length === 0 && Boolean(mux), errors.join('; '));
  check('two empty panes for the two-pane layout', doc.querySelectorAll('.mux-pane').length === 2
    && doc.querySelectorAll('.mux-placeholder').length === 2);
  check('the sidebar lists the main checkout and eight slots',
    doc.querySelectorAll('.mux-project[data-project="demo"] .mux-slot').length === 9);
  check("a slot's last conversation is what its row says",
    doc.querySelector(`.mux-slot[data-cwd="${slotCwd(2)}"] .mux-slot-title`)?.textContent === 'slot two chat');
  check('nothing asks for /api/live, which went with the chat', !calls.some((c) => c.url.startsWith('/api/live')));

  // "+" on the project: a free slot, preferring a clean one. Slot 1 is dirty and slot
  // 2 is held, so slot 3 it is.
  await mux.newInFreeSlot('demo');
  await new Promise((r) => setTimeout(r, 20));
  const prep = calls.find((c) => c.url === '/api/slots/prepare');
  check('a new pane prepares the first free, clean slot', prep && JSON.parse(prep.body).slot === 3, prep?.body);
  const frame = doc.querySelector('.mux-pane iframe');
  const src = new URL(frame?.src || 'x:', 'https://claude.example.com');
  check("the pane is that slot's terminal, embedded",
    src.pathname === '/chat/term' && src.searchParams.get('embed') === '1' && src.searchParams.get('slot') === '3', frame?.src);
  check('the frame may use the clipboard, and nothing else', frame?.allow === 'clipboard-read; clipboard-write', frame?.allow);
  const pane0 = mux.state.panes[0];
  check('the layout saves it as a terminal', JSON.parse(w.localStorage.getItem('triplec-mux')).panes[0].kind === 'terminal');

  // Slot 2's terminal in pane 2, then a turn ends in pane 1 while pane 2 has focus.
  mux.openIn(1, { kind: 'terminal', project: 'demo', slot: 2, cwd: slotCwd(2), title: 'slot two chat' });
  check('opening a slot does not refresh it', calls.filter((c) => c.url === '/api/slots/prepare').length === 1);
  const fromTerm = (data, source, origin = 'https://claude.example.com') => w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-term', ...data }, origin, source,
  }));
  status = { state: 'working', worktree: null, title: 'fix the build' };
  await mux.pollTerminals();
  check('a terminal whose Claude is working reads as working', pane0.busy);
  status = { state: 'idle', worktree: null, title: 'fix the build' };
  await mux.pollTerminals();
  check('a turn that ends in an unfocused pane lights its ring', pane0.attention && pane0.el.classList.contains('attention'));
  check('…and the slot row in the sidebar', doc.querySelector(`.mux-slot[data-cwd="${slotCwd(3)}"]`)?.classList.contains('is-attention'));
  check('…and the tab title counts it', /^\(1\) /.test(doc.title), doc.title);
  check('the pane takes the title its conversation has', pane0.el.querySelector('.mux-pane-title').textContent === 'fix the build');

  // Renaming, by typing over the title.
  {
    const label = pane0.el.querySelector('.mux-pane-title');
    const field = () => pane0.el.querySelector('.mux-pane-rename');
    const renames = () => calls.filter((c) => c.url === '/api/claude-rename');
    const type = (text, key) => {
      label.click();
      field().value = text;
      field().dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true }));
    };
    label.click();
    check('a title whose conversation is not known yet cannot be renamed', !field());
    status = { state: 'idle', worktree: null, title: 'fix the build', sessionId: 'talk-3' };
    await mux.pollTerminals();
    label.click();
    check('clicking the title makes it a field holding the name', field()?.value === 'fix the build' && label.hidden);
    field().dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    type('  ', 'Enter');
    check('Escape and an empty name change nothing', !field() && !label.hidden && !renames().length && label.textContent === 'fix the build');
    type('Billing  fix', 'Enter');
    await new Promise((r) => setTimeout(r, 20));
    check('Enter renames that conversation, once', renames().length === 1
      && renames()[0].body === JSON.stringify({ cwd: slotCwd(3), sessionId: 'talk-3', title: 'Billing fix' }), renames()[0]?.body);
    check('…and the pane and the sidebar say so', label.textContent === 'Billing fix'
      && doc.querySelector(`.mux-slot[data-cwd="${slotCwd(3)}"] .mux-slot-title`).textContent === 'Billing fix');
    renameFails = true;
    type('Nope', 'Enter');
    await new Promise((r) => setTimeout(r, 20));
    check('a rename the server refuses puts the old name back', label.textContent === 'Billing fix');
    status = { state: 'idle', worktree: null, title: 'fix the build', sessionId: 'talk-3' };
    await mux.pollTerminals();
  }

  // Full screen: the pane fills the window in place, and ‹ Back (or the browser's
  // Back) returns to the grid without either frame reloading.
  const full = pane0.el.querySelector('[data-act="full"]');
  const back = pane0.el.querySelector('[data-act="back"]');
  check('a pane with something in it has a full-screen button, and no Back yet', !full.hidden && back.hidden);
  const frameBefore = pane0.frame;
  const historyBefore = w.history.length;
  full.click();
  check('full screen fills the window with that pane and shows Back',
    pane0.el.classList.contains('full') && doc.body.classList.contains('pane-full') && !back.hidden && full.hidden);
  check('…without reloading its frame', pane0.frame === frameBefore && pane0.el.contains(frameBefore));
  check('…and leaves a history entry, so the browser\'s Back closes it', w.history.length === historyBefore + 1
    && w.history.state?.muxFull === true);
  mux.focusPane(1);
  check('focusing another pane hands it the screen', mux.state.full === mux.state.panes[1]
    && mux.state.panes[1].el.classList.contains('full') && !pane0.el.classList.contains('full'));
  mux.focusPane(0);
  // jsdom runs a history traversal as a task of its own, later by however long the
  // machine is busy: a fixed 20 ms wait failed whenever the suites ran side by side.
  // So wait for the popstate it ends in, then a turn for mux.js's own listener.
  const popped = () => new Promise((r) => {
    const timer = setTimeout(r, 5000);
    w.addEventListener('popstate', () => { clearTimeout(timer); setTimeout(r, 0); }, { once: true });
  });
  let traversed = popped();
  back.click();
  await traversed;
  check('Back returns to the grid', !pane0.el.classList.contains('full') && !doc.body.classList.contains('pane-full')
    && mux.state.full === null && full.hidden === false && back.hidden);
  check('…and takes back its history entry', w.history.state?.muxFull !== true);
  full.click();
  traversed = popped();
  w.history.back();
  await traversed;
  check("the browser's Back closes full screen too", mux.state.full === null && !doc.body.classList.contains('pane-full'));
  mux.state.panes[1].el.querySelector('[data-act="full"]').click();
  mux.closePane(1);
  check('closing the full-screen pane ends full screen', mux.state.full === null && !doc.body.classList.contains('pane-full'));
  await new Promise((r) => setTimeout(r, 20));
  mux.openIn(1, { kind: 'terminal', project: 'demo', slot: 2, cwd: slotCwd(2), title: 'slot two chat' });
  mux.focusPane(1, { input: false });

  // Alt+I on the mux's own page: the focused terminal's message box.
  const told = [];
  const frameWindow = mux.state.panes[1].frame.contentWindow;
  const realPost = frameWindow.postMessage;
  frameWindow.postMessage = (m) => told.push(m.type);
  const altI = new w.KeyboardEvent('keydown', { code: 'KeyI', key: 'ˆ', altKey: true, cancelable: true });
  doc.dispatchEvent(altI);
  check('Alt+I opens the message box of the focused terminal', told.join() === 'compose' && altI.defaultPrevented, told.join());
  doc.dispatchEvent(new w.KeyboardEvent('keydown', { code: 'KeyA', key: 'a', metaKey: true, shiftKey: true, cancelable: true }));
  check('…and so does Cmd+Shift+A', told.join() === 'compose,compose', told.join());
  frameWindow.postMessage = realPost;

  // The voice button: the editor overlay's sheet, aimed at this pane's slot.
  check('the mux declares itself to the overlay before it loads', w.cmoHost?.name === 'mux');
  check('mux.html loads the overlay from /chat/, after mux.js',
    /<script src="\/chat\/mux\.js"><\/script>[\s\S]*<script src="\/chat\/mobile-overlay\.js" defer><\/script>/.test(html));
  const opened = [];
  w.cmoHost.open = (target) => { opened.push(target); return Promise.resolve(); };
  pane0.el.querySelector('[data-act="listen"]').click();
  check('a terminal pane\'s voice button asks about its slot, pinning no conversation',
    opened.at(-1)?.cwd === slotCwd(3) && opened.at(-1)?.sessionId === null, JSON.stringify(opened));

  // A message from another origin is ignored; one from the chat that used to be in
  // a pane is not a pane's any more.
  fromTerm({ type: 'term-bell' }, pane0.frame.contentWindow, 'https://evil.example');
  check('a message from another origin is ignored', !pane0.attention);
  fromTerm({ type: 'term-bell' }, pane0.frame.contentWindow);
  check('a bell from the terminal in an unwatched pane lights it', pane0.attention);
  w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-chat', type: 'pane-focus' }, origin: 'https://claude.example.com', source: pane0.frame.contentWindow,
  }));
  check('the chat\'s old messages are not listened to', pane0.attention && mux.state.focus === 1);

  // Clicking into the pane, which the frame reports, is looking at it.
  fromTerm({ type: 'pane-focus' }, pane0.frame.contentWindow);
  check('focusing the pane clears the ring and the count', !pane0.attention && !/^\(\d+\) /.test(doc.title)
    && mux.state.focus === 0);

  // Work happens in the slots. The main checkout is for looking at, and for
  // read-only work with an agent.
  const rootRow = doc.querySelector(`.mux-slot[data-cwd="${projectPath}"]`);
  check('the main checkout row is marked for read-only work, with a + that opens a terminal',
    rootRow?.classList.contains('view-only') && /terminal/i.test(rootRow.querySelector('.mux-add')?.title || '')
      && /read-only work/.test(rootRow.querySelector('.mux-slot-name').textContent), rootRow?.innerHTML);
  const prepares = calls.filter((c) => c.url === '/api/slots/prepare').length;
  await mux.startIn(1, 'demo', { n: 0, cwd: projectPath, created: true, sessions: [] }, 'terminal');
  const mainPane = mux.state.panes[1];
  check('a terminal starts there, with nothing to prepare',
    calls.filter((c) => c.url === '/api/slots/prepare').length === prepares
      && mainPane.kind === 'terminal' && mainPane.cwd === projectPath && mainPane.slot === 0, JSON.stringify({ kind: mainPane.kind, cwd: mainPane.cwd }));
  check('and its pane says the main checkout is for reading, not building',
    /for reading and questions/.test(mainPane.el.querySelector('.mux-pane-note').textContent)
      && !mainPane.el.querySelector('.mux-pane-note').classList.contains('hidden'));
  check('its frame is the project\'s own terminal session', /[?&]slot=0(&|$)/.test(mainPane.frame?.src || ''), mainPane.frame?.src);
  check('no chat is offered anywhere: not for new panes, not in a pane\'s header',
    !doc.querySelector('.mux-kinds [data-kind="chat"]') && Boolean(doc.querySelector('.mux-kinds [data-agent="codex"]'))
      && !pane0.el.querySelector('[data-act="new"]') && !pane0.el.querySelector('.mux-pane-deprecated'));
  mux.openIn(1, { kind: 'terminal', project: 'demo', slot: 2, cwd: slotCwd(2), title: 'slot two chat' });
  check('the terminal is what a + opens, unless chosen otherwise', mux.state.newKind === 'terminal');

  // A slot reset after its last conversation is not called by that conversation.
  mux.state.slots.get('demo').slots[1].resetAt = 10;
  mux.closePane(1);
  mux.renderSidebar();
  check("a reset slot's row forgets the conversation that ended",
    doc.querySelector(`.mux-slot[data-cwd="${slotCwd(2)}"] .mux-slot-title`)?.textContent === 'Nothing yet');
  mux.state.slots.get('demo').slots[1].resetAt = null;
  mux.openIn(1, { kind: 'terminal', project: 'demo', slot: 2, cwd: slotCwd(2), title: 'slot two chat' });

  // Closing and shrinking stop nothing.
  const before = calls.length;
  mux.closePane(1);
  w.document.querySelector('[data-layout="1"]').click();
  check('closing a pane and shrinking the layout call nothing on the server',
    calls.slice(before).every((c) => c.method === 'GET'), JSON.stringify(calls.slice(before)));
  const kept = JSON.parse(w.localStorage.getItem('triplec-mux'));
  check('a pane off screen keeps its place in the layout', kept.layout === 1 && kept.panes[0].kind === 'terminal' && kept.panes[0].slot === 3);
  check('one pane on screen in the one-pane layout', doc.querySelectorAll('.mux-pane').length === 1);

  // Every count of panes is a layout. Five do not tile, so the short row comes
  // first and its two panes are the wide ones: two over three, in six columns.
  check('the counts are in one even row', doc.querySelector('.mux-counts').style.gridTemplateColumns.startsWith('repeat(8,'));
  check('every count of panes is offered', [...doc.querySelectorAll('[data-layout]')].map((b) => b.dataset.layout).join(',') === '1,2,3,4,5,6,7,8');
  w.document.querySelector('[data-layout="5"]').click();
  const five = [...doc.querySelectorAll('.mux-pane')].sort((x, y) => x.style.order - y.style.order).map((el) => el.style.gridColumn);
  check('five panes are two wide ones over three',
    five.join(',') === 'span 3,span 3,span 2,span 2,span 2' && doc.querySelector('#mux-grid').style.gridTemplateColumns.startsWith('repeat(6,')
    && doc.querySelector('#mux-grid').style.gridTemplateRows.startsWith('repeat(2,'), five.join(','));
  w.document.querySelector('[data-layout="1"]').click();
  w.close();
}

console.log('mux: managing projects');
{
  // Adding, inspecting and removing projects moved here from the chat (removed 2026-12-17).
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const calls = [];
  let projects = [{ name: 'demo', path: '/workspace/projects/demo', sessions: [] }];
  let removeAnswer = { status: 409, body: { error: 'demo has 1 stash' } };
  w.fetch = (url, options = {}) => {
    const u = String(url);
    calls.push({ url: u, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    const reply = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
    if (u === '/api/projects/clone') {
      const { repo, into } = JSON.parse(options.body);
      if (into) return reply({ project: { name: into, path: `/workspace/projects/${into}` } });
      const name = repo.split('/').pop();
      projects = [...projects, { name, path: `/workspace/projects/${name}`, sessions: [] }];
      return reply({ project: { name, path: `/workspace/projects/${name}` } });
    }
    if (u === '/api/projects/remove') {
      const answer = removeAnswer;
      if (answer.status === 200) projects = projects.filter((p) => p.name !== 'demo');
      return reply(answer.body, answer.status);
    }
    if (u === '/api/projects' && options.method === 'POST') {
      const { name } = JSON.parse(options.body);
      projects = [...projects, { name, path: `/workspace/projects/${name}`, sessions: [] }];
      return reply({ project: { name, path: `/workspace/projects/${name}`, steps: [{ step: 'git', ok: true }, { step: 'github', ok: false, error: 'no token' }] } });
    }
    if (u.startsWith('/api/projects')) return reply({ projects });
    if (u.startsWith('/api/github/repos')) {
      return reply({ repos: [
        { slug: 'me/demo', name: 'demo', present: true, private: true, description: '' },
        { slug: 'me/<b>new</b>', name: 'new', present: false, private: false, description: '<img src=x>' },
      ] });
    }
    if (u.startsWith('/api/project-status')) {
      return reply({ status: { repos: [{ dir: '', hasCommits: true, branch: 'main', remote: 'https://github.com/me/demo.git', dirty: 0, unpushed: 0, stashes: 1, ignored: [] }], live: [], transcripts: 3 } });
    }
    if (u.startsWith('/api/slots/prepare')) return reply({ ok: true, cwd: '/x', base: 'main', fetched: true, refreshed: true });
    if (u.startsWith('/api/slots')) return reply({ name: 'x', path: '/x', enabled: false, slots: [] });
    return reply({});
  };
  w.Notification = undefined;
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  await new Promise((r) => setTimeout(r, 50));
  const mux = w.__muxForTest;
  const doc = w.document;
  const tick = () => new Promise((r) => setTimeout(r, 20));

  check('the sidebar has an add-project button', Boolean(doc.querySelector('#mux-new-project')));
  check('each project has a manage button', Boolean(doc.querySelector('.mux-project[data-project="demo"] .mux-manage')));

  doc.querySelector('#mux-new-project').click();
  check('the add button opens the add-project dialog', !doc.querySelector('#mux-add-sheet').classList.contains('hidden'));
  doc.querySelector('#mux-browse-repos').click();
  await tick();
  const rows = doc.querySelectorAll('#mux-repo-picker .repo-row');
  check('browsing lists the token\'s repositories', rows.length === 2);
  check('repository names and descriptions are escaped',
    !doc.querySelector('#mux-repo-picker b') && !doc.querySelector('#mux-repo-picker img'));
  rows[0].click();
  check('a repository already here is not cloned again', !calls.some((c) => c.url === '/api/projects/clone'));

  doc.querySelector('#mux-input-clone').value = 'me/fresh';
  doc.querySelector('#mux-form-clone').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await tick();
  await tick();
  const clone = calls.find((c) => c.url === '/api/projects/clone');
  check('cloning posts the repository', clone?.method === 'POST' && clone.body.repo === 'me/fresh', JSON.stringify(clone));
  check('the cloned project appears in the sidebar, and the dialog closes',
    Boolean(doc.querySelector('.mux-project[data-project="fresh"]')) && doc.querySelector('#mux-add-sheet').classList.contains('hidden'));

  mux.openAddSheet();
  doc.querySelector('#mux-input-project').value = 'brand-new';
  doc.querySelector('#mux-form-project').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await tick();
  const create = calls.find((c) => c.url === '/api/projects' && c.method === 'POST');
  check('creating posts the name and the GitHub choices',
    create?.body.name === 'brand-new' && create.body.github === true && create.body.private === true, JSON.stringify(create));
  check('a step that failed is said, not hidden behind a new pane',
    /github failed: no token/.test(doc.querySelector('#mux-project-status').textContent)
      && !doc.querySelector('#mux-add-sheet').classList.contains('hidden'));
  doc.querySelector('[data-close-add]').click();

  doc.querySelector('.mux-project[data-project="demo"] .mux-manage').click();
  await tick();
  const body = doc.querySelector('#mux-project-body').textContent;
  check('the project sheet shows what the project still holds',
    /me\/demo/.test(body) && /Stashes/.test(body) && /3 kept/.test(body), body);
  const remove = doc.querySelector('#mux-project-remove');
  check('and offers removal', !remove.classList.contains('hidden'));

  mux.openIn(0, { kind: 'terminal', project: 'demo', slot: 0, cwd: '/workspace/projects/demo' });
  remove.click();
  await tick();
  const first = calls.filter((c) => c.url === '/api/projects/remove');
  check('a refusal is shown, and the override is a separate press',
    first.length === 1 && first[0].body.force === false && /stash/.test(doc.querySelector('#mux-project-body').textContent)
      && /anyway/.test(remove.textContent));
  removeAnswer = { status: 200, body: { ok: true } };
  remove.click();
  await tick();
  await tick();
  const second = calls.filter((c) => c.url === '/api/projects/remove');
  check('the override forces it', second.length === 2 && second[1].body.force === true);
  check('the removed project leaves the sidebar, and its panes close',
    !doc.querySelector('.mux-project[data-project="demo"]') && !mux.state.panes[0].cwd);

  // Delete without pushing: a second button, and a second press before anything goes.
  projects = [{ name: 'demo', path: '/workspace/projects/demo', sessions: [] }];
  await mux.openProjectSheet(projects[0]);
  const discard = doc.querySelector('#mux-project-discard');
  check('the sheet offers deleting without pushing', !discard.classList.contains('hidden'));
  const before = calls.filter((c) => c.url === '/api/projects/remove').length;
  discard.click();
  await tick();
  check('the first press only says what would be lost',
    calls.filter((c) => c.url === '/api/projects/remove').length === before
      && /loses 1 stash/.test(doc.querySelector('#mux-project-body').textContent)
      && doc.querySelector('#mux-project-remove').classList.contains('hidden'),
    doc.querySelector('#mux-project-body').textContent);
  discard.click();
  await tick();
  await tick();
  const discarded = calls.filter((c) => c.url === '/api/projects/remove').slice(before);
  check('the second press deletes with discard, not force',
    discarded.length === 1 && discarded[0].body.discard === true && discarded[0].body.force === false,
    JSON.stringify(discarded));
  check('and the toast says nothing was pushed', /without pushing/.test(doc.querySelector('#toast').textContent),
    doc.querySelector('#toast').textContent);
  check('no page errors while managing projects', errors.length === 0, errors.join('; '));
  w.close();
}

console.log('mux: an install without retire');
{
  // retire off means the server has no delete route; a button would only answer 404.
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const project = { name: 'demo', path: '/workspace/projects/demo', sessions: [] };
  w.fetch = (url) => {
    const u = String(url);
    const reply = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (u === '/api/features') return reply({ features: { mux: true, editor: false, retire: false } });
    if (u.startsWith('/api/project-status')) {
      return reply({ status: { repos: [{ dir: '', hasCommits: true, branch: 'main', remote: 'https://github.com/me/demo.git', dirty: 0, unpushed: 0, stashes: 0, ignored: [] }], live: [], transcripts: 0 } });
    }
    if (u.startsWith('/api/projects')) return reply({ projects: [project] });
    if (u.startsWith('/api/slots')) return reply({ name: 'x', path: '/x', enabled: false, slots: [] });
    return reply({});
  };
  w.Notification = undefined;
  w.eval(js);
  await new Promise((r) => setTimeout(r, 50));
  const doc = w.document;
  await w.__muxForTest.openProjectSheet(project);
  check('neither delete button is offered',
    doc.querySelector('#mux-project-remove').classList.contains('hidden')
      && doc.querySelector('#mux-project-discard').classList.contains('hidden'));
  check('the sheet says where deleting is switched on',
    /features\.retire/.test(doc.querySelector('#mux-project-body').textContent),
    doc.querySelector('#mux-project-body').textContent);
  w.close();
}

console.log('mux, the slots poll');
{
  // Pane 1 is in "near", pane 2 in "far", and the one-pane layout shows only pane 1.
  // "idle" is opened in the sidebar with no pane in it. Each /api/slots is a git scan
  // of every slot, so the poll reads only what someone can see.
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const at = (name) => `/workspace/projects/${name}`;
  const slotsAsked = [];
  w.fetch = (url) => {
    const u = String(url);
    const reply = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (u.startsWith('/api/projects')) {
      return reply({ projects: ['near', 'far', 'idle'].map((name) => ({ name, path: at(name), sessions: [] })) });
    }
    if (u.startsWith('/api/slots?')) {
      const name = new URL(u, 'https://x').searchParams.get('project');
      slotsAsked.push(name);
      return reply({ name, path: at(name), enabled: false, slots: [] });
    }
    return reply({ state: 'idle', worktree: null, title: null });
  };
  w.Notification = undefined;
  w.localStorage.setItem('triplec-mux', JSON.stringify({
    layout: 1,
    expanded: ['idle'],
    panes: [
      { kind: 'terminal', project: 'near', slot: 0, cwd: at('near') },
      { kind: 'terminal', project: 'far', slot: 0, cwd: at('far') },
    ],
  }));
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  await new Promise((r) => setTimeout(r, 100));
  const mux = w.__muxForTest;
  const count = (name) => slotsAsked.filter((n) => n === name).length;

  check('the poll boots without an error', errors.length === 0, errors.join('; '));
  check('every expanded project is read once, off screen or not', count('near') === 1 && count('far') === 1 && count('idle') === 1,
    JSON.stringify(slotsAsked));
  check('the poll covers the project on screen and the one opened by hand, not the one off screen',
    JSON.stringify([...mux.polledProjects()].sort()) === JSON.stringify(['idle', 'near']), JSON.stringify(mux.polledProjects()));
  await mux.pollSlots();
  check('…so a poll does not scan the project whose pane is off screen', count('far') === 1 && count('near') === 2,
    JSON.stringify(slotsAsked));
  mux.showPanes(1, 1);
  await new Promise((r) => setTimeout(r, 20));
  check('showing its pane reads it again at once', count('far') === 2, JSON.stringify(slotsAsked));
  check('…and from then on it is the one polled', mux.polledProjects().includes('far') && !mux.polledProjects().includes('near'),
    JSON.stringify(mux.polledProjects()));
  w.close();
}

console.log('mux, on a phone');
{
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const path = '/workspace/projects/demo';
  const cwd = (n) => `${path}/.claude/worktrees/slot-${n}`;
  w.fetch = (url) => {
    const reply = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (String(url).startsWith('/api/projects')) return reply({ projects: [{ name: 'demo', path, sessions: [] }] });
    if (String(url).startsWith('/api/slots/prepare')) return reply({ ok: true, cwd: cwd(5), base: 'main', fetched: true, refreshed: true });
    if (String(url).startsWith('/api/slots')) {
      return reply({ name: 'demo', path, enabled: true, slots: Array.from({ length: 8 }, (_, i) => ({
        n: i + 1, cwd: cwd(i + 1), created: true, branch: `slot-${i + 1}`, dirty: 0, unpushed: 0, sessions: [], busy: false, held: false, elsewhere: 0,
      })) });
    }
    return reply({ sessions: [] });
  };
  w.matchMedia = (q) => ({ matches: /max-width/.test(q), addEventListener() {} });
  w.Notification = undefined;
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2, expanded: ['demo'] }));
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  await new Promise((r) => setTimeout(r, 100));
  const mux = w.__muxForTest;
  const doc = w.document;

  check('the mux boots on a phone', errors.length === 0, errors.join('; '));
  check('with nothing open, it opens on the drawer', doc.body.classList.contains('side-open'));
  check('a tab per pane', doc.querySelectorAll('#mux-tabs .mux-tab').length === 2);
  doc.querySelector(`.mux-slot[data-cwd="${cwd(5)}"] .mux-slot-main`).click();
  await new Promise((r) => setTimeout(r, 20));
  check('picking a slot closes the drawer and opens it in the pane', !doc.body.classList.contains('side-open')
    && mux.state.panes[0].cwd === cwd(5));
  check("the pane's tab says where it is", /demo · slot 5/.test(doc.querySelectorAll('.mux-tab')[0].textContent));
  doc.querySelectorAll('.mux-tab')[1].click();
  check('a tab focuses its pane, which is the one on screen', mux.state.focus === 1
    && mux.state.panes[1].el.classList.contains('focused') && !mux.state.panes[0].el.classList.contains('focused'));
  check("…and the empty one offers the drawer", Boolean(mux.state.panes[1].el.querySelector('.mux-placeholder-open')));
  mux.state.panes[1].el.querySelector('.mux-placeholder-open').click();
  check('which opens it', doc.body.classList.contains('side-open'));
  doc.querySelector('#mux-scrim').click();
  check('and a tap beside it closes it', !doc.body.classList.contains('side-open'));
  w.close();
}

console.log('mux, arriving from a notification');
{
  /*
   * A device that chose the mux lands on `/chat/mux?project=&slot=` (pwa/sw.js), or an
   * open mux is sent that address in a message. It joins what is running and starts
   * nothing: a tap is not a request for a second Claude in a checkout.
   */
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux?project=demo&slot=3&session=S3' });
  const w = dom.window;
  const path = '/workspace/projects/demo';
  const cwd = (n) => `${path}/.claude/worktrees/slot-${n}`;
  const calls = [];
  let rootTerminal = false;
  w.fetch = (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET' });
    const reply = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (String(url).startsWith('/api/projects')) return reply({ projects: [{ name: 'demo', path, sessions: [] }] });
    if (String(url).startsWith('/api/slots')) {
      return reply({ name: 'demo', path, enabled: true, rootTerminal, slots: Array.from({ length: 8 }, (_, i) => ({
        n: i + 1, cwd: cwd(i + 1), created: true, branch: `slot-${i + 1}`, dirty: 0, unpushed: 0, sessions: [],
        busy: false, held: false, elsewhere: 0, terminal: i + 1 === 3,
      })) });
    }
    return reply({ sessions: [] });
  };
  w.Notification = undefined;
  const worker = new w.EventTarget();
  Object.defineProperty(w.navigator, 'serviceWorker', { value: worker, configurable: true });
  // The one store the worker reads at the moment of a tap.
  const store = new Map();
  w.caches = {
    open: async (name) => ({
      match: async (key) => (store.has(`${name}|${key}`) ? { text: async () => store.get(`${name}|${key}`) } : undefined),
      put: async (key, res) => { store.set(`${name}|${key}`, await res.text()); },
    }),
  };
  w.Response = Response;
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2 }));
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  await new Promise((r) => setTimeout(r, 100));
  const mux = w.__muxForTest;
  const doc = w.document;

  check('the mux boots from a notification', errors.length === 0, errors.join('; '));
  const pane = mux.state.panes[0];
  check("it opens the slot's running terminal in a free pane",
    pane.kind === 'terminal' && pane.cwd === cwd(3) && pane.slot === 3, JSON.stringify({ kind: pane.kind, cwd: pane.cwd }));
  check('without preparing the slot or starting anything', !calls.some((c) => c.method !== 'GET'), JSON.stringify(calls));
  check('and drops the address, so a reload is not a second arrival', w.location.search === '', w.location.search);

  const tapped = (url) => worker.dispatchEvent(new w.MessageEvent('message', { data: { type: 'cw-notification-click', url } }));
  mux.focusPane(1);
  tapped('/chat/mux?project=demo&slot=3&session=S3');
  await new Promise((r) => setTimeout(r, 30));
  check('a second tap on the same slot focuses its pane instead of opening another',
    mux.state.focus === 0 && mux.state.panes[1].cwd === null);

  tapped('/chat/mux?project=demo&slot=5&session=S5');
  await new Promise((r) => setTimeout(r, 30));
  check('a slot with no terminal to join opens nothing',
    mux.state.panes.every((p) => p.cwd !== cwd(5)) && !calls.some((c) => c.method !== 'GET'));
  check('and says where the conversation is instead', /no terminal to join/.test(doc.querySelector('#toast').textContent),
    doc.querySelector('#toast').textContent);

  tapped('//elsewhere.example/chat/mux?project=demo&slot=5');
  tapped('/p/demo/?folder=x&session=S1');
  await new Promise((r) => setTimeout(r, 30));
  check('an address that is not this mux is ignored', mux.state.panes.every((p) => p.cwd !== cwd(5)));
  check('the address parser keeps the main checkout as slot 0 and drops a non-slot',
    mux.arrivalFrom('?project=demo&slot=0').slot === 0 && mux.arrivalFrom('?project=demo').slot === null
      && mux.arrivalFrom('?slot=2') === null);

  // The pane is on the other page of panes: that page is shown, and the pane focused.
  mux.swapPanes(0, 5);
  mux.showPanes(2, 0);
  tapped('/chat/mux?project=demo&slot=3&session=S3');
  await new Promise((r) => setTimeout(r, 30));
  check('a pane this window is not showing is brought on screen, not opened a second time',
    mux.state.focus === 5 && mux.state.first === 4 && mux.state.panes.filter((p) => p.cwd === cwd(3)).length === 1
      && Boolean(mux.state.panes[5].el?.isConnected), JSON.stringify({ focus: mux.state.focus, first: mux.state.first }));

  // A worktree Claude made for itself is no slot: its pane is the checkout's terminal.
  mux.showPanes(2, 0);
  tapped('/chat/mux?project=demo&session=S9');
  await new Promise((r) => setTimeout(r, 30));
  check('a conversation in a worktree that is no slot, with no terminal in the checkout, opens nothing',
    mux.state.panes.every((p) => p.cwd !== path) && /demo: no terminal to join/.test(doc.querySelector('#toast').textContent));
  rootTerminal = true;
  tapped('/chat/mux?project=demo&session=S9');
  await new Promise((r) => setTimeout(r, 30));
  const main = mux.state.panes.findIndex((p) => p.cwd === path);
  check("…and with one, lands on the checkout's terminal", main >= 0 && mux.state.focus === main && mux.state.panes[main].slot === 0);
  mux.focusPane(main === 0 ? 1 : 0);
  tapped('/chat/mux?project=demo&session=S9');
  await new Promise((r) => setTimeout(r, 30));
  check('…whose pane a second tap goes back to', mux.state.focus === main && mux.state.panes.filter((p) => p.cwd === path).length === 1);

  // The choice itself, in the footer.
  const button = doc.querySelector('#mux-opens');
  check('the footer says where notifications open, the Mux unless told otherwise',
    !button.hidden && /the Mux/.test(button.textContent), button.textContent);
  button.click();
  await new Promise((r) => setTimeout(r, 30));
  check('one click sends them to the editor, stored where the worker reads it',
    store.get('triplec-prefs|/chat/prefs/notification-opens') === 'editor' && /the editor/.test(button.textContent),
    `${JSON.stringify([...store])} ${button.textContent}`);
  button.click();
  await new Promise((r) => setTimeout(r, 30));
  check('and another puts them back', store.get('triplec-prefs|/chat/prefs/notification-opens') === 'mux');
  w.close();
}

console.log('workspaces: another full clone of a project, with its own slots');
{
  const manager = new SessionManager();
  const base = await makeProject('ninja');
  const made = await manager.createWorkspace({ project: 'ninja', name: 'Feature A', branch: 'feat/a' });
  const wsPath = join(root, 'ninja--feature-a');
  check('a workspace is a clone beside the project, named after it', made.name === 'ninja--feature-a' && made.path === wsPath
    && await exists(join(wsPath, '.git', 'HEAD')), JSON.stringify(made));
  check('…its own clone, not a worktree of the project', (await stat(join(wsPath, '.git'))).isDirectory());
  check("…pointed at the project's remote, not at the project's folder",
    (await git(wsPath, 'remote', 'get-url', 'origin')) === (await git(base, 'remote', 'get-url', 'origin')));
  check('…on the branch asked for', (await git(wsPath, 'rev-parse', '--abbrev-ref', 'HEAD')) === 'feat/a');
  const slotStep = made.steps.find((x) => x.step === 'slots');
  check('…with ten slots of its own', slotStep?.ok && slotStep.created === 10, JSON.stringify(made.steps));
  check("…which branch from the workspace's branch",
    (await git(slots.slotPath(wsPath, 4), 'rev-parse', 'HEAD')) === (await git(wsPath, 'rev-parse', 'feat/a')));
  check('the project itself is untouched', (await git(base, 'rev-parse', '--abbrev-ref', 'HEAD')) === 'main'
    && !(await git(base, 'branch', '--list', 'feat/a')));

  // What the orchestrator builds on feat/a reaches a slot when it is next prepared.
  await writeFile(join(wsPath, 'plan.md'), 'the plan\n');
  await git(wsPath, 'add', '-A');
  await git(wsPath, 'commit', '-q', '-m', 'plan');
  const prepared = await manager.prepareSlot('ninja--feature-a', 4);
  check("a free slot is fast-forwarded to the workspace's branch", prepared.refreshed && prepared.base === 'feat/a'
    && await exists(join(slots.slotPath(wsPath, 4), 'plan.md')), JSON.stringify(prepared));

  const listed = await manager.listProjects();
  const ws = listed.find((x) => x.name === 'ninja--feature-a');
  check('the project list says which project a workspace belongs to',
    ws?.workspace?.parent === 'ninja' && ws.workspace.name === 'Feature A' && ws.workspace.branch === 'feat/a'
      && !listed.find((x) => x.name === 'ninja').workspace, JSON.stringify(ws));
  check('its slots are an ordinary project\'s', (await manager.slots('ninja--feature-a')).slots.length === 10);

  const plain = await manager.createWorkspace({ project: 'ninja', name: 'Feature C' });
  check('a workspace with no branch is on the default one',
    (await git(plain.path, 'rev-parse', '--abbrev-ref', 'HEAD')) === 'main' && plain.workspace.branch === null);

  const refusal = async (args) => {
    try {
      await manager.createWorkspace(args);
      return null;
    } catch (err) {
      return err.message;
    }
  };
  check('a second workspace of the same name is refused', /already has an epic/.test(await refusal({ project: 'ninja', name: 'feature a' })));
  check('a workspace of a workspace is refused', /is an epic itself/.test(await refusal({ project: 'ninja--feature-a', name: 'X' })));
  check('a branch git would not accept is refused', /not a branch name/.test(await refusal({ project: 'ninja', name: 'Y', branch: 'a..b' })));
  check('an option dressed as a branch is refused', /not a branch name/.test(await refusal({ project: 'ninja', name: 'Z', branch: '-f' })));
  check('a project name that is a path is refused', Boolean(await refusal({ project: '../etc', name: 'W' })));
  check('a name with nothing to name a folder by is refused', /letter or a digit/.test(await refusal({ project: 'ninja', name: '!!!' })));
  await manager.createWorkspace({ project: 'ninja', name: 'D' });
  await manager.createWorkspace({ project: 'ninja', name: 'E' });
  check('five to a repository, the project included', /already has 4 features\. With the project itself that is 5 clones/.test(await refusal({ project: 'ninja', name: 'F' })),
    String(await refusal({ project: 'ninja', name: 'F' })));
  check('and nothing is left behind by a refusal', !(await exists(join(root, 'ninja--f'))));
}

console.log('mux: two windows, 1-3 on one screen and 4-6 on the other');
{
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dir = '/workspace/projects/demo';
  const cwd = (n) => `${dir}/.claude/worktrees/slot-${n}`;
  const term = (n) => ({ kind: 'terminal', project: 'demo', slot: n, cwd: cwd(n), title: '' });
  const boot = (session) => {
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
    const w = dom.window;
    const reply = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    w.fetch = (url) => {
      const u = String(url);
      if (u.startsWith('/api/projects')) return reply({ projects: [{ name: 'demo', path: dir, sessions: [] }] });
      if (u.startsWith('/api/slots')) return reply({ project: 'demo', enabled: true, main: { n: 0, cwd: dir, created: true, sessions: [] }, slots: [] });
      if (u.startsWith('/api/project-status')) return reply({ status: { repos: [], worktrees: [{ name: 'slot-1', dirty: 7 }], agents: 0, transcripts: 0 } });
      return reply({ sessions: [] });
    };
    w.Notification = undefined;
    w.HTMLIFrameElement.prototype.focus = () => {};
    w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 3, panes: [1, 2, 3, 4, 5, 6].map(term) }));
    if (session) w.sessionStorage.setItem('triplec-mux', JSON.stringify(session));
    const errors = [];
    w.addEventListener('error', (e) => errors.push(e.message));
    w.eval(js);
    return { w, mux: w.__muxForTest, doc: w.document, errors };
  };

  const two = boot({ layout: 3, first: 3, focus: 3 });
  await new Promise((r) => setTimeout(r, 50));
  const { w, mux, doc } = two;
  const labels = () => [...doc.querySelectorAll('.mux-pane')].sort((a, b) => a.style.order - b.style.order)
    .map((el) => el.querySelector('.mux-pane-label').textContent.split(' ')[0]);
  check('the second window boots without an error', two.errors.length === 0, two.errors.join('; '));
  check('a window can show panes 4 to 6', labels().join() === '4,5,6' && doc.querySelectorAll('.mux-pane iframe').length === 3,
    labels().join());
  check('their frames are slots 4 to 6', [...doc.querySelectorAll('.mux-pane iframe')]
    .map((f) => new URL(f.src).searchParams.get('slot')).sort().join() === '4,5,6');
  const pages = [...doc.querySelectorAll('#mux-pages button')];
  check('three across offers 1–3 and 4–6, with 4–6 picked', !doc.querySelector('#mux-pages').hidden
    && pages.map((b) => b.textContent).join() === '1–3,4–6' && pages[1].classList.contains('active'));
  check('the focus is a pane on screen', mux.state.focus === 3);

  // The other window, showing 1-3, closes pane 2 and saves: 4-6 are not its to write.
  const stored = JSON.parse(w.localStorage.getItem('triplec-mux'));
  stored.panes[1] = { kind: 'terminal', project: null, slot: null, cwd: null, title: '' };
  w.localStorage.setItem('triplec-mux', JSON.stringify(stored));
  mux.closePane(4);
  const after = JSON.parse(w.localStorage.getItem('triplec-mux'));
  check('a window writes the panes it shows and leaves what another wrote',
    after.panes[4].cwd === null && after.panes[1].cwd === null && after.panes[0].cwd === cwd(1),
    JSON.stringify(after.panes.map((p) => p?.cwd)));
  after.panes[5] = { kind: 'shell', project: 'demo', slot: 9, cwd: cwd(9) };
  check("and remembers its own view, not the other window's",
    JSON.parse(w.sessionStorage.getItem('triplec-mux')).first === 3);

  // What the other window saved arrives as a storage event.
  mux.syncFromStorage(JSON.stringify(after));
  check("a pane on screen follows the other window's change", mux.state.panes[5].kind === 'shell'
    && new URL(mux.state.panes[5].frame.src).searchParams.get('kind') === 'shell');

  // Swapping, one for one, across the windows.
  const keepFrame = mux.state.panes[3].frame;
  mux.swapPanes(3, 0);
  const swapped = JSON.parse(w.localStorage.getItem('triplec-mux'));
  check('a swap moves pane 1 here and pane 4 there', mux.state.panes[3].cwd === cwd(1) && mux.state.panes[0].cwd === cwd(4)
    && swapped.panes[0].cwd === cwd(4) && swapped.panes[3].cwd === cwd(1), JSON.stringify(swapped.panes.map((p) => p.cwd)));
  check('with a new frame for what landed here', mux.state.panes[3].frame && mux.state.panes[3].frame !== keepFrame
    && new URL(mux.state.panes[3].frame.src).searchParams.get('slot') === '1');
  check('and the focus on it', mux.state.focus === 3);
  mux.swapPanes(3, 4);
  check('a swap with an empty pane moves it there', mux.state.panes[3].cwd === null && mux.state.panes[4].cwd === cwd(1));

  // Six across has one page: the window goes back to the first.
  mux.showPanes(6, 3);
  check('six panes start at pane 1', mux.state.first === 0 && labels().join() === '1,2,3,4,5,6'
    && doc.querySelector('#mux-pages').hidden);
  mux.showPanes(3, 3);
  check('back to three, the window can show 4 to 6 again', labels().join() === '4,5,6');

  // A pane put back on screen shows what is running; it never starts a session.
  const back = mux.state.panes[4];
  const tell = (frame, msg) => w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-term', ...msg }, origin: w.location.origin, source: frame.contentWindow,
  }));
  check('a pane put back on screen only joins its session', back.cwd === cwd(1)
    && new URL(back.frame.src).searchParams.get('join') === '1', back.frame?.src);
  tell(back.frame, { type: 'term-absent' });
  tell(back.frame, { type: 'term-state', status: 'ended', text: 'session ended' });
  check('with no session left to join, the pane is empty', mux.state.panes[4].cwd === null
    && Boolean(mux.state.panes[4].el?.querySelector('.mux-placeholder')) && !mux.state.panes[4].el.querySelector('iframe.mux-frame:not(.spare)'));
  check('and is saved as empty, so it stays so', JSON.parse(w.localStorage.getItem('triplec-mux')).panes[4].cwd === null);
  mux.openIn(4, { kind: 'terminal', project: 'demo', slot: 1, cwd: cwd(1) });
  check('one opened by hand starts its session', mux.state.panes[4].frame
    && !new URL(mux.state.panes[4].frame.src).searchParams.has('join'), mux.state.panes[4].frame?.src);
  // Another device's pane may be that device's session, still starting.
  mux.state.panes[4].frame.remove();
  Object.assign(mux.state.panes[4], { frame: null, arrived: Date.now() });
  mux.renderGrid();
  const theirs = mux.state.panes[4].frame;
  tell(theirs, { type: 'term-absent' });
  check('a pane another device just put here is not emptied at the first miss', mux.state.panes[4].cwd === cwd(1)
    && new URL(theirs.src).searchParams.get('join') === '1');
  w.close();

  const one = boot(null);
  await new Promise((r) => setTimeout(r, 50));
  check('a window with no view of its own starts at pane 1', one.mux.state.first === 0
    && [...one.doc.querySelectorAll('.mux-pane-label')].map((el) => el.textContent.split(' ')[0]).sort().join() === '1,2,3');

  // Workspaces sit under their project, by their own names.
  one.mux.state.projects.splice(0, Infinity,
    { name: 'zeta', path: '/workspace/projects/zeta', sessions: [] },
    { name: 'demo--feature-a', path: `${dir}--feature-a`, sessions: [], workspace: { parent: 'demo', name: 'Feature A', branch: 'feat/a' } },
    { name: 'demo', path: dir, sessions: [] });
  one.mux.renderSidebar();
  const groups = [...one.doc.querySelectorAll('.mux-project')];
  check('a workspace is listed right after its project, by its own name',
    groups.map((g) => g.dataset.project).join() === 'zeta,demo,demo--feature-a'
      && groups[2].classList.contains('mux-workspace') && groups[2].querySelector('.mux-pname').textContent === 'Feature A',
    groups.map((g) => g.dataset.project).join());
  check('and is named as its project and itself', one.mux.projectTitle('demo--feature-a') === 'demo · Feature A'
    && one.mux.projectTitle('demo') === 'demo');

  check('with slots open for use there is no new-feature row', !one.doc.querySelector('.mux-new-feature'));

  // The project sheet offers a feature while there is room, and says why not after.
  const demo = one.mux.state.projects.find((p) => p.name === 'demo');
  await one.mux.openProjectSheet(demo);
  check('the project sheet offers a new feature while there is room',
    Boolean(one.doc.querySelector('#mux-form-workspace')));
  check('and names a slot holding uncommitted work', /Uncommitted in slots.*slot-1 \(7\)/.test(one.doc.querySelector('#mux-project-body').textContent),
    one.doc.querySelector('#mux-project-body').textContent);
  for (const n of ['b', 'c', 'd']) {
    one.mux.state.projects.push({ name: `demo--${n}`, path: `${dir}--${n}`, sessions: [], workspace: { parent: 'demo', name: n, branch: null } });
  }
  await one.mux.openProjectSheet(demo);
  check('at the limit it says so instead of offering a form that would be refused',
    !one.doc.querySelector('#mux-form-workspace')
      && /its 4 epics make 5 clones, and the limit here is 5/.test(one.doc.querySelector('#mux-workspace-status')?.textContent),
    one.doc.querySelector('#mux-project-body').textContent);
  one.w.close();
}

console.log('the deployment decides how much of the Mux there is');
{
  const { DEFAULTS, BOUNDS, readLimits, applyLimits } = await import('./limits.js');
  const shared = await import('../scripts/mux-config.mjs');
  check('the service and the configs agree on the defaults', JSON.stringify(DEFAULTS) === JSON.stringify(shared.MUX_DEFAULTS));
  check('…and on the ranges', JSON.stringify(BOUNDS) === JSON.stringify(shared.MUX_LIMITS));
  const quiet = () => {};
  const read = (env) => readLimits(env, quiet);
  check('no setting is the defaults: ten slots, eight panes, five workspaces',
    JSON.stringify(read({})) === JSON.stringify(DEFAULTS) && DEFAULTS.slots === 10 && DEFAULTS.panes === 8 && DEFAULTS.workspaces === 5);
  check('each is taken from its own variable',
    JSON.stringify(read({ TRIPLEC_MUX_SLOTS: '20', TRIPLEC_MUX_PANES: '12', TRIPLEC_MUX_WORKSPACES: '2' }))
      === JSON.stringify({ ...DEFAULTS, slots: 20, panes: 12, workspaces: 2 }));
  check('the recommended way: slots are not opened, and every message is shown',
    DEFAULTS.slotTerminals === false && Object.values(DEFAULTS.show).every((on) => on === true));
  const chosen = read({ TRIPLEC_MUX_SLOT_TERMINALS: 'true', TRIPLEC_MUX_SHOW_LAG: '0', TRIPLEC_MUX_SHOW_NOTES: 'false', TRIPLEC_MUX_LAG_SECONDS: '9' });
  check('…and each can be chosen', chosen.slotTerminals && !chosen.show.lag && !chosen.show.notes && chosen.lagSeconds === 9, JSON.stringify(chosen));
  // What a workspace is called where people read it: "epic", or the deployment's word.
  const { workspaceWords } = await import('./limits.js');
  check('a workspace is called an epic unless the deployment says otherwise', DEFAULTS.workspaceWord === 'epic'
    && read({ TRIPLEC_MUX_WORKSPACE_WORD: 'feature' }).workspaceWord === 'feature');
  check('…a word that is not one plain word falls back to it', readLimits({ TRIPLEC_MUX_WORKSPACE_WORD: 'two words' }, () => {}).workspaceWord === 'epic'
    && readLimits({ TRIPLEC_MUX_WORKSPACE_WORD: '"><script>' }, () => {}).workspaceWord === 'epic');
  check('…the page is told', / workspaceWord=initiative( |$)/.test(applyLimits('<meta name="limits" content="">', { ...DEFAULTS, workspaceWord: 'initiative' }).match(/content="([^"]*)"/)[1]));
  check('…and it is said as a sentence needs it', JSON.stringify(workspaceWords('epic')) === JSON.stringify({ one: 'epic', many: 'epics', One: 'Epic', an: 'an epic', An: 'An epic' })
    && workspaceWords('feature').An === 'A feature');
  check('every optional part of the Mux is on unless turned off', Object.values(DEFAULTS.features).every((on) => on === true)
    && JSON.stringify(Object.keys(DEFAULTS.features)) === JSON.stringify(['keep', 'screens', 'groups', 'minimize', 'twice', 'windows', 'links', 'outbox']));
  const off = read({ TRIPLEC_MUX_FEATURE_KEEP: '0', TRIPLEC_MUX_FEATURE_GROUPS: 'false' });
  check('…and each is turned off by its own variable', !off.features.keep && !off.features.groups && off.features.screens && off.features.minimize,
    JSON.stringify(off.features));
  check('…which the page is told', /features\.keep=0 features\.screens=1 features\.groups=0 features\.minimize=1/
    .test(applyLimits('<meta name="limits" content="">', off)));
  const logged = [];
  const bad = readLimits({ TRIPLEC_MUX_SLOTS: '99', TRIPLEC_MUX_PANES: 'lots', TRIPLEC_MUX_WORKSPACES: '0' }, (m) => logged.push(m));
  check('a value out of range falls back to the default rather than stopping the service',
    JSON.stringify(bad) === JSON.stringify(DEFAULTS));
  check('…and says so in the journal', logged.length === 3 && /TRIPLEC_MUX_SLOTS/.test(logged[0]), logged.join(' | '));
  const page = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  check('the Mux page has the slot the server fills in', /<meta name="limits" content="">/.test(page));
  check('…and the server fills it', /content="slots=4 panes=3 workspaces=2"/.test(applyLimits(page, { slots: 4, panes: 3, workspaces: 2 })));
  const server = readFileSync(join(here, 'server.js'), 'utf8');
  check('server.js runs every HTML shell through applyLimits', /applyLimits\(applyDeploymentName\(/.test(server));
  const boot = readFileSync(join(here, '..', 'infra', 'userdata', 'bootstrap.sh'), 'utf8');
  check('bootstrap.sh hands all three to the chat service',
    ['SLOTS', 'PANES', 'WORKSPACES'].every((k) => boot.includes(`Environment=TRIPLEC_MUX_${k}=$MUX_${k}`)));
  check('…and every switch', ['LAG_SECONDS', 'SLOT_TERMINALS', 'SYNC_LAYOUT', ...Object.keys(DEFAULTS.show).map((k) => `SHOW_${k.toUpperCase()}`),
    ...Object.keys(DEFAULTS.features).map((k) => `FEATURE_${k.toUpperCase()}`)]
    .every((k) => boot.includes(`Environment=TRIPLEC_MUX_${k}=$MUX_${k}`)));
  check('…each read from the payload, false included', Object.keys(DEFAULTS.features)
    .every((k) => boot.includes(`MUX_FEATURE_${k.toUpperCase()}="$(jq -r '.mux.features.${k} | values'`)));
  const { AWS_BOX_KEYS } = await import('../scripts/box-config.mjs');
  check('…and the box page can change each', Object.keys(DEFAULTS.features)
    .every((k) => AWS_BOX_KEYS[`mux.features.${k}`] === `MUX_FEATURE_${k.toUpperCase()}`));
  check("…from the payload's config", ['slots', 'panes', 'workspaces'].every((k) => boot.includes(`.mux.${k} // empty`)));

  const html = applyLimits(page, { slots: 4, panes: 4, workspaces: 2 });
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  w.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ projects: [], sessions: [] }) });
  w.Notification = undefined;
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 8 }));
  w.eval(js);
  await new Promise((r) => setTimeout(r, 100));
  const mux = w.__muxForTest;
  check('a Mux of four panes boots', errors.length === 0 && Boolean(mux), errors.join('; '));
  check('…and has four panes, not eight', mux?.state.panes.length === 4, mux?.state.panes.length);
  check('…a saved layout of eight it cannot show falls back to two', mux?.state.layout === 2, mux?.state.layout);
  const layouts = [...w.document.querySelectorAll('[data-layout]')].map((b) => b.dataset.layout).join(',');
  check('…and offers only the layouts that fit', layouts === '1,2,3,4', layouts);
  {
    // The sidebar says the deployment's word for a workspace, not "epic".
    const named = new JSDOM(applyLimits(page, { slots: 4, panes: 4, workspaces: 2, slotTerminals: false, workspaceWord: 'feature' }), { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
    named.window.fetch = (url) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(String(url).startsWith('/api/slots')
      ? { enabled: true, count: 4, rootTerminal: false, slots: [] }
      : { projects: [{ name: 'demo', path: '/p/demo', sessions: [] }], sessions: [] }) });
    named.window.localStorage.setItem('triplec-mux', JSON.stringify({ expanded: ['demo'] }));
    named.window.Notification = undefined;
    named.window.eval(js);
    await new Promise((r) => setTimeout(r, 300));
    const text = named.window.document.querySelector('.mux-new-feature:not(.mux-new-group)')?.textContent;
    check('the Mux says the deployment\'s word for a workspace', text === '+ New feature', text);
    named.window.close();
  }
  w.close();
}

console.log('mux: slots are not for opening');
{
  const { applyLimits, DEFAULTS } = await import('./limits.js');
  const html = applyLimits(readFileSync(join(here, 'public', 'mux.html'), 'utf8'), { ...DEFAULTS, show: { ...DEFAULTS.show, lag: false } });
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const calls = [];
  const path = '/workspace/projects/demo';
  let projects = [{ name: 'demo', path, sessions: [] }];
  let rootTerminal = false;
  w.fetch = (url, options = {}) => {
    calls.push({ url: String(url), body: options.body });
    const reply = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 409, json: () => Promise.resolve(body) });
    if (String(url).startsWith('/api/projects/add-workspace')) {
      const ws = { name: 'demo--fix-login', path: `${path}--fix-login`, sessions: [], workspace: { parent: 'demo', name: 'Fix login', branch: null } };
      projects = [...projects, ws];
      return reply({ project: { ...ws, steps: [] } });
    }
    if (String(url).startsWith('/api/projects')) return reply({ projects });
    if (String(url).startsWith('/api/slots')) {
      const own = String(url).endsWith('project=demo');
      return reply({ enabled: true, count: 10, rootTerminal: own && rootTerminal, rootAccount: own && rootTerminal ? 'organization' : undefined, slots: own ? [
        { n: 4, cwd: `${path}/.claude/worktrees/slot-4`, created: true, terminal: true, account: 'personal', dirty: 0, unpushed: 0 }] : [] });
    }
    return reply({});
  };
  w.Notification = undefined;
  let asked = 0;
  w.prompt = () => { asked++; return 'Fix login'; };
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2, expanded: ['demo'] }));
  w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 100));
  const mux = w.__muxForTest;
  const rows = [...w.document.querySelectorAll('.mux-slot')];
  check('a project shows its checkout, and only a slot something still runs in', rows.length === 2, rows.length);
  check('the checkout is an ordinary place to work', !rows[0].classList.contains('view-only') && !/read-only/.test(rows[0].textContent));
  check('a slot offers nothing new to start', !rows[1].querySelector('.mux-add:not(.mux-shell, .mux-end)'));
  check('but what runs in it can be ended', Boolean(rows[1].querySelector('.mux-end')));
  await mux.newInProject('demo');
  check('+ starts in the checkout first, asking nothing', mux.state.panes[0].cwd === path && mux.state.panes[0].slot === 0 && asked === 0);
  rootTerminal = true;
  await mux.newInProject('demo');
  check('…and when that is taken, makes a feature and opens its terminal beside it',
    asked === 1 && mux.state.panes[1].project === 'demo--fix-login' && mux.state.panes[1].slot === 0 && mux.state.panes[0].cwd === path,
    JSON.stringify(mux.state.panes.map((p) => p.cwd)));
  const badges = (sel) => [...w.document.querySelectorAll(`${sel} .mux-account:not([hidden])`)].map((b) => b.textContent).join();
  mux.renderGrid();
  check('each terminal wears the account it is on, in the sidebar and in its pane',
    badges('.mux-slot') === 'Org,Personal' && badges('.mux-pane') === 'Org', `${badges('.mux-slot')} | ${badges('.mux-pane')}`);
  const links = () => [...w.document.querySelectorAll('.mux-new-feature')];
  mux.renderSidebar();
  check('the last row of a project, after its features, makes another', links().length === 1
    && links()[0].previousElementSibling?.dataset.project === 'demo--fix-login' && links()[0].nextElementSibling?.className === 'mux-other');
  const made = () => calls.filter((c) => c.url.startsWith('/api/projects/add-workspace'));
  const before = made().length;
  links()[0].click();
  await new Promise((r) => setTimeout(r, 50));
  check('…asking its name, for the project and not the feature above it', asked === 2 && made().length === before + 1
    && JSON.parse(made().at(-1).body).project === 'demo', JSON.stringify(made()));
  mux.state.projects.splice(0, Infinity, { name: 'demo', path, sessions: [] });
  mux.state.expanded.delete('demo');
  mux.renderSidebar();
  check('a folded project with no features stays one line', links().length === 0);
  mux.state.expanded.add('demo');
  mux.state.slots.set('demo', { enabled: false, slots: [] });
  mux.renderSidebar();
  check('and one that is not a git repository offers none', links().length === 0);
  await mux.startIn(0, 'demo', { n: 7, cwd: `${path}/.claude/worktrees/slot-7` }, 'terminal');
  check('a slot is not opened, and nothing asks the server to make one', mux.state.panes[0].slot === 0
    && !calls.some((c) => c.url.startsWith('/api/slots/prepare')));
  mux.pending.set(99, { url: '/api/slow', started: Date.now() - 60_000 });
  mux.paintLate();
  check('with show.lag off the banner stays hidden, and the load is not polled for it', w.document.querySelector('#mux-wait').hidden
    && !calls.some((c) => c.url.startsWith('/api/load')));
  w.close();
}

console.log('Other: anything running, in a pane');
{
  const dom = new JSDOM(readFileSync(join(here, 'public', 'mux.html'), 'utf8'), {
    runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux',
  });
  const w = dom.window;
  const path = '/p/demo';
  const task = (more) => ({ shell: false, agent: 'claude', state: 'idle', title: '', sessionId: null, cwd: '/x/y', ...more });
  let tasks = [
    task({ session: 'claude-demo', project: 'demo', slot: 0, dir: path, title: 'known', sessionId: 'live-1' }),
    task({ session: 'mine', title: 'by hand', state: 'working', windows: [
      { id: '@1', name: 'claude', active: false, claude: true, title: 'by hand' }, { id: '@2', name: 'zsh', active: true, claude: false, title: '' }] }),
    task({ session: null, title: 'over ssh', sessionId: 'stray-1' }),
  ];
  const calls = [];
  let refuse = false;
  let refuseWindow = false;
  w.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body });
    const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (url === '/api/tasks') return reply({ tasks: JSON.parse(JSON.stringify(tasks)) });
    if (url === '/api/tasks/window') return refuseWindow ? reply({ error: 'closed' }, 404) : reply({ ok: true });
    if (url === '/api/tasks/open') return refuse ? reply({ error: 'its directory is gone' }, 409)
      : reply({ how: 'copied', task: task({ session: 'claude-y-stray', cwd: '/x/y' }) });
    if (String(url).startsWith('/api/projects')) return reply({ projects: [{ name: 'demo', path, sessions: [
      { sessionId: 'live-1', cwd: path, title: 'known', mtime: 9 }, { sessionId: 'done-1', cwd: path, title: 'finished', mtime: 5 }] }] });
    if (String(url).startsWith('/api/slots')) return reply({ enabled: true, slots: [] });
    return reply({});
  };
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 4 }));
  w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
  const settle = () => new Promise((r) => setTimeout(r, 60));
  await settle();
  const mux = w.__muxForTest;
  const other = () => w.document.querySelector('.mux-other');
  check('Other is the last group, folded, and asks nothing until opened',
    other() === w.document.querySelector('#mux-projects').lastElementChild && !calls.some((c) => c.url === '/api/tasks'));
  other().querySelector('button').click();
  await settle();
  const rows = () => [...w.document.querySelectorAll('.mux-task')];
  const titles = () => rows().map((r) => r.querySelector('.mux-slot-title').textContent).join();
  check('it lists what no project does first, then the rest, then what ended', titles() === 'by hand,over ssh,known,finished', titles());
  const click = async (title) => {
    rows().find((r) => r.textContent.includes(title)).querySelector('button').click();
    await settle();
  };
  await click('by hand');
  const pane = mux.state.panes[0];
  check('a session of its own is joined by name', pane.kind === 'session' && /session=mine/.test(pane.frame.src), pane.src);
  check('…with no slot controls, and its state on the pane', pane.busy && pane.el.querySelector('[data-act="run"]').hidden
    && pane.el.querySelector('[data-act="shell"]').hidden && /mine/.test(pane.el.querySelector('.mux-pane-label').textContent));
  const tabs = () => [...pane.el.querySelectorAll('.mux-window')].map((t) => `${t.textContent}${t.getAttribute('aria-pressed') === 'true' ? '*' : ''}`).join();
  check('its tmux windows are tabs, the one it shows marked', tabs() === 'Claude,zsh*' && !pane.el.querySelector('.mux-windows').hidden, tabs());
  pane.el.querySelector('.mux-window').click();
  check('a click marks the other at once', tabs() === 'Claude*,zsh', tabs());
  await settle();
  check('and asks for it by id', calls.find((c) => c.url === '/api/tasks/window')?.body === JSON.stringify({ session: 'mine', window: '@1' }));
  refuseWindow = true;
  pane.el.querySelector('.mux-window').click();
  await settle();
  check('one that cannot be shown goes back to what the box says', tabs() === 'Claude,zsh*', tabs());
  await click('known');
  check('a session with one window has no tabs', mux.state.panes[1].el.querySelector('.mux-windows').hidden);
  check('a project\'s own terminal opens as that project\'s pane, beside it', mux.state.panes[1].project === 'demo' && mux.state.panes[1].kind === 'terminal');
  await click('by hand');
  check('one already in a pane is focused, not opened twice', mux.state.focus === 0 && !mux.state.panes[2].cwd);
  await click('over ssh');
  check('one outside tmux is opened as a copy, and the pane says so', mux.state.panes[2].session === 'claude-y-stray'
    && /copy/i.test(mux.state.panes[2].note) && JSON.parse(calls.find((c) => c.url === '/api/tasks/open').body).sessionId === 'stray-1');
  refuse = true;
  await click('finished');
  check('one that cannot be opened leaves the panes alone', !mux.state.panes[3].cwd);
  check('a session pane survives a reload', JSON.parse(w.localStorage.getItem('triplec-mux')).panes[0].session === 'mine');
  tasks = [];
  await mux.openSession('mine');
  check('a session that has just ended opens nothing', !mux.state.panes[3].cwd);
  w.close();
}

console.log('mux.features.windows: tabs for a session\'s tmux windows');
{
  const { applyLimits, DEFAULTS } = await import('./limits.js');
  async function page(windows) {
    const html = applyLimits(readFileSync(join(here, 'public', 'mux.html'), 'utf8'),
      { ...DEFAULTS, syncLayout: false, features: { ...DEFAULTS.features, screens: false, windows } });
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
    const w = dom.window;
    const calls = [];
    w.fetch = async (url) => {
      calls.push(String(url));
      const reply = (body) => ({ ok: true, status: 200, json: async () => body });
      if (url === '/api/tasks') return reply({ tasks: [{ session: 'mine', shell: false, agent: 'claude', state: 'idle', title: 'by hand', sessionId: null, cwd: '/x', windows: [
        { id: '@1', name: 'claude', active: true, claude: true, title: 'by hand' }, { id: '@2', name: 'zsh', active: false, claude: false, title: '' }] }] });
      if (String(url).startsWith('/api/projects')) return reply({ projects: [] });
      return reply({});
    };
    w.Notification = undefined;
    w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 1 }));
    w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
    await new Promise((r) => setTimeout(r, 60));
    const mux = w.__muxForTest;
    mux.openIn(0, { kind: 'session', session: 'mine', dir: '/', cwd: 'tmux:mine' });
    await mux.pollTasks?.();
    await new Promise((r) => setTimeout(r, 60));
    const tabs = mux.state.panes[0].el.querySelectorAll('.mux-window');
    const shown = !mux.state.panes[0].el.querySelector('.mux-windows').hidden && tabs.length === 2;
    w.close();
    return { shown, calls };
  }
  const on = await page(true);
  check('windows on: a session with two windows has a tab for each', on.shown, on.calls.join(' '));
  const off = await page(false);
  check('windows off: it has none, whatever /api/tasks says', !off.shown && !off.calls.includes('/api/tasks/window'));
}

console.log('mux.features.twice: a session already in a pane');
{
  const { applyLimits, DEFAULTS } = await import('./limits.js');
  const projectPath = '/workspace/projects/demo';
  const slotCwd = (n) => `${projectPath}/.claude/worktrees/slot-${n}`;
  async function page(twice) {
    const html = applyLimits(readFileSync(join(here, 'public', 'mux.html'), 'utf8'),
      { ...DEFAULTS, slotTerminals: true, syncLayout: false, features: { ...DEFAULTS.features, screens: false, twice } });
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
    const w = dom.window;
    w.fetch = async (url) => {
      const reply = (body) => ({ ok: true, status: 200, json: async () => body });
      if (String(url).startsWith('/api/projects')) return reply({ projects: [{ name: 'demo', path: projectPath, sessions: [] }] });
      if (String(url).startsWith('/api/slots')) {
        return reply({ name: 'demo', path: projectPath, enabled: true, slots: [1, 2].map((n) => ({
          n, name: `slot-${n}`, cwd: slotCwd(n), created: true, branch: `slot-${n}`, dirty: 0, unpushed: 0,
          sessions: [], busy: false, held: true, elsewhere: 0, terminal: true, agent: 'claude',
        })) });
      }
      return reply({});
    };
    w.Notification = undefined;
    w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2, expanded: ['demo'], panes: [
      null, { kind: 'terminal', project: 'demo', slot: 2, cwd: slotCwd(2), title: '' },
    ] }));
    w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
    await new Promise((r) => setTimeout(r, 100));
    const mux = w.__muxForTest;
    const pick = (n) => w.document.querySelector(`.mux-slot[data-cwd="${slotCwd(n)}"] .mux-slot-main`).click();
    return { w, mux, pick };
  }
  const on = await page(true);
  on.mux.focusPane(0);
  on.pick(2);
  check('picked for another pane, it opens there too', on.mux.state.panes[0].cwd === slotCwd(2) && on.mux.state.panes[1].cwd === slotCwd(2)
    && on.mux.state.focus === 0 && Boolean(on.mux.state.panes[0].frame) && Boolean(on.mux.state.panes[1].frame));
  const frame = on.mux.state.panes[0].frame;
  on.pick(2);
  check('picked for the pane it is already in, nothing is reloaded', on.mux.state.panes[0].frame === frame && on.mux.state.focus === 0);
  on.mux.closePane(1);
  check('…and closing one of the two leaves the other', on.mux.state.panes[0].cwd === slotCwd(2) && !on.mux.state.panes[1].cwd);
  on.w.close();
  const off = await page(false);
  off.mux.focusPane(0);
  off.pick(2);
  check('with it off, the pane it is in is shown instead', !off.mux.state.panes[0].cwd && off.mux.state.focus === 1);
  off.w.close();
}

console.log('mux.features.*: each optional part can be turned off');
{
  const { applyLimits, DEFAULTS } = await import('./limits.js');
  const none = Object.fromEntries(Object.keys(DEFAULTS.features).map((k) => [k, false]));
  const html = applyLimits(readFileSync(join(here, 'public', 'mux.html'), 'utf8'), { ...DEFAULTS, features: none });
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const calls = [];
  w.fetch = async (url) => {
    calls.push(String(url));
    const reply = (body) => ({ ok: true, status: 200, json: async () => body });
    if (url === '/api/tasks') return reply({ tasks: [] });
    if (url === '/api/projects/version') return reply({ version: '1', error: null });
    // A server that offers them anyway: the page's own setting still wins.
    if (url === '/api/projects') return reply({ projects: [], groups: { version: 'g1', list: [{ name: 'mine', sessions: ['*'] }] } });
    if (String(url).startsWith('/api/term/screens')) return reply({ next: 'b:1', sessions: ['one'], changed: [{ session: 'one', text: 'last seen' }] });
    return reply({});
  };
  w.Notification = undefined;
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2 }));
  w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 60));
  const mux = w.__muxForTest;
  check('screens off: no screen is asked for, and a pane has none to wait on',
    !calls.some((u) => u.startsWith('/api/term/screens')) && w.muxScreen === undefined, calls.join(' '));
  check('groups off: the sidebar has none, whatever the server says, nor a way to make one', mux.state.groups === null
    && !w.document.querySelector('.mux-new-group'));
  const close = w.document.querySelector('.mux-pane-btn[data-act="close"]');
  check('minimize off: a pane closes with an ✕', close?.textContent === '✕' && !close.hasAttribute('aria-label'), close?.outerHTML);
  const index = mux.state.focus;
  const pane = mux.state.panes[index];
  const show = (session) => { mux.openIn(index, { kind: 'session', session, dir: '/', cwd: `tmux:${session}` }); return pane.frame; };
  const first = show('one');
  w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-term', type: 'term-state', status: 'attached', text: 'rejoined' }, origin: 'https://claude.example.com', source: first.contentWindow,
  }));
  show('two');
  check('keep off: a terminal switched away from is closed', !first.isConnected && pane.kept.length === 0);
  w.close();
}

console.log('mux.features.links: a link to a tmux session, turned off');
{
  const { applyLimits, DEFAULTS } = await import('./limits.js');
  for (const links of [true, false]) {
    const html = applyLimits(readFileSync(join(here, 'public', 'mux.html'), 'utf8'),
      { ...DEFAULTS, syncLayout: false, features: { ...DEFAULTS.features, screens: false, links } });
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux?tmux=mine' });
    const w = dom.window;
    w.fetch = async (url) => {
      const body = String(url).startsWith('/api/tasks') ? { tasks: [{ session: 'mine', sessionId: 's', title: 'T', cwd: '/m', windows: [] }] } : { projects: [] };
      return { ok: true, status: 200, json: async () => body };
    };
    w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2 }));
    w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
    await new Promise((r) => setTimeout(r, 100));
    const opened = w.__muxForTest.state.panes.filter((p) => p.session === 'mine');
    check(links ? 'links on: the session it names is opened' : 'links off: the same address opens nothing', opened.length === (links ? 1 : 0), String(opened.length));
    w.close();
  }
}

console.log('a notification tapped on a phone: the pane, without waiting for the box');
{
  const { applyLimits, DEFAULTS } = await import('./limits.js');
  const html = applyLimits(readFileSync(join(here, 'public', 'mux.html'), 'utf8'),
    { ...DEFAULTS, syncLayout: true, features: { ...DEFAULTS.features, screens: false } });
  const on = (project, kind = 'terminal') => ({ kind, project, slot: 0, cwd: `/p/${project}`, title: '', agent: 'claude' });
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux?project=c&slot=0&session=S' });
  const w = dom.window;
  w.matchMedia = () => ({ matches: true, addEventListener() {} });
  const worker = new w.EventTarget();
  Object.defineProperty(w.navigator, 'serviceWorker', { value: worker, configurable: true });
  let answer = null; // the box's layout, null while it is not answering
  w.fetch = (url, { signal } = {}) => {
    const path = String(url);
    // Slots are a `git status` in each, and on a busy box they do not come back.
    if (!path.startsWith('/api/mux/layout')) {
      return path.startsWith('/api/projects')
        ? Promise.resolve({ ok: true, status: 200, json: async () => ({ projects: ['a', 'b', 'c'].map((name) => ({ name, path: `/p/${name}`, sessions: [] })) }) })
        : new Promise(() => {});
    }
    if (answer && !path.includes('?')) return Promise.resolve({ ok: true, status: 200, json: async () => answer });
    return new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
  };
  const before = { layout: 4, panes: [on('a'), on('c', 'shell'), on('b'), on('c')] };
  w.localStorage.setItem('triplec-mux', JSON.stringify(before));
  w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
  const mux = w.__muxForTest;
  const shown = () => mux.state.panes[mux.state.focus];
  const tap = (project) => worker.dispatchEvent(new w.MessageEvent('message', {
    data: { type: 'cw-notification-click', url: `/chat/mux?project=${project}&slot=0&session=S` },
  }));
  check('a cold open is on the pane before anything has answered, its terminal and not a shell beside it',
    mux.state.focus === 3, String(mux.state.focus));

  answer = { id: 'L', rev: 1, state: before };
  tap('a');
  check('an open Mux goes there at the tap', shown().project === 'a', shown().project);
  await new Promise((r) => setTimeout(r, 50));
  tap('b');
  await new Promise((r) => setTimeout(r, 50));
  // Another device rearranged the panes while this phone slept.
  answer = { id: 'L', rev: 2, state: { layout: 4, panes: [on('b'), on('a'), on('c'), null] } };
  tap('b');
  await new Promise((r) => setTimeout(r, 50));
  check('a pane that moved while the phone slept is followed to where it is now',
    mux.state.focus === 0 && shown().project === 'b', JSON.stringify({ focus: mux.state.focus, project: shown().project }));
  tap('a');
  tap('c');
  await new Promise((r) => setTimeout(r, 50));
  check('of two taps, the later one wins', shown().project === 'c', shown().project);
  tap('a');
  mux.focusPane(2);
  await new Promise((r) => setTimeout(r, 50));
  check('a tab chosen after the tap is not taken back', mux.state.focus === 2, String(mux.state.focus));
  w.close();
}

console.log('a link to a tmux session');
for (const [name, there] of [['two words & more', true], ['gone', false]]) {
  const dom = new JSDOM(readFileSync(join(here, 'public', 'mux.html'), 'utf8'), {
    runScripts: 'outside-only', url: `https://claude.example.com/chat/mux?tmux=${encodeURIComponent(name)}`,
  });
  const w = dom.window;
  const wrote = [];
  w.fetch = async (url, options = {}) => {
    if (options.method && options.method !== 'GET') wrote.push(url);
    const body = String(url).startsWith('/api/tasks') ? { tasks: [{ session: 'two words & more', sessionId: 's', title: 'T', cwd: '/m', windows: [] }] } : { projects: [] };
    return { ok: true, status: 200, json: async () => body };
  };
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2 }));
  w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
  await new Promise((r) => setTimeout(r, 100));
  const opened = w.__muxForTest.state.panes.filter((p) => p.cwd);
  check(there ? 'opens it in a pane, and drops the address' : 'one that has ended is said, and nothing is opened or started',
    w.location.search === '' && !wrote.length && (there
      ? opened.length === 1 && opened[0].session === name
      : !opened.length && /has ended/.test(w.document.querySelector('#toast').textContent)), JSON.stringify({ opened, wrote }));
  w.close();
}

console.log('panes saved from last time, before the box has answered');
for (const kept of [{ kind: 'terminal', project: 'demo', slot: 0, cwd: '/p/demo' }, { kind: 'shell', project: 'demo', slot: 0, cwd: '/p/demo' }, { kind: 'session', session: 'mine', cwd: 'session:mine' }]) {
  const dom = new JSDOM(readFileSync(join(here, 'public', 'mux.html'), 'utf8'), {
    runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux',
  });
  const w = dom.window;
  w.fetch = () => new Promise(() => {});
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 2, expanded: ['/other'], panes: [kept] }));
  let error = null;
  try {
    w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
  } catch (err) {
    error = err;
  }
  check(`a ${kept.kind} pane is drawn, and the empty one beside it`, !error && w.document.querySelectorAll('.mux-pane').length === 2
    && w.document.querySelector('[data-act="back"]').hidden, error?.stack?.slice(0, 200) || '');
  w.close();
}

console.log('a sidebar that is rearranged, and the x that ends a session');
{
  const dom = new JSDOM(readFileSync(join(here, 'public', 'mux.html'), 'utf8'), {
    runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux',
  });
  const w = dom.window;
  const task = (more) => ({ shell: false, agent: 'claude', state: 'idle', title: '', sessionId: null, cwd: '/x', ...more });
  let tasks = [task({ session: 'Builder', state: 'working' }), task({ session: 'two words' }), task({ session: 'wd-1' }), task({ session: 'claude-mono', project: 'mono', slot: 0, dir: '/m' })];
  const projects = [{ name: 'mono', path: '/m', sessions: [] }, { name: 'builder', path: '/p', sessions: [] }];
  let groups = { version: 'g1', list: [] };
  let refuseSave = false;
  const versions = [];
  let version = { version: '1', error: null };
  const calls = [];
  w.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body && JSON.parse(options.body) });
    const reply = (body) => ({ ok: true, status: 200, json: async () => body });
    if (url === '/api/tasks') return reply({ tasks });
    if (url === '/api/projects/version') return reply(version);
    if (url === '/api/projects') return reply({ projects, groups });
    if (String(url).startsWith('/api/term/screens')) return reply({ next: 'b:1', sessions: ['Builder'], changed: [{ session: 'Builder', text: 'last seen' }] });
    if (String(url).startsWith('/api/slots')) {
      const name = new URL(url, 'https://x').searchParams.get('project');
      return reply({ name, enabled: false, slots: [], rootTerminal: name === 'mono' });
    }
    if (url === '/api/groups') {
      if (refuseSave) return { ok: false, status: 409, json: async () => ({ error: 'changed somewhere else' }) };
      versions.push([JSON.parse(options.body).version, groups.version]);
      groups = { version: `${groups.version}+`, list: JSON.parse(options.body).groups };
      return reply(groups);
    }
    if (url === '/api/admin/kill') tasks = tasks.filter((t) => t.session !== JSON.parse(options.body).target);
    return reply({});
  };
  w.localStorage.setItem('triplec-mux', JSON.stringify({ layout: 4, expanded: ['/other', 'builder', 'mono'] }));
  w.eval(readFileSync(join(here, 'public', 'mux.js'), 'utf8'));
  const settle = () => new Promise((r) => setTimeout(r, 60));
  await settle();
  const mux = w.__muxForTest;
  const namesIn = (sel) => [...w.document.querySelectorAll(`${sel} .mux-task .mux-slot-name`)].map((e) => e.textContent).join();
  check('a session no group names is under Other', namesIn('.mux-other') === 'Builder,two words,wd-1,mono · main checkout', namesIn('.mux-other'));
  groups = { version: 'g2', list: [{ name: 'merges', sessions: ['wd-*'] }, { name: 'builder', sessions: ['Builder'] }] };
  version = { version: '2', error: null };
  await mux.pollVersion();
  await settle();
  const inGroup = (name) => namesIn(`[data-group="${name}"]`);
  check('a new arrangement is shown at once, by name and by pattern, and a group is not its namesake project',
    inGroup('builder') === 'Builder' && inGroup('merges') === 'wd-1' && namesIn('[data-project="builder"]') === '', `${inGroup('builder')} ${inGroup('merges')}`);
  const order = [...w.document.querySelectorAll('#mux-projects > section')].map((e) => e.dataset.group || e.dataset.project || 'Other').join();
  check('the groups come first, in the file\'s order', order === 'merges,builder,mono,builder,Other', order);
  const icons = [...w.document.querySelectorAll('#mux-projects .mux-kind')].map((e) => e.dataset.kindOf).join();
  check('and each kind of heading has its own icon', icons === 'custom,custom,folder,folder', icons);

  // Drag and drop, as the browser reports it.
  const rowOf = (name) => [...w.document.querySelectorAll('.mux-task')].find((r) => r.querySelector('.mux-slot-name').textContent.startsWith(name));
  const headOf = (name) => w.document.querySelector(`[data-group="${name}"] .mux-project-head`);
  const fire = (el, type) => {
    const e = new w.Event(type, { bubbles: true, cancelable: true });
    e.dataTransfer = { setData() {} };
    el.dispatchEvent(e);
    return e;
  };
  const drag = async (from, to) => {
    fire(from, 'dragstart');
    const over = fire(to, 'dragover').defaultPrevented;
    if (over) fire(to, 'drop');
    fire(from, 'dragend');
    await settle();
    return over;
  };
  const entries = (name) => groups.list.find((g) => g.name === name).sessions.join();
  await drag(rowOf('two words'), rowOf('Builder'));
  check('a session dropped on another goes in before it', inGroup('builder') === 'two words,Builder' && entries('builder') === 'two words,Builder', entries('builder'));
  await drag(rowOf('wd-1'), headOf('builder'));
  check('one dropped on a heading goes last, out of the pattern that had it', inGroup('builder') === 'two words,Builder,wd-1' && inGroup('merges') === '', inGroup('builder'));
  await drag(rowOf('wd-1'), w.document.querySelector('.mux-other'));
  check('one dropped on Other is in no group, a pattern\'s included', inGroup('merges') === '' && /wd-1/.test(namesIn('.mux-other')) && entries('merges') === 'wd-*,!wd-1', entries('merges'));
  check('a project\'s own terminal is not dragged', !rowOf('mono').draggable && !w.document.querySelector('[data-project] .mux-slot[draggable="true"]'));
  check('nothing is dropped on a project', !(await drag(rowOf('wd-1'), w.document.querySelector('[data-project="mono"]'))));
  await drag(headOf('builder'), headOf('merges'));
  check('a group is dragged before another', groups.list.map((g) => g.name).join() === 'builder,merges');
  w.prompt = () => 'urgent';
  await drag(rowOf('wd-1'), w.document.querySelector('.mux-new-group'));
  check('a session dropped on New group starts one', inGroup('urgent') === 'wd-1', JSON.stringify(groups.list));
  const ask = w.document.querySelector('#mux-ask-sheet');
  const removeUrgent = () => w.document.querySelector('[aria-label^="Remove the group urgent"]').click();
  const kept = groups;
  removeUrgent();
  check('the x on a group asks in a dialog, saying its sessions stay', !ask.classList.contains('hidden')
    && /urgent/.test(ask.textContent) && /keep running/.test(ask.textContent) && groups === kept);
  ask.querySelector('button[data-close-ask]').click();
  removeUrgent();
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  check('Cancel and Escape remove nothing', ask.classList.contains('hidden') && groups === kept);
  removeUrgent();
  w.document.querySelector('#mux-ask-yes').click();
  await settle();
  check('a yes removes that group and no other', ask.classList.contains('hidden')
    && groups.list.map((g) => g.name).join() === kept.list.map((g) => g.name).filter((n) => n !== 'urgent').join(), JSON.stringify(groups.list));
  fire(rowOf('Builder'), 'dragstart');
  const held = rowOf('Builder');
  mux.renderSidebar();
  check('a poll does not take the row away mid-drag', held.isConnected);
  fire(held, 'dragend');
  mux.moveTask(tasks[0], 'merges');
  mux.moveTask(tasks[0], 'builder');
  await settle();
  check('a move made before the last is saved waits for it, and neither is lost', inGroup('builder') === 'two words,Builder'
    && versions.every(([sent, held]) => sent === held), JSON.stringify(versions));
  const pressed = rowOf('Builder');
  fire(pressed, 'pointerdown');
  mux.renderSidebar();
  check('nor from under a press', pressed.isConnected);
  fire(pressed, 'pointerup');
  await settle();
  check('letting go draws what was missed', !pressed.isConnected && Boolean(rowOf('Builder')));
  refuseSave = true;
  await drag(rowOf('two words'), w.document.querySelector('.mux-other'));
  check('a refused save is said and taken back', /changed somewhere else/.test(w.document.body.textContent) && inGroup('builder') === 'two words,Builder', inGroup('builder'));
  refuseSave = false;
  groups = { ...groups, list: [{ name: 'a', sessions: ['Builder'] }, { name: 'b', sessions: ['id-9'] }] };
  mux.state.groups = groups;
  check('a conversation\'s id outranks its tmux name', mux.groupOf({ session: 'Builder', sessionId: 'id-9' }).name === 'b');
  mux.renderSidebar();
  const asked = calls.filter((c) => c.url === '/api/projects').length;
  await mux.pollVersion();
  check('the same version reads nothing again', calls.filter((c) => c.url === '/api/projects').length === asked);
  version = { version: '3', error: 'it is not valid JSON' };
  await mux.pollVersion();
  check('a mistake in it is said, and the list stays', /not valid JSON/.test(w.document.body.textContent) && mux.state.projects.length === 2);
  check('the last screen of a session is there for its pane', w.muxScreen('Builder') === 'last seen' && w.muxScreen('gone') === null);
  check('custom groups are on by default, with a way to make one', Boolean(w.document.querySelector('.mux-new-group')));
  check("a pane's close button is a minimize", w.document.querySelector('.mux-pane-btn[data-act="close"]')?.getAttribute('aria-label') === 'Minimize');

  // A narrow pane's ⋯: the controls used less often, as a menu.
  {
    const paneEl = w.document.querySelector('.mux-pane');
    const more = paneEl.querySelector('[data-act="more"]');
    const menu = paneEl.querySelector('.mux-pane-more');
    check('the menu holds Shell, Run, Font, Full screen, the phone link and Swap, and the row keeps the rest',
      [...menu.querySelectorAll('.mux-pane-btn')].map((b) => b.dataset.act).join() === 'shell,run,font,full,phone,swap'
      && ['listen', 'attach', 'close'].every((act) => paneEl.querySelector(`.mux-pane-head > [data-act="${act}"]`)));
    check('⋯ is there whenever Swap is, an empty pane included', !more.hidden && !menu.querySelector('[data-act="swap"]').hidden);
    more.click();
    check('⋯ opens the menu', paneEl.classList.contains('more-open') && more.getAttribute('aria-expanded') === 'true');
    paneEl.querySelector('.mux-pane-scrim').click();
    check('a tap on the pane under it closes it', !paneEl.classList.contains('more-open') && more.getAttribute('aria-expanded') === 'false');
    more.click();
    menu.querySelector('[data-act="font"]').click();
    check('picking from it closes it', !paneEl.classList.contains('more-open'));
    const css = readFileSync(join(here, 'public', 'mux.css'), 'utf8');
    check('wide, the menu is no box and its buttons are in the row; narrow, it is asked of the pane',
      /\.mux-pane-more \{ display: contents; \}/.test(css) && /@container \(max-width: 500px\) \{[^@]*\.mux-pane\.more-open \.mux-pane-more \{ display: flex; \}/.test(css));
  }

  // Switching sessions in one pane.
  const index = mux.state.focus;
  const pane = mux.state.panes[index];
  const say = (frame, msg) => w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-term', ...msg }, origin: 'https://claude.example.com', source: frame.contentWindow,
  }));
  const show = (session) => { mux.openIn(index, { kind: 'session', session, dir: '/', cwd: `tmux:${session}` }); return pane.frame; };
  const first = show('one');
  say(first, { type: 'term-state', status: 'attached', text: 'rejoined' });
  const second = show('two');
  check('a terminal switched away from stays, out of sight', second !== first && first.isConnected && first.classList.contains('spare') && !second.classList.contains('spare'));
  const third = show('three');
  check('one that had not connected yet does not', !second.isConnected && third.isConnected);
  say(third, { type: 'term-state', status: 'attached', text: 'rejoined' });
  check('going back shows the same page again, not a new one', show('one') === first && !first.classList.contains('spare') && third.classList.contains('spare') && pane.sub === 'rejoined');
  const sub = pane.el.querySelector('.mux-pane-sub');
  say(first, { type: 'term-state', status: 'reconnecting', text: 'Reconnecting…', busy: true });
  check('a lost connection is said in the pane\'s header', sub.textContent === 'Reconnecting…' && sub.classList.contains('busy') && sub.classList.contains('trouble'));
  say(first, { type: 'term-state', status: 'attached', text: 'rejoined', busy: false });
  check('and no longer once it is back', sub.textContent === 'rejoined' && !sub.classList.contains('busy') && !sub.classList.contains('trouble'));
  say(third, { type: 'term-state', status: 'ended', text: 'session ended' });
  check('one whose session ends out of sight is let go', !third.isConnected && pane.sub === 'rejoined');
  for (let i = 0; i < 14; i++) say(show(`many-${i}`), { type: 'term-state', status: 'attached', text: '' });
  check('and only so many are kept, the latest', pane.kept.length === 10 && !first.isConnected && pane.kept.at(-1).key.includes('many-12'), String(pane.kept.length));

  const x = (label) => w.document.querySelector(`.mux-end[aria-label="End ${label}"]`);
  mux.openTask(tasks[0]);
  await settle();
  const lit = () => [...w.document.querySelectorAll('.mux-task.in-focus')].map((r) => r.querySelector('.mux-slot-name').textContent).join();
  const litFirst = lit();
  const other = mux.state.focus === 0 ? 1 : 0;
  const mine = mux.state.focus;
  mux.focusPane(other);
  check('the row of the pane with the keyboard is marked, and only while it has it', /^Builder/.test(litFirst) && !/Builder/.test(lit())
    && rowOf('Builder').classList.contains('on-screen'), `${litFirst} | ${lit()}`);
  mux.focusPane(mine);
  let said = '';
  w.confirm = (text) => { said = text; return false; };
  x('Builder').click();
  await settle();
  check('the x asks first, naming the session and that it is working', /Builder/.test(said) && /working right now/.test(said)
    && !calls.some((c) => c.url === '/api/admin/kill'));
  w.confirm = () => true;
  x('Builder').click();
  await settle();
  const sent = calls.find((c) => c.url === '/api/admin/kill')?.body;
  check('then it ends exactly that one', sent?.target === 'Builder' && sent.any && sent.force, JSON.stringify(sent));
  check('its row and its pane go', !x('Builder') && !mux.state.panes.some((p) => p.session === 'Builder') && Boolean(x('two words')));
  w.document.querySelector('[data-project="mono"] .mux-end').click();
  await settle();
  check('a project\'s own terminal ends by its session\'s name', calls.filter((c) => c.url === '/api/admin/kill').at(-1).body.target === 'claude-mono');
  w.close();
}

console.log('the task manager drawer');
{
  const dom = new JSDOM(readFileSync(join(here, 'public', 'mux.html'), 'utf8'), {
    runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux',
  });
  const w = dom.window;
  const $ = (sel) => w.document.querySelector(sel);
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const base = { attachedClients: 0, createdAt: Date.now() - 840_000, rssKb: 425 * 1024 };
  let sessions = [
    { ...base, name: 'claude-demo', project: 'demo', isClaudeSession: true, hasClaude: true, working: true, attachedClients: 1 },
    { ...base, name: 'shell-demo', project: 'demo', isShell: true },
    { ...base, name: 'mine', project: null },
  ];
  let reads = 0;
  const kills = [];
  w.fetch = async (url, options = {}) => {
    const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (url === '/api/admin/overview') { 
      reads++;
      // Half a core's worth between any two readings, on a box of four.
      const now = Date.now();
      return reply({ host: { cpus: 4, cpuMs: now * 1.6, cpuAt: now }, surfaces: { tmux: sessions.map((s) => ({ ...s, cpuMs: s.name === 'mine' ? null : now / 2, cpuAt: now })) },
        system: [{ label: 'Chrome (background)', chrome: true, processes: 3, rssKb: 1024, cpuMs: now * 0.4, cpuAt: now }] });
    }
    const body = JSON.parse(options.body);
    kills.push(body);
    if (!body.force) return reply({ error: 'ending it cannot be undone' }, 409);
    sessions = sessions.filter((s) => s.name !== body.target);
    return reply({ stopped: true });
  };
  const asked = [];
  let answer = false;
  w.confirm = (q) => { asked.push(q); return answer; };
  const opened = [];
  w.muxOpenSession = (name) => opened.push(name);
  w.eval(readFileSync(join(here, 'public', 'terminals.js'), 'utf8'));
  w.eval(readFileSync(join(here, 'public', 'tasks.js'), 'utf8'));
  await settle();
  const isOpen = () => w.document.body.classList.contains('tasks-open');
  check('it starts closed, and asks the server nothing', !isOpen() && reads === 0 && $('#mux-tasks').hasAttribute('inert'));
  $('#mux-tasks-open').click();
  await settle();
  const text = () => [...w.document.querySelectorAll('#mux-tasks-list .row')].map((r) => r.textContent);
  check('Tasks opens it on the terminals running', isOpen() && text().length === 3
    && /demoCPU — · 425 MB · 14m oldworking1 attachedclaudeOpenEnd/.test(text()[0]), text().join(' | '));
  await new Promise((r) => setTimeout(r, 900));
  check('a moment later it says how much of the box each is using', /CPU 13% · 425 MB/.test(text()[0]) && /CPU — /.test(text()[2])
    && /CPU 25% of 40% in use /.test($('#mux-tasks-note').textContent), `${text().join(' | ')} ${$('#mux-tasks-note').textContent}`);
  const sysRows = () => [...w.document.querySelectorAll('#mux-tasks-system-list .row')].map((r) => r.textContent).join(' | ');
  check('the system is behind a switch, off to begin with', $('#mux-tasks-system-list').classList.contains('hidden') && !$('#mux-tasks-system').checked);
  $('#mux-tasks-system').click();
  check('…which shows Chrome, and a last row that makes it add up', !$('#mux-tasks-system-list').classList.contains('hidden')
    && /Chrome \(background\)CPU 10% · 1 MB · 3 processes \| Everything elseCPU (5\.\d|4\.9)%/.test(sysRows()), sysRows());
  check('…and is remembered', w.localStorage.getItem('triplec-tasks-system') === '1');
  check('a session that is not ours has no End', w.document.querySelectorAll('#mux-tasks-list .kill-btn:not(.open-btn)').length === 2);
  check('End all counts only what can be ended', $('#mux-tasks-end-all').textContent === 'End all 2');
  w.document.querySelectorAll('#mux-tasks-list .open-btn')[2].click();
  check('Open hands any of them to a pane, and gets out of the way', opened.join() === 'mine' && !isOpen());
  $('#mux-tasks-open').click();
  await settle();
  const first = $('#mux-tasks-list .kill-btn:not(.open-btn)');
  first.click();
  await settle();
  check('End asks first, saying it is working', /working right now/.test(asked[0]) && /cannot be undone/.test(asked[0]), asked[0]);
  check('…and No ends nothing', kills.length === 1 && kills[0].force === false && text().length === 3);
  answer = true;
  first.click();
  await settle();
  check('…and Yes ends exactly that session', kills.at(-1).force === true && kills.at(-1).target === 'claude-demo' && text().length === 2,
    JSON.stringify(kills));
  sessions.push({ ...base, name: 'claude-late', project: 'late', isClaudeSession: true, awaiting: 'question' });
  $('#mux-tasks-end-all').click();
  await settle();
  check('End all asks once, about what is running now', asked.length === 3 && /End all 2/.test(asked[2]) && /1 waiting for an answer/.test(asked[2]), asked[2]);
  check("…and leaves someone's own session alone", sessions.length === 1 && sessions[0].name === 'mine');
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape' }));
  const before = reads;
  await new Promise((r) => setTimeout(r, 2200));
  check('Escape closes it, and the polling stops', !isOpen() && reads === before);
  w.close();
}

await rm(root, { recursive: true, force: true });
await rm(remotes, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
process.exit(0);
