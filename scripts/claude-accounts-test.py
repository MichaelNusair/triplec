#!/usr/bin/env python3
"""claude-accounts.py, against a stand-in `claude` that hits plan limits."""
import importlib.util, json, os, signal, subprocess, sys, tempfile, time

here = os.path.dirname(os.path.abspath(__file__))
script = os.path.join(here, 'claude-accounts.py')
spec = importlib.util.spec_from_file_location('accounts', script)
sys.dont_write_bytecode = True
acc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acc)

failed = 0


def check(name, ok, detail=''):
    global failed
    failed += not ok
    print(f"  {'ok  ' if ok else 'FAIL'} {name}" + ('' if ok else f'\n       {detail}'))


# The record the real CLI (2.1.357) wrote when a stand-in API answered as a capped plan.
def record(until, at=None, **more):
    return json.dumps({'type': 'assistant', 'isSidechain': False, 'apiError': 'usage_limit_reached', 'error': 'rate_limit',
                       'timestamp': time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(at or time.time())),
                       'quotaLimits': {'status': 'rejected', 'resetsAt': until, 'rateLimitType': 'five_hour'}, **more})


print('the rules')
now = time.time()
check('personal first', acc.choose({}, True) == 'personal')
check('capped personal means the organization', acc.choose({'personal': {}}, True) == 'organization')
check('a capped organization changes nothing for personal', acc.choose({'organization': {}}, True) == 'personal')
check('no token means the saved login', acc.choose({}, False) == 'organization')
check('a refused turn is a cap, with its reset', acc.cap_in(record(now + 99), now) == (now + 99, 'five_hour'))
check('one from before this run is not', acc.cap_in(record(now + 99, at=now - 60), now) is None)
check("a sub-agent's is not", acc.cap_in(record(now + 99, isSidechain=True), now) is None)
check('a conversation that quotes the words is not', acc.cap_in(json.dumps({'message': '"usage_limit_reached"'}), now) is None)
check('an ordinary 429 is not', acc.cap_in(record(now + 99, apiError='rate_limited'), now) is None)

refusal = {'apiError': None, 'error': 'authentication_failed', 'apiErrorStatus': 401}
check('a refused token counts too, for an hour', acc.cap_in(record(0, **refusal), now)[1] == acc.REFUSED)

FAKE = r'''#!/usr/bin/env python3
import json, os, sys, time
home, me = os.environ['CLAUDE_CONFIG_DIR'], os.environ['TRIPLEC_CLAUDE_ACCOUNT']
token = os.environ.get('CLAUDE_CODE_OAUTH_TOKEN', '')
told = [a for a in sys.argv[1:] if a.startswith(('--append-system-prompt=', '--allowedTools=', '--disallowedTools='))]
with open(home + '/told', 'a') as f: f.write(json.dumps([me, told]) + '\n')
with open(home + '/calls', 'a') as f: f.write(json.dumps([me, token, [a for a in sys.argv[1:] if a not in told], os.environ.get('ANTHROPIC_MODEL')]) + '\n')
sid = '11111111-2222-3333-4444-555555555555'
if '-p' in sys.argv:
    good = token.endswith('-whole')
    print(json.dumps({'is_error': not good, 'result': 'ok' if good else '401 OAuth access token is invalid.'}))
    sys.exit(0)
os.makedirs(home + '/sessions', exist_ok=True); os.makedirs(home + '/projects/p', exist_ok=True)
old = (time.time() - 100) * 1000
json.dump({'pid': os.getpid(), 'sessionId': sid, 'status': 'idle', 'statusUpdatedAt': old, 'updatedAt': old}, open(f'{home}/sessions/{os.getpid()}.json', 'w'))
log = f'{home}/projects/p/{sid}.jsonl'
open(log, 'a').close()
if me in os.environ.get('FAKE_CAPPED', '').split(','):
    until = time.time() + float(os.environ.get('FAKE_RESET', 3600))
    with open(log, 'a') as f: f.write(json.dumps({'apiError': 'usage_limit_reached', 'timestamp': time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime()), 'quotaLimits': {'resetsAt': until, 'rateLimitType': 'five_hour'}}) + '\n')
    time.sleep(float(os.environ.get('FAKE_WAIT', 20)))
    sys.exit(7)
os.utime(log, (time.time() - 100,) * 2)
time.sleep(float(os.environ.get('FAKE_STAY', 0)))
sys.exit(3)
'''


