/**
 * Tests for the project lifecycle: inspect, remove, clone.
 *
 * `removeProject` deletes a directory tree. Every check in it exists because
 * something can live only on this machine — uncommitted edits, commits no remote
 * has, a stash, a file git was told to ignore — and the cost of getting one of
 * those wrong is unrecoverable work. So the refusals are what this file tests
 * hardest: not just that a clean project is removed, but that a project with
 * something to lose is *not*, and that the directory is still there afterwards.
 *
 * Real git repositories in a temp directory, real pushes to a real bare repo. A
 * mock would pass while the argument order was wrong.
 *
 * Run: node chat-service/project-test.js
 */
import { execFile, spawn } from 'child_process';
import { mkdtemp, mkdir, writeFile, readFile, stat, rm, realpath, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const root = await mkdtemp(join(tmpdir(), 'triplec-projects-'));
const remotes = await mkdtemp(join(tmpdir(), 'triplec-remotes-'));

// session-manager reads these at import time, so they must be set first. A
// committer identity too: the module's own `git commit` inherits this process's
// environment, and a machine with no global git identity would otherwise fail
// the test for a reason that has nothing to do with the code.
process.env.PROJECTS_ROOT = root;
process.env.CLAUDE_HOME = join(root, '.claude');
process.env.GIT_AUTHOR_NAME = 'Test';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = 'Test';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

const { SessionManager, parseGithubRepo, projectPathFor } = await import('./session-manager.js');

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

const git = (cwd, ...args) =>
  execFileAsync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

const exists = async (path) => Boolean(await stat(path).catch(() => null));

/** A bare repo to push to, so "pushed" means something a second process can see. */
async function makeRemote(name) {
  const path = join(remotes, `${name}.git`);
  await mkdir(path, { recursive: true });
  await git(path, 'init', '--bare', '-b', 'main');
  return path;
}

/** A project directory, optionally a repo, optionally wired to a remote. */
async function makeProject(name, { repo = true, remote = null, commit = true } = {}) {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'file.txt'), 'original\n');
  if (!repo) return path;
  await git(path, 'init', '-b', 'main');
  if (commit) {
    await git(path, 'add', '-A');
    await git(path, 'commit', '-m', 'first');
  }
  if (remote) {
    await git(path, 'remote', 'add', 'origin', remote);
    if (commit) await git(path, 'push', '-u', 'origin', 'main');
  }
  return path;
}

const manager = new SessionManager();

/** Removal that is expected to be refused, returned rather than thrown at us. */
async function attemptRemove(name, opts) {
  try {
    return { removed: await manager.removeProject(name, opts) };
  } catch (err) {
    return { error: err };
  }
}

console.log('\nNames that must never become paths:');
{
  for (const bad of ['../escape', 'a/b', '.hidden', '', 'x'.repeat(101), 'has space']) {
    let threw = false;
    try {
      projectPathFor(bad);
    } catch {
      threw = true;
    }
    check(`projectPathFor(${JSON.stringify(bad)}) rejected`, threw);
  }
  check('projectPathFor("ok-name_1.2") accepted', projectPathFor('ok-name_1.2').endsWith('ok-name_1.2'));
}

console.log('\nGitHub repo references:');
{
  const cases = [
    ['owner/repo', 'owner/repo'],
    ['https://github.com/owner/repo', 'owner/repo'],
    ['https://github.com/owner/repo.git', 'owner/repo'],
    ['http://www.github.com/owner/repo/', 'owner/repo'],
    ['git@github.com:owner/repo.git', 'owner/repo'],
    ['github.com/owner/repo', 'owner/repo'],
  ];
  for (const [input, slug] of cases) {
    let got = null;
    try {
      got = parseGithubRepo(input).slug;
    } catch (err) {
      got = err.message;
    }
    check(`${input} → ${slug}`, got === slug, `got ${got}`);
  }

  // Any host but github.com must be refused: the workspace's credential helper
  // answers with the PAT for whatever host git asks about, so accepting these
  // would turn this endpoint into a way to hand the token to a stranger.
  for (const bad of [
    'https://evil.example.com/owner/repo',
    'https://github.com.evil.example/owner/repo',
    'owner/repo/extra',
    'owner',
    'https://gitlab.com/owner/repo',
    '/etc/passwd',
    'owner/../../etc',
  ]) {
    let threw = false;
    try {
      parseGithubRepo(bad);
    } catch {
      threw = true;
    }
    check(`refuses ${bad}`, threw);
  }
}

