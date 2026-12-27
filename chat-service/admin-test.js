/**
 * The operations surface, both halves, against a box that is having a bad day.
 *
 * The fake world below is not invented: it is every failure this project has
 * actually had, running at once — three probes the editor panel forgot, two
 * processes resuming one session id, and a tmux server in the wrong cgroup. The
 * dashboard exists to name those three things, so the test is that it does.
 *
 * The server half and the client half are wired together on purpose: the payload
 * the DOM is rendered from is the real output of `overview()`, JSON round-tripped.
 * A field renamed on one side fails on the other, which is the whole point of
 * having a test rather than two hopeful readings of the same shape.
 *
 * The assertions that matter most are the refusals. This module can signal
 * processes, so what it declines to do is its security boundary: a pid from the
 * client is only ever signalled after being re-found under the parent we expect.
 *
 * Run: node chat-service/admin-test.js
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { createAdmin, parseClaudeArgs } from './admin.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.PROJECTS_ROOT || '/workspace/projects';
const GB = 1024 * 1024 * 1024;

const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ok   ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
}

/** Ran and was refused, with the reason. Anything else is a bug in the refusal. */
async function refusal(promise) {
  try {
    await promise;
    return null;
  } catch (err) {
    return err.blocked ? err : Promise.reject(err);
  }
}

// --- the fake box -----------------------------------------------------------

const ELSEWHERE_PID = 800;
const CODE_SERVER_PID = 600;
const STRAY_CLAUDE_PID = 700;
const BROKER_PID = 900;
const TMUX_PID = 950;

const CLAUDE = '/home/coder/.local/bin/claude --print --input-format stream-json --output-format stream-json';

function makeState() {
  return {
    processes: [
      { pid: CODE_SERVER_PID, ppid: 1, rssKb: 180_000, ageSeconds: 90_000, args: 'node /usr/lib/code-server/out/node/entry.js' },
      // A claude that is not the broker's child. Nothing about its argv says so,
      // which is exactly why parentage is what the kill path checks.
      // Launched by the editor extension, so `--resume=<id>` is JOINED. The two
      // spellings on this box are not a style choice and the fixture must carry
      // both: the extension writes `--resume=<id>` (2.1.278), a terminal's
      // `claude --resume <id>` the spaced one. A fixture that used only the spaced
      // form is why the parser shipped reading only the spaced form, which made
      // every conversation on the box read "no session" and quietly disabled the
      // fork finding this file is mostly about.
      { pid: STRAY_CLAUDE_PID, ppid: CODE_SERVER_PID, rssKb: 205_000, ageSeconds: 400, args: `${CLAUDE} --resume=other-session --permission-mode bypassPermissions`, cwd: `${ROOT}/demo` },
      // A claude outside the broker — a terminal's — resuming the id the broker's 901
      // has: the fork finding below.
      { pid: ELSEWHERE_PID, ppid: 100, rssKb: 210_000, ageSeconds: 1200, args: `${CLAUDE} --resume dup-session --permission-mode bypassPermissions`, cwd: `${ROOT}/demo` },
      { pid: BROKER_PID, ppid: 1, rssKb: 40_000, ageSeconds: 90_000, args: 'node /opt/claude-broker/broker.js' },
      // The broker's own children: one live conversation resuming the same id the
      // claude above is resuming — in the other spelling, which is how the fork
      // really looks — and three probes nobody has ever spoken to.
      { pid: 901, ppid: BROKER_PID, rssKb: 208_000, ageSeconds: 900, args: `${CLAUDE} --resume=dup-session --permission-mode bypassPermissions --model us.anthropic.claude-opus-5`, cwd: `${ROOT}/demo` },
      { pid: 902, ppid: BROKER_PID, rssKb: 205_000, ageSeconds: 880, args: `${CLAUDE} --permission-mode default`, cwd: `${ROOT}/demo` },
      { pid: 903, ppid: BROKER_PID, rssKb: 204_000, ageSeconds: 500, args: `${CLAUDE} --permission-mode default`, cwd: `${ROOT}/demo` },
      { pid: 904, ppid: BROKER_PID, rssKb: 203_000, ageSeconds: 60, args: `${CLAUDE} --permission-mode default`, cwd: `${ROOT}/other` },
      // A conversation started FRESH in the panel: nothing resumed, so there is no
      // id anywhere in its argv to read, however carefully. Five of the nine live
      // processes on the box were this kind, and all five read "no session" until
      // the broker was asked. It is not a probe — someone is talking to it.
      { pid: 905, ppid: BROKER_PID, rssKb: 207_000, ageSeconds: 300, args: `${CLAUDE} --permission-mode bypassPermissions --model us.anthropic.claude-opus-5`, cwd: `${ROOT}/demo` },
      { pid: TMUX_PID, ppid: 1, rssKb: 9_000, ageSeconds: 80_000, args: 'tmux -L claude new-session -d' },
      { pid: 960, ppid: TMUX_PID, rssKb: 4_000, ageSeconds: 70_000, args: '-bash' },
      { pid: 961, ppid: 960, rssKb: 206_000, ageSeconds: 69_000, args: `${CLAUDE.replace(' --print --input-format stream-json --output-format stream-json', '')}`, cwd: `${ROOT}/demo` },
      { pid: 970, ppid: TMUX_PID, rssKb: 3_500, ageSeconds: 200, args: '-bash' },
    ],
    units: {
      'claude-chat': { active: true, sub: 'running', mainPid: 100, memoryBytes: 900 * 1024 * 1024 },
      'code-server': { active: true, sub: 'running', mainPid: CODE_SERVER_PID, memoryBytes: 400 * 1024 * 1024 },
      'claude-broker': { active: true, sub: 'running', mainPid: BROKER_PID, memoryBytes: 1200 * 1024 * 1024 },
      'claude-tmux': { active: true, sub: 'running', mainPid: TMUX_PID, memoryBytes: null },
      nginx: { active: true, sub: 'running', mainPid: 300, memoryBytes: 12 * 1024 * 1024 },
      'triplec-update.timer': { active: true, sub: 'waiting', mainPid: 0, memoryBytes: null },
    },
    // What `triplec-update status --json` answers (statusOf in
    // scripts/triplec-update.mjs): this box, following its own pushes closely.
    update: {
      platform: 'aws',
      settings: {
        mode: 'install', repo: 'https://github.com/MichaelNusair/triplec.git', branch: 'main',
        soakHours: 0, window: '', idleMinutes: 0, checkMinutes: 5, push: true,
      },
      timerMinutes: 5,
      installed: { commit: 'abc1234', dirty: false },
      tip: { sha: 'abc1234def5678abc1234def5678abc1234def56', seenAt: Date.now() - 20 * 60_000 },
      current: true,
      soakingUntil: null,
      // Two minutes past a five-minute mark, which the page must not show as such:
      // nothing runs until the timer's next mark.
      nextCheckAt: Math.floor(Date.now() / 300_000) * 300_000 + 120_000,
      installedAt: Date.now() - 20 * 60_000,
      last: { at: Date.now() - 20 * 60_000, outcome: 'installed', detail: '1 commit(s), 0123abc → abc1234: <b>Tidy</b> the box page' },
      failed: null,
      held: false,
      command: 'sudo triplec-update run --now',
      applied: null,
    },
    // What `triplec-config status` answers (scripts/box-config.mjs): every key, a
    // few of them changed on this page.
    config: {
      platform: 'aws',
      fields: [
        { path: 'domainName', value: 'claude.example.com', file: 'claude.example.com', scope: 'stack', changed: false, superseded: false, deployed: false },
        { path: 'instanceType', value: 't4g.2xlarge', file: 't4g.xlarge', scope: 'stack', changed: true, superseded: false, deployed: false },
        { path: 'defaultModel', value: 'opus', file: 'sonnet', scope: 'box', changed: true, superseded: false, deployed: false },
        { path: 'instanceAdminAccess', value: true, file: true, scope: 'stack', changed: false, superseded: false, deployed: false },
        { path: 'allowedCidrs', value: ['0.0.0.0/0'], file: ['0.0.0.0/0'], scope: 'stack', changed: false, superseded: false, deployed: false },
        { path: 'workspaceVolumeSize', value: 100, file: 100, scope: 'stack', changed: false, superseded: false, deployed: false },
        { path: 'oidc.allowedEmails', value: ['<b>a</b>@example.com'], file: [], scope: 'box', changed: true, superseded: false, deployed: false },
        { path: 'autoUpdate.mode', value: 'install', file: 'install', scope: 'timer', changed: false, superseded: false, deployed: false },
        { path: 'autoUpdate.soakHours', value: 0, file: 0, scope: 'timer', changed: false, superseded: false, deployed: false },
      ],
      pending: { box: ['defaultModel', 'oidc.allowedEmails'], stack: ['instanceType'] },
      superseded: [],
    },
    tmux: [
      { name: 'claude-demo', createdAt: 1_699_930_000_000, attached: 1, panePid: 960 },
      { name: 'work', createdAt: 1_699_999_000_000, attached: 0, panePid: 970 },
    ],
    // The failure that cost real work: the server is alive, but in code-server's
    // cgroup, so the next deploy takes its sessions with it.
    cgroup: '0::/system.slice/code-server.service\n',
    disk: { totalKb: 100_000_000, usedKb: 40_000_000 },
    mem: { total: 8 * GB, free: 0.8 * GB },
    // What the broker answers `op: 'status'` with. The only place a fresh
    // conversation's id exists: the CLI announced it in an init event that no
    // process table records.
    live: [
      { pid: 901, cwd: `${ROOT}/demo`, sessionId: 'dup-session', working: false, clients: 1 },
      // Mid-turn and stopped dead: the CLI asked to run Bash and nobody has clicked
      // the button. `working` stays true because the turn really is in flight — and
      // that is why this had to be reported separately. A page of rows all badged
      // "working" cannot tell you which of them is waiting on you, and that is the
      // question someone opens this page with.
      {
        pid: 905,
        cwd: `${ROOT}/demo`,
        sessionId: 'fresh-session',
        working: true,
        clients: 2,
        awaiting: 'permission',
        awaitingName: 'Bash',
        awaitingMs: 8 * 60 * 1000,
      },
    ],
    // What claude-status.js answers about each terminal's `claude`, by pid. The one
    // in `claude-demo` is mid-turn; asking about any other pid gets the null that
    // means "cannot say".
    claudeStates: { 961: { state: 'working' } },
    statusAsked: [],
    signals: [],
    killedSessions: [],
    commands: [],
  };
}