def scenario(token=True, caps=None, **env):
    root = tempfile.mkdtemp(prefix='accounts-test-')
    os.makedirs(f'{root}/bin'); os.makedirs(f'{root}/home')
    with open(f'{root}/bin/claude', 'w') as f: f.write(FAKE)
    os.chmod(f'{root}/bin/claude', 0o755)
    if token: acc.write_private(f'{root}/token', 'sk-ant-oat01-test\n')
    if caps: acc.write_private(f'{root}/state.json', json.dumps({'caps': caps}))
    full = {**os.environ, 'PATH': f"{root}/bin:{os.environ['PATH']}", 'CLAUDE_CONFIG_DIR': f'{root}/home',
            'TRIPLEC_PERSONAL_TOKEN_FILE': f'{root}/token', 'TRIPLEC_ACCOUNTS_STATE': f'{root}/state.json',
            'TRIPLEC_ACCOUNTS_POLL': '0.1', 'TRIPLEC_ACCOUNTS_IDLE': '50', 'CLAUDE_CODE_OAUTH_TOKEN': 'inherited', **env}
    if 'ANTHROPIC_MODEL' not in env: full.pop('ANTHROPIC_MODEL', None)
    full.pop('TMUX_PANE', None)
    proc = subprocess.run([sys.executable, '-I', script, 'run'], env=full, capture_output=True, text=True, timeout=30)
    with open(f'{root}/home/calls') as f: calls = [json.loads(line) for line in f]
    return proc, calls, root


print('sessions')
proc, calls, root = scenario()
check('starts on personal with its token, and passes the exit status on',
      calls == [['personal', 'sk-ant-oat01-test', [], 'opus']] and proc.returncode == 3, (calls, proc))
proc, calls, root = scenario(FAKE_CAPPED='personal')
check('a cap resumes the same conversation on the organization, told to continue',
      [c[0] for c in calls] == ['personal', 'organization'] and calls[1][1] == ''
      and calls[1][2][:2] == ['--resume', '11111111-2222-3333-4444-555555555555'] and 'Continue' in calls[1][2][2], (calls, proc))
with open(f'{root}/home/told') as f: told = dict(json.loads(line) for line in f)
check('personal is told artifacts live in the organization, and cannot publish its own',
      'artifact [--file' in told['personal'][0] and 'publish_files' in told['personal'][2], told)
rule = told['personal'][1]
check('…and may run that one command without a rule in anyone\'s settings', rule.startswith('--allowedTools=Bash(') and rule.endswith(' artifact:*)')
      and rule[len('--allowedTools=Bash('):-len(':*)')] in told['personal'][0], rule)
check('…while the organization uses its own artifact tools', told['organization'] == [], told)
with open(f'{root}/state.json') as f: saved = json.load(f)
check('…and the cap is on record for every other session', saved['caps']['personal']['until'] > time.time() + 3000, saved)
check('…in a file only its owner can read', os.stat(f'{root}/state.json').st_mode & 0o077 == 0)
proc, calls, _ = scenario(caps={'personal': {'until': time.time() + 600, 'type': 'x'}})
check('a new session while personal is capped starts on the organization', [c[:2] for c in calls] == [['organization', '']], calls)
proc, calls, _ = scenario(caps={'personal': {'until': time.time() - 1, 'type': 'x'}})
check('after the reset it starts on personal again', calls[0][0] == 'personal', calls)
proc, calls, _ = scenario(FAKE_CAPPED='personal,organization', FAKE_WAIT='1.5')
check('with both capped it stays put instead of bouncing', [c[0] for c in calls] == ['personal', 'organization'] and proc.returncode == 7, calls)
proc, calls, _ = scenario(caps={'personal': {'until': time.time() + 4, 'type': 'x'}}, FAKE_STAY='8')
check('an idle organization session goes back to personal after the reset, saying nothing',
      [c[0] for c in calls] == ['organization', 'personal'] and len(calls[1][2]) == 2, calls)
# Room to start before the reset: on a busy box half a second was not enough.
proc, calls, _ = scenario(caps={'personal': {'until': time.time() + 4, 'type': 'x'}}, FAKE_STAY='6', TRIPLEC_ACCOUNTS_IDLE='5000')
check('…but not one used recently', [c[0] for c in calls] == ['organization'], calls)
proc, calls, _ = scenario(ANTHROPIC_MODEL='haiku')
check('a model someone chose is kept', calls[0][3] == 'haiku', calls)
proc, calls, _ = scenario(token=False)
check('no token: the saved login, as before', calls[0] == ['organization', '', [], None], calls)