console.log('\nReports what a project still holds:');
{
  const remote = await makeRemote('reported');
  const path = await makeProject('reported', { remote });
  await writeFile(join(path, 'file.txt'), 'edited\n');
  await writeFile(join(path, '.gitignore'), 'secrets.env\n');
  await writeFile(join(path, 'secrets.env'), 'TOKEN=1\n');
  await git(path, 'add', '.gitignore');
  await git(path, 'commit', '-m', 'ignore secrets');

  const status = await manager.projectStatus('reported');
  check('sees a git repository', status.isRepo === true);
  check('reports the branch', status.branch === 'main', `got ${status.branch}`);
  check('reports the remote', status.remote === remote, `got ${status.remote}`);
  check('counts uncommitted changes', status.dirty === 1, `got ${status.dirty}`);
  check('counts unpushed commits', status.unpushed === 1, `got ${status.unpushed}`);
  check(
    'lists files git ignores, which no push can save',
    status.ignored.includes('secrets.env'),
    `got ${JSON.stringify(status.ignored)}`,
  );
  check('reports no stashes', status.stashes === 0);

  // A stacked branch shares the commit below it; two commits here, not three.
  await git(path, 'branch', 'stacked');
  // Enough dependency trees to fill the list and hide the file that matters.
  await writeFile(join(path, '.gitignore'), 'secrets.env\nnode_modules\n*.local\n');
  for (let i = 0; i < 14; i += 1) {
    await mkdir(join(path, `a${i}`, 'node_modules'), { recursive: true });
    await writeFile(join(path, `a${i}`, 'node_modules', 'x.js'), '');
    await writeFile(join(path, `a${i}`, 'package.json'), '{}\n');
    await writeFile(join(path, `z${i}.local`), '');
  }
  await git(path, 'add', '-A');
  await git(path, 'commit', '-m', 'packages');
  const more = await manager.projectStatus('reported');
  check('a commit on two branches is counted once', more.unpushed === 2 && more.unpushedBranches.length === 2,
    `got ${more.unpushed} on ${more.unpushedBranches.length}`);
  check('dependency trees do not crowd out what only this machine has',
    more.ignored.includes('secrets.env') && !more.ignored.some((f) => /node_modules/.test(f)), JSON.stringify(more.ignored));
  check('…and a cut list says how much it left out', more.repos[0].ignored.length === 12 && more.repos[0].ignoredMore === 3,
    `${more.repos[0].ignored.length} + ${more.repos[0].ignoredMore}`);
  check('names a missing project rather than inventing one', await manager
    .projectStatus('does-not-exist')
    .then(() => false, (err) => /no project named/.test(err.message)));
}

