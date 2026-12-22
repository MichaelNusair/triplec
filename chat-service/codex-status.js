/**
 * What claude-status.js answers about Claude Code, answered about OpenAI's Codex CLI.
 *
 * Codex records every conversation as a "rollout":
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<when>-<id>.jsonl`, one JSON object a line.
 * The names used here were read off files codex-cli 0.179.0 wrote (2026-12-22, the real
 * CLI against a local stand-in for the model), not off documentation:
 *
 *   session_meta                      first line: `id`, `cwd`, `thread_source`
 *   event_msg / task_started          a turn began
 *   event_msg / task_complete         it ended, with `last_agent_message`
 *   event_msg / turn_aborted          it was stopped, with a `reason`
 *   event_msg / item_completed        `item.type` UserMessage or AgentMessage
 *
 * `user_message` and `agent_message` are how earlier versions spelled the last one, and
 * are read too. Anything else is skipped, so a new kind of line costs nothing.
 *
 * Unlike Claude's, the files are not grouped by directory: which slot a conversation is
 * in is `cwd` in its first line. That line never changes, so it is read once per file.
 *
 * Not reported, because it was not seen in a file: Codex asking a question, and its
 * sub-agents, whose own rollouts are left out so they are not taken for conversations.
 */
import { open, readdir, realpath, stat } from 'fs/promises';
import { join } from 'path';
import { USER_HOME } from './host.js';
import { isUnderProjects } from './projects.js';
import { agentProcesses } from './slots.js';

export const CODEX_HOME = process.env.CODEX_HOME || join(USER_HOME, '.codex');

const TAIL_WINDOWS = [256 * 1024, 4 * 1024 * 1024];
const HEAD_WINDOWS = [256 * 1024, 4 * 1024 * 1024];
const LIST_LIMIT = 6;
const RECENT_LIMIT = 60;
const TITLE_CHARS = 80;
/** How long an unfinished turn is believed on the file's clock alone. */
const FRESH_TURN_MS = 2 * 60 * 1000;

async function readPart(file, bytes, fromEnd) {
  const handle = await open(file, 'r');
  try {
    const { size, mtimeMs } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, fromEnd ? size - length : 0);
    return { text: buffer.toString('utf8'), size, mtimeMs, complete: length === size };
  } finally {
    await handle.close();
  }
}

const parse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null; // a window's cut-off edge, or a line still being written
  }
};

/** A message in one line of a rollout: `{ role, text, id, at }`, or null. */
function messageIn(entry) {
  const p = entry?.type === 'event_msg' ? entry.payload : null;
  if (!p) return null;
  const at = entry.timestamp || null;
  if (p.type === 'item_completed' && (p.item?.type === 'AgentMessage' || p.item?.type === 'UserMessage')) {
    const text = (Array.isArray(p.item.content) ? p.item.content : [])
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();
    return text
      ? { role: p.item.type === 'AgentMessage' ? 'assistant' : 'user', text, id: p.item.id || at, at }
      : null;
  }
  if ((p.type === 'agent_message' || p.type === 'user_message') && typeof p.message === 'string' && p.message.trim()) {
    return { role: p.type === 'agent_message' ? 'assistant' : 'user', text: p.message.trim(), id: at, at };
  }
  return null;
}

// path → { sessionId, cwd, main }: the first line of a file, which is immutable.
const metas = new Map();
// path → the prompt it began with, once there is one. Immutable too.
const prompts = new Map();

async function metaOf(file) {
  if (metas.has(file)) return metas.get(file);
  for (const bytes of HEAD_WINDOWS) {
    const head = await readPart(file, bytes, false).catch(() => null);
    if (!head) return null;
    const end = head.text.indexOf('\n');
    if (end < 0) {
      if (head.complete) return null; // still being written: ask again next time
      continue;
    }
    const p = parse(head.text.slice(0, end))?.payload;
    const id = p?.id || p?.session_id;
    const meta = typeof p?.cwd === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(String(id || ''))
      ? {
        sessionId: id,
        cwd: p.cwd,
        // A sub-agent's thread says so in one field or the other, by version.
        main: (!p.thread_source || p.thread_source === 'user') && typeof p.source !== 'object',
      }
      : null;
    metas.set(file, meta);
    return meta;
  }
  return null;
}