print('artifacts')

HELPER = r"""#!/usr/bin/env python3
import json, os, sys, time
home, args = os.environ['CLAUDE_CONFIG_DIR'], sys.argv[1:]
request = args[args.index('--') + 1]
inbox = [a.split('Read(/')[1].split('/**)')[0] for a in args if a.startswith('--allowedTools=') and 'Read(' in a]
json.dump({'args': args, 'token': os.environ.get('CLAUDE_CODE_OAUTH_TOKEN'), 'mark': os.environ.get('TRIPLEC_CLAUDE_ACCOUNT'), 'cwd': os.getcwd(),
           'files': {f: open(os.path.join(inbox[0], f)).read() for f in os.listdir(inbox[0])} if inbox else {}}, open(home + '/helper', 'w'))
if 'UNTRUSTED' in request:
    print('Trust this folder?', flush=True); time.sleep(20)
if 'SILENT' in request:
    print('Allow this?', flush=True); time.sleep(20)
os.makedirs(home + '/projects/p', exist_ok=True)
use = {'type': 'assistant', 'message': {'stop_reason': 'tool_use', 'content': [{'type': 'tool_use', 'id': 't1', 'name': 'mcp__claude-artifacts__read_comments', 'input': {}}]}}
got = {'type': 'user', 'message': {'content': [{'type': 'tool_result', 'tool_use_id': 't1', 'content': [{'type': 'text', 'text': 'RAW RESULT'}]}]}}
end = {'type': 'assistant', 'message': {'stop_reason': 'end_turn', 'content': [{'type': 'text', 'text': 'the summary'}]}}
if 'CAPPED' in request: use = got = end = {'type': 'assistant', 'isApiErrorMessage': True, 'message': {'content': [{'type': 'text', 'text': 'limit reached'}]}}
with open(home + '/projects/p/' + args[args.index('--session-id') + 1] + '.jsonl', 'w') as f:
    for record in (use, use, got, use, got, end): f.write(json.dumps(record) + '\n')
time.sleep(20)
"""


def bridge(*args, wait='8'):
    root = tempfile.mkdtemp(prefix='accounts-test-')
    os.makedirs(f'{root}/bin'); os.makedirs(f'{root}/home')
    with open(f'{root}/bin/claude', 'w') as f: f.write(HELPER)
    os.chmod(f'{root}/bin/claude', 0o755)
    with open(f'{root}/page.html', 'w') as f: f.write('<p>page</p>')
    env = {**os.environ, 'PATH': f"{root}/bin:{os.environ['PATH']}", 'CLAUDE_CONFIG_DIR': f'{root}/home', 'TRIPLEC_ARTIFACT_DIR': f'{root}/work',
           'TRIPLEC_ACCOUNTS_POLL': '0.1', 'TRIPLEC_ARTIFACT_WAIT': wait, 'CLAUDE_CODE_OAUTH_TOKEN': 'personal', 'TRIPLEC_CLAUDE_ACCOUNT': 'personal'}
    proc = subprocess.run([sys.executable, '-I', script, 'artifact', *[a.replace('ROOT', root) for a in args]],
                          env=env, cwd=root, capture_output=True, text=True, timeout=30)
    told = json.load(open(f'{root}/home/helper')) if os.path.exists(f'{root}/home/helper') else None
    left = [n for _, _, names in os.walk(f'{root}/home/projects') for n in names] + (os.listdir(f'{root}/work') if os.path.isdir(f'{root}/work') else [])
    return proc, told, left, root


proc, told, left, root = bridge('--file', 'ROOT/page.html', "Publish it; 'quotes' and $HOME stay as typed")
check('one request runs on the saved login, not the personal token', proc.returncode == 0 and told['token'] is None and told['mark'] is None, (proc, told))
check('…in the folder it was asked from', os.path.realpath(told['cwd']) == os.path.realpath(root), told)
check('…word for word, with the file to publish', "'quotes' and $HOME stay" in told['args'][-1] and told['files'] == {'page.html': '<p>page</p>'}, told)
check('…with artifact tools only, and never a delete', '--disallowedTools=mcp__claude-artifacts__delete_artifact' in told['args']
      and not any('Bash' in a for a in told['args'] if a.startswith(('--tools', '--allowedTools'))), told)