function makeDeps(state) {
  return {
    run: async (cmd, args) => {
      state.commands.push([cmd, ...args].join(' '));
      if (cmd === 'ps') {
        return {
          ok: true,
          out: state.processes
            .map((p) => `${p.pid} ${p.ppid} ${p.rssKb} ${p.ageSeconds} ${p.cgroup || '0::/init.scope'} ${p.args}`)
            .join('\n'),
        };
      }
      if (cmd === 'systemctl') {
        const u = state.units[args[1]];
        if (!u) return { ok: false, out: '' };
        return {
          ok: true,
          out: [
            `ActiveState=${u.active ? 'active' : 'inactive'}`,
            `SubState=${u.sub}`,
            `MainPID=${u.mainPid || 0}`,
            // systemd really does print this for a unit with no accounting.
            `MemoryCurrent=${u.memoryBytes ?? '[not set]'}`,
          ].join('\n'),
        };
      }
      if (cmd === 'tmux' && args[0] === 'list-sessions') {
        if (!state.tmux.length) return { ok: false, out: '', err: 'no server running' };
        return {
          ok: true,
          out: state.tmux
            .map((s) => `${s.name}\t${Math.round(s.createdAt / 1000)}\t${s.attached}\t${s.panePid}`)
            .join('\n'),
        };
      }
      if (cmd === 'tmux' && args[0] === 'kill-session') {
        state.killedSessions.push(args[2]);
        return { ok: true, out: '' };
      }
      if (cmd === '/usr/local/bin/triplec-update') {
        if (!state.update) return { ok: false, out: '', err: 'spawn /usr/local/bin/triplec-update ENOENT' };

        return { ok: true, out: JSON.stringify(state.update) };
      }
      if (cmd === '/usr/local/bin/triplec-config') {
        if (!state.config) return { ok: false, out: '', err: 'spawn /usr/local/bin/triplec-config ENOENT' };
        if (args[0] !== 'status' && state.setError) return { ok: false, out: '', err: `box-config: ${state.setError}` };
        return { ok: true, out: JSON.stringify(state.config) };
      }
      if (cmd === 'sudo') {
        if (state.sudoError) return { ok: false, out: '', err: state.sudoError };
        return { ok: true, out: '' };
      }
      if (cmd === 'df') {
        return {
          ok: true,
          out: `Filesystem 1024-blocks Used Available Capacity Mounted on\n`
            + `/dev/nvme1n1 ${state.disk.totalKb} ${state.disk.usedKb} 55000000 41% ${args[1]}`,
        };
      }
      return { ok: false, out: '' };
    },
    readProcFile: async (path) => {
      if (path === `/proc/${TMUX_PID}/cgroup`) return state.cgroup;
      throw new Error('ENOENT');
    },
    readProcLink: async (path) => {
      const proc = state.processes.find((p) => p.pid === Number(path.split('/')[2]));
      if (!proc?.cwd) throw new Error('ENOENT');
      return proc.cwd;
    },
    sendSignal: (pid, signal) => state.signals.push({ pid, signal }),
    // `null` is what claude-status.js returns for every kind of "cannot say", and
    // the page has to survive it: a socket that is not there, a broker mid-restart,
    // a timeout.
    liveSessions: async () => state.live,
    claudeStatus: async (pid) => {
      state.statusAsked.push(pid);
      return state.claudeStates[pid] || null;
    },
    // The stamp deploy.sh writes into a real payload, fixed here so the card can be
    // asserted. Two hours old in wall-clock terms, because the card says how long
    // ago the box was deployed and that is the half of it worth reading. See
    // chat-service/build.js.
    build: async () => ({
      id: 'abc1234',
      version: '3.0.0',
      commit: 'abc1234',
      commitAt: Date.now() - 3 * 3600 * 1000,
      subject: 'the payload this box is running',
      dirty: false,
      builtAt: Date.now() - 2 * 3600 * 1000,
      source: 'stamp',
    }),
    memory: () => state.mem,
    load: () => [0.42, 0.31, 0.25],
    cpus: () => 2,
    uptime: () => 30 * 3600,
    now: () => 1_700_000_000_000,
    slowMs: 0,
  };
}

// --- 1. Reading a command line ----------------------------------------------

console.log('\nTells a probe from a conversation:');
{
  const probe = parseClaudeArgs(`${CLAUDE} --permission-mode default`);
  check('no --resume and default mode → probe', probe.probe && probe.isClaude);

  const live = parseClaudeArgs(`${CLAUDE} --resume abc --permission-mode bypassPermissions --model m`);
  check('a resumed conversation is not a probe', live.isClaude && !live.probe);
  check('reads the session id', live.resume === 'abc', live.resume);
  check('reads the model', live.model === 'm', live.model);

  // The dangerous near-miss: a real conversation whose caller left the default
  // permission mode. It has a transcript, so it must never be reapable.
  const resumedDefault = parseClaudeArgs(`${CLAUDE} --resume abc --permission-mode default`);
  check('a resumed conversation in default mode is not a probe', !resumedDefault.probe);

  /*
   * The spelling the editor actually uses, which this could not read at all.
   *
   * Real argv from the box, extension 2.1.278: `--resume=<id>` joined, and
   * `--permission-mode <mode>` spaced, in one command line. `indexOf('--resume')`
   * therefore found nothing, so every one of nine live conversations was reported
   * as "no session" — and the fork finding, which groups by this id and skips a
   * null, silently matched nothing on the page whose job is catching a fork.
   */
  const joined = parseClaudeArgs(
    `${CLAUDE} --permission-prompt-tool stdio --resume=3b86a39a-71de-42e1-b7fe-c2ebcb863a5d`
      + ' --setting-sources=user,project,local --permission-mode bypassPermissions --enable-auth-status',
  );
  check('reads a joined --resume=<id>', joined.resume === '3b86a39a-71de-42e1-b7fe-c2ebcb863a5d', joined.resume);
  check('and the spaced flags beside it', joined.permissionMode === 'bypassPermissions', joined.permissionMode);
  check('a conversation the editor resumed is not a probe', !joined.probe);

  // `--resume` with nothing after it means "pick one interactively" — the wrapper
  // has always read it that way. Taking the next token regardless made the session
  // id `--permission-mode`, which would then group two unrelated processes into a
  // fork that does not exist.
  const interactive = parseClaudeArgs(`${CLAUDE} --resume --permission-mode default`);
  check('a valueless --resume names no session', interactive.resume === null, interactive.resume);
  check('and is still a probe, as the panel’s own is', interactive.probe);

  check('the node server is not a claude', !parseClaudeArgs('node /opt/chat-service/server.js').isClaude);
  // Near-miss names are how the wrapper trap bit once already; matching is on the
  // whole token or a path ending in /claude, never a prefix.
  check('a name that merely starts with claude is not a claude', !parseClaudeArgs('claudette --print').isClaude);
  check('an absolute path to claude is a claude', parseClaudeArgs('/home/coder/.local/bin/claude -p hi').isClaude);
  check('empty argv is not a claude', !parseClaudeArgs('').isClaude);
}

// --- 2. The overview --------------------------------------------------------

