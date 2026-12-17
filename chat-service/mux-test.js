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
 *   3. The two pages, in jsdom: the mux, and the chat embedded in its panes. What
 *      has to hold is that a pane is a frame on the chat (so the phone sees the same
 *      conversation), that a turn ending unwatched lights the ring, that closing a
 *      pane stops nothing, and that an embedded chat leaves the device's own tabs
 *      alone.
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
    live: [{ cwd: slots.slotPath(p, 4), sessionId: 's4', busy: true }],
    others: [{ pid: 1, cwd: join(slots.slotPath(p, 5), 'src') }],
  });
  const at = (n) => listed.slots.find((s) => s.n === n);
  check('listSlots reports all ten', listed.enabled && listed.slots.length === 10);
  check('a slot with one of our chats mid-turn is busy and held', at(4).busy && at(4).held && at(4).sessions[0].sessionId === 's4');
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
  };
  for (const [pid, argv] of Object.entries(procs)) {
    await mkdir(join(fakeProc, pid), { recursive: true });
    await writeFile(join(fakeProc, pid, 'cmdline'), `${argv.join('\0')}\0`);
    await symlink(slots.slotPath(p, Number(pid) - 100), join(fakeProc, pid, 'cwd'));
  }
  const agents = (await slots.claudeCwds({ proc: fakeProc })).map((c) => c.pid).sort();
  check('a slot running Codex reads as held, as one running Claude does', JSON.stringify(agents) === '[101,102,103]', JSON.stringify(agents));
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
  clearInterval(manager.reaper);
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
  w.fetch = (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body });
    const reply = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
    if (String(url).startsWith('/api/projects')) {
      return reply({ projects: [{ name: 'demo', path: projectPath, sessions: [
        { sessionId: 'old-2', cwd: slotCwd(2), worktree: 'slot-2', title: 'slot two chat', mtime: 5 },
      ] }] });
    }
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
    if (String(url).startsWith('/api/live')) return reply({ sessions: [] });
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

  // "+" on the project: a free slot, preferring a clean one. Slot 1 is dirty and slot
  // 2 is held, so slot 3 it is.
  await mux.newChatInFreeSlot('demo');
  await new Promise((r) => setTimeout(r, 20));
  const prep = calls.find((c) => c.url === '/api/slots/prepare');
  check('a new chat prepares the first free, clean slot', prep && JSON.parse(prep.body).slot === 3, prep?.body);
  const frame = doc.querySelector('.mux-pane iframe');
  const src = new URL(frame?.src || 'x:', 'https://claude.example.com');
  check('the pane is the chat app, embedded, in that slot',
    src.pathname === '/chat/' && src.searchParams.get('embed') === '1' && src.searchParams.get('cwd') === slotCwd(3)
      && !src.searchParams.has('session'), frame?.src);
  check('the frame may use the microphone, for dictation', /microphone/.test(frame?.allow || ''));

  // The frame names its conversation once the server has attached it.
  const post = (data, source) => w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-chat', type: 'pane-state', ...data }, origin: 'https://claude.example.com', source,
  }));
  const pane0 = mux.state.panes[0];
  post({ cwd: slotCwd(3), sessionId: 'new-3', busy: false, sub: 'ready', title: '' }, pane0.frame.contentWindow);
  const stored = JSON.parse(w.localStorage.getItem('triplec-mux'));
  check('the session id the frame reports is what the layout saves', stored.panes[0].sessionId === 'new-3');

  // Open slot 2's chat in pane 2, then finish a turn in pane 1 while pane 2 has focus.
  mux.openIn(1, { project: 'demo', slot: 2, cwd: slotCwd(2), sessionId: 'old-2', title: 'slot two chat' });
  const second = new URL(mux.state.panes[1].frame.src);
  check('an existing chat opens joined by its session id', second.searchParams.get('session') === 'old-2');
  check('opening an existing chat does not refresh its slot', calls.filter((c) => c.url === '/api/slots/prepare').length === 1);
  post({ cwd: slotCwd(3), sessionId: 'new-3', busy: true, sub: 'working…' }, pane0.frame.contentWindow);
  post({ cwd: slotCwd(3), sessionId: 'new-3', busy: false, sub: 'ready', title: 'fix the build' }, pane0.frame.contentWindow);
  check('a turn that ends in an unfocused pane lights its ring', pane0.attention && pane0.el.classList.contains('attention'));
  check('…and the slot row in the sidebar', doc.querySelector(`.mux-slot[data-cwd="${slotCwd(3)}"]`)?.classList.contains('is-attention'));
  check('…and the tab title counts it', /^\(1\) /.test(doc.title), doc.title);
  check('the pane takes the title the chat named itself', pane0.el.querySelector('.mux-pane-title').textContent === 'fix the build');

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
  mux.openIn(1, { project: 'demo', slot: 2, cwd: slotCwd(2), sessionId: 'old-2', title: 'slot two chat' });
  mux.focusPane(1, { input: false });

  // The voice button: the editor overlay's sheet, aimed at this pane's slot and chat.
  check('the mux declares itself to the overlay before it loads', w.cmoHost?.name === 'mux');
  check('mux.html loads the overlay from /chat/, after mux.js',
    /<script src="\/chat\/mux\.js"><\/script>[\s\S]*<script src="\/chat\/mobile-overlay\.js" defer><\/script>/.test(html));
  const opened = [];
  w.cmoHost.open = (target) => { opened.push(target); return Promise.resolve(); };
  pane0.el.querySelector('[data-act="listen"]').click();
  check('a chat pane\'s voice button opens the sheet on its slot and its conversation',
    opened.at(-1)?.cwd === slotCwd(3) && opened.at(-1)?.sessionId === 'new-3', JSON.stringify(opened));
  mux.openIn(1, { kind: 'terminal', project: 'demo', slot: 4, cwd: slotCwd(4) });
  mux.state.panes[1].el.querySelector('[data-act="listen"]').click();
  check('a terminal pane\'s asks about its slot, pinning no conversation',
    opened.at(-1)?.cwd === slotCwd(4) && opened.at(-1)?.sessionId === null, JSON.stringify(opened));
  mux.openIn(1, { project: 'demo', slot: 2, cwd: slotCwd(2), sessionId: 'old-2', title: 'slot two chat' });

  // A message from some other frame or origin is ignored.
  w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-chat', type: 'pane-state', busy: true }, origin: 'https://evil.example', source: pane0.frame.contentWindow,
  }));
  check('a message from another origin is ignored', !pane0.busy);

  // Clicking into the pane, which the frame reports, is looking at it.
  w.dispatchEvent(new w.MessageEvent('message', {
    data: { source: 'triplec-chat', type: 'pane-focus' }, origin: 'https://claude.example.com', source: pane0.frame.contentWindow,
  }));
  check('focusing the pane clears the ring and the count', !pane0.attention && !/^\(\d+\) /.test(doc.title)
    && mux.state.focus === 0);

  // Work happens in the slots. The main checkout is for looking at, and for
  // read-only work with an agent: a terminal starts there, a chat does not.
  const rootRow = doc.querySelector(`.mux-slot[data-cwd="${projectPath}"]`);
  check('the main checkout row is marked for read-only work, with a + that opens a terminal',
    rootRow?.classList.contains('view-only') && /terminal/i.test(rootRow.querySelector('.mux-add')?.title || '')
      && /read-only work/.test(rootRow.querySelector('.mux-slot-name').textContent), rootRow?.innerHTML);
  const prepares = calls.filter((c) => c.url === '/api/slots/prepare').length;
  await mux.startIn(1, 'demo', { n: 0, cwd: projectPath, created: true, sessions: [] }, 'chat');
  check('no chat starts in the main checkout',
    calls.filter((c) => c.url === '/api/slots/prepare').length === prepares && mux.state.panes[1].cwd === slotCwd(2));
  await mux.startIn(1, 'demo', { n: 0, cwd: projectPath, created: true, sessions: [] }, 'terminal');
  const mainPane = mux.state.panes[1];
  check('a terminal does, with nothing to prepare',
    calls.filter((c) => c.url === '/api/slots/prepare').length === prepares
      && mainPane.kind === 'terminal' && mainPane.cwd === projectPath && mainPane.slot === 0, JSON.stringify({ kind: mainPane.kind, cwd: mainPane.cwd }));
  check('and its pane says the main checkout is for reading, not building',
    /for reading and questions/.test(mainPane.el.querySelector('.mux-pane-note').textContent)
      && !mainPane.el.querySelector('.mux-pane-note').classList.contains('hidden'));
  check('its frame is the project\'s own terminal session', /[?&]slot=0(&|$)/.test(mainPane.frame?.src || ''), mainPane.frame?.src);
  check('a terminal pane carries no deprecation line', mainPane.el.querySelector('.mux-pane-deprecated').classList.contains('hidden'));
  const chatWarn = pane0.el.querySelector('.mux-pane-deprecated');
  check('a chat pane says chats are deprecated, with the way to a terminal',
    !chatWarn.classList.contains('hidden') && /deprecated/.test(chatWarn.textContent)
      && Boolean(chatWarn.querySelector('[data-act="to-terminal"]')), chatWarn.outerHTML);
  check('and no chat is offered for new panes', !doc.querySelector('.mux-kinds [data-kind="chat"]')
    && Boolean(doc.querySelector('.mux-kinds [data-agent="codex"]')) && pane0.el.querySelector('[data-act="new"]').hidden);
  mux.openIn(1, { project: 'demo', slot: 2, cwd: slotCwd(2), sessionId: 'old-2', title: 'slot two chat' });
  check('the terminal is what a + opens, unless chosen otherwise', mux.state.newKind === 'terminal');

  // A slot reset after its last conversation is not called by that conversation.
  mux.state.slots.get('demo').slots[1].resetAt = 10;
  mux.closePane(1);
  mux.renderSidebar();
  check("a reset slot's row forgets the conversation that ended",
    doc.querySelector(`.mux-slot[data-cwd="${slotCwd(2)}"] .mux-slot-title`)?.textContent === 'Nothing yet');
  mux.state.slots.get('demo').slots[1].resetAt = null;
  mux.openIn(1, { project: 'demo', slot: 2, cwd: slotCwd(2), sessionId: 'old-2', title: 'slot two chat' });

  // Closing and shrinking stop nothing.
  const before = calls.length;
  mux.closePane(1);
  w.document.querySelector('[data-layout="1"]').click();
  check('closing a pane and shrinking the layout call nothing on the server',
    calls.slice(before).every((c) => c.method === 'GET'), JSON.stringify(calls.slice(before)));
  const kept = JSON.parse(w.localStorage.getItem('triplec-mux'));
  check('a pane off screen keeps its place in the layout', kept.layout === 1 && kept.panes[0].sessionId === 'new-3');
  check('one pane on screen in the one-pane layout', doc.querySelectorAll('.mux-pane').length === 1);
  w.close();
}

