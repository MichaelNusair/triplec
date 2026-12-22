/**
 * Codex's half of the status, the messages, the opening prompt and the notifications.
 *
 * The lines below are the ones codex-cli 0.179.0 wrote for two real turns — one that ran
 * a command and answered, one stopped with Esc — with long fields cut and the directory
 * changed. If Codex changes its format, record it again rather than editing these by eye:
 * the point of them is that nobody made them up.
 *
 * Run: node chat-service/codex-status-test.js
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-status-test-')));
const PROJECTS = path.join(TMP, 'projects');
const DEMO = path.join(PROJECTS, 'demo');
const OTHER = path.join(PROJECTS, 'other');
const CODEX = path.join(TMP, 'codex');
const DAY = path.join(CODEX, 'sessions/2026/12/22');
for (const dir of [DEMO, OTHER, DAY]) fs.mkdirSync(dir, { recursive: true });
fs.symlinkSync(DEMO, path.join(PROJECTS, 'alias'));
process.env.PROJECTS_ROOT = PROJECTS;
process.env.CODEX_HOME = CODEX;
process.env.CLAUDE_HOME = path.join(TMP, 'no-claude-here');
process.env.CW_PUSH_DIR = path.join(TMP, 'push');
process.env.PWA_NAME = 'personal';

const {
  codexStatus, codexMessagesFor, codexFirstPromptFor, codexRollouts, isCodexConversation,
} = await import('./codex-status.js');
const { createTurnWatcher } = await import('./turn-watcher.js');

let pass = 0;
let fail = 0;
const ok = (cond, label, got) => {
  if (cond) pass += 1; else fail += 1;
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${!cond && got !== undefined ? ` — ${JSON.stringify(got)}` : ''}`);
};

const ID = '01a29e0e-40e9-7af1-9ecd-dc665ebeeacc';
const NOW = Date.now();
const iso = (ago) => new Date(NOW - ago).toISOString();
const line = (ago, type, payload) => JSON.stringify({ timestamp: iso(ago), type, payload });
const event = (ago, payload) => line(ago, 'event_msg', payload);
const meta = (id, cwd, over = {}) => line(60000, 'session_meta', {
  account_scoped: true, session_id: id, id, cwd, originator: 'codex-tui', cli_version: '0.179.0',
  source: 'vscode', thread_source: 'user', base_instructions: { text: 'x'.repeat(20000) }, ...over,
});
const said = (ago, type, id, text) => event(ago, {
  type: 'item_completed', thread_id: ID, item: { type, id, content: [{ type: type === 'AgentMessage' ? 'Text' : 'text', text }] },
});
const started = (ago, turn) => event(ago, { type: 'task_started', turn_id: turn, started_at: 1797948069 });
const done = (ago, turn, text) => event(ago, { type: 'task_complete', turn_id: turn, last_agent_message: text });
const first = [
  started(50000, 't1'),
  line(49900, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>x</cwd>' }] }),
  line(49800, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'say hello please' }] }),
  said(49700, 'UserMessage', 'u1', 'say hello please'),
  line(49600, 'response_item', { type: 'function_call', id: 'fc_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}', call_id: 'call_1' }),
  event(49500, { type: 'item_completed', item: { type: 'CommandExecution', id: 'call_1', aggregated_output: 'hi\n', exit_code: 0 } }),
  said(49400, 'AgentMessage', 'msg_3', 'Final answer number 3'),
  line(49300, 'response_item', { type: 'message', id: 'msg_3', role: 'assistant', content: [{ type: 'output_text', text: 'Final answer number 3' }] }),
  event(49200, { type: 'token_count', info: {} }),
  done(49100, 't1', 'Final answer number 3'),
];
const file = path.join(DAY, `rollout-2026-12-22T14-01-03-${ID}.jsonl`);
const write = (to, lines, ago = 0) => {
  fs.writeFileSync(to, `${lines.join('\n')}\n`);
  const at = (Date.now() - ago) / 1000;
  fs.utimesSync(to, at, at);
};

console.log('A finished turn:');
write(file, [meta(ID, DEMO), ...first]);
let s = await codexStatus(DEMO);
ok(s.program === 'codex' && s.sessionId === ID && s.state === 'idle', 'is your turn, in the conversation of that directory', s);
ok(s.last?.text === 'Final answer number 3' && s.last.id === 'msg_3', 'with what Codex said, once', s.last);
ok(s.title === 'say hello please', 'named after the prompt, not the context Codex sends ahead of it', s.title);
ok(s.conversations.length === 1 && s.conversations[0].current, 'and listed');
ok((await codexStatus(path.join(PROJECTS, 'alias'))).sessionId === ID, 'a project reached through a symlink finds it too');
ok((await codexStatus(OTHER)).sessionId === null, 'another project does not');

console.log('\nA turn in flight, and one abandoned:');
write(file, [meta(ID, DEMO), ...first, started(1000, 't2'), said(900, 'UserMessage', 'u2', 'GO SLOW now')]);
s = await codexStatus(DEMO);
ok(s.state === 'working' && s.last.text === 'Final answer number 3', 'is working, with the last answer still there', s.state);
write(file, [meta(ID, DEMO), ...first, started(1000, 't2')], 10 * 60000);
ok((await codexStatus(DEMO)).state === 'idle', 'a Codex that died mid-turn is not working for ever');
write(file, [meta(ID, DEMO), ...first, started(1000, 't2'), event(500, { type: 'turn_aborted', turn_id: 't2', reason: 'interrupted' })]);
s = await codexStatus(DEMO);
ok(s.state === 'idle' && s.cutOff === 'interrupted', 'a stopped turn says it stopped', s);

console.log('\nThe history and the opening prompt:');
write(file, [meta(ID, DEMO), ...first, said(400, 'AgentMessage', 'msg_4', 'And one more'), event(300, { type: 'agent_message', message: 'Said the old way' })]);
const m = (await codexMessagesFor(DEMO, ID)).messages;
ok(m.map((x) => x.text).join('|') === 'Final answer number 3|And one more|Said the old way', 'oldest first, in either spelling', m);
ok((await codexFirstPromptFor(DEMO, ID)).text === 'say hello please', 'the prompt it began with');
ok(await isCodexConversation(DEMO, ID) && !(await isCodexConversation(DEMO, 'someone-else')), 'and it knows which conversations are its own');
ok((await codexMessagesFor(DEMO, 'nope')).messages.length === 0, 'an unknown conversation is empty, not an error');
for (const [cwd, id] of [['/etc', null], [DEMO, '../../x']]) {
  ok(await codexStatus(cwd, { sessionId: id }).then(() => false, () => true), `refuses ${JSON.stringify([cwd, id])}`);
}

console.log('\nWhat is not a conversation:');
write(path.join(DAY, 'rollout-a-sub.jsonl'), [meta('sub', DEMO, { thread_source: 'subagent' }), started(10, 'x')]);
write(path.join(DAY, 'rollout-b-sub.jsonl'), [meta('sub2', DEMO, { thread_source: undefined, source: { subagent: 'review' } })]);
fs.writeFileSync(path.join(DAY, 'rollout-c-half.jsonl'), '{"timestamp":"2026-');
fs.writeFileSync(path.join(DAY, 'rollout-d-junk.jsonl'), 'not json\n');
ok((await codexRollouts()).map((r) => r.sessionId).join() === ID, 'a sub-agent, a file being created, a file that is not one');

console.log('\nNotifications:');
const sent = [];
const watcher = createTurnWatcher({
  notify: async (n) => sent.push(n), subscriptions: async () => [{}], log: () => {}, mux: true,
});
let clock = 0;
const update = (lines) => { write(file, [meta(ID, DEMO), ...lines], -(clock += 1000)); return watcher.scan(); };
await update(first);
ok(sent.length === 0, 'the first scan announces nothing');
await update([...first, started(900, 't2')]);
ok(sent.length === 0, 'nor does a turn starting');
await update([...first, started(900, 't2'), said(500, 'AgentMessage', 'm5', 'Final answer number 3'), done(400, 't2', 'x')]);
ok(sent.length === 1 && sent[0].body === 'Final answer number 3', 'a finished turn does, even when it says what the last one said', sent);
ok(sent[0]?.title === 'personal: demo · say hello please', 'titled by project and conversation', sent[0]?.title);
ok(sent[0]?.url === `/chat/mux?project=demo&slot=0&session=${ID}` && sent[0].muxUrl === sent[0].url, 'and opens the Mux, since the editor has no Codex', sent[0]?.url);
await update([...first, started(900, 't2'), done(400, 't2', 'x'), event(300, { type: 'token_count' })]);
ok(sent.length === 1, 'once');
await update([...first, started(900, 't2'), done(400, 't2', 'x'), started(200, 't3'), event(100, { type: 'turn_aborted', turn_id: 't3', reason: 'interrupted' })]);
ok(sent.length === 1, 'a turn you stopped yourself is not news');

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