console.log('\nSees what is on the box:');
const state = makeState();
const admin = createAdmin({ deps: makeDeps(state) });
const overview = await admin.overview();
{
  check('lists all five units', overview.units.length === 5, String(overview.units.length));
  check('reads unit memory', overview.units[0].memoryBytes === 900 * 1024 * 1024);
  check('[not set] memory is null, not zero', overview.units[3].memoryBytes === null);

  check('one ps for the whole page', state.commands.filter((c) => c.startsWith('ps ')).length === 1,
    state.commands.filter((c) => c.startsWith('ps ')).join(' | '));

  const { broker, tmux } = overview.surfaces;
  check('finds the broker conversations', broker.length === 5, String(broker.length));
  check('three of them are probes', broker.filter((s) => s.probe).length === 3);
  // Parentage, not argv: the identical claude under code-server is not the
  // broker's and must not appear on the broker's list.
  check('a claude under another parent is not listed as the broker\'s',
    !broker.some((s) => s.pid === STRAY_CLAUDE_PID));
  check('names the project from /proc/<pid>/cwd', broker[0].project === 'demo', String(broker[0].project));
  check('reports the conversation\'s memory', broker[0].rssKb === 208_000);

  // The half argv cannot answer, and the reason this asks the broker at all.
  const fresh = broker.find((s) => s.pid === 905);
  check('a fresh conversation is named by the broker', fresh.sessionId === 'fresh-session', String(fresh.sessionId));
  check('and is not mistaken for a probe', !fresh.probe);
  check('the broker also says whether it is working', fresh.working === true && fresh.clients === 2,
    JSON.stringify({ working: fresh.working, clients: fresh.clients }));
  // The half of "working" that made the badge nearly worthless: this turn is in
  // flight and will not move until a person answers it. Carried through as the
  // broker said it, including `working`, which is still true.
  check('and whether it is working on an answer from you', fresh.awaiting === 'permission'
    && fresh.awaitingName === 'Bash' && fresh.awaitingMs === 8 * 60 * 1000,
    JSON.stringify({ awaiting: fresh.awaiting, name: fresh.awaitingName, ms: fresh.awaitingMs }));
  check('a conversation nobody is asking anything of says nothing about waiting',
    broker[0].awaiting === null && broker[0].awaitingMs === null,
    JSON.stringify({ awaiting: broker[0].awaiting, ms: broker[0].awaitingMs }));
  check('a resumed one keeps the id argv gave it', broker[0].sessionId === 'dup-session', String(broker[0].sessionId));
  check('and is asked for one client, not two', broker[0].clients === 1 && broker[0].working === false);

  check('there is no chat surface any more', !('chat' in overview.surfaces));

  check('lists both tmux sessions', tmux.length === 2);
  const demo = tmux.find((s) => s.name === 'claude-demo');
  check('sums the pane tree, not just the shell', demo.rssKb === 4_000 + 206_000, String(demo.rssKb));
  check('sees the claude inside the pane', demo.hasClaude);
  check('counts attached clients', demo.attachedClients === 1);
  check('someone\'s own shell is shown but not claimed', tmux.find((s) => s.name === 'work').isClaudeSession === false
    && tmux.find((s) => s.name === 'work').isShell === false);
  check('reports the tmux server\'s cgroup', demo.serverInOwnUnit === false);
  // The question the chat and editor rows always answered and these never did.
  check('asks about the claude in the pane, not the shell around it',
    state.statusAsked.includes(961) && !state.statusAsked.includes(960), JSON.stringify(state.statusAsked));
  check('and says it is working', demo.working === true && demo.state === 'working' && demo.awaiting === null,
    JSON.stringify({ working: demo.working, state: demo.state, awaiting: demo.awaiting }));
  const shell = tmux.find((s) => s.name === 'work');
  check('a pane with no claude is not asked, and claims nothing',
    shell.working === null && shell.state === null && !state.statusAsked.includes(970),
    JSON.stringify({ working: shell.working, state: shell.state }));

  check('reads memory pressure', overview.host.memory.percent === 90, String(overview.host.memory.percent));
  check('reads disk', overview.host.disk.percent === 40, String(overview.host.disk?.percent));
}

console.log('\nSays what is wrong:');
{
  const texts = overview.findings.map((f) => f.text).join('\n');
  const find = (needle) => overview.findings.find((f) => f.text.includes(needle));

  const fork = find('resuming session');
  check('names the fork', Boolean(fork) && fork.level === 'error', texts);
  check('the fork says what it costs', fork?.detail?.includes('one transcript'));

  const probes = find('idle probe');
  check('names the probes', Boolean(probes), texts);
  check('adds up what they hold', probes?.text.includes('598 MB'), probes?.text);
  check('offers to reap them', probes?.action === 'reap');
  check('more than two probes is a warning, not a note', probes?.level === 'warn');

  const cgroup = find('claude-tmux.service');
  check('names the wrong cgroup', Boolean(cgroup) && cgroup.level === 'error', texts);
  check('says a deploy will kill those sessions', cgroup?.detail?.includes('deploy'));

  const mem = find('memory is 90%');
  check('names memory pressure', Boolean(mem) && mem.level === 'warn', texts);
  check('says what to try first', mem?.detail?.includes('reaping probes'));

  check('a healthy disk is not a finding', !overview.findings.some((f) => f.text.includes('full')));
}

console.log('\nSays what is down, and what that silently costs:');
{
  const down = makeState();
  down.units['claude-broker'] = { active: false, sub: 'dead', mainPid: 0, memoryBytes: null };
  down.units['claude-tmux'] = { active: false, sub: 'dead', mainPid: 0, memoryBytes: null };
  const quiet = createAdmin({ deps: makeDeps(down) });
  const view = await quiet.overview();
  const detail = (name) => view.findings.find((f) => f.text.startsWith(name))?.detail || '';

  check('a down broker is an error', view.findings.some((f) => f.text.startsWith('claude-broker') && f.level === 'error'));
  // The broker being down looks like nothing until two devices disagree, so the
  // finding has to say what it means rather than just that a dot is off.
  check('says the panel falls back to a fork per page', detail('claude-broker').includes('per page load'));
  check('says a deploy will kill the next cc\'s sessions', detail('claude-tmux').includes('deploy'));
  check('with the broker down there are no broker sessions', view.surfaces.broker.length === 0);
}

console.log('\nStill draws the page when the broker will not say who is who:');
{
  // The broker is asked for a name, never for authority, so an unanswered ask has
  // to cost exactly the names it would have supplied — not a row, not a button,
  // not the page. `null` here is every kind of "cannot say" claude-status.js
  // collapses into one: no socket, a restart in progress, a timeout.
  const mute = makeState();
  const deps = { ...makeDeps(mute), liveSessions: async () => null };
  const view = await createAdmin({ deps }).overview();
  const broker = view.surfaces.broker;

  check('every conversation is still listed', broker.length === 5, String(broker.length));
  check('argv still names the ones it can', broker[0].sessionId === 'dup-session', String(broker[0].sessionId));
  const fresh = broker.find((s) => s.pid === 905);
  check('a fresh one goes back to unnamed, which is honest', fresh.sessionId === null, String(fresh.sessionId));
  // Not `false`: "not working" and "nobody could tell me" are different answers
  // and only one of them is safe to act on.
  check('and says nothing about working rather than saying no', fresh.working === null && fresh.clients === null,
    JSON.stringify({ working: fresh.working, clients: fresh.clients }));
  check('the probes are still probes, so reaping still works', broker.filter((s) => s.probe).length === 3);
  check('and the fork is still named from argv', view.findings.some((f) => f.text.includes('resuming session')));
}