console.log('mux: managing projects');
{
  // Adding, inspecting and removing projects moved here from the deprecated chat.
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
    if (u.startsWith('/api/live')) return reply({ sessions: [] });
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
    if (u.startsWith('/api/live')) return reply({ sessions: [] });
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
  w.fetch = (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET' });
    const reply = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (String(url).startsWith('/api/projects')) return reply({ projects: [{ name: 'demo', path, sessions: [] }] });
    if (String(url).startsWith('/api/slots')) {
      return reply({ name: 'demo', path, enabled: true, rootTerminal: false, slots: Array.from({ length: 8 }, (_, i) => ({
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

  // The choice itself, in the footer.
  const button = doc.querySelector('#mux-opens');
  check('the footer says where notifications open, the editor by default',
    !button.hidden && /the editor/.test(button.textContent), button.textContent);
  button.click();
  await new Promise((r) => setTimeout(r, 30));
  check('one click sends them to the mux, stored where the worker reads it',
    store.get('triplec-prefs|/chat/prefs/notification-opens') === 'mux' && /the Mux/.test(button.textContent),
    `${JSON.stringify([...store])} ${button.textContent}`);
  button.click();
  await new Promise((r) => setTimeout(r, 30));
  check('and another puts them back', store.get('triplec-prefs|/chat/prefs/notification-opens') === 'editor');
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
  check('a second workspace of the same name is refused', /already has a workspace/.test(await refusal({ project: 'ninja', name: 'feature a' })));
  check('a workspace of a workspace is refused', /is a workspace itself/.test(await refusal({ project: 'ninja--feature-a', name: 'X' })));
  check('a branch git would not accept is refused', /not a branch name/.test(await refusal({ project: 'ninja', name: 'Y', branch: 'a..b' })));
  check('an option dressed as a branch is refused', /not a branch name/.test(await refusal({ project: 'ninja', name: 'Z', branch: '-f' })));
  check('a project name that is a path is refused', Boolean(await refusal({ project: '../etc', name: 'W' })));
  check('a name with nothing to name a folder by is refused', /letter or a digit/.test(await refusal({ project: 'ninja', name: '!!!' })));
  await manager.createWorkspace({ project: 'ninja', name: 'D' });
  await manager.createWorkspace({ project: 'ninja', name: 'E' });
  check('five to a repository, the project included', /already has 5 workspaces/.test(await refusal({ project: 'ninja', name: 'F' })),
    String(await refusal({ project: 'ninja', name: 'F' })));
  check('and nothing is left behind by a refusal', !(await exists(join(root, 'ninja--f'))));
}

console.log('mux: two windows, 1-3 on one screen and 4-6 on the other');
{
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dir = '/workspace/projects/demo';
  const cwd = (n) => `${dir}/.claude/worktrees/slot-${n}`;
  const term = (n) => ({ kind: 'terminal', project: 'demo', slot: n, cwd: cwd(n), sessionId: null, title: '' });
  const boot = (session) => {
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
    const w = dom.window;
    const reply = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    w.fetch = (url) => {
      const u = String(url);
      if (u.startsWith('/api/projects')) return reply({ projects: [{ name: 'demo', path: dir, sessions: [] }] });
      if (u.startsWith('/api/slots')) return reply({ project: 'demo', enabled: true, main: { n: 0, cwd: dir, created: true, sessions: [] }, slots: [] });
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
  stored.panes[1] = { kind: 'chat', project: null, slot: null, cwd: null, sessionId: null, title: '' };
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
  one.w.close();
}

console.log('chat, embedded');
{
  const html = readFileSync(join(here, 'public', 'index.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'app.js'), 'utf8');
  const cwd = '/workspace/projects/demo/.claude/worktrees/slot-3';
  const q = new URLSearchParams({ embed: '1', cwd, project: 'demo', session: 'abc' });
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: `https://claude.example.com/chat/?${q}` });
  const w = dom.window;
  const calls = [];
  w.fetch = (url) => {
    calls.push(String(url));
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ sessions: [], projects: [], models: [] }) });
  };
  const sent = [];
  w.WebSocket = function () {
    this.addEventListener = () => {};
    this.send = (m) => sent.push(JSON.parse(m));
    this.close = () => {};
    this.readyState = 0;
  };
  w.WebSocket.CONNECTING = 0;
  w.WebSocket.OPEN = 1;
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  const posted = [];
  const parent = { postMessage: (m) => posted.push(m) };
  Object.defineProperty(w, 'parent', { get: () => parent });
  w.localStorage.setItem('claude-chat-panes', JSON.stringify({ panes: [{ cwd: '/workspace/projects/other', project: 'other' }], activeKey: '/workspace/projects/other' }));
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  await new Promise((r) => setTimeout(r, 100));
  const hooks = w.__panesForTest;

  check('the embedded chat boots without an error', errors.length === 0, errors.join('; '));
  check('it is marked embedded, which hides the navigation', w.document.documentElement.classList.contains('embed'));
  check('it opens exactly the conversation it was given', hooks.panes.size === 1
    && [...hooks.panes.values()][0].sessionId === 'abc' && [...hooks.panes.values()][0].sessionCwd === cwd);
  check("it leaves this device's own tabs alone",
    JSON.parse(w.localStorage.getItem('claude-chat-panes')).panes[0].cwd === '/workspace/projects/other');
  check('it loads no list and polls nothing', !calls.some((u) => u.includes('/api/projects') || u.includes('/api/live')), calls.join(','));
  check('it tells the mux what its conversation is doing',
    posted.some((m) => m.source === 'triplec-chat' && m.type === 'pane-state' && m.sessionId === 'abc' && m.cwd === cwd));
  const pane = [...hooks.panes.values()][0];
  w.__handleEventForTest({ type: 'attached', conversationId: 'c1', sessionId: 'abc', busy: true }, pane);
  w.__handleEventForTest({ type: 'turn_complete' }, pane);
  const states = posted.filter((m) => m.type === 'pane-state').map((m) => m.busy);
  check('a turn starting and ending both reach the mux', states.includes(true) && states.at(-1) === false);
  w.document.querySelector('#input').dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
  check('a click inside the frame is reported to the mux', posted.some((m) => m.type === 'pane-focus'));
  w.close();
}

console.log('chat, deep link');
{
  const html = readFileSync(join(here, 'public', 'index.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'app.js'), 'utf8');
  const q = new URLSearchParams({
    cwd: '/workspace/projects/demo', sessionCwd: '/workspace/projects/demo/.claude/worktrees/slot-3', session: 'abc', project: 'demo',
  });
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: `https://claude.example.com/chat/?${q}` });
  const w = dom.window;
  w.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ sessions: [], projects: [], models: [] }) });
  w.WebSocket = function () {
    this.addEventListener = () => {};
    this.send = () => {};
    this.close = () => {};
    this.readyState = 0;
  };
  w.WebSocket.CONNECTING = 0;
  w.WebSocket.OPEN = 1;
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.eval(js);
  await new Promise((r) => setTimeout(r, 50));
  const pane = w.__panesForTest.activePane();
  check('a link from the mux opens that chat in its project\'s tab, in its slot',
    pane?.cwd === '/workspace/projects/demo' && pane.sessionId === 'abc'
      && pane.sessionCwd === '/workspace/projects/demo/.claude/worktrees/slot-3');
  check('…and drops its query for ?chat=1, so a refresh is an ordinary launch of the chat rather than the mux a bare /chat/ now opens', w.location.search === '?chat=1', w.location.search);
  check('…and is saved as one of the device\'s tabs', JSON.parse(w.localStorage.getItem('claude-chat-panes') || '{}').panes?.[0]?.sessionId === 'abc');
  w.close();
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
    JSON.stringify(read({})) === JSON.stringify({ slots: 10, panes: 8, workspaces: 5 }));
  check('each is taken from its own variable',
    JSON.stringify(read({ TRIPLEC_MUX_SLOTS: '20', TRIPLEC_MUX_PANES: '12', TRIPLEC_MUX_WORKSPACES: '2' }))
      === JSON.stringify({ slots: 20, panes: 12, workspaces: 2 }));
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
