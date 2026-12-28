/**
 * The Mux's layout, kept on the box so every device shows the same one.
 *
 * What is in which pane, how many panes are on screen, which projects are opened
 * out in the sidebar and what a + opens used to live only in each browser's
 * localStorage, so a phone and a laptop on the same deployment each had their own
 * arrangement. This is the deployment's copy. A device that has not detached itself
 * (the button in the Mux's sidebar) sends what it changed and follows what the
 * others changed.
 *
 * It is one file per deployment, so two deployments, or two people's, share nothing.
 *
 *   GET  /api/mux/layout                the layout: { id, rev, state }
 *   GET  /api/mux/layout?id=…&rev=…     the same, held until it is no longer that
 *                                       revision, or HOLD_MS, whichever is first
 *   POST /api/mux/layout                { set: { layout, … }, panes: { "2": {…} } }
 *
 * A change is a patch, not a whole layout: the fields that device changed, and the
 * panes it changed by index. Two devices changing different panes at the same moment
 * both land, and the same pane goes to whoever was last. `rev` counts changes and
 * `id` names this file's lifetime, so a device holding a revision of a file that has
 * since been lost knows to start over rather than wait for a number that never comes.
 *
 * Under CLAUDE_HOME, like the push subscriptions and for the same reason: the code
 * directory is replaced on every deploy.
 */
import { randomBytes } from 'crypto';
import { readFile, writeFile, mkdir, rename } from 'fs/promises';
import { dirname, join } from 'path';
import { CLAUDE_HOME } from './session-manager.js';

const FILE = () => join(process.env.CW_MUX_DIR || join(CLAUDE_HOME, 'mux'), 'layout.json');

/** How long a held GET waits before answering with nothing new. Under every proxy's idle limit. */
export const HOLD_MS = 25000;
// The most panes a deployment can be set to (mux.panes), so the most this keeps.
const MAX_PANES = 16;
const PANE_KINDS = ['terminal', 'shell', 'session', 'browser'];
const FIELDS = ['layout', 'expanded', 'newKind', 'newAgent'];

class LayoutError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const text = (value, max, what) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > max) throw new LayoutError(`${what} must be text of at most ${max} characters`);
  return value;
};

/** A pane as a device sent it, reduced to what a pane is. Null is an empty one. */
function cleanPane(raw, index) {
  if (raw === null) return null;
  const at = `pane ${index}`;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new LayoutError(`${at} must be an object or null`);
  if (!PANE_KINDS.includes(raw.kind)) throw new LayoutError(`${at}: kind must be one of ${PANE_KINDS.join(', ')}`);
  const slot = raw.slot ?? null;
  if (slot !== null && !(Number.isInteger(slot) && slot >= 0 && slot <= 64)) throw new LayoutError(`${at}: slot must be a whole number`);
  const pane = {
    kind: raw.kind,
    project: text(raw.project, 200, `${at}: project`),
    slot,
    cwd: text(raw.cwd, 1024, `${at}: cwd`),
    title: text(raw.title, 300, `${at}: title`) || '',
  };
  if (raw.kind === 'terminal') pane.agent = raw.agent === 'codex' ? 'codex' : 'claude';
  if (raw.kind === 'session') {
    pane.session = text(raw.session, 200, `${at}: session`);
    pane.dir = text(raw.dir, 1024, `${at}: dir`);
  }
  // Nothing in it: the same as empty, however it was spelled.
  return pane.cwd ? pane : null;
}

function cleanField(key, value) {
  if (key === 'layout') {
    if (!Number.isInteger(value) || value < 1 || value > MAX_PANES) throw new LayoutError(`layout must be a whole number from 1 to ${MAX_PANES}`);
    return value;
  }
  if (key === 'expanded') {
    if (!Array.isArray(value) || value.length > 500) throw new LayoutError('expanded must be a list of at most 500 names');
    return [...new Set(value.map((name) => text(name, 200, 'expanded: a name')).filter(Boolean))];
  }
  if (key === 'newKind') {
    if (value !== 'terminal' && value !== 'shell') throw new LayoutError('newKind must be terminal or shell');
    return value;
  }
  if (value !== 'claude' && value !== 'codex') throw new LayoutError('newAgent must be claude or codex');
  return value;
}

