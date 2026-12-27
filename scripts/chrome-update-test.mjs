#!/usr/bin/env node
/** triplec-chrome-update.sh, against fake apt, ss, curl, Chrome and systemctl. */
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SCRIPT = path.join(import.meta.dirname, 'triplec-chrome-update.sh');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-update-'));
let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed += 1; else failed += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail}`}`);
};

let n = 0;
function box({ running = '156.0.8078.79', installed = '159.0.8154.112', ss = '', aptFails = false, source = true } = {}) {
  const dir = path.join(tmp, String(n += 1));
  const at = (...p) => path.join(dir, ...p);
  for (const d of ['bin', 'run', 'state/profile', 'sources']) fs.mkdirSync(at(d), { recursive: true });
  const bin = (name, body) => fs.writeFileSync(at('bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  bin('sudo', 'shift; exec "$@"');
  bin('apt-get', `echo "apt-get $*" >>"${at('log')}"; exit ${aptFails ? 100 : 0}`);
  bin('systemctl', `echo "systemctl $*" >>"${at('log')}"`);
  bin('ss', `cat <<'X'\n${ss}\nX`);
  bin('curl', running ? `printf '{\\n  "Browser": "Chrome/${running}",\\n  "Protocol-Version": "1.3"\\n}'` : 'exit 7');
  bin('google-chrome', `echo "Google Chrome ${installed} "`);
  if (source) fs.writeFileSync(at('sources/google-chrome.sources'), 'URIs: https://dl.google.com/linux/chrome-stable/deb/\n');
  return {
    at,
    log: () => (fs.existsSync(at('log')) ? fs.readFileSync(at('log'), 'utf8') : ''),
    run: () => spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: {
        PATH: `${at('bin')}:${process.env.PATH}`, BROWSER_RUN_DIR: at('run'), BROWSER_PROFILE: at('state/profile'),
        CHROME_SOURCES_DIR: at('sources'), BROWSER_CHROME: '',
      },
    }),
    marked: () => fs.existsSync(at('state/restore-tabs')),
  };
}
const conn = (ms) => `0 0 127.0.0.1:9222 127.0.0.1:4\n\t cubic lastsnd:5 lastrcv:${ms} lastack:5`;

{
  const b = box({ running: '159.0.8154.112' });
  const r = b.run();
  check('it upgrades Chrome alone, from Google\'s list alone', r.status === 0
    && /sourcelist=\S+google-chrome\.sources .*sourceparts=- .*update/.test(b.log())
    && /install --only-upgrade google-chrome-stable\n/.test(b.log()), b.log() + r.stderr);
  check('one already current is left running', !/systemctl/.test(b.log()) && !b.marked());
  const before = b.log();
  b.run();
  check('and it does not ask again within the hour', b.log() === before);
}
{
  const b = box({ ss: conn(16 * 60_000) });
  b.run();
  check('an old one nobody is using is restarted, to come back with its tabs',
    /systemctl restart triplec-browser\.service/.test(b.log()) && b.marked(), b.log());
}
{
  const b = box();
  const chrome = spawn('sleep', ['60']);
  const gone = new Promise((r) => { chrome.on('exit', (code, signal) => r(signal)); });
  fs.symlinkSync(`some-host-${chrome.pid}`, b.at('state/profile/SingletonLock'));
  fs.writeFileSync(b.at('run/restores-tabs'), '');
  b.run();
  const signal = await Promise.race([gone, new Promise((r) => { setTimeout(r, 3000, 'none'); })]);
  chrome.kill();
  check('with a launcher that restores tabs, only Chrome is restarted', signal === 'SIGTERM' && b.marked() && !/systemctl/.test(b.log()), signal);
}
{
  const b = box({ ss: conn(20_000) });
  const r = b.run();
  check('one a Claude is driving waits', !/systemctl/.test(b.log()) && !b.marked() && /DevTools/.test(r.stdout), r.stdout);
}
{
  const b = box();
  fs.writeFileSync(b.at('run/used'), '');
  const r = b.run();
  check('so does one someone is typing in', !/systemctl/.test(b.log()) && /in use/.test(r.stdout), r.stdout);
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(b.at('run/used'), old, old);
  b.run();
  check('until they have stopped for a while', /systemctl restart/.test(b.log()));
}
{
  const b = box({ aptFails: true, running: '159.0.8154.112' });
  const r = b.run();
  check('a failed upgrade is a failed run, and is tried again next time', r.status === 1 && !fs.existsSync(b.at('state/chrome-checked')));
}
{
  const b = box({ source: false, running: null });
  const r = b.run();
  check('no Google repository, and no Chrome running: nothing to do', r.status === 0 && b.log() === '', b.log());
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed}/${passed + failed} checks passed`);
process.exitCode = failed ? 1 : 0;