console.log('\nSays how this box updates:');
{
  const u = overview.updates;
  check('the updater is asked for its own status, not read around',
    state.commands.includes('/usr/local/bin/triplec-update status --json'), state.commands.join(' | '));
  check('the settings come through', u?.settings?.mode === 'install' && u.settings.checkMinutes === 5, JSON.stringify(u));
  check('with the timer that runs them', u?.timer?.active === true && u.timer.name === 'triplec-update.timer');
  check('the next check is the timer\'s next five-minute mark, not the instant it is due',
    u?.nextCheckAt % 300_000 === 0 && u.nextCheckAt > state.update.nextCheckAt, String(u?.nextCheckAt));
  check('a healthy updater raises no finding', !overview.findings.some((f) => /update/.test(f.text)),
    overview.findings.map((f) => f.text).join(' | '));

  const off = makeState();
  off.units['triplec-update.timer'] = { active: false, sub: 'dead', mainPid: 0, memoryBytes: null };
  const view = await createAdmin({ deps: makeDeps(off) }).overview();
  check('a stopped timer while the mode is on is an error',
    view.findings.some((f) => f.level === 'error' && f.text.includes('triplec-update.timer is inactive')),
    view.findings.map((f) => f.text).join(' | '));
  off.update = { ...off.update, settings: { ...off.update.settings, mode: 'off' } };
  const quietOff = await createAdmin({ deps: makeDeps(off) }).overview();
  check('but not while the mode is off', !quietOff.findings.some((f) => f.text.includes('triplec-update')));

  const failedBox = makeState();
  failedBox.update = { ...failedBox.update, current: false, last: { at: Date.now(), outcome: 'failed', detail: 'def5678 at tests: npm test exited 1. Nothing was installed.' } };
  const failedView = await createAdmin({ deps: makeDeps(failedBox) }).overview();
  check('a failed update is a finding, with what failed',
    failedView.findings.some((f) => f.level === 'warn' && f.text === 'the last update failed' && /npm test exited 1/.test(f.detail)));
  failedBox.update.last = { at: Date.now(), outcome: 'held', detail: 'change the stack itself' };
  const heldView = await createAdmin({ deps: makeDeps(failedBox) }).overview();
  check('so is a held one', heldView.findings.some((f) => f.text === 'updates are held'));

  check('every setting is on the overview', overview.config?.fields?.length === 9 && overview.config.fields.some((f) => f.path === 'instanceType'));
  check('with what is saved but not installed yet', overview.config.pendingApply.join() === 'defaultModel,oidc.allowedEmails', JSON.stringify(overview.config.pendingApply));

  const edits = makeState();
  edits.update.applied = { at: 1, outcome: 'applied', values: { defaultModel: 'opus', 'oidc.allowedEmails': ['<b>a</b>@example.com'] } };
  const editor = createAdmin({ deps: makeDeps(edits) });
  const installedView = await editor.overview();
  check('a setting the last apply installed is not pending', installedView.config.pendingApply.length === 0, JSON.stringify(installedView.config.pendingApply));
  await editor.saveConfig({ changes: { defaultModel: 'haiku', 'oidc.allowedEmails': ['a@example.com'] } });
  const setCall = edits.commands.find((c) => c.includes(' set '));
  check('an edit goes to triplec-config as one JSON argument',
    setCall === '/usr/local/bin/triplec-config set --value {"defaultModel":"haiku","oidc.allowedEmails":["a@example.com"]}', setCall);
  await editor.saveConfig({ reset: ['defaultModel', 'x; reboot'] });
  check('a reset names only well-formed paths', edits.commands.includes('/usr/local/bin/triplec-config reset --path defaultModel'), edits.commands.join(' | '));
  edits.setError = 'domainName "x" is not a hostname. Expected e.g. "claude.example.com".';
  const refused = await refusal(editor.saveConfig({ changes: { domainName: 'x' } }));
  check('a value the config refuses comes back as its reason, not a crash', /is not a hostname/.test(refused?.message || ''), refused?.message);
  edits.setError = null;
  const started = await editor.applyConfig();
  const applyCall = edits.commands.find((c) => c.startsWith('sudo '));
  check('apply runs the updater as root in a unit of its own, so restarting this service cannot kill it',
    /^sudo -n systemd-run --collect --quiet --unit=triplec-apply-\d+ \/usr\/local\/bin\/triplec-update apply$/.test(applyCall) && /^triplec-apply-/.test(started.started), applyCall);
  edits.sudoError = 'sudo: a password is required';
  const noSudo = await refusal(editor.applyConfig());
  check('and says what to do where sudo asks for a password', /run triplec-update apply from a terminal/.test(noSudo?.message || ''), noSudo?.message);

  edits.sudoError = null;
  const updateStarted = await editor.updateNow();
  const updateCall = edits.commands.filter((c) => c.startsWith('sudo ')).at(-1);
  check('Update now runs `triplec-update run --now` in a unit of its own',
    /^sudo -n systemd-run --collect --quiet --unit=triplec-update-now-\d+ \/usr\/local\/bin\/triplec-update run --now$/.test(updateCall) && /^triplec-update-now-/.test(updateStarted.started), updateCall);
  edits.sudoError = 'sudo: a password is required';
  const updateNoSudo = await refusal(editor.updateNow());
  check('and says what to type where sudo asks for a password', /run triplec-update run --now from a terminal/.test(updateNoSudo?.message || ''), updateNoSudo?.message);
  edits.sudoError = null;

  const old = makeState();
  old.update = null;
  const oldView = await createAdmin({ deps: makeDeps(old) }).overview();
  check('a box without the updater says so instead of failing the page',
    /not installed/.test(oldView.updates?.error) && oldView.units.length === 5, JSON.stringify(oldView.updates));
}

// --- 3. The refusals --------------------------------------------------------

console.log('\nOnly signals a pid it has just re-found under the broker:');
{
  const s = makeState();
  const a = createAdmin({ deps: makeDeps(s) });

  // The one that matters: an identical claude, same user, same argv, different
  // parent. If parentage were not re-checked this would be a remote kill of any
  // process on the box.
  const stray = await refusal(a.kill({ kind: 'broker', target: STRAY_CLAUDE_PID }));
  check('a claude that is not the broker\'s child is refused', Boolean(stray), 'it signalled a stranger');
  check('the refusal says why', stray?.message.includes('not a broker conversation'), stray?.message);

  check('init is not a target', Boolean(await refusal(a.kill({ kind: 'broker', target: 1 }))));
  check('a pid that is not a number is not a target', Boolean(await refusal(a.kill({ kind: 'broker', target: 'all' }))));
  check('a pid that has gone is refused, not a crash',
    (await refusal(a.kill({ kind: 'broker', target: 123_456 })))?.message.includes('already gone'));
  check('the broker itself is not one of its conversations',
    Boolean(await refusal(a.kill({ kind: 'broker', target: BROKER_PID }))));
  check('nothing was signalled by any of that', s.signals.length === 0, JSON.stringify(s.signals));

  const live = await refusal(a.kill({ kind: 'broker', target: 901 }));
  check('a live panel conversation needs force', Boolean(live), 'it stopped a live conversation on one tap');
  check('the refusal names the risk', live?.message.includes('mid-turn'), live?.message);
  check('still nothing signalled', s.signals.length === 0);

  await a.kill({ kind: 'broker', target: 901, force: true });
  check('force stops it', s.signals.length === 1 && s.signals[0].pid === 901);
  check('with SIGTERM, so the broker\'s own exit handler tells the pages',
    s.signals[0].signal === 'SIGTERM', s.signals[0].signal);

  // A probe has never been spoken to, so it is the one thing that goes on one tap.
  const probe = await a.kill({ kind: 'broker', target: 902 });
  check('a probe stops without a question', probe.stopped && probe.wasProbe);
}

console.log('\nTreats a tmux session as unrecoverable, because it is:');
{
  const s = makeState();
  const a = createAdmin({ deps: makeDeps(s) });

  // This string reaches `tmux kill-session -t`. tmux target syntax has its own
  // sigils, and a caller-supplied name is not the place to find out which.
  for (const name of ['claude-demo; rm -rf /', 'claude-$(id)', '=claude-demo', 'claude demo', '../claude-demo']) {
    check(`refuses the name ${JSON.stringify(name)}`,
      (await refusal(a.kill({ kind: 'tmux', target: name, force: true })))?.message.includes('not a session name'));
  }
  check('refuses someone else\'s shell',
    (await refusal(a.kill({ kind: 'tmux', target: 'work', force: true })))?.message.includes('started by `cc`'));

  const unforced = await refusal(a.kill({ kind: 'tmux', target: 'claude-demo' }));
  check('a claude session still needs force', Boolean(unforced));
  check('because scrollback cannot come back', unforced?.message.includes('cannot be undone'));
  check('nothing was killed by any of that', s.killedSessions.length === 0, s.killedSessions.join(','));

  await a.kill({ kind: 'tmux', target: 'claude-demo', force: true });
  // `=`, so the name is matched exactly: a bare one is a prefix match in tmux, and
  // with `claude-demo` already gone it would have ended `claude-demo/slot-3`.
  check('force ends it, by its exact name', s.killedSessions.join(',') === '=claude-demo', s.killedSessions.join(','));

  // A worktree slot's terminal, as `cc` and the mux name it.
  await a.kill({ kind: 'tmux', target: 'claude-demo/slot-3', force: true });
  check('a slot\'s session can be ended too', s.killedSessions.at(-1) === '=claude-demo/slot-3', s.killedSessions.join(','));
  // A Mux shell pane's session (terminal.js), beside its slot's Claude.
  await a.kill({ kind: 'tmux', target: 'shell-demo/slot-3', force: true });
  check('a Mux shell can be ended too', s.killedSessions.at(-1) === '=shell-demo/slot-3', s.killedSessions.join(','));
  check('and a shell still needs force',
    (await refusal(a.kill({ kind: 'tmux', target: 'shell-demo' })))?.message.includes('cannot be undone'));
  check('but not a name with two slashes',
    (await refusal(a.kill({ kind: 'tmux', target: 'claude-demo/slot-3/x', force: true })))?.message.includes('not a session name'));

  // The sidebar's x: any session, by a name tmux itself lists.
  s.tmux.push({ ...s.tmux[0], name: 'two words' });
  const listing = makeDeps(s);
  const x = createAdmin({ deps: { ...listing, run: async (cmd, args) => (args[0] === 'list-sessions' && args[2] === '#{session_name}'
    ? { ok: true, out: s.tmux.map((t) => t.name).join('\n') } : listing.run(cmd, args)) } });
  const before = s.killedSessions.length;
  check('the x still needs force', (await refusal(x.kill({ kind: 'tmux', target: 'work', any: true })))?.message.includes('cannot be undone'));
  for (const name of ['wor', '=work', 'work:', '', 'gone']) {
    check(`the x refuses ${JSON.stringify(name)}, which is not a session's whole name`,
      (await refusal(x.kill({ kind: 'tmux', target: name, any: true, force: true })))?.message.includes('already ended'));
  }
  check('and none of that ended anything', s.killedSessions.length === before);
  await x.kill({ kind: 'tmux', target: 'two words', any: true, force: true });
  check('the x ends a session made by hand, spaces and all', s.killedSessions.at(-1) === '=two words', s.killedSessions.join(','));

  check('an unknown kind is refused', Boolean(await refusal(a.kill({ kind: 'everything', target: '*', force: true }))));
}

console.log('\nReaps only what has never been spoken to:');
{
  const s = makeState();
  const a = createAdmin({ deps: makeDeps(s) });
  const result = await a.reap();

  check('stops every probe', result.stopped === 3, String(result.stopped));
  check('reports what it freed', result.freedKb === 205_000 + 204_000 + 203_000, String(result.freedKb));
  const pids = s.signals.map((x) => x.pid).sort().join(',');
  check('and only the probes', pids === '902,903,904', pids);
  check('the live conversation survives', !s.signals.some((x) => x.pid === 901));
  check('so does a claude that is not the broker\'s', !s.signals.some((x) => x.pid === STRAY_CLAUDE_PID));

  const down = makeState();
  down.units['claude-broker'] = { active: false, sub: 'dead', mainPid: 0, memoryBytes: null };
  const quiet = createAdmin({ deps: makeDeps(down) });
  check('with no broker there is nothing to reap', (await quiet.reap()).stopped === 0);
  check('and nothing was signalled', down.signals.length === 0);
}

