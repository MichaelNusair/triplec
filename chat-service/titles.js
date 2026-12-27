/**
 * The name a person gave a conversation, as opposed to the one the CLI made up.
 *
 * `/rename` in Claude Code appends `{"type":"custom-title","customTitle":…}` to the
 * transcript, and renaming here writes the same line, so one name shows everywhere:
 * the Mux, the phone, `claude --resume`. It outranks every `ai-title`, however new.
 *
 * It is written once and then buried under the rest of the conversation, so a read of
 * the tail would lose it. This reads the whole file once, and after that only what has
 * been appended since.
 */
import { appendFile, open } from 'fs/promises';

const CHUNK = 1024 * 1024;
const NEEDLE = '"custom-title"';
export const TITLE_LIMIT = 120;

const seen = new Map(); // path -> { ino, pos, title }
const reading = new Map(); // path -> the read in flight, shared by whoever asks meanwhile

async function scan(file) {
  const handle = await open(file, 'r');
  try {
    const { ino, size } = await handle.stat();
    let known = seen.get(file);
    if (!known || known.ino !== ino || known.pos > size) known = { ino, pos: 0, title: null };
    let want = CHUNK;
    while (known.pos < size) {
      const buffer = Buffer.allocUnsafe(Math.min(want, size - known.pos));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, known.pos);
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
      if (!end) {
        // A line longer than the chunk, or one still being written.
        if (!bytesRead || known.pos + bytesRead >= size) break;
        want *= 2;
        continue;
      }
      const lines = buffer.subarray(0, end);
      for (let at = lines.indexOf(NEEDLE); at >= 0;) {
        const stop = lines.indexOf(10, at);
        try {
          const entry = JSON.parse(lines.toString('utf8', lines.lastIndexOf(10, at) + 1, stop));
          if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') {
            known.title = entry.customTitle.trim() || null;
          }
        } catch {
          /* not an entry */
        }
        at = lines.indexOf(NEEDLE, stop);
      }
      known.pos += end;
      want = CHUNK;
    }
    seen.set(file, known);
    return known.title;
  } finally {
    await handle.close();
  }
}

/** The name given to the conversation in this transcript, or null when nobody has. */
export function customTitle(file) {
  if (!reading.has(file)) {
    reading.set(file, scan(file).catch(() => null).finally(() => reading.delete(file)));
  }
  return reading.get(file);
}

/** One line of plain text, or a refusal. */
export function cleanTitle(value) {
  const title = typeof value === 'string' ? value.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim() : '';
  if (!title) throw new Error('a name is required');
  if (title.length > TITLE_LIMIT) throw new Error(`a name can be ${TITLE_LIMIT} characters at most`);
  return title;
}

/** Name the conversation in this transcript, which has to exist. */
export async function writeTitle(file, sessionId, title) {
  const handle = await open(file, 'r');
  let torn = false;
  try {
    const { size } = await handle.stat();
    const last = Buffer.alloc(1);
    if (size) torn = (await handle.read(last, 0, 1, size - 1)).bytesRead === 1 && last[0] !== 10;
  } finally {
    await handle.close();
  }
  // One append, so it cannot land inside a line the CLI is writing.
  await appendFile(file, `${torn ? '\n' : ''}${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId })}\n`);
}
