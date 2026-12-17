/**
 * Sub-agents in the status sheet: listed, nested, followed, and read.
 *
 * Claude Code writes each agent a conversation launches beside its transcript —
 * `<session>/subagents/agent-<id>.jsonl`, every entry `isSidechain`, and a small
 * `.meta.json` with its description, type, launcher and `finished`. The readers
 * elsewhere in claude-status.js skip sidechain entries on purpose (a sub-agent's
 * prompt is not the person's), so the risks here are the opposite ones:
 *
 *  1. an agent's own file read with the main conversation's rules, so its messages
 *     and its prompt come back empty;
 *  2. the main conversation's history picking up an agent's messages;
 *  3. a path built from a request's agentId escaping the subagents directory;
 *  4. the overlay mixing an agent's cached prompt or history with its parent's, which
 *     is why a followed agent's id is the pair `<session>~<agent>` on the client.
 *
 * Run: node chat-service/subagent-test.js
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-test-'));
const PROJECTS = path.join(TMP, 'projects');
const CWD = path.join(PROJECTS, 'demo');
const CLAUDE_HOME = path.join(TMP, 'claude');
const DIR = path.join(CLAUDE_HOME, 'projects', CWD.replace(/[/.]/g, '-'));
fs.mkdirSync(CWD, { recursive: true });
fs.mkdirSync(DIR, { recursive: true });
process.env.PROJECTS_ROOT = PROJECTS;
process.env.CLAUDE_HOME = CLAUDE_HOME;
// No broker: the transcript decides on its own.
process.env.CLAUDE_BROKER_SOCKET = path.join(TMP, 'no-broker.sock');

const { claudeStatus, firstPromptFor, recentMessagesFor, subagentsFor } = await import('./claude-status.js');

let failures = 0;
let checks = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (ok) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const SID = 'aaaaaaaa-1111-2222-3333-444444444444';
const line = (o) => `${JSON.stringify(o)}\n`;
const say = (role, text, extra = {}) => line({
  type: role, uuid: `${role}-${text.length}-${Math.random()}`, timestamp: new Date().toISOString(),
  message: { role, content: [{ type: 'text', text }] }, ...extra,
});
fs.writeFileSync(path.join(DIR, `${SID}.jsonl`),
  line({ type: 'ai-title', aiTitle: 'Remove the chat' })
  + say('user', 'Please remove the chat.')
  + say('assistant', 'Main conversation answer.'));

const SUB = path.join(DIR, SID, 'subagents');
fs.mkdirSync(SUB, { recursive: true });
const agent = (id, meta, entries) => {
  fs.writeFileSync(path.join(SUB, `agent-${id}.jsonl`), entries.join(''));
  if (meta) fs.writeFileSync(path.join(SUB, `agent-${id}.meta.json`), JSON.stringify(meta));
};
agent('a111', { agentType: 'Explore', description: 'Map the chat', finished: true }, [
  say('user', 'Map every chat-only file.', { isSidechain: true }),
  say('assistant', 'First finding.', { isSidechain: true }),
  say('assistant', 'The map is done.', { isSidechain: true }),
]);
agent('b222', { agentType: 'fork', description: 'Remove it' }, [
  say('user', 'Remove the chat.', { isSidechain: true }),
  say('assistant', 'Working on server.js.', { isSidechain: true }),
]);
agent('c333', { agentType: 'fork', description: 'Translate strings', parentAgentId: 'b222', finished: true }, [
  say('user', 'Translate.', { isSidechain: true }),
]);
agent('d444', null, [say('user', 'Old CLI, no meta.', { isSidechain: true })]);
// Quiet for an hour and never finished: stopped, not working.
const old = new Date(Date.now() - 3600_000);
fs.utimesSync(path.join(SUB, 'agent-d444.jsonl'), old, old);

console.log('listing');
{
  const { agents } = await subagentsFor(CWD, SID);
  const by = Object.fromEntries(agents.map((a) => [a.agentId, a]));
  check('every agent file is listed', agents.length === 4, agents.map((a) => a.agentId).join());
  check('description and type come from the meta', by.a111?.description === 'Map the chat' && by.a111.agentType === 'Explore');
  check('finished from the meta', by.a111?.state === 'finished');
  check('fresh and not finished is working', by.b222?.state === 'working');
  check('quiet and not finished is stopped', by.d444?.state === 'stopped');
  check('an agent with no meta is still listed, unnamed', by.d444 && by.d444.description === null);
  check('who launched a nested agent', by.c333?.parentAgentId === 'b222');
  check('a conversation without agents has none', (await subagentsFor(CWD, 'zzzz')).agents.length === 0);
}

console.log('following one');
{
  const s = await claudeStatus(CWD, { sessionId: SID, agentId: 'a111' });
  check("the agent's last message, not the conversation's", s.last?.text === 'The map is done.', s.last?.text);
  check('titled by its description', s.title === 'Map the chat');
  check('and still says which conversation it is in', s.parentTitle === 'Remove the chat', s.parentTitle);
  check('a finished agent is not working', s.state === 'idle');
  check('the agent rides along', s.agent?.agentId === 'a111');
  const w = await claudeStatus(CWD, { sessionId: SID, agentId: 'b222' });
  check('a running agent is working', w.state === 'working');
  const main = await claudeStatus(CWD, { sessionId: SID });
  check('the conversation itself is untouched', main.last?.text === 'Main conversation answer.' && main.agent === null);
  check('and lists its sub-agents', main.subagents?.length === 4);

  const recent = await recentMessagesFor(CWD, SID, 'a111');
  check("an agent's history is its own sidechain messages",
    recent.messages.map((m) => m.text).join('|') === 'First finding.|The map is done.', JSON.stringify(recent.messages));
  const mainRecent = await recentMessagesFor(CWD, SID);
  check("the conversation's history has none of them", mainRecent.messages.every((m) => !/finding|map is done/.test(m.text)));
  check("an agent's first prompt is what it was launched with", (await firstPromptFor(CWD, SID, 'a111')).text === 'Map every chat-only file.');
  check("the conversation's first prompt is the person's", (await firstPromptFor(CWD, SID)).text === 'Please remove the chat.');

  let refused = 0;
  for (const bad of ['../x', 'a/b', '..', 'a b', 'x'.repeat(65)]) {
    try {
      await claudeStatus(CWD, { sessionId: SID, agentId: bad });
    } catch {
      refused += 1;
    }
    try {
      await recentMessagesFor(CWD, SID, bad);
    } catch {
      refused += 1;
    }
  }
  check('an agent id that is a path is refused everywhere', refused === 10, String(refused));
}

console.log('the sheet');
{
  const js = fs.readFileSync(path.join(here, '..', 'pwa', 'mobile-overlay.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  const calls = [];
  const reply = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  const agents = [
    { agentId: 'a111', description: 'Map the chat', agentType: 'Explore', parentAgentId: null, state: 'finished', at: Date.now() },
    { agentId: 'c333', description: 'Translate strings', agentType: 'fork', parentAgentId: 'b222', state: 'finished', at: Date.now() },
    { agentId: 'b222', description: 'Remove it', agentType: 'fork', parentAgentId: null, state: 'working', at: Date.now() },
  ];
  const slot = '/workspace/projects/demo/.claude/worktrees/slot-2';
  w.fetch = (url) => {
    url = String(url);
    calls.push(url);
    const q = new URL(url, 'https://x').searchParams;
    if (url.startsWith('/api/claude-status')) {
      const base = {
        cwd: q.get('cwd'), sessionCwd: q.get('cwd'), sessionId: SID, title: 'Remove the chat', state: 'idle',
        last: { id: 'm1', text: 'Main conversation answer.' }, subagents: agents, agent: null,
        conversations: [{ sessionId: SID, title: 'Remove the chat', state: 'idle', cwd: slot, worktree: 'slot-2', at: Date.now() }],
      };
      if (q.get('agentId')) {
        const a = agents.find((x) => x.agentId === q.get('agentId'));
        return reply({ ...base, title: a.description, parentTitle: 'Remove the chat', agent: a, last: { id: 'm2', text: `${a.description}: done.` } });
      }
      return reply(base);
    }
    if (url.startsWith('/api/claude-messages')) return reply({ messages: [] });
    if (url.startsWith('/api/projects')) {
      return reply({ projects: [
        { name: 'demo', path: '/workspace/projects/demo' },
        { name: 'demo--feature-a', path: '/workspace/projects/demo--feature-a', workspace: { parent: 'demo', name: 'Feature A', branch: 'feat/a' } },
        { name: 'other', path: '/workspace/projects/other' },
      ] });
    }
    if (url.startsWith('/api/slots')) {
      return reply({ slots: [
        { n: 2, name: 'slot-2', cwd: slot, created: true, branch: 'slot-2' },
        { n: 3, name: 'slot-3', cwd: '/workspace/projects/demo/.claude/worktrees/slot-3', created: false },
      ] });
    }
    if (url.startsWith('/api/subagents')) return reply({ agents });
    if (url.startsWith('/api/first-prompt')) return reply({ text: q.get('agentId') ? 'agent prompt' : 'person prompt' });
    return reply({});
  };
  w.cmoHost = { name: 'mux' };
  w.Notification = undefined;
  w.speechSynthesis = undefined;
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(js);
  await new Promise((r) => setTimeout(r, 50));
  check('the overlay boots over the mux', errors.length === 0 && typeof w.cmoHost.open === 'function', errors.join('; '));
  await w.cmoHost.open({ cwd: slot, sessionId: null });
  await new Promise((r) => setTimeout(r, 50));
  const doc = w.document;
  const where = doc.getElementById('cmo-where');
  check('the sheet says where it is, in the platform’s words',
    where?.textContent.startsWith('demo › slot-2 › Remove the chat'), where?.textContent);
  const rows = [...doc.querySelectorAll('#cmo-agents .cmo-convo')];
  check('its sub-agents are listed', rows.length === 3, String(rows.length));
  check('nested under the agent that launched them',
    rows.map((r) => r.querySelector('.cmo-convo-label').textContent).join('|') === 'Map the chat|Remove it|Translate strings'
      && rows[2].style.marginLeft === '14px',
    rows.map((r) => r.querySelector('.cmo-convo-label')?.textContent).join('|'));

  rows[1].click();
  await new Promise((r) => setTimeout(r, 50));
  const asked = calls.filter((u) => u.startsWith('/api/claude-status')).pop();
  check('following one asks for that agent of that conversation', asked.includes(`sessionId=${SID}`) && asked.includes('agentId=b222'), asked);
  check('and the path line names it',
    doc.getElementById('cmo-where')?.textContent.startsWith('demo › slot-2 › Remove the chat › Remove it'), doc.getElementById('cmo-where')?.textContent);
  check('with the way back to its conversation', doc.querySelector('#cmo-agents .cmo-convo-back')?.textContent.includes('Back to the conversation'));
  await new Promise((r) => setTimeout(r, 50));
  const prompt = calls.find((u) => u.startsWith('/api/first-prompt') && u.includes('agentId=b222'));
  check("its prompt is asked for as the agent's, not the conversation's", Boolean(prompt), calls.filter((u) => u.includes('first-prompt')).join(' '));

  doc.querySelector('#cmo-agents .cmo-convo-back').click();
  await new Promise((r) => setTimeout(r, 50));
  const back = calls.filter((u) => u.startsWith('/api/claude-status')).pop();
  check('back is the conversation again', back.includes(`sessionId=${SID}`) && !back.includes('agentId'), back);

  // The tree, from the path line.
  doc.getElementById('cmo-where').click();
  await new Promise((r) => setTimeout(r, 100));
  const tree = doc.getElementById('cmo-tree');
  const labels = () => [...tree.querySelectorAll('.cmo-convo-label')].map((l) => l.textContent);
  check('the tree lists projects, a feature nested under its own, not beside it',
    labels().some((l) => l.endsWith('demo')) && labels().some((l) => l.endsWith('other'))
      && labels().some((l) => l.endsWith('Feature Feature A')) && !labels().some((l) => l.includes('demo--feature-a')),
    labels().join(' | '));
  check('it opens itself down to where the sheet is',
    labels().some((l) => l.endsWith('slot-2')) && labels().includes('Remove the chat') && labels().includes('Translate strings'),
    labels().join(' | '));
  check('only slots that exist are offered', !labels().some((l) => l.endsWith('slot-3')));
  check('no way back offered while the sheet is still on the pane', !tree.querySelector('.cmo-convo-back'));
  const target = [...tree.querySelectorAll('.cmo-convo')].find((r) => r.querySelector('.cmo-convo-label')?.textContent === 'Translate strings');
  target.click();
  await new Promise((r) => setTimeout(r, 100));
  const picked = calls.filter((u) => u.startsWith('/api/claude-status')).pop();
  check('picking a nested agent in the tree follows it, in its slot',
    picked.includes(`cwd=${encodeURIComponent(slot)}`) && picked.includes('agentId=c333'), picked);
  check('and the sheet is about it', doc.getElementById('cmo-where')?.textContent.includes('› Translate strings'));
  doc.getElementById('cmo-where').click();
  await new Promise((r) => setTimeout(r, 100));
  const away = doc.querySelector('#cmo-tree .cmo-convo-back');
  check('once somewhere else, the tree offers the way back to the pane', away?.textContent.includes('pane'), away?.textContent);
  away.click();
  await new Promise((r) => setTimeout(r, 100));
  const home = calls.filter((u) => u.startsWith('/api/claude-status')).pop();
  check('and back is the pane’s own slot, unpinned', home.includes(`cwd=${encodeURIComponent(slot)}`) && !home.includes('sessionId'), home);
  w.close();
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