check('…and no option that stops to ask about a directory', not any(a.startswith('--add-dir') for a in told['args']), told)
check('the raw result comes back once, then the summary', proc.stdout.count('RAW RESULT') == 1 and proc.stdout.rstrip().endswith('the summary'), proc.stdout)
check('…leaving no conversation or copied file behind', left == [], left)
proc, _, _, _ = bridge('CAPPED')
check('a capped organization is a failure that says so', proc.returncode == 1 and 'limit reached' in proc.stdout, proc)
proc, _, left, _ = bridge('UNTRUSTED')
check('a folder Claude does not trust is reported, not accepted', proc.returncode == 1 and 'does not trust' in proc.stderr and left == [], proc)
proc, _, _, _ = bridge('SILENT', wait='1')
check('no answer in time shows what it was stuck on', proc.returncode == 1 and 'Allow this?' in proc.stderr, proc)
proc, told, _, _ = bridge('--file', 'ROOT/missing', 'x')
check('a missing file stops it before Claude starts', proc.returncode == 2 and told is None, proc)

print('browser')
root = tempfile.mkdtemp(prefix='accounts-test-')
acc.BOX_CHROME = f'{root}/box-chrome.json'
check('no browser on this install: nothing about it', acc.child_args('organization', ['x']) == ['x']
      and 'box-chrome' not in str(acc.child_args('personal', [])))
with open(acc.BOX_CHROME, 'w') as f: json.dump({'mcpServers': {'box-chrome': {'command': 'node', 'args': [f'{root}/server.js']}}}, f)
check('a server that failed to install is not offered', acc.child_args('organization', ['x']) == ['x'])
open(f'{root}/server.js', 'w').close()
flag = f'--mcp-config={root}/box-chrome.json'
check('either account gets the browser, before the prompt', acc.child_args('organization', ['x']) == [flag, 'x']
      and acc.child_args('personal', ['x'])[-2:] == [flag, 'x'], acc.child_args('personal', ['x']))
check('…and personal is told it stands in for Claude in Chrome', 'box-chrome tools' in acc.child_args('personal', [])[0])
check('…without its actions being approved in advance', not any('box-chrome' in a for a in acc.child_args('personal', []) if a.startswith('--allowedTools')))

print('login')


def login(pasted):
    root = tempfile.mkdtemp(prefix='accounts-test-')
    os.makedirs(f'{root}/bin'); os.makedirs(f'{root}/home')
    with open(f'{root}/bin/claude', 'w') as f: f.write(FAKE.replace("os.environ['TRIPLEC_CLAUDE_ACCOUNT']", "''"))
    os.chmod(f'{root}/bin/claude', 0o755)
    env = {**os.environ, 'PATH': f"{root}/bin:{os.environ['PATH']}", 'CLAUDE_CONFIG_DIR': f'{root}/home', 'TRIPLEC_PERSONAL_TOKEN_FILE': f'{root}/cfg/token'}
    import pty
    pid, fd = pty.fork()
    if pid == 0:
        os.execve(sys.executable, [sys.executable, '-I', script, 'login'], env)
    out = b''
    while b'not shown): ' not in out: out += os.read(fd, 4096)
    os.write(fd, pasted.encode())
    try:
        while True:
            chunk = os.read(fd, 4096)
            if not chunk: break
            out += chunk
    except OSError: pass
    _, code = os.waitpid(pid, 0)
    path = f'{root}/cfg/token'
    return os.waitstatus_to_exitcode(code), out.decode(), open(path).read().strip() if os.path.exists(path) else None, path


half = 'sk-ant-oat01-' + 'a' * 60
code, out, saved_token, path = login(half + '\n' + 'b' * 30 + '-whole\n')
check('a token wrapped over two lines is read whole', code == 0 and saved_token == half + 'b' * 30 + '-whole', (code, saved_token))
check('…kept where only its owner can read it, and never shown', os.stat(path).st_mode & 0o077 == 0 and half not in out and 'bbbb' not in out, out)
code, out, saved_token, _ = login(half + '\n')
check('half a token is refused by Claude and not saved', code == 1 and saved_token is None and 'Nothing saved' in out, (code, out))

print('failed' if failed else 'passed')
sys.exit(bool(failed))