{
  // A host install makes PROJECTS_ROOT on first use, so on a fresh VM it does not
  // exist yet and `df` of it fails. The disk is still there; measure its parent.
  const s = makeState();
  const deps = makeDeps(s);
  const run = deps.run;
  const asked = [];
  deps.run = async (cmd, args, opts) => {
    if (cmd === 'df') {
      asked.push(args[1]);
      if (asked.length === 1) return { ok: false, out: '', err: 'No such file or directory' };
    }
    return run(cmd, args, opts);
  };
  const view = await createAdmin({ deps }).overview();
  check('a missing data dir falls back to its parent', view.host.disk?.percent === 40, JSON.stringify(view.host.disk));
  check('and says which path it measured', view.host.disk?.path === dirname(asked[0]), JSON.stringify(asked));
}

{
  // A build two levels below the claude is what is using the CPU, and a command it has
  // already finished is in its own total.
  const s = makeState();
  s.processes.push(
    { pid: 962, ppid: 961, rssKb: 1_000, ageSeconds: 5, args: 'bash -c npm test' },
    { pid: 963, ppid: 962, rssKb: 50_000, ageSeconds: 5, args: 'node build.js' },
    { pid: 964, ppid: 962, rssKb: 1_000, ageSeconds: 5, args: 'gone by the time it is read' },
    // Chrome in three places: under a terminal, detached from one, and the Browser pane's.
    { pid: 965, ppid: 962, rssKb: 0, ageSeconds: 5, cgroup: '0::/system.slice/claude-tmux.service', args: '/opt/google/chrome/chrome --headless' },
    { pid: 966, ppid: 1, rssKb: 7_000, ageSeconds: 5, cgroup: '0::/system.slice/claude-tmux.service', args: '/usr/bin/google-chrome --headless' },
    { pid: 967, ppid: 1, rssKb: 8_000, ageSeconds: 5, cgroup: '0::/system.slice/triplec-browser.service', args: '/usr/bin/google-chrome --user-data-dir=x' },
    { pid: 968, ppid: 1, rssKb: 9_000, ageSeconds: 5, cgroup: '0::/system.slice/docker-1d1f.scope', args: 'postgres' },
    { pid: 969, ppid: 2, rssKb: 0, ageSeconds: 5, cgroup: '-', args: '[kswapd0]' },
  );
  const stat = (name, ...ticks) => `1 (${name}) S 1 1 1 0 -1 0 0 0 0 0 ${ticks.join(' ')} 20 0 1 0`;
  const stats = { 960: stat('bash', 1, 2, 0, 0), 961: stat('a) b (c', 100, 20, 30, 7), 962: stat('bash', 0, 0, 0, 0), 963: stat('node', 450, 40, 0, 0), 965: stat('chrome', 50, 0, 0, 0), 966: stat('chrome', 30, 0, 0, 0), 967: stat('chrome', 20, 0, 0, 0) };
  const deps = makeDeps(s);
  const read = deps.readProcFile;
  deps.readProcFile = async (path) => (path === '/proc/stat' ? 'cpu  600 100 200 5000 70 0 0 0 0 0\n' : null) || stats[/^\/proc\/(\d+)\/stat$/.exec(path)?.[1]] || read(path);
  const { host, system, surfaces: { tmux } } = await createAdmin({ deps }).overview();
  const demo = tmux.find((t) => t.claudePid === 961);
  check('the whole box is counted the same way, idle and disk waits left out', host.cpuMs === 9000 && host.cpuAt > 0, JSON.stringify(host));
  check('CPU time is the whole tree under the pane, finished commands included', demo?.cpuMs === 7000 && demo.cpuAt > 0, JSON.stringify(demo));
  check('a browser it is driving is named, as part of that', demo?.chromeMs === 500, JSON.stringify(demo));
  const part = (label) => system.find((p) => p.label === label);
  check('Chrome outside the terminals is found wherever it runs', part('Chrome (background)')?.cpuMs === 300
    && part('Chrome (background)').processes === 1 && part('Chrome (Browser pane)')?.cpuMs === 200, JSON.stringify(system));
  check('a container is Docker, and a kernel thread is nobody\'s', part('Docker')?.rssKb === 9_000
    && !JSON.stringify(system).includes('kswapd') && !part('Other processes'), JSON.stringify(system));
  check('and so is memory', demo?.rssKb === 262_000, String(demo?.rssKb));
  check('one that cannot be read claims nothing', tmux.some((t) => t !== demo && t.cpuMs === null));
}

{
  // The page polls every second, and starting ten programs each time was itself a load.
  const s = makeState();
  const deps = { ...makeDeps(s), slowMs: 60_000 };
  const ran = [];
  const { run } = deps;
  deps.run = (cmd, args, opts) => { ran.push(cmd.split('/').pop()); return run(cmd, args, opts); };
  const admin = createAdmin({ deps });
  await admin.overview();
  ran.length = 0;
  await admin.overview();
  check('a second look starts only what has to be fresh', ran.sort().join() === 'ps,tmux', ran.join());
  await admin.saveConfig({ changes: { workspaceVolumeSize: 200 } });
  ran.length = 0;
  await admin.overview();
  check('but a setting saved here is read back at once', ran.includes('triplec-config'), ran.join());
}

{
  // The host installer's unit names are what admin.js must ask systemd about, or
  // the page reports a running editor and broker as dead.
  const install = readFileSync(join(here, '..', 'deploy', 'host', 'install.sh'), 'utf8');
  const admin = readFileSync(join(here, 'admin.js'), 'utf8');
  const hostLine = admin.split('\n').find((l) => l.includes("chat: 'triplec-chat'")) || '';
  for (const name of hostLine.match(/'([a-z-]+)'/g).map((q) => q.slice(1, -1))) {
    check(`host unit ${name} is one install.sh creates`, install.includes(`${name}.service`), hostLine);
  }
}

// --- 4. The page ------------------------------------------------------------
//
// Booted in jsdom because a runtime error at load leaves a page that looks like the server is down, and this is the page
// you would be opening to find out whether it is.

console.log('\nThe page renders that box:');
const dom = new JSDOM(readFileSync(join(here, 'public/admin.html'), 'utf8'), {
  runScripts: 'outside-only',
  url: 'https://claude.example.com/chat/admin',
});
const w = dom.window;

// The real overview, over the wire it would actually cross.
const payload = JSON.parse(JSON.stringify(overview));
const posts = [];
let killReplies = [];
const configReplies = [];
w.fetch = (url, options = {}) => {
  const path = String(url);
  if (path.includes('/api/admin/overview')) {
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  }
  if (path.includes('/api/admin/kill')) {
    posts.push({ path, body: JSON.parse(options.body || '{}') });
    const reply = killReplies.shift() || { status: 200, body: { stopped: true } };
    return Promise.resolve({ ok: reply.status === 200, status: reply.status, json: () => Promise.resolve(reply.body) });
  }
  if (path.includes('/api/admin/update')) {
    posts.push({ path, body: null });
    return Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve({ started: 'triplec-update-now-1' }) });
  }
  if (path.includes('/api/admin/config/apply')) {
    posts.push({ path, body: null });
    return Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve({ started: 'triplec-apply-1' }) });
  }
  if (path.includes('/api/admin/config')) {
    posts.push({ path, body: JSON.parse(options.body || '{}') });
    const reply = configReplies.shift() || { status: 200, body: payload.config };
    return Promise.resolve({ ok: reply.status === 200, status: reply.status, json: () => Promise.resolve(reply.body) });
  }
  if (path.includes('/api/admin/reap')) {
    posts.push({ path, body: null });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ stopped: 3, freedKb: 612_000 }) });
  }
  return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
};

let confirmAnswer = false;
const confirmed = [];
w.confirm = (message) => {
  confirmed.push(message);
  return confirmAnswer;
};

try {
  w.eval(readFileSync(join(here, 'public/terminals.js'), 'utf8'));
  w.eval(readFileSync(join(here, 'public/admin.js'), 'utf8'));
} catch (err) {
  console.error(`FAIL: admin.js threw on load — ${err.constructor.name}: ${err.message}`);
  console.error(err.stack?.split('\n').slice(0, 5).join('\n'));
  process.exit(1);
}
await new Promise((resolve) => setTimeout(resolve, 50));

