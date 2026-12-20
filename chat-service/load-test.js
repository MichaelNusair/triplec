/**
 * "Why is this taking so long" — the server's reading and the page's words for it.
 *
 * Two halves, both quiet when broken:
 *
 *  1. **The reading** (load.js). It parses /proc, so the risk is a format it misreads
 *     into a confident number, or a missing file (no PSI on an older kernel) taking
 *     the whole reading down. Fed fixed /proc text, it must say busy for each kind of
 *     trouble, not busy for an idle box, and survive files that are not there.
 *  2. **The page** (mux.js). A read that is late must be explained, a quick one must
 *     not, and the explanation must match the reading: busy, not busy, or a server
 *     that has not answered even /api/load — three different things to tell a person.
 *
 * Run: node chat-service/load-test.js
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { causes, judge, parseCpu, parseMeminfo, parsePressure, parseVmstat, startLoadSampler } from './load.js';

const here = dirname(fileURLToPath(import.meta.url));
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

// ---- parsing -------------------------------------------------------------
console.log('parsing /proc');
const psi = 'some avg10=12.50 avg60=3.00 avg300=1.00 total=123\nfull avg10=7.25 avg60=1.00 avg300=0.50 total=45\n';
check('PSI: some and full avg10', JSON.stringify(parsePressure(psi)) === '{"some":12.5,"full":7.25}');
check('PSI: cpu has no full line on older kernels', parsePressure('some avg10=1.00 avg60=0 avg300=0 total=1\n').full === undefined);
check('PSI: missing file is null', parsePressure(null) === null);
check('cpu: idle counts iowait too', JSON.stringify(parseCpu('cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3\n')) === '{"idle":850,"total":1000}');
check('meminfo: available share', parseMeminfo('MemTotal:       8000000 kB\nMemFree: 1 kB\nMemAvailable:   2000000 kB\n') === 25);
check('vmstat: pswpin', parseVmstat('pgpgin 5\npswpin 42\npswpout 7\n') === 42);

// ---- judging -------------------------------------------------------------
console.log('judging');
const idle = { cores: 4, cpuBusy: 5, load1: 0.2, pressure: { cpu: 0, memory: 0, io: 0 }, swapping: 0, memAvailable: 60, lagMs: 3 };
check('an idle box is not busy', judge(idle).length === 0, judge(idle).join());
check('every core busy says so', judge({ ...idle, cpuBusy: 99 }).some((r) => r.includes('CPU 99% of 4 cores')));
check('swapping says so, first', judge({ ...idle, memAvailable: 10, swapping: 5000, pressure: { cpu: 0, memory: 30, io: 50 } })[0] === 'swapping to disk, 10% of RAM free');
{
  const r = judge({ ...idle, memAvailable: 78, pressure: { cpu: 0, memory: 12, io: 0 } });
  check('a memory stall with RAM free says it is swap, not a full RAM', r[0] === 'stalled on memory 12% of the time, though 78% of RAM is free: idle pages are coming back from swap', r.join());
  const both = judge({ ...idle, memAvailable: 78, swapping: 5000, pressure: { cpu: 0, memory: 12, io: 0 } });
  check('the RAM note is said once', both.join(' | ').split('RAM').length === 2, both.join(' | '));
}
check('memory stalls say so', judge({ ...idle, pressure: { cpu: 0, memory: 20, io: 0 } }).some((r) => r.includes('memory')));
check('a late timer says the server itself is starved', judge({ ...idle, lagMs: 4000 }).some((r) => r.includes('4.0 s late')));
check('a high load average counts when the CPU share is unknown', judge({ ...idle, cpuBusy: null, load1: 12 }).some((r) => r.includes('load 12.0 on 4 cores')));
{
  const c = causes({ ...idle, swapping: 5000, cpuBusy: 99, pressure: { cpu: 0, memory: 0, io: 60 }, lagMs: 900 });
  check('each cause names its resource', c.map((x) => x.kind).join() === 'memory,cpu,disk,server', JSON.stringify(c));
}
check('nulls are not trouble', judge({ cores: 4, cpuBusy: null, load1: null, pressure: null, swapping: null, memAvailable: null, lagMs: null }).length === 0);

// ---- sampling ------------------------------------------------------------
console.log('sampling');
{
  let t = 1_000_000;
  let jiffies = { idle: 800, total: 1000 };
  let swapped = 0;
  const files = () => ({
    '/proc/stat': `cpu  ${jiffies.total - jiffies.idle} 0 0 ${jiffies.idle} 0 0 0 0 0 0\n`,
    '/proc/loadavg': '9.50 4.00 2.00 3/400 999\n',
    '/proc/meminfo': 'MemTotal: 1000 kB\nMemAvailable: 100 kB\n',
    '/proc/vmstat': `pswpin ${swapped}\n`,
    '/proc/pressure/cpu': 'some avg10=60.00 avg60=0 avg300=0 total=1\n',
    // memory and io missing: a kernel without them must still give a reading
  });
  const readImpl = async (path) => {
    const f = files();
    if (!(path in f)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return f[path];
  };
  const s = startLoadSampler({ readImpl, now: () => t, intervalMs: 2000, cores: 4 });
  s.stop();
  await s.sample();
  t += 2000;
  jiffies = { idle: 810, total: 2000 }; // 990 of 1000 busy
  swapped = 2000; // 1000 pages a second
  await s.sample();
  const r = s.snapshot();
  check('CPU share from the difference of two samples', r.cpuBusy === 99, String(r.cpuBusy));
  check('swap-in rate per second', r.swapping === 1000, String(r.swapping));
  check('missing PSI files are null, not a failure', r.pressure?.memory === null && r.pressure?.cpu === 60);
  check('a busy reading, with reasons', r.busy && r.reasons[0] === 'swapping to disk, 10% of RAM free', r.reasons.join('; '));
  t += 9000; // fired 7 s late
  await s.sample();
  check('lag is how late the sample ran', s.snapshot().lagMs === 7000, String(s.snapshot().lagMs));
}

// ---- the page ------------------------------------------------------------
console.log('the mux');
{
  const html = readFileSync(join(here, 'public', 'mux.html'), 'utf8');
  const js = readFileSync(join(here, 'public', 'mux.js'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://claude.example.com/chat/mux' });
  const w = dom.window;
  let slowRelease = null;
  let loadCalls = 0;
  const reply = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  w.fetch = (url) => {
    url = String(url);
    if (url === '/api/load') {
      loadCalls += 1;
      return reply({ busy: true, reasons: ['swapping to disk', 'CPU 100% of 4 cores'], causes: [{ kind: 'memory', text: 'swapping to disk' }, { kind: 'cpu', text: 'CPU 100% of 4 cores' }] });
    }
    if (url.startsWith('/api/projects')) return reply({ projects: [] });
    if (url.startsWith('/api/slow')) return new Promise((resolve) => { slowRelease = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }); });
    return reply({});
  };
  w.Notification = undefined;
  w.eval(js);
  await new Promise((r) => setTimeout(r, 100));
  const mux = w.__muxForTest;
  const doc = w.document;
  const banner = doc.getElementById('mux-wait');
  check('the page has the banner, hidden', banner && banner.hidden);
  check('the page reads the load at boot', loadCalls >= 1, String(loadCalls));

  // A read that has been out five seconds, on a busy box.
  const now = Date.now();
  mux.pending.set(9999, { url: '/api/slots?project=x', started: now - 5000 });
  mux.paintLate();
  check('a late read is explained', !banner.hidden && /Waiting 5 s for the server/.test(banner.textContent), banner.textContent);
  check('with the reading that explains it', banner.textContent.includes('swapping to disk, CPU 100% of 4 cores'), banner.textContent);
  check('and marked busy', banner.classList.contains('mux-wait-busy'));
  check('it names the request it is waiting on', banner.querySelector('.mux-wait-path')?.textContent === '/api/slots?project=x', banner.innerHTML);
  check('with a coloured chip per resource', [...banner.querySelectorAll('.mux-wait-chip')].map((c) => c.className.split(' ')[1]).join() === 'mux-wait-k-memory,mux-wait-k-cpu', banner.innerHTML);
  mux.pending.set(9997, { url: '/api/live', started: now - 4500 });
  mux.paintLate();
  check('and how many more are late', banner.querySelector('.mux-wait-more')?.textContent === '+1 more', banner.innerHTML);
  mux.pending.delete(9997);
  mux.pending.delete(9999);
  mux.paintLate();
  check('it goes away when the answer comes', banner.hidden);

  // A quick read is not explained.
  mux.pending.set(9998, { url: '/api/live', started: Date.now() - 1000 });
  mux.paintLate();
  check('a read one second out is not news', banner.hidden);
  mux.pending.delete(9998);

  // The words, for each case.
  const fresh = (reading) => ({ reading, receivedAt: now - 1000 });
  check('not busy: the request or the network',
    mux.lateText(6000, fresh({ busy: false, reasons: [] }), now).includes('the machine is not busy'));
  check('no reading for a while: the server is not answering at all',
    mux.lateText(30000, { reading: { busy: true, reasons: ['swapping to disk'] }, receivedAt: now - 20000 }, now)
      .includes('it has answered nothing for 20 s. Last reading: the machine is busy — swapping to disk.'));
  check('not busy reads as network', mux.lateParts(6000, fresh({ busy: false, reasons: [] }), now).kinds.join() === 'network');
  check('no answer at all reads as the server first',
    mux.lateParts(30000, { reading: { busy: true, reasons: ['x'], causes: [{ kind: 'disk', text: 'x' }] }, receivedAt: now - 20000 }, now).kinds.join() === 'server,disk');
  check('an older server without causes is just busy', mux.lateParts(6000, fresh({ busy: true, reasons: ['x'] }), now).kinds.join() === 'busy');
  check('no reading ever: just the wait', mux.lateText(5000, null, now) === 'Waiting 5 s for the server.');

  // A real api() call is tracked while it is out and dropped when it answers.
  // Writes are not tracked: a clone may take as long as it takes.
  mux.pending.clear();
  const out = mux.api('/api/slow');
  check('a read is tracked while it is out', mux.pending.size === 1);
  slowRelease();
  await out;
  check('and dropped when it answers', mux.pending.size === 0);
  await mux.api('/api/projects/clone', { method: 'POST', body: '{}' });
  const write = mux.api('/api/slow', { method: 'POST' });
  check('a write is not tracked', mux.pending.size === 0);
  slowRelease();
  await write;
  w.close();
}

console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
