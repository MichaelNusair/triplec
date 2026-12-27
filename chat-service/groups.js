/**
 * The Mux sidebar's custom groups: headings somebody made, and the sessions under each.
 *
 * Said by session and never by directory, in a file of its own, `groups.json`, beside
 * the project registry (or at TRIPLEC_GROUPS_FILE):
 *
 *   [
 *     { "name": "builder", "sessions": ["1f0c…-…", "Builder"] },
 *     { "name": "merges",   "sessions": ["merge-*", "!merge-7"] }
 *   ]
 *
 * A session is a Claude conversation's id, or a tmux session's name, where `*` stands
 * for any run of characters and a leading `!` keeps a name out of the group's patterns.
 * The order is the sidebar's. Which group a session falls in is worked out by the page
 * (`groupOf` in mux.js), which also moves them, by drag and drop, through `saveGroups`.
 *
 * Nothing about a session changes when it is listed elsewhere: not its name, its
 * directory or what runs in it. So the file is safe to hand to a Claude as well, and
 * an edit to it is followed while the service runs.
 */
import { readFileSync, statSync } from 'fs';
import { rename, writeFile } from 'fs/promises';
import { dirname, join } from 'path';

/** What tells one version of a file from the next, or null when it is not there. */
export function stampOf(file) {
  try {
    const { mtimeMs, size, ino } = statSync(file);
    return `${ino}-${size}-${mtimeMs}`;
  } catch {
    return null;
  }
}

export function parseGroups(text, source = 'groups.json') {
  let list;
  try {
    list = JSON.parse(text);
  } catch (err) {
    throw new Error(`${source} is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(list)) throw new Error(`${source} must be a JSON array of {name, sessions}`);
  const names = new Set();
  return list.map((entry, i) => {
    const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
    if (!name || name.length > 100) throw new Error(`${source}[${i}] needs a name, of at most 100 characters`);
    if (names.has(name)) throw new Error(`${source}: "${name}" is there twice`);
    names.add(name);
    const sessions = entry.sessions ?? [];
    if (!Array.isArray(sessions) || sessions.some((s) => typeof s !== 'string' || !s)) {
      throw new Error(`${source}: "${name}" sessions must be a list of session ids or tmux session names`);
    }
    return { name, sessions };
  });
}

const FILE = process.env.TRIPLEC_GROUPS_FILE
  || (process.env.TRIPLEC_PROJECTS_FILE ? join(dirname(process.env.TRIPLEC_PROJECTS_FILE), 'groups.json') : null);

let groups = [];
let stamp = null;
let error = null;

/**
 * The groups as the file says now. A mistake in it keeps the last good ones, at the
 * start too: an arrangement is no reason not to start. Taking the file away ends them.
 */
export function listGroups() {
  const now = FILE && stampOf(FILE);
  if (now === stamp) return groups;
  stamp = now;
  error = null;
  if (!now) {
    groups = [];
    return groups;
  }
  try {
    groups = parseGroups(readFileSync(FILE, 'utf8'), FILE);
  } catch (err) {
    error = err.message;
    console.error(`groups: keeping the last good list: ${err.message}`);
  }
  return groups;
}

export function groupsState() {
  listGroups();
  return { version: FILE ? stamp || 'none' : null, error };
}

/**
 * Replace the groups, as a page that read `version` rearranged them. Refused when the
 * file has changed since, or cannot be read: either would throw away somebody's edit.
 */
let saving = Promise.resolve();
export function saveGroups(version, next) {
  const run = saving.then(async () => {
    const refuse = (message, status) => { throw Object.assign(new Error(message), { status }); };
    if (!FILE) refuse('this install has nowhere to keep groups', 404);
    const now = groupsState();
    if (now.error) refuse(`the groups file has a mistake in it, so it is left alone: ${now.error}`, 409);
    if (now.version !== version) refuse('the groups were changed somewhere else meanwhile', 409);
    let list;
    try {
      list = parseGroups(JSON.stringify(next ?? null), 'the groups');
    } catch (err) {
      refuse(err.message, 400);
    }
    const tmp = `${FILE}.tmp-${process.pid}`;
    await writeFile(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
    await rename(tmp, FILE);
    return { list: listGroups(), version: groupsState().version };
  });
  saving = run.catch(() => {});
  return run;
}