const $ = (sel) => w.document.querySelector(sel);
{
  check('the header stops saying loading', !$('#admin-sub').textContent.includes('loading'), $('#admin-sub').textContent);
  check('it counts the sessions', $('#admin-sub').textContent.startsWith('7 sessions'), $('#admin-sub').textContent);

  const findings = $('#findings');
  check('every finding is shown', findings.querySelectorAll('.finding').length === overview.findings.length);
  check('errors are marked as errors', findings.querySelectorAll('.finding.error').length === 2);
  check('the probes finding has its reap button', findings.querySelectorAll('.kill-btn').length === 1);

  check('five host cards', $('#host').querySelectorAll('.card').length === 5);
  // Which payload is running, which is half of "why is this box behaving oddly":
  // a deploy that shipped a stale tree looks exactly like a feature that does not
  // work. See buildCard in public/admin.js.
  const build = $('#host .card.full');
  check('the build is one of them', Boolean(build));
  check('it names the commit', build?.textContent.includes('abc1234'), build?.textContent);
  check('the version', build?.textContent.includes('v3.0.0'), build?.textContent);
  check('when it was deployed', build?.textContent.includes('deployed 2.0h ago'), build?.textContent);
  check('and what it contains', build?.textContent.includes('the payload this box is running'));
  check('memory is on one of them', $('#host').innerHTML.includes('90%'));
  // 8 GiB of memory, said in the units it is in. The threshold used to be compared
  // against a kilobyte count as though it were megabytes, so this box's 7.7 GB of
  // memory and 100 GB volume were reported as "7715 GB" and "97656 GB".
  check('and in the right units', $('#host').textContent.includes('7.2 GB of 8.0 GB'),
    $('#host').textContent);
  check('the volume too', $('#host').textContent.includes('38 GB of 95 GB'), $('#host').textContent);
  check('a hot meter reads hot', $('#host').innerHTML.includes('class="hot"'));
  // A bare load average says nothing until you know how many cores share it.
  const loadCard = $('#host .card.load');
  check('the load is measured against the cores', loadCard?.textContent.includes('/ 2 cores'), loadCard?.textContent);
  check('as a share of them', loadCard?.textContent.includes('21% of the cores'), loadCard?.textContent);
  check('and a light load is green', loadCard?.classList.contains('calm'));

  const updates = $('#updates');
  check('the updates section is shown', !updates.classList.contains('hidden') && !$('#updates-label').classList.contains('hidden'));
  check('it says the mode', updates.textContent.includes('install') && updates.textContent.includes('installs by itself'), updates.textContent);
  check('what it follows', updates.textContent.includes('follows main of MichaelNusair/triplec'), updates.textContent);
  check('where it stands', updates.textContent.includes('up to date at abc1234'), updates.textContent);
  check('and what it last did', updates.textContent.includes('last run 20m ago: installed'), updates.textContent);
  check('and how often it checks, with its timer', updates.textContent.includes('checks every 5 min, timer running'), updates.textContent);

  // Every setting is a field on the page, not an instruction to edit a file.
  const form = $('#settings-form');
  check('the settings are a form on the page', !form.classList.contains('hidden') && !$('#settings-label').classList.contains('hidden'));
  check('one field per key, grouped', form.querySelectorAll('.setting').length === 9
    && [...form.querySelectorAll('[role="tab"]')].some((x) => /Sign-in/.test(x.textContent)), form.querySelectorAll('.setting').length);
  check('each the right kind of input', form.elements.instanceAdminAccess.type === 'checkbox' && form.elements.workspaceVolumeSize.type === 'number'
    && form.elements['autoUpdate.mode'].tagName === 'SELECT' && form.elements.allowedCidrs.tagName === 'TEXTAREA');
  check('filled with what applies', form.elements.instanceType.value === 't4g.2xlarge' && form.elements.defaultModel.value === 'opus'
    && JSON.parse(form.elements['autoUpdate.mode'].value) === 'install' && form.elements.instanceAdminAccess.checked);
  const visible = () => [...form.querySelectorAll('.settings-group:not(.hidden)')].map((x) => x.dataset.section).join();
  check('the settings come after everything the page reports',
    Boolean($('#surface-tmux').compareDocumentPosition(form) & w.Node.DOCUMENT_POSITION_FOLLOWING));
  check('one tab is open at a time', visible() === 'claude', visible());
  form.querySelector('[data-tab="updates"]').click();
  check('a tab opens its own settings', visible() === 'updates' && form.querySelector('[data-tab="updates"]').getAttribute('aria-selected') === 'true', visible());
  const search = form.querySelector('.settings-search');
  search.value = 'instance';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  const hits = [...form.querySelectorAll('.settings-group:not(.hidden) .setting:not(.hidden)')].map((x) => x.dataset.key).sort().join();
  check('search finds settings in every tab, and is not itself a change', hits === 'instanceAdminAccess,instanceType'
    && form.querySelector('.settings-save').disabled, hits);
  form.querySelector('[data-tab="machine"]').click();
  check('picking a tab ends the search', visible() === 'machine' && search.value === '');
  const it = form.querySelector('[data-key="instanceType"]');
  check('a value set here says so, with the file\'s value and a way back to it',
    /set here/.test(it.textContent) && /the file says t4g.xlarge/.test(it.textContent) && !it.querySelector('.setting-reset').classList.contains('hidden'), it.textContent);
  check('and where a change takes effect', /needs a full deploy/.test(it.textContent)
    && /applies when you press Apply/.test(form.querySelector('[data-key="defaultModel"]').textContent)
    && /next update check/.test(form.querySelector('[data-key="autoUpdate.mode"]').textContent));
  check('a list is one item per line, and its text is not markup', form.elements['oidc.allowedEmails'].value === '<b>a</b>@example.com' && !form.innerHTML.includes('<b>a</b>'));
  const pend = form.querySelector('.settings-pending');
  check('stack changes waiting for a deploy are listed, with how to deploy them',
    !pend.classList.contains('hidden') && /instanceType/.test(pend.textContent) && /\.\/deploy\.sh/.test(pend.textContent), pend.textContent);
  const applyBtn = form.querySelector('.settings-apply');
  check('saved box settings offer Apply, saying what it restarts',
    !applyBtn.classList.contains('hidden') && /Apply 2 settings/.test(applyBtn.textContent) && /restarts the chat service/.test(form.textContent), applyBtn.textContent);
  check('nothing to save until something changes', form.querySelector('.settings-save').disabled);

  form.elements.workspaceVolumeSize.value = '200';
  form.elements.workspaceVolumeSize.dispatchEvent(new w.Event('input', { bubbles: true }));
  form.elements.allowedCidrs.value = '10.0.0.0/8\n 192.168.0.0/16 \n';
  form.elements.allowedCidrs.dispatchEvent(new w.Event('input', { bubbles: true }));
  check('an edit can be saved, and Apply waits for it', !form.querySelector('.settings-save').disabled
    && /Save 1 change|Save 2 changes/.test(form.querySelector('.settings-save').textContent) && applyBtn.classList.contains('hidden'), form.querySelector('.settings-save').textContent);
  await w.__adminForTest.refresh();
  check('a poll does not wipe an edit in progress', form.elements.workspaceVolumeSize.value === '200');
  form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 20));
  const sent = posts.filter((p) => p.path.endsWith('/api/admin/config')).at(-1)?.body;
  check('saving sends only what changed, typed', JSON.stringify(sent) === JSON.stringify({ changes: { workspaceVolumeSize: 200, allowedCidrs: ['10.0.0.0/8', '192.168.0.0/16'] } })
    || JSON.stringify(sent) === JSON.stringify({ changes: { allowedCidrs: ['10.0.0.0/8', '192.168.0.0/16'], workspaceVolumeSize: 200 } }), JSON.stringify(sent));
  form.elements.domainName.value = 'not a host';
  form.elements.domainName.dispatchEvent(new w.Event('input', { bubbles: true }));
  configReplies.push({ status: 400, body: { error: 'domainName "not a host" is not a hostname.' } });
  form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 20));
  check('a value the config refuses is said, and the edit is kept', /not a hostname/.test($('#toast').textContent)
    && form.elements.domainName.value === 'not a host', $('#toast').textContent);
  form.querySelector('.settings-revert').click();
  check('undo puts back what applies', form.elements.domainName.value === 'claude.example.com');
  it.querySelector('.setting-reset').click();
  await new Promise((r) => setTimeout(r, 20));
  check('"use the file\'s" resets that one key', JSON.stringify(posts.filter((p) => p.path.endsWith('/api/admin/config')).at(-1)?.body) === '{"reset":["instanceType"]}');
  confirmAnswer = true;
  applyBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  check('Apply asks first, then starts the apply', posts.some((p) => p.path.endsWith('/api/admin/config/apply')) && confirmed.some((m) => /restarts the chat service/.test(m)));
  confirmAnswer = false;
  const updateBtn = updates.querySelector('.update-now');
  check('the Status card has a button to update now', updateBtn && /Check now/.test(updateBtn.textContent), updateBtn?.textContent);
  confirmAnswer = true;
  updateBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  check('Update now asks first, then starts the update', posts.some((p) => p.path.endsWith('/api/admin/update')) && confirmed.some((m) => /Update this box now/.test(m)));
  check('and shows it is in flight', updates.querySelector('.update-now').disabled && /Updating/.test(updates.querySelector('.update-now').textContent));
  confirmAnswer = false;
  check('a commit subject is text, not markup', !updates.innerHTML.includes('<b>') && updates.textContent.includes('<b>Tidy</b>'));
  const soaking = w.__adminForTest.updatesCards({
    ...payload.updates, current: false, soakingUntil: Date.now() + 3600e3,
    settings: { ...payload.updates.settings, soakHours: 24, mode: 'notify' },
    tip: { sha: 'fedcba9876543210', seenAt: Date.now() - 600e3 },
  });
  check('a newer commit that is soaking says so', soaking.includes('abc1234 → fedcba9') && soaking.includes('soaking until'), soaking);
  check('the unknown case is a card, not a crash', w.__adminForTest.updatesCards({ error: 'x is not installed on this box' }).includes('not installed'));

  check('five service rows', $('#units').querySelectorAll('.unit').length === 5);
  check('all up, so none marked down', $('#units').querySelectorAll('.unit.down').length === 0);

  check('there is no chat section on the page', !$('#surface-chat') && !$('#stop-all-chat'));

  const brokerRows = [...$('#surface-broker').querySelectorAll('.row')];
  check('the panel conversations are listed', brokerRows.length === 5);
  // The one you came to look at is the one you can see without scrolling.
  check('the live conversation sorts above the probes', !brokerRows[0].innerHTML.includes('idle probe'));
  check('probes are labelled', $('#surface-broker').querySelectorAll('.pill.warn').length === 3);
  // The fresh conversation, which used to read "no session" on a box where it was
  // the majority of what was running.
  const freshRow = brokerRows.find((r) => r.textContent.includes('fresh-se'));
  check('a fresh conversation shows its id, not "no session"', Boolean(freshRow),
    $('#surface-broker').textContent);
  check('and what the broker said about it', freshRow?.textContent.includes('needs you · Bash')
    && freshRow?.textContent.includes('2 attached'), freshRow?.textContent);
  // Not both. The row is working and waiting at once, both true, and a row that says
  // so twice makes the reader decide which badge to believe — see brokerRow.
  check('a row waiting on you does not also badge "working"',
    !freshRow?.querySelector('.pill.hot') && Boolean(freshRow?.querySelector('.pill.ask')),
    freshRow?.innerHTML);
  check('and says how long it has been sitting there', freshRow?.textContent.includes('waiting 8m'),
    freshRow?.textContent);
  check('the wait is a finding too, where the page is read top-down',
    overview.findings.some((f) => f.text.includes('waiting for an answer from you')),
    overview.findings.map((f) => f.text).join(' | '));

  // Banded by project, because the state this page is opened in is one project's
  // panel eight sessions deep next to another's.
  const bands = [...$('#surface-broker').querySelectorAll('.group-head')];
  check('a project with several sessions gets a band', bands.length === 1, `${bands.length} bands`);
  check('named, and carrying what it costs', bands[0]?.textContent.includes('demo')
    && bands[0]?.textContent.includes('4'), bands[0]?.textContent);
  check('with one button for the four', bands[0]?.querySelector('.group-btn')?.textContent === 'Stop all 4',
    bands[0]?.querySelector('.group-btn')?.textContent);
  // The other project has one session, and a heading over one row would only
  // repeat the project name that row already carries — hence a single band here.
  check('the surface offers to stop the lot', $('#stop-all-broker').textContent === 'Stop all 5'
    && !$('#stop-all-broker').classList.contains('hidden'), $('#stop-all-broker').textContent);
  // One cc session and someone's own shell: a stop-all over one thing is a bigger
  // gesture than the thing it does, and the shell is not ours to end.
  check('the terminal surface does not, with one session on it',
    $('#stop-all-tmux').classList.contains('hidden'));

  check('the tmux sessions are listed', $('#surface-tmux').querySelectorAll('.row').length === 2);
  // No button is better than a button whose only outcome is a refusal.
  check('only the cc session offers to end', $('#surface-tmux').querySelectorAll('.kill-btn').length === 1);
  check('the wrong cgroup is called out on the row too', $('#surface-tmux').innerHTML.includes('wrong cgroup'));
  const termRows = [...$('#surface-tmux').querySelectorAll('.row')];
  const titled = (t) => termRows.find((r) => r.querySelector('.row-title')?.textContent === t);
  const demoRow = titled('demo');
  const shellRow = titled('work');
  check('a working terminal is badged working, in the chat\'s colour',
    demoRow?.querySelector('.pill.hot')?.textContent === 'working', demoRow?.innerHTML);
  // It used to wear the working colour itself, so every open terminal looked busy.
  check('and being attached is no longer the same orange',
    demoRow?.querySelectorAll('.pill.hot').length === 1, demoRow?.innerHTML);
  check('an idle one says nothing about working', !shellRow?.textContent.includes('working'), shellRow?.innerHTML);

  check('the footer says what a deploy restarts', $('#admin-footer').textContent.includes('deploy'));
  check('and that transcripts survive being stopped', $('#admin-footer').textContent.includes('transcript'));
}