console.log('\nCalls a conversation what the CLI calls it:');
{
  // Real transcript lines, in the CLI's own spelling. The list used to be titled
  // by the opening user message, which on a resumed or long conversation is
  // whatever happened to be said first — "Now wire it into server.js:" — while
  // the CLI has been writing a name for the conversation all along and showing
  // it in the editor and the terminal.
  const path = await makeProject('named', { repo: false });
  const dir = join(process.env.CLAUDE_HOME, 'projects', (await realpath(path)).replace(/[/.]/g, '-'));
  await mkdir(dir, { recursive: true });

  const user = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  const aiTitle = (aiTitle) => JSON.stringify({ type: 'ai-title', aiTitle, sessionId: 'x' });
  const write = (id, ...lines) => writeFile(join(dir, `${id}.jsonl`), `${lines.join('\n')}\n`);

  await write('11111111-1111-1111-1111-111111111111',
    user('Now wire it into server.js:'),
    aiTitle('Empty and lingering sessions'),
    user('Done. Committed, pushed, deployed'),
    // Regenerated as the conversation moves on; the current subject is the useful
    // one, so the last one wins.
    aiTitle('Naming conversations in the list'));
  await write('22222222-2222-2222-2222-222222222222',
    user('<command-name>/loop</command-name>'),
    user('the first thing actually typed'));
  await write('33333333-3333-3333-3333-333333333333',
    user('a conversation too young to have been named'));
  await write('44444444-4444-4444-4444-444444444444', '{"type":"ai-title"', user('a torn tail'));
  await write('66666666-6666-6666-6666-666666666666',
    JSON.stringify({ type: 'custom-title', customTitle: 'Named by hand', sessionId: 'x' }), aiTitle('Named later by the CLI'));
  await write('55555555-5555-5555-5555-555555555555', '');

  const byId = new Map((await manager.listSessions(path)).map((s) => [s.sessionId.slice(0, 1), s.title]));
  check('uses the name the CLI gave the conversation',
    byId.get('1') === 'Naming conversations in the list', byId.get('1'));
  check('a name a person gave outranks a later one of the CLI\'s', byId.get('6') === 'Named by hand', byId.get('6'));
  check('an unnamed conversation still falls back to its opening message',
    byId.get('2') === 'the first thing actually typed', byId.get('2'));
  check('and a skill loader is not that message', byId.get('3') === 'a conversation too young to have been named', byId.get('3'));
  // Transcripts are appended to while this reads them, so a half-written last
  // line has to cost the name, not the row.
  check('a torn line is skipped, not fatal', byId.get('4') === 'a torn tail', byId.get('4'));
  check('an empty transcript is still listed', byId.get('5') === 'Untitled conversation', byId.get('5'));
}

console.log('\nA chat in a worktree is a chat in the project:');
{
  /*
   * What a worktree does to this list, and why it is a bug and not a nicety.
   *
   * `EnterWorktree` moves a session into `<project>/.claude/worktrees/<name>`, and
   * from then on Claude Code records it under that directory's mangled path. This
   * list read the project's own path only, so those conversations vanished out of
   * every surface that asks what is in a project — including, on this box, one that
   * was live and mid-turn.
   *
   * The `cwd` on each row is the part that has to be right rather than merely
   * present: it is what a client sends back to resume, and resuming a worktree's
   * transcript against the project root starts a second process on it.
   */
  const path = await makeProject('with-tree', { repo: false });
  const resolved = await realpath(path);
  const mangle = (p) => join(process.env.CLAUDE_HOME, 'projects', p.replace(/[/.]/g, '-'));
  const tree = join(path, '.claude', 'worktrees', 'a-branch');
  await mkdir(tree, { recursive: true });
  await mkdir(mangle(resolved), { recursive: true });
  await mkdir(mangle(join(resolved, '.claude', 'worktrees', 'a-branch')), { recursive: true });

  const user = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  await writeFile(join(mangle(resolved), 'aaaaaaaa-0000-4000-8000-000000000000.jsonl'),
    `${user('in the project itself')}\n`);
  await writeFile(
    join(mangle(join(resolved, '.claude', 'worktrees', 'a-branch')),
      'bbbbbbbb-0000-4000-8000-000000000000.jsonl'),
    `${user('in the worktree')}\n`,
  );

  const sessions = await manager.listSessions(path);
  const inTree = sessions.find((s) => s.title === 'in the worktree');
  const inProject = sessions.find((s) => s.title === 'in the project itself');
  check('both the project’s chats and its worktree’s are listed', sessions.length === 2,
    `${sessions.length} listed`);
  check('the worktree’s chat says which worktree it is in', inTree?.worktree === 'a-branch',
    String(inTree?.worktree));
  check('and the directory it has to be resumed in', inTree?.cwd === tree, String(inTree?.cwd));
  check('the project’s own chats are unchanged: no worktree, the project’s path',
    inProject?.worktree === null && inProject?.cwd === path,
    `${inProject?.worktree} ${inProject?.cwd}`);
  // The project list is what the phone reads, and it is built from the same call.
  const listed = (await manager.listProjects()).find((p) => p.name === 'with-tree');
  check('and the project list carries them both', listed?.sessions.length === 2);
}

