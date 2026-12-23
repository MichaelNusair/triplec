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
with open(home + '/calls', 'a') as f: f.write(json.dumps([me, token, sys.argv[1:], os.environ.get('ANTHROPIC_MODEL')]) + '\n')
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
with open(f'{root}/state.json') as f: saved = json.load(f)
check('…and the cap is on record for every other session', saved['caps']['personal']['until'] > time.time() + 3000, saved)
check('…in a file only its owner can read', os.stat(f'{root}/state.json').st_mode & 0o077 == 0)
proc, calls, _ = scenario(caps={'personal': {'until': time.time() + 600, 'type': 'x'}})
check('a new session while personal is capped starts on the organization', [c[:2] for c in calls] == [['organization', '']], calls)
proc, calls, _ = scenario(caps={'personal': {'until': time.time() - 1, 'type': 'x'}})
check('after the reset it starts on personal again', calls[0][0] == 'personal', calls)
proc, calls, _ = scenario(FAKE_CAPPED='personal,organization', FAKE_WAIT='1.5')
check('with both capped it stays put instead of bouncing', [c[0] for c in calls] == ['personal', 'organization'] and proc.returncode == 7, calls)
proc, calls, _ = scenario(caps={'personal': {'until': time.time() + 1, 'type': 'x'}}, FAKE_STAY='4')
check('an idle organization session goes back to personal after the reset, saying nothing',
      [c[0] for c in calls] == ['organization', 'personal'] and len(calls[1][2]) == 2, calls)
proc, calls, _ = scenario(caps={'personal': {'until': time.time() + .5, 'type': 'x'}}, FAKE_STAY='2', TRIPLEC_ACCOUNTS_IDLE='5000')
check('…but not one used recently', [c[0] for c in calls] == ['organization'], calls)
proc, calls, _ = scenario(ANTHROPIC_MODEL='haiku')
check('a model someone chose is kept', calls[0][3] == 'haiku', calls)
proc, calls, _ = scenario(token=False)
check('no token: the saved login, as before', calls[0] == ['organization', '', [], None], calls)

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
check('…kept where only its owner can read it, and never shown', os.stat(path).st_mode & 0o077 == 0 and 'bbbb' not in out, out)
code, out, saved_token, _ = login(half + '\n')
check('half a token is refused by Claude and not saved', code == 1 and saved_token is None and 'Nothing saved' in out, (code, out))

print('failed' if failed else 'passed')
sys.exit(bool(failed))