console.log('\nThe page asks before forcing anything:');
{
  const kill = w.__adminForTest.kill;

  posts.length = 0;
  confirmed.length = 0;
  confirmAnswer = false;
  killReplies = [{ status: 409, body: { error: 'that is a live conversation — a device may be mid-turn in it', canForce: true } }];
  await kill('broker', '901', 'the demo session');
  check('the first attempt never sends force', posts[0]?.body.force === false, JSON.stringify(posts[0]?.body));
  // The server's reason, verbatim, as the question. Rewriting it here would be a
  // second copy of the rules, drifting from the ones actually enforced.
  check('the server\'s refusal is the question', confirmed[0]?.includes('a device may be mid-turn in it'), confirmed[0]);
  check('answering no sends nothing more', posts.length === 1, `${posts.length} posts`);

  posts.length = 0;
  confirmed.length = 0;
  confirmAnswer = true;
  killReplies = [
    { status: 409, body: { error: 'a tmux session holds a real terminal and its scrollback — ending it cannot be undone' } },
    { status: 200, body: { stopped: true } },
  ];
  await kill('tmux', 'claude-demo', 'the demo session');
  check('answering yes retries', posts.length === 2, `${posts.length} posts`);
  check('and only then with force', posts[1]?.body.force === true, JSON.stringify(posts[1]?.body));
  check('the target does not change between the two', posts[0].body.target === posts[1].body.target);

  posts.length = 0;
  confirmed.length = 0;
  killReplies = [{ status: 500, body: { error: 'something else broke' } }];
  await kill('broker', '901', 'the demo session');
  check('a non-409 failure is not turned into a force prompt', confirmed.length === 0 && posts.length === 1);
  check('and is reported', $('#toast').textContent.includes('something else broke'), $('#toast').textContent);

  posts.length = 0;
  confirmed.length = 0;
  killReplies = [];
  confirmAnswer = true;
  // Fifteen rows is the state this page is actually opened in, and tapping Stop
  // fifteen times is what the bulk stop exists to replace. The question it asks
  // stands in for the refusals it will not be getting, so it must carry them.
  await w.__adminForTest.stopAll('broker');
  check('one question for the whole surface', confirmed.length === 1, `${confirmed.length} questions`);
  check('it says how many', confirmed[0]?.includes('all 5 editor panel sessions'), confirmed[0]);
  // A waiting conversation is named as waiting, not as working: of the two refusals
  // this question exists to carry, it is the one you can act on instead. "Working
  // right now" is a machine you would be interrupting; "waiting for an answer" is one
  // that will still be there after you answer it.
  check('and what is live among them', confirmed[0]?.includes('1 waiting for an answer from you')
    && confirmed[0]?.includes('1 open on a device'), confirmed[0]);
  check('a turn in flight is named as the cost', confirmed[0]?.includes('cannot be recovered'), confirmed[0]);
  check('every session is stopped', posts.length === 5, `${posts.length} posts`);
  check('each with force, which is what the one question answered',
    posts.every((p) => p.body.force === true && p.body.kind === 'broker'));
  const stoppedPids = posts.map((p) => p.body.target).sort().join(',');
  check('and only the broker\'s own children', stoppedPids === '901,902,903,904,905', stoppedPids);
  check('it says what it stopped', $('#toast').textContent.includes('Stopped 5'), $('#toast').textContent);

  posts.length = 0;
  confirmed.length = 0;
  // The per-project stop: one project's panel left open all day is how the box gets
  // here, and the other project's conversation must survive it.
  await w.__adminForTest.stopAll('broker', 'demo');
  check('a project\'s stop names the project', confirmed[0]?.includes('all 4 demo editor panel sessions'), confirmed[0]);
  const demoPids = posts.map((p) => p.body.target).sort().join(',');
  check('and stops only that project', demoPids === '901,902,903,905', demoPids);

  posts.length = 0;
  confirmed.length = 0;
  confirmAnswer = false;
  await w.__adminForTest.stopAll('broker');
  check('answering no to a bulk stop stops nothing', posts.length === 0, `${posts.length} posts`);
  confirmAnswer = true;

  posts.length = 0;
  confirmed.length = 0;
  await w.__adminForTest.stopAll('tmux');
  check('the terminal surface offers only what `cc` started', posts.length === 1
    && posts[0].body.target === 'claude-demo', JSON.stringify(posts.map((p) => p.body.target)));
  check('and says scrollback is the thing being lost',
    confirmed[0]?.includes('scrollback cannot come back'), confirmed[0]);
  check('and that the one it would end is working right now',
    confirmed[0]?.includes('1 working right now'), confirmed[0]);

  posts.length = 0;
  confirmed.length = 0;
  // A partial is the normal outcome: something can exit between the overview and
  // its turn in the loop, and that is not an error to hide.
  killReplies = [
    { status: 200, body: { stopped: true } },
    { status: 409, body: { error: 'that process has already gone' } },
  ];
  await w.__adminForTest.stopAll('broker', 'demo');
  check('a partial bulk stop reports both halves',
    $('#toast').textContent.includes('Stopped 3 of 4')
    && $('#toast').textContent.includes('already gone'), $('#toast').textContent);
  killReplies = [];

  // One project holding the whole surface: the band heading's button already IS the
  // surface's button, and two of them a thumb-width apart is how you stop the wrong
  // set. The fixture is mutated and put back, because the fetch stub hands out this
  // same object to every poll.
  const projects = payload.surfaces.broker.map((s) => s.project);
  for (const s of payload.surfaces.broker) s.project = 'demo';
  await w.__adminForTest.refresh();
  check('with one project, the surface button steps aside',
    $('#stop-all-broker').classList.contains('hidden'));
  check('and the band covers everything', [...$('#surface-broker').querySelectorAll('.group-head')]
    .map((h) => h.querySelector('.group-btn')?.textContent).join('|') === 'Stop all 5',
    $('#surface-broker').querySelector('.group-btn')?.textContent);
  payload.surfaces.broker.forEach((s, i) => { s.project = projects[i]; });
  await w.__adminForTest.refresh();

  // The load's colour is its share of the cores: amber from 70%, red once work is
  // waiting for a CPU. And a server too old to send the core count still gets a card.
  const realLoad = payload.host.load;
  payload.host.load = [1.5, 1, 1];
  await w.__adminForTest.refresh();
  check('a load at 75% of the cores is amber', $('#host .card.load')?.classList.contains('busy'),
    $('#host .card.load')?.className);
  payload.host.load = [3.6, 2, 1];
  await w.__adminForTest.refresh();
  check('past every core it is red', $('#host .card.load')?.classList.contains('over')
    && $('#host .card.load').textContent.includes('~2 more tasks than cores'), $('#host .card.load')?.textContent);
  check('and the meter stops at full', $('#host .card.load .meter span')?.style.width === '100%');
  delete payload.host.cpus;
  await w.__adminForTest.refresh();
  check('without a core count it is the bare number', !$('#host .card.load')
    && $('#host').textContent.includes('3.6'), $('#host').textContent);
  payload.host.cpus = 2;
  payload.host.load = realLoad;
  await w.__adminForTest.refresh();

  // The rows and the box, measured over the same two readings, so they can be compared:
  // 0.8 of 2 cores in one terminal, 0.2 in the other, 1.5 on the whole box.
  const at = Date.now();
  const reading = (ms) => {
    Object.assign(payload.host, { cpuMs: 1.5 * ms, cpuAt: at + ms });
    payload.surfaces.tmux.forEach((s, i) => Object.assign(s, { cpuMs: (i ? 0.2 : 0.8) * ms, cpuAt: at + ms }));
    payload.system = [
      { label: 'Chrome (background)', chrome: true, processes: 3, rssKb: 2048, cpuMs: 0.3 * ms, cpuAt: at + ms },
      ...Array.from({ length: 9 }, (_, i) => ({ label: `svc-${i}`, processes: 1, rssKb: 1024 * (9 - i), cpuMs: 0, cpuAt: at + ms })),
    ];
    return w.__adminForTest.refresh();
  };
  await reading(0);
  check('one reading is not a rate yet', !$('#host .card.cpu') && /CPU — /.test($('#surface-tmux .row-sub').textContent));
  await reading(1000);
  const subs = [...$('#surface-tmux').querySelectorAll('.row-sub')].map((el) => el.textContent);
  check('each terminal says how much of the box it is using', /^CPU 40% · /.test(subs[0]) && /^CPU 10% · /.test(subs[1]), subs.join(' | '));
  const cpuText = $('#host .card.cpu')?.textContent.replace(/\s+/g, ' ');
  check('and the CPU card is their sum plus everything else', /75% · 1\.5 of 2 cores/.test(cpuText)
    && /terminals 50% · Chrome 15% · other 10%/.test(cpuText), cpuText);

  const parts = [...$('#surface-system').querySelectorAll('.row')].map((r) => r.textContent.trim().replace(/\s+/g, ' '));
  check('the system is listed busiest first, and the idle tail is one row', parts.length === 9
    && /^Chrome \(background\) ?CPU 15% · 2 MB · 3 processes/.test(parts[0]) && /^Everything else ?CPU 10% · 3 MB · 2 processes/.test(parts[8]), parts.join(' | '));

  posts.length = 0;
  await w.__adminForTest.reap();
  check('reaping asks nothing, because a probe holds nothing', posts.length === 1 && posts[0].path.includes('/reap'));
  check('and says what it freed', $('#toast').textContent.includes('3 probes'), $('#toast').textContent);
}