console.log('\nRefuses to delete work that exists nowhere else:');
{
  await makeProject('not-a-repo', { repo: false });
  const plain = await attemptRemove('not-a-repo');
  check('a plain directory is not removed', Boolean(plain.error?.blocked));
  check('says why: nothing to push to', /not a git repositor/.test(plain.error?.message || ''));
  check('the directory is still there', await exists(join(root, 'not-a-repo')));

  await makeProject('no-remote', { remote: null });
  const orphan = await attemptRemove('no-remote');
  check('a repo with no remote is not removed', Boolean(orphan.error?.blocked));
  check('says why: no remote', /no git remote/.test(orphan.error?.message || ''));
  check('its files are still there', await exists(join(root, 'no-remote', 'file.txt')));

  const stashRemote = await makeRemote('stashed');
  const stashPath = await makeProject('stashed', { remote: stashRemote });
  await writeFile(join(stashPath, 'file.txt'), 'work in progress\n');
  await git(stashPath, 'stash', 'push', '-m', 'wip');
  const stashed = await attemptRemove('stashed');
  check('a repo with a stash is not removed', Boolean(stashed.error?.blocked));
  check('says why: the stash', /stash/.test(stashed.error?.message || ''));
  check('the stashed repo survives', await exists(join(root, 'stashed')));

  // A remote that cannot be reached: the push fails, so the commits are still
  // only here, and that must stop the delete rather than being logged and ignored.
  const brokenPath = await makeProject('broken-remote', { remote: null });
  await git(brokenPath, 'remote', 'add', 'origin', join(remotes, 'does-not-exist.git'));
  const broken = await attemptRemove('broken-remote');
  check('an unreachable remote stops the delete', Boolean(broken.error?.blocked));
  check(
    'says why: the commits are still only here',
    /only on this machine|verify the push/.test(broken.error?.message || ''),
    broken.error?.message,
  );
  check('the unpushed repo survives', await exists(join(root, 'broken-remote')));
}

console.log('\nCommits, pushes, verifies, then deletes:');
{
  const remote = await makeRemote('done');
  const path = await makeProject('done', { remote });

  // A side branch nobody pushed: the delete must take this with it, not orphan
  // it. Committed before the loose edits below, so those stay on main where the
  // "did the working tree survive" assertions can look for them.
  await git(path, 'checkout', '-b', 'side');
  await writeFile(join(path, 'side.txt'), 'side work\n');
  await git(path, 'add', 'side.txt');
  await git(path, 'commit', '-m', 'side work');
  await git(path, 'checkout', 'main');

  await writeFile(join(path, 'file.txt'), 'final edit\n');
  await writeFile(join(path, 'new.txt'), 'added late\n');

  const result = await manager.removeProject('done');
  check('reports removal', result.removed === true);
  check('the directory is gone', !(await exists(path)));
  check('it was not a forced removal', result.forced === false);
  check(
    'the verify step ran',
    result.steps.some((s) => s.step === 'verify' && s.ok),
    JSON.stringify(result.steps),
  );

  // The remote is the only copy now, so ask it what it actually has.
  const { stdout: files } = await git(remote, 'ls-tree', '-r', '--name-only', 'main');
  check('the late edit reached the remote', files.includes('new.txt'), files);
  const { stdout: content } = await git(remote, 'show', 'main:file.txt');
  check('the uncommitted change reached the remote', content.trim() === 'final edit');
  const { stdout: branches } = await git(remote, 'branch', '--format=%(refname:short)');
  check(
    'the side branch reached the remote too',
    branches.split('\n').map((b) => b.trim()).includes('side'),
    branches,
  );
}