/** Every Codex conversation a person started, newest first. */
export async function codexRollouts() {
  const root = join(CODEX_HOME, 'sessions');
  const names = await readdir(root, { recursive: true }).catch(() => []);
  const found = await Promise.all(names.filter((n) => /(^|\/)rollout-[^/]*\.jsonl$/.test(n)).map(async (name) => {
    const path = join(root, name);
    const meta = await metaOf(path);
    if (!meta?.main) return null;
    const info = await stat(path).catch(() => null);
    return info && { path, sessionId: meta.sessionId, cwd: meta.cwd, mtimeMs: info.mtimeMs, size: info.size };
  }));
  return found.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * The last thing Codex said and how its last turn stands. `turn` is the finished turn's
 * id, which is what makes a finish news exactly once; it is null while one is running.
 */
export async function codexExchange(file, windows = TAIL_WINDOWS) {
  let state = null;
  let stateAt = null;
  let turn = null;
  let cutOff = null;
  let meta = null;
  for (const bytes of windows) {
    const tail = await readPart(file, bytes, true).catch(() => null);
    if (!tail) return null;
    meta = { size: tail.size, mtimeMs: tail.mtimeMs };
    let last = null;
    const lines = tail.text.split('\n');
    for (let i = lines.length - 1; i >= 0 && !(last && state); i -= 1) {
      if (!lines[i].includes('"event_msg"')) continue;
      const entry = parse(lines[i]);
      const p = entry?.payload;
      if (!p) continue;
      if (!state && ['task_started', 'task_complete', 'turn_aborted'].includes(p.type)) {
        state = p.type === 'task_started' ? 'working' : 'idle';
        stateAt = Date.parse(entry.timestamp) || null;
        if (p.type === 'task_complete') turn = p.turn_id || entry.timestamp || null;
        if (p.type === 'turn_aborted') cutOff = 'interrupted';
      }
      const message = messageIn(entry);
      if (!last && message?.role === 'assistant') last = message;
    }
    if ((last && state) || tail.complete) return { state: state || 'idle', stateAt, turn, cutOff, last, ...meta };
  }
  return { state: state || 'unknown', stateAt, turn, cutOff, last: null, ...meta };
}

/** The prompt a conversation began with. */
export async function codexFirstPrompt(file) {
  if (prompts.has(file)) return prompts.get(file);
  for (const bytes of HEAD_WINDOWS) {
    const head = await readPart(file, bytes, false).catch(() => null);
    if (!head) return null;
    for (const line of head.text.split('\n')) {
      const message = line.includes('"event_msg"') ? messageIn(parse(line)) : null;
      if (message?.role !== 'user') continue;
      const found = { text: message.text, at: message.at };
      prompts.set(file, found);
      return found;
    }
    if (head.complete) break;
  }
  return null;
}

/** Codex names a conversation after its first prompt, on its own screen as well. */
export async function codexTitle(file) {
  const text = (await codexFirstPrompt(file))?.text.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length <= TITLE_CHARS ? text : `${text.slice(0, TITLE_CHARS - 1).trimEnd()}…`;
}

const startOf = (pid) => stat(`/proc/${pid}`).then((s) => s.mtimeMs, () => null);

/**
 * Whether an unfinished turn is really still running. A Codex that was killed leaves
 * `task_started` as its last word for ever, so it takes a Codex in that directory that
 * was already there when the turn began, or a file written a moment ago — which also
 * covers a terminal closed and reopened over a turn Codex's background server carried on.
 */
function stillWorking(told, starts) {
  if (told?.state !== 'working') return false;
  if (Date.now() - told.mtimeMs < FRESH_TURN_MS) return true;
  return starts.some((at) => at !== null && told.stateAt !== null && at <= told.stateAt);
}

async function checked(cwd, sessionId) {
  if (!isUnderProjects(cwd)) throw new Error('cwd must be inside the projects root');
  if (sessionId && !/^[A-Za-z0-9_-]{1,64}$/.test(String(sessionId))) throw new Error('sessionId is not a session id');
  // Codex records the directory it is really in, so a project reached through a symlink
  // has to be compared by where the symlink goes.
  return realpath(cwd).catch(() => cwd.replace(/(.)\/+$/, '$1'));
}

const inPlace = async (cwd) => (await codexRollouts()).filter((r) => r.cwd === cwd);

/** Whether a conversation is one of Codex's, in this directory. */
export async function isCodexConversation(cwd, sessionId) {
  const place = await checked(cwd, sessionId);
  return (await inPlace(place)).some((r) => r.sessionId === sessionId);
}

/** `claudeStatus` for Codex: the same fields, so the same clients read it. */
export async function codexStatus(cwd, { sessionId: asked = null } = {}) {
  const place = await checked(cwd, asked);
  const files = await inPlace(place);
  const running = (await agentProcesses()).filter((p) => p.agent === 'codex' && p.cwd === place);
  const starts = await Promise.all(running.map((p) => startOf(p.pid)));
  const file = asked ? files.find((f) => f.sessionId === asked) : files[0];
  const told = file ? await codexExchange(file.path) : null;
  const state = stillWorking(told, starts) ? 'working' : 'idle';
  const listed = files.slice(0, LIST_LIMIT);
  return {
    program: 'codex',
    cwd,
    sessionId: file?.sessionId || null,
    sessionCwd: cwd,
    worktree: null,
    title: file ? await codexTitle(file.path) : null,
    state,
    source: 'transcript',
    agents: [],
    live: running.length > 0,
    brokered: null,
    clients: null,
    idleMs: null,
    spokeMs: null,
    last: told?.last || null,
    cutOff: state === 'idle' ? told?.cutOff || null : null,
    question: null,
    transcriptAt: told?.mtimeMs || null,
    bytes: told?.size || null,
    conversations: await Promise.all(listed.map(async (f) => {
      const one = f === file ? told : await codexExchange(f.path);
      const rowState = stillWorking(one, starts) ? 'working' : 'idle';
      return {
        sessionId: f.sessionId,
        cwd: f.cwd,
        worktree: null,
        title: await codexTitle(f.path),
        said: one?.last?.text ? one.last.text.replace(/\s+/g, ' ').slice(0, 140) : null,
        state: rowState,
        cutOff: rowState === 'idle' ? one?.cutOff || null : null,
        // Which of them the Codex on screen holds is not recorded anywhere.
        live: null,
        brokered: null,
        clients: null,
        at: f.mtimeMs,
        bytes: f.size,
        current: f === file,
      };
    })),
    subagents: [],
    agent: null,
    at: Date.now(),
  };
}

/** `recentMessagesFor`, for Codex: the last things it said, oldest first. */
export async function codexMessagesFor(cwd, sessionId, limit = RECENT_LIMIT) {
  const file = (await inPlace(await checked(cwd, sessionId))).find((f) => f.sessionId === sessionId);
  let messages = [];
  for (const bytes of file ? TAIL_WINDOWS : []) {
    const tail = await readPart(file.path, bytes, true).catch(() => null);
    if (!tail) break;
    messages = tail.text.split('\n')
      .map((line) => (line.includes('"event_msg"') ? messageIn(parse(line)) : null))
      .filter((m) => m?.role === 'assistant')
      .slice(-limit)
      .map(({ id, text, at }) => ({ id, text, at }));
    if (messages.length >= limit || tail.complete) break;
  }
  return { cwd, sessionId, messages };
}

/** `firstPromptFor`, for Codex. */
export async function codexFirstPromptFor(cwd, sessionId) {
  const file = (await inPlace(await checked(cwd, sessionId))).find((f) => f.sessionId === sessionId);
  const found = file ? await codexFirstPrompt(file.path) : null;
  return { cwd, sessionId, text: found?.text || null, at: found?.at || null, chars: found?.text.length || 0 };
}