console.log('\nSays which terminals are working, waiting on you, or cannot be asked:');
{
  const asking = makeState();
  asking.tmux = [
    { name: 'claude-demo', createdAt: 1_699_930_000_000, attached: 0, panePid: 960 },
    { name: 'claude-demo/slot-2', createdAt: 1_699_930_000_000, attached: 0, panePid: 980 },
    { name: 'claude-demo/slot-3', createdAt: 1_699_930_000_000, attached: 0, panePid: 990 },
    { name: 'claude-demo/slot-4', createdAt: 1_699_930_000_000, attached: 0, panePid: 995 },
  ];
  // `cc` execs claude as the pane's own process, which is how it really looks here:
  // the pane pid is the claude, not a shell above it.
  asking.processes.push(
    { pid: 980, ppid: TMUX_PID, rssKb: 200_000, ageSeconds: 100, args: 'claude' },
    { pid: 990, ppid: TMUX_PID, rssKb: 200_000, ageSeconds: 100, args: 'claude' },
    { pid: 995, ppid: TMUX_PID, rssKb: 200_000, ageSeconds: 100, args: 'claude' },
  );
  asking.claudeStates = { 961: { state: 'question' }, 980: { state: 'agents' }, 990: { state: 'idle' } };
  const deps = makeDeps(asking);
  const ask = deps.claudeStatus;
  // A status that throws is a status that cannot say; it must not take the page down.
  deps.claudeStatus = async (pid) => (pid === 995 ? Promise.reject(new Error('boom')) : ask(pid));
  const view = await createAdmin({ deps }).overview();
  const by = (name) => view.surfaces.tmux.find((t) => t.name === name);
  check('an unanswered question is waiting on you', by('claude-demo').awaiting === 'question'
    && by('claude-demo').working === false, JSON.stringify(by('claude-demo')));
  check('a turn out on background agents is still working', by('claude-demo/slot-2').working === true);
  check('an idle one is idle, not unknown', by('claude-demo/slot-3').working === false
    && by('claude-demo/slot-3').state === 'idle');
  check('one that could not be asked claims nothing', by('claude-demo/slot-4').working === null
    && by('claude-demo/slot-4').state === null, JSON.stringify(by('claude-demo/slot-4')));
  check('the pane pid itself is the claude asked about', asking.statusAsked.includes(980));

  w.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(view))) });
  await w.__adminForTest.refresh();
  const rows = [...$('#surface-tmux').querySelectorAll('.row')];
  const asked = rows[0];
  check('the question is badged as needing you, and not also as working',
    asked?.querySelector('.pill.ask')?.textContent === 'needs you · a question'
    && !asked?.querySelector('.pill.hot'), asked?.innerHTML);
  check('the agents turn is badged working', rows[1]?.querySelector('.pill.hot')?.textContent === 'working',
    rows[1]?.innerHTML);
  check('neither the idle nor the unknown one is', !rows[2]?.querySelector('.pill.hot, .pill.ask')
    && !rows[3]?.querySelector('.pill.hot, .pill.ask'), `${rows[2]?.innerHTML} | ${rows[3]?.innerHTML}`);
}

console.log('\nDoes not hand a project name to the DOM as HTML:');
{
  // cwd comes from /proc, but a project name comes from a directory a user made,
  // and this page renders one into a row title. `git clone` will happily create
  // `<img src=x onerror=...>` as a directory name.
  const nasty = JSON.parse(JSON.stringify(payload));
  nasty.surfaces.broker = [{ ...payload.surfaces.broker[0], project: '<img src=x onerror=alert(1)>' }];
  nasty.surfaces.tmux = [{ ...payload.surfaces.tmux[0], name: 'claude-nasty', project: '<img src=x onerror=alert(1)>' }];
  nasty.findings = [{ level: 'warn', text: '<b>not bold</b>', detail: '<i>nor italic</i>' }];
  w.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(nasty) });
  await w.__adminForTest.refresh();

  // As elements and not as a string: a name is also in the row's tooltip and its
  // button's label, where a `<` is only a character.
  for (const id of ['#surface-broker', '#surface-tmux']) {
    check(`a project name is text in a row of ${id}`, !$(id).querySelector('img')
      && $(id).querySelector('.row-title')?.textContent === '<img src=x onerror=alert(1)>', $(id).innerHTML);
  }
  check('and the text still reads correctly', $('#surface-broker').textContent.includes('<img src=x'));
  check('a finding is escaped too', !$('#findings').innerHTML.includes('<b>'));
}

dom.window.close();

if (failures.length) {
  console.error(`\nFAIL: ${failures.length} check(s) failed`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(
  '\nPASS: the dashboard names a fork, three idle probes and a tmux server in the '
  + 'wrong cgroup; refuses to stop anything mid-turn, to signal a pid it has not '
  + 're-found under the broker, or to pass a session name to tmux unvalidated; '
  + 'reaps only probes; and the page renders it without trusting a project name.',
);