console.log('\nA project may hold more than one repository:');
{
  // The workspace shape: `api/` and `web/` are separate repos opened as one
  // project, and nothing sits at the project root.
  const apiRemote = await makeRemote('api');
  const webRemote = await makeRemote('web');
  const path = join(root, 'workspace-style');
  await mkdir(join(path, 'api'), { recursive: true });
  await mkdir(join(path, 'web'), { recursive: true });
  for (const [dir, remote] of [['api', apiRemote], ['web', webRemote]]) {
    const repo = join(path, dir);
    await writeFile(join(repo, 'file.txt'), `${dir}\n`);
    await git(repo, 'init', '-b', 'main');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-m', 'first');
    await git(repo, 'remote', 'add', 'origin', remote);
    await git(repo, 'push', '-u', 'origin', 'main');
  }
  // A repo deep enough to need the walk, and one place a repo must not be looked
  // for: a dependency tree is not the user's work and is far too big to walk.
  await mkdir(join(path, 'node_modules', 'dep'), { recursive: true });
  await git(join(path, 'node_modules', 'dep'), 'init', '-b', 'main');

  const status = await manager.projectStatus('workspace-style');
  const dirs = status.repos.map((r) => r.dir).sort();
  check('finds every repository in the project', JSON.stringify(dirs) === '["api","web"]', JSON.stringify(dirs));
  check('does not walk into node_modules', !dirs.includes('node_modules/dep'));
  check('reports no repo at the root', status.isRepo === false);
  check('each repo carries its own remote',
    status.repos.every((r) => r.remote && r.remote.endsWith(`${r.dir}.git`)),
    JSON.stringify(status.repos.map((r) => r.remote)));

  // Unpushed work in *one* of them has to stop the delete and say which.
  await writeFile(join(path, 'web', 'only-here.txt'), 'unpushed\n');
  await git(join(path, 'web'), 'add', '-A');
  await git(join(path, 'web'), 'commit', '-m', 'web only');
  await git(join(path, 'web'), 'remote', 'set-url', 'origin', join(remotes, 'gone.git'));

  const refused = await attemptRemove('workspace-style');
  check('an unreachable remote in one repo stops the whole delete', Boolean(refused.error?.blocked));
  check('says which repo', /workspace-style\/web/.test(refused.error?.message || ''), refused.error?.message);
  check('the project survives', await exists(path));
  check('and so does the repo that was fine', await exists(join(path, 'api', 'file.txt')));

  // Repaired, it goes through — and both remotes get the work.
  await git(join(path, 'web'), 'remote', 'set-url', 'origin', webRemote);
  await writeFile(join(path, 'api', 'late.txt'), 'late\n');
  const result = await manager.removeProject('workspace-style');
  check('removes a multi-repo project once every repo is safe', result.removed === true);
  check('the directory is gone', !(await exists(path)));
  check('each repo was verified',
    ['api', 'web'].every((d) => result.steps.some((s) => s.step === 'verify' && s.dir === d && s.ok)),
    JSON.stringify(result.steps));
  const { stdout: apiFiles } = await git(apiRemote, 'ls-tree', '-r', '--name-only', 'main');
  check('the loose edit in api reached its own remote', apiFiles.includes('late.txt'), apiFiles);
  const { stdout: webFiles } = await git(webRemote, 'ls-tree', '-r', '--name-only', 'main');
  check('the commit in web reached its own remote', webFiles.includes('only-here.txt'), webFiles);
}