/** A patch checked and reduced, or a LayoutError saying what is wrong with it. */
export function cleanPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LayoutError('the change must be an object');
  const set = {};
  const given = body.set ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) throw new LayoutError('set must be an object');
  for (const key of Object.keys(given)) {
    if (!FIELDS.includes(key)) throw new LayoutError(`unknown field ${key} (known: ${FIELDS.join(', ')})`);
    set[key] = cleanField(key, given[key]);
  }
  const panes = {};
  const sent = body.panes ?? {};
  if (typeof sent !== 'object' || Array.isArray(sent)) throw new LayoutError('panes must be an object of index to pane');
  for (const [key, raw] of Object.entries(sent)) {
    const index = Number(key);
    if (!/^\d+$/.test(key) || index >= MAX_PANES) throw new LayoutError(`there is no pane ${key}`);
    panes[index] = cleanPane(raw, index);
  }
  return { set, panes };
}

export function createLayoutStore({ file = FILE, holdMs = HOLD_MS } = {}) {
  let current = null; // { id, rev, state } once read
  let reading = null;
  let writing = Promise.resolve();
  const waiters = new Set();

  const fresh = () => ({ id: randomBytes(8).toString('hex'), rev: 0, state: null });

  async function read() {
    try {
      const saved = JSON.parse(await readFile(file(), 'utf8'));
      if (typeof saved?.id === 'string' && Number.isInteger(saved.rev) && saved.state && Array.isArray(saved.state.panes)) return saved;
    } catch {
      /* none yet, or unreadable: a new one, which the next device to load fills in */
    }
    return fresh();
  }

  async function get() {
    if (!current) {
      reading ||= read();
      current = await reading;
    }
    return current;
  }

  function persist(snapshot) {
    // One write at a time, each of the latest it was asked for; aside and renamed, so
    // a crash mid-write leaves the previous layout rather than half of this one.
    writing = writing.then(async () => {
      const path = file();
      const temp = `${path}.${process.pid}.tmp`;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
      await rename(temp, path);
    }).catch((err) => console.warn(`mux layout: could not save it (${err.message}); devices still follow each other until a restart`));
    return writing;
  }

  /** Apply one device's change. Answers the layout as it is afterwards. */
  async function patch(body) {
    const { set, panes } = cleanPatch(body);
    await get();
    // Read after the wait, not from it: two changes arriving together would both
    // start from the same layout, and the second would undo the first.
    const before = current;
    const state = before.state
      ? { ...before.state, panes: [...before.state.panes] }
      : { layout: 2, expanded: [], newKind: 'terminal', newAgent: 'claude', panes: [] };
    Object.assign(state, set);
    for (const [index, pane] of Object.entries(panes)) {
      while (state.panes.length <= Number(index)) state.panes.push(null);
      state.panes[Number(index)] = pane;
    }
    if (JSON.stringify(state) === JSON.stringify(before.state)) return before;
    current = { id: before.id, rev: before.rev + 1, state };
    persist(current);
    for (const wake of [...waiters]) wake();
    return current;
  }

  /**
   * The layout once it is no longer revision `rev` of file `id`: at once if it
   * already is not, otherwise when it changes, or as it is after `holdMs`.
   * `signal` is the request going away.
   */
  async function waitFor({ id, rev }, signal) {
    await get();
    const now = current;
    if (now.id !== id || now.rev !== rev || signal?.aborted) return now;
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, holdMs);
      waiters.add(done);
      signal?.addEventListener('abort', done);
    });
    return current;
  }

  return { get, patch, waitFor, flushed: () => writing, waiting: () => waiters.size };
}

export const layoutStore = createLayoutStore();
