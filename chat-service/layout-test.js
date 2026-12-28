/**
 * Tests for the shared Mux layout: the box's copy (layout.js) and two devices
 * following it (public/mux.js, in jsdom).
 *
 * What has to hold is what a person with a laptop and a phone sees: something opened
 * on one is in the same pane on the other, two devices changing different panes at
 * once both keep their change, a device that wakes with an old layout takes the
 * current one instead of putting its old one back, and a device that stepped out
 * neither sends nor follows until it steps back in.
 *
 * Run: node chat-service/layout-test.js
 */
import { mkdtemp, readFile, rm } from 'fs/promises';
import { readFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'triplec-layout-'));
process.env.CW_MUX_DIR = dir;
const { createLayoutStore, cleanPatch } = await import('./layout.js');
const { applyLimits } = await import('./limits.js');

let passed = 0;
const failures = [];
function check(label, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const refuses = (body) => {
  try {
    cleanPatch(body);
    return false;
  } catch (err) {
    return err.status === 400;
  }
};
const pane = (project, slot = 0) => ({
  kind: 'terminal', project, slot, cwd: `/workspace/projects/${project}`, title: '', agent: 'claude',
});

console.log("the box's copy");
{
  const file = () => join(dir, 'layout.json');
  const store = createLayoutStore({ file, holdMs: 600 });
  const empty = await store.get();
  check('none yet is revision 0 with no layout', empty.rev === 0 && empty.state === null && typeof empty.id === 'string');
  const one = await store.patch({ set: { layout: 3 }, panes: { 0: pane('a'), 2: pane('b') } });
  check('a change is applied to the fields and panes it names',
    one.rev === 1 && one.state.layout === 3 && one.state.panes[0].project === 'a' && one.state.panes[1] === null && one.state.panes[2].project === 'b');
  const [, two] = await Promise.all([store.patch({ panes: { 3: pane('d') } }), store.patch({ panes: { 1: pane('c') } })]);
  check('two arriving together both land', two.rev === 3 && two.state.panes[3].project === 'd');
  check('…and each touches only its own pane', two.state.panes[0].project === 'a' && two.state.panes[1].project === 'c' && two.state.layout === 3);
  check('a change that changes nothing is not a revision', (await store.patch({ set: { layout: 3 } })).rev === 3);
  await store.flushed();
  const again = createLayoutStore({ file });
  check('it is on disk, and the next service start has it',
    JSON.stringify(await again.get()) === JSON.stringify(two) && JSON.parse(await readFile(file(), 'utf8')).rev === 3);

  const started = Date.now();
  const same = await store.waitFor({ id: two.id, rev: 3 });
  check('asked for news with nothing new, it holds, then answers the same', same.rev === 3 && Date.now() - started >= 590);
  const held = store.waitFor({ id: two.id, rev: 3 });
  await sleep(20);
  const t = Date.now();
  await store.patch({ panes: { 0: null } });
  const news = await held;
  check('…and a change answers it at once', news.rev === 4 && news.state.panes[0] === null && Date.now() - t < 400);
  check('a device with an older revision is answered at once', (await store.waitFor({ id: two.id, rev: 1 })).rev === 4);
  check('…and so is one holding a revision of a file that is gone', (await store.waitFor({ id: 'other', rev: 4 })).rev === 4);
  const gone = new AbortController();
  const dropped = store.waitFor({ id: two.id, rev: 4 }, gone.signal);
  gone.abort();
  await dropped;
  check('a request that goes away is not kept waiting', store.waiting() === 0);

  check('an unknown field is refused', refuses({ set: { focus: 1 } }));
  check('a layout that is not a count of panes is refused', refuses({ set: { layout: 99 } }) && refuses({ set: { layout: '2' } }));
  check('a pane past the last is refused', refuses({ panes: { 16: pane('a') } }) && refuses({ panes: { '-1': null } }));
  check('a pane of an unknown kind is refused', refuses({ panes: { 0: { ...pane('a'), kind: 'chat' } } }));
  check('text longer than a path is refused', refuses({ panes: { 0: { ...pane('a'), cwd: 'x'.repeat(2000) } } }));
  check('a pane keeps only what a pane is', JSON.stringify(cleanPatch({ panes: { 0: { ...pane('a'), el: 'x', src: 'javascript:1' } } }).panes[0]) === JSON.stringify(pane('a')));
}

console.log('two devices');
{
  await rm(join(dir, 'layout.json'), { force: true });
  const store = createLayoutStore({ file: () => join(dir, 'layout.json'), holdMs: 300 });
  const page = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  let offline = false;
  // Requests being answered, so a check waits for the devices to finish talking
  // rather than for a number of milliseconds a busy box does not keep to.
  let talking = 0;
  async function settle() {
    let quiet = 0;
    let rev = -1;
    for (let i = 0; i < 1000 && quiet < 6; i++) {
      await sleep(10);
      const now = (await store.get()).rev;
      quiet = talking === 0 && now === rev ? quiet + 1 : 0;
      rev = now;
    }
  }
  async function until(test, ms = 15000) {
    for (const end = Date.now() + ms; Date.now() < end && !(await test());) await sleep(25);
  }

  /** A browser on the deployment, its requests answered as server.js answers them. */
  async function device({ syncLayout = true, stored = null, choice = null } = {}) {
    const html = applyLimits(page, { slots: 4, panes: 4, workspaces: 2, syncLayout });
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
    const w = dom.window;
    const sent = [];
    w.fetch = async (url, options = {}) => {
      const u = new URL(String(url), 'https://claude.example.com');
      const reply = (body, code = 200) => ({ ok: code < 400, status: code, json: async () => body });
      if (u.pathname !== '/api/mux/layout') return reply({ projects: [], sessions: [] });
      if (offline) throw new Error('offline');
      if (options.method === 'POST') {
        sent.push(JSON.parse(options.body));
        talking += 1;
        // Counted until the page has had a turn with the answer, not only until it is sent.
        setTimeout(() => { talking -= 1; }, 0);
        try {
          return reply(await store.patch(JSON.parse(options.body)));
        } catch (err) {
          return reply({ error: err.message }, err.status || 500);
        }
      }
      if (!u.searchParams.has('rev')) {
        talking += 1;
        setTimeout(() => { talking -= 1; }, 0);
        return reply(await store.get());
      }
      const answer = await store.waitFor({ id: u.searchParams.get('id'), rev: Number(u.searchParams.get('rev')) }, options.signal);
      if (options.signal?.aborted) throw new Error('aborted');
      return reply(answer);
    };
    w.Notification = undefined;
    const errors = [];
    w.addEventListener('error', (e) => errors.push(e.message));
    if (stored) w.localStorage.setItem('triplec-mux', JSON.stringify(stored));
    if (choice) w.localStorage.setItem('triplec-mux-sync', choice);
    w.eval(js);
    await settle();
    return { w, mux: w.__muxForTest, doc: w.document, sent, errors };
  }
  const projects = (d) => d.mux.state.panes.map((p) => p.project);
  const open = (d, index, project) => d.mux.openIn(index, { kind: 'terminal', project, slot: 0, cwd: `/workspace/projects/${project}`, title: '' });

  const laptop = await device({ stored: { layout: 2, expanded: ['a'], panes: [pane('a'), null, pane('b')] } });
  const first = await store.get();
  check('the first device to load gives the box its layout', laptop.errors.length === 0 && first.rev === 1
    && first.state.layout === 2 && first.state.panes[0].project === 'a' && first.state.panes[2].project === 'b', JSON.stringify(first));
  check('the Layout switch is shown, on Synced', !laptop.doc.querySelector('#mux-sync').hidden
    && laptop.doc.querySelector('[data-sync="on"]').classList.contains('active'));

  const phone = await device({ stored: { layout: 1, expanded: [], panes: [pane('old')] } });
  check('a second device takes that layout, not its own old one', phone.errors.length === 0
    && JSON.stringify(projects(phone)) === JSON.stringify(['a', null, 'b', null]) && phone.mux.state.layout === 2
    && phone.mux.state.expanded.has('a'), JSON.stringify(projects(phone)));
  check('…and sends nothing of its old one', phone.sent.length === 0 && (await store.get()).rev === 1, JSON.stringify(phone.sent));
  check('…and remembers it for its next start', JSON.parse(phone.w.localStorage.getItem('triplec-mux')).panes[2].project === 'b');

  open(phone, 1, 'c');
  await settle();
  check('something opened on the phone is in the same pane on the laptop', laptop.mux.state.panes[1].project === 'c'
    && Boolean(laptop.mux.state.panes[1].el?.querySelector('iframe')), JSON.stringify(projects(laptop)));
  check('…sent as that one pane, not the whole layout', phone.sent.length === 1 && Object.keys(phone.sent[0].panes).join() === '1'
    && !('layout' in phone.sent[0].set), JSON.stringify(phone.sent));

  laptop.mux.showPanes(4, 0);
  await settle();
  check('how many panes are on screen follows too', phone.mux.state.layout === 4 && phone.mux.paneCount() === 4);
  laptop.mux.closePane(0);
  await settle();
  check('…and so does closing one', phone.mux.state.panes[0].project === null && !phone.mux.state.panes[0].cwd);

  open(laptop, 0, 'x');
  open(phone, 3, 'y');
  await settle();
  const want = JSON.stringify(['x', 'c', 'b', 'y']);
  check('two devices changing different panes at once both keep theirs',
    JSON.stringify(projects(laptop)) === want && JSON.stringify(projects(phone)) === want, `${projects(laptop)} / ${projects(phone)}`);

  const quiet = (await store.get()).rev;
  await sleep(700);
  check('with nothing changing, nothing is sent', (await store.get()).rev === quiet && laptop.errors.length + phone.errors.length === 0);

  // The phone steps out.
  phone.doc.querySelector('[data-sync="off"]').click();
  check('This device: the switch says so', !phone.mux.syncing() && phone.doc.querySelector('[data-sync="off"]').classList.contains('active'));
  const before = (await store.get()).rev;
  open(phone, 0, 'mine');
  phone.mux.showPanes(1, 0);
  await settle();
  check('a device with its own layout changes nobody else', (await store.get()).rev === before && laptop.mux.state.panes[0].project === 'x'
    && laptop.mux.state.layout === 4);
  open(laptop, 1, 'z');
  await settle();
  check('…and is not changed by them', phone.mux.state.panes[1].project === 'c' && phone.mux.state.panes[0].project === 'mine' && phone.mux.state.layout === 1);
  check('on its own it is offered two ways back', phone.doc.querySelector('[data-sync="on"]').textContent === 'Use shared'
    && !phone.doc.querySelector('[data-sync="mine"]').hidden && laptop.doc.querySelector('[data-sync="mine"]').hidden);
  phone.doc.querySelector('[data-sync="on"]').click();
  await settle();
  check('Use shared: it takes the shared layout as it is now', JSON.stringify(projects(phone)) === JSON.stringify(['x', 'z', 'b', 'y'])
    && phone.mux.state.layout === 4, JSON.stringify(projects(phone)));
  check('…and its own did not leak into it', (await store.get()).state.panes[0].project === 'x' && laptop.mux.state.layout === 4);

  // The other way back: what this device shows becomes everyone's.
  phone.doc.querySelector('[data-sync="off"]').click();
  phone.mux.closePane(1);
  open(phone, 0, 'p0');
  phone.mux.showPanes(2, 0);
  open(laptop, 3, 'meanwhile');
  await settle();
  phone.doc.querySelector('[data-sync="mine"]').click();
  await settle();
  const shared = JSON.stringify(['p0', null, 'b', 'y']);
  check('Share this: every device takes what this one shows, empty panes included',
    JSON.stringify(projects(laptop)) === shared && laptop.mux.state.layout === 2 && JSON.stringify(projects(phone)) === shared
    && phone.mux.syncing() && phone.doc.querySelector('[data-sync="mine"]').hidden, `${projects(laptop)} / ${projects(phone)}`);
  laptop.mux.showPanes(4, 0);
  open(laptop, 1, 'z');
  await settle();

  // A change made while the box cannot be reached is sent when it can be.
  offline = true;
  open(phone, 2, 'late');
  await settle();
  offline = false;
  await until(async () => (await store.get()).state.panes[2]?.project === 'late');
  check('a change the box did not hear is sent again', (await store.get()).state.panes[2].project === 'late');
  await until(() => laptop.mux.state.panes[2].project === 'late');
  check('…and reaches the other device once it can ask again', laptop.mux.state.panes[2].project === 'late', JSON.stringify(projects(laptop)));

  // The deployment's default the other way: each device its own, until one opts in.
  const own = await device({ syncLayout: false, stored: { layout: 1, panes: [pane('solo')] } });
  check('with mux.syncLayout off a device starts with its own layout', !own.mux.syncing() && own.mux.state.panes[0].project === 'solo'
    && own.doc.querySelector('[data-sync="off"]').classList.contains('active') && own.sent.length === 0);
  own.doc.querySelector('[data-sync="on"]').click();
  await settle();
  check('…and can still join the shared one', own.mux.syncing() && own.mux.state.panes[0].project === 'p0');

  const old = new JSDOM(page, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  let asked = 0;
  old.window.fetch = async (url) => {
    if (String(url).includes('/api/mux/layout')) asked += 1;
    return { ok: true, status: 200, json: async () => ({ projects: [], sessions: [] }) };
  };
  old.window.Notification = undefined;
  old.window.eval(js);
  await sleep(60);
  check('a server that keeps no layout is not asked for one, and the switch is not shown',
    asked === 0 && old.window.document.querySelector('#mux-sync').hidden);

  for (const d of [laptop, phone, own]) d.w.close();
  old.window.close();
}

await rm(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
process.exit(0);