console.log('\nA repository embedded in another is not saved by pushing the outer one:');
{
  // The dangerous shape, and the reason this is not just about tidy siblings.
  // `git add -A` in the outer repo records `inner` as a gitlink — a pointer to a
  // commit the outer remote does not have and never will. A push of the outer
  // repo therefore exits 0, verifies, and proves nothing about `inner`.
  const outerRemote = await makeRemote('outer');
  const path = await makeProject('embedded', { remote: outerRemote });
  const inner = join(path, 'inner');
  await mkdir(inner, { recursive: true });
  await writeFile(join(inner, 'inner.txt'), 'work that exists nowhere else\n');
  await git(inner, 'init', '-b', 'main');
  await git(inner, 'add', '-A');
  await git(inner, 'commit', '-m', 'inner work');

  const status = await manager.projectStatus('embedded');
  check('sees both the outer and the embedded repo',
    JSON.stringify(status.repos.map((r) => r.dir)) === '["","inner"]',
    JSON.stringify(status.repos.map((r) => r.dir)));
  check('the embedded repo is not counted as the outer repo being dirty',
    status.repos[0].dirty === 0, JSON.stringify(status.repos[0].dirtySample));
  check('its unpushed commit is counted', status.unpushed === 1, `got ${status.unpushed}`);

  const refused = await attemptRemove('embedded');
  check('the embedded repo having no remote stops the delete', Boolean(refused.error?.blocked));
  check('says so about the embedded repo, not the outer one',
    /embedded\/inner/.test(refused.error?.message || ''), refused.error?.message);
  check('the work that exists nowhere else is still there', await exists(join(inner, 'inner.txt')));

  const innerRemote = await makeRemote('inner');
  await git(inner, 'remote', 'add', 'origin', innerRemote);
  const result = await manager.removeProject('embedded');
  check('removed once the embedded repo can be pushed too', result.removed === true);
  const { stdout: innerFiles } = await git(innerRemote, 'ls-tree', '-r', '--name-only', 'main');
  check('the embedded repo reached its own remote', innerFiles.includes('inner.txt'), innerFiles);
}

console.log('\nCloning into an existing project:');
{
  await makeProject('host', { repo: false });
  const outside = await manager
    .cloneProject({ repo: 'someone/thing', into: '../escape' })
    .then(() => null, (err) => err.message);
  check('will not clone into a name outside the projects root', Boolean(outside), outside);

  const missing = await manager
    .cloneProject({ repo: 'someone/thing', into: 'no-such-project' })
    .then(() => null, (err) => err.message);
  check('will not clone into a project that does not exist', /no project named/.test(missing || ''), missing);

  await mkdir(join(root, 'host', 'taken-slot'), { recursive: true });
  const clash = await manager
    .cloneProject({ repo: 'someone/taken-slot', into: 'host' })
    .then(() => null, (err) => err.message);
  check('will not clone over a directory already in the project',
    /already has a taken-slot directory/.test(clash || ''), clash);
  check('and the project it was cloning into is untouched', await exists(join(root, 'host', 'file.txt')));
}

console.log('\nForce is an override, not a shortcut:');
{
  await makeProject('forced', { repo: false });
  const result = await manager.removeProject('forced', { force: true });
  check('force removes a directory that has no remote', result.removed === true);
  check('the directory is gone', !(await exists(join(root, 'forced'))));
  check('the result says it was forced', result.forced === true);
}

console.log('\nDiscard deletes without committing or pushing:');
{
  const remote = await makeRemote('discarded');
  const path = await makeProject('discarded', { remote });
  const pushedBefore = (await git(remote, 'rev-parse', 'main')).stdout.trim();
  await writeFile(join(path, 'file.txt'), 'local edit\n');
  await git(path, 'commit', '-am', 'local only');
  await writeFile(join(path, 'loose.txt'), 'uncommitted\n');
  await writeFile(join(path, 'stashed.txt'), 'stash me\n');
  await git(path, 'stash', 'push', '-u', '-m', 'kept-here', '--', 'stashed.txt');

  const plain = await attemptRemove('discarded');
  check('without discard the stash still refuses', Boolean(plain.error?.blocked) && await exists(path));

  const result = await manager.removeProject('discarded', { discard: true });
  check('discard removes a project with unpushed work', result.removed === true && result.discarded === true);
  check('the directory is gone', !(await exists(path)));
  check('it is not reported as forced', result.forced === false);
  const pushedAfter = (await git(remote, 'rev-parse', 'main')).stdout.trim();
  check('nothing was pushed to the remote', pushedAfter === pushedBefore, `${pushedBefore} -> ${pushedAfter}`);

  await makeProject('discarded-plain', { repo: false });
  const loose = await manager.removeProject('discarded-plain', { discard: true });
  check('discard removes a folder that is not a repository', loose.removed && !(await exists(join(root, 'discarded-plain'))));
}

console.log('\nCloning refuses what it should before touching the network:');
{
  await makeProject('taken', { repo: false });
  const clash = await manager
    .cloneProject({ repo: 'someone/taken' })
    .then(() => null, (err) => err.message);
  check('will not clone over an existing project', /already exists/.test(clash || ''), clash);

  const offsite = await manager
    .cloneProject({ repo: 'https://evil.example.com/a/b' })
    .then(() => null, (err) => err.message);
  check('will not clone from another host', /owner\/repo/.test(offsite || ''), offsite);

  const named = await manager
    .cloneProject({ repo: 'someone/thing', name: '../escape' })
    .then(() => null, (err) => err.message);
  check('will not clone to a name outside the projects root', Boolean(named), named);
}

/*
 * Not from under a running agent.
 *
 * A `claude` (or `codex`) whose directory is deleted keeps running against a working
 * directory that no longer exists, which fails in far more confusing ways than being
 * refused here. This service runs no agents of its own any more — the chat that did
 * was removed on 2026-12-17 — so the guard asks /proc for anyone's, the same sweep
 * that marks a slot held. Driven with a real process: a `claude` on PATH that is
 * only `sleep`, started inside a slot-like subdirectory, because "anywhere inside
 * the project" is the half that matters.
 */
console.log('\nA project is not deleted from under an agent running in it:');
{
  const bin = join(root, 'fakebin');
  await mkdir(bin, { recursive: true });
  const fake = join(bin, 'claude');
  await symlink('/bin/sleep', fake).catch(() => {});

  const remote = await makeRemote('busy-agent');
  const path = await makeProject('busy-agent', { remote });
  const inSlot = join(path, '.claude', 'worktrees', 'slot-1');
  await mkdir(inSlot, { recursive: true });
  const agent = spawn(fake, ['30'], { cwd: inSlot, stdio: 'ignore' });

  // /proc sees the process once it has exec'd, which is not instant.
  let status = null;
  for (let i = 0; i < 50; i += 1) {
    status = await manager.projectStatus('busy-agent');
    if (status.agents) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  check('an agent in one of its slots is counted', status.agents === 1, String(status.agents));
  const refused = await attemptRemove('busy-agent');
  check('removal is refused while it runs', refused.error && /still running in this project/.test(refused.error.message),
    refused.error?.message || 'it was removed');
  check('and the project is still there', (await stat(path).catch(() => null))?.isDirectory() === true);

  agent.kill();
  await new Promise((resolve) => agent.once('exit', resolve));
  check('once it has exited nothing is counted', (await manager.projectStatus('busy-agent')).agents === 0);
}

await rm(root, { recursive: true, force: true });
await rm(remotes, { recursive: true, force: true });

if (failures.length) {
  console.error(`\nFAIL: ${failures.length} of ${passed + failures.length} checks failed`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\n${passed}/${passed} checks passed`);
