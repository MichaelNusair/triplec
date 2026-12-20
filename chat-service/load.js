/**
 * How busy the machine is, sampled in the background, so a page whose request is
 * taking a long time can say why.
 *
 * A request that hangs because the box is out of CPU or swapping looks, from the
 * browser, exactly like one that hangs because the network dropped or the server
 * crashed. The page cannot ask "are you busy?" at that moment: the question would
 * queue behind the very requests it is asking about. So the server keeps a reading
 * it can answer from memory (GET /api/load, no disk and no child process), the
 * page polls it while nothing is wrong, and when a request stalls it already has a
 * reading from just before the stall, and knows how old it is.
 *
 * The reading is the whole machine's, not this service's: the agents' work is in
 * other units, and that work is the usual reason.
 *
 *   cpuBusy      share of all cores not idle over the last sample, 0-100
 *   load1        the kernel's one-minute load average, against `cores`
 *   pressure     PSI avg10 for cpu / memory / io, in percent: how much of the last
 *                ten seconds tasks spent waiting on each. `memory` is "full", time
 *                when every runnable task was stalled on memory, which is what
 *                swapping feels like; the others are "some". It rises with most of
 *                RAM free too: the kernel swaps idle pages out to make room for file
 *                cache, and reading them back is a memory stall.
 *   swapping     pages swapped in per second since the last sample
 *   memAvailable share of RAM the kernel says is available, 0-100
 *   lagMs        how late this process's own timer fired: the server itself
 *                waiting for a CPU, or for its pages to come back from swap
 *   busy         whether any of the above says the box is struggling
 *   reasons      the readings that made it busy, in words, worst first
 *   causes       the same, each as { kind, text }, kind one of cpu / memory / disk /
 *                server, for the page to colour
 *
 * Anything the kernel does not offer (no PSI on an older kernel, not Linux at all)
 * is null and simply not used. The thresholds below are deliberately loose: the
 * page only shows this while a request is already late, so the question is "is
 * load a plausible reason", not "is the box at 100%".
 */
import { readFile } from 'fs/promises';
import { availableParallelism } from 'os';

export const SAMPLE_MS = 2000;

const THRESHOLDS = {
  cpuBusy: 90, // percent of every core
  loadPerCore: 1.5, // one-minute load average per core
  cpuPressure: 40, // percent of the last 10 s some task waited for a CPU
  memoryPressure: 5, // percent of the last 10 s everything was stalled on memory
  ioPressure: 40, // percent of the last 10 s some task waited on the disk
  swapping: 200, // pages per second coming back in from swap
  lagMs: 500, // how late a 2 s timer may fire before the server itself is starved
  memAvailableRoomy: 50, // percent of RAM available above which a memory stall is swap, not a full RAM
};

const read = (path, readImpl) => readImpl(path, 'utf8').then((t) => t, () => null);

/** "some avg10=1.23 avg60=… total=…\nfull avg10=…" -> { some: 1.23, full: … } */
export function parsePressure(text) {
  if (!text) return null;
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^(some|full)\s.*?avg10=([\d.]+)/.exec(line);
    if (m) out[m[1]] = Number(m[2]);
  }
  return 'some' in out ? out : null;
}

/** The aggregate `cpu` line of /proc/stat -> { idle, total } in jiffies. */
export function parseCpu(text) {
  const line = text?.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) return null;
  const v = line.trim().split(/\s+/).slice(1).map(Number);
  // user nice system idle iowait irq softirq steal: idle and iowait are both idle.
  const idle = (v[3] || 0) + (v[4] || 0);
  const total = v.slice(0, 8).reduce((a, b) => a + (b || 0), 0);
  return { idle, total };
}

export function parseMeminfo(text) {
  if (!text) return null;
  const kb = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text)?.[1]);
  const total = kb('MemTotal');
  const available = kb('MemAvailable');
  return total && Number.isFinite(available) ? Math.round((available / total) * 100) : null;
}

export const parseVmstat = (text) => {
  const n = Number(/^pswpin\s+(\d+)/m.exec(text || '')?.[1]);
  return Number.isFinite(n) ? n : null;
};

export const parseLoadavg = (text) => {
  const n = Number((text || '').split(' ')[0]);
  return text && Number.isFinite(n) ? n : null;
};

const pct = (n) => `${Math.round(n)}%`;

/**
 * Which readings say the box is struggling, worst first, each with the resource it
 * is about — `cpu`, `memory`, `disk` or `server` — so the page can colour it.
 */
export function causes(r) {
  const out = [];
  const add = (kind, text) => out.push({ kind, text });
  const mem = r.pressure?.memory;
  // A memory stall is not a full RAM. With most of it free, the stall is pages the
  // kernel moved to swap earlier (or file pages it dropped) being read back in, and
  // a reader who sees "Memory" next to 20% used deserves to be told which it is.
  const free = r.memAvailable;
  const roomy = free != null && free >= THRESHOLDS.memAvailableRoomy;
  const ram = free == null ? '' : roomy ? `, though ${free}% of RAM is free: idle pages are coming back from swap` : `, ${free}% of RAM free`;
  if (r.swapping != null && r.swapping >= THRESHOLDS.swapping) add('memory', `swapping to disk${ram}`);
  if (mem != null && mem >= THRESHOLDS.memoryPressure) {
    add('memory', `stalled on memory ${pct(mem)} of the time${out.length ? '' : ram}`);
  }
  if (r.cpuBusy != null && r.cpuBusy >= THRESHOLDS.cpuBusy) add('cpu', `CPU ${pct(r.cpuBusy)} of ${r.cores} cores`);
  else if (r.load1 != null && r.load1 >= THRESHOLDS.loadPerCore * r.cores) {
    add('cpu', `load ${r.load1.toFixed(1)} on ${r.cores} cores`);
  }
  if (r.pressure?.cpu != null && r.pressure.cpu >= THRESHOLDS.cpuPressure && !out.some((x) => x.text.startsWith('CPU'))) {
    add('cpu', `waiting for a CPU ${pct(r.pressure.cpu)} of the time`);
  }
  if (r.pressure?.io != null && r.pressure.io >= THRESHOLDS.ioPressure) add('disk', `waiting on the disk ${pct(r.pressure.io)} of the time`);
  if (r.lagMs != null && r.lagMs >= THRESHOLDS.lagMs) add('server', `the server itself ran ${(r.lagMs / 1000).toFixed(1)} s late`);
  return out;
}

/** The same, as words for a person. */
export const judge = (r) => causes(r).map((c) => c.text);

/**
 * Start sampling. Returns { snapshot, stop }. `readImpl` and `now` are for tests.
 * The timer is unref'd, so it never keeps a process alive by itself.
 */
export function startLoadSampler({ readImpl = readFile, now = Date.now, intervalMs = SAMPLE_MS, cores = availableParallelism() } = {}) {
  let last = null; // previous raw counters
  let reading = { at: null, cores, busy: false, reasons: [], causes: [] };
  let expected = null;

  async function sample() {
    const at = now();
    const lagMs = expected == null ? 0 : Math.max(0, at - expected);
    expected = at + intervalMs;
    const [stat, loadavg, meminfo, vmstat, pc, pm, pi] = await Promise.all(
      ['/proc/stat', '/proc/loadavg', '/proc/meminfo', '/proc/vmstat',
        '/proc/pressure/cpu', '/proc/pressure/memory', '/proc/pressure/io'].map((p) => read(p, readImpl)),
    );
    const cpu = parseCpu(stat);
    const pswpin = parseVmstat(vmstat);
    let cpuBusy = null;
    let swapping = null;
    if (last && cpu && last.cpu) {
      const total = cpu.total - last.cpu.total;
      if (total > 0) cpuBusy = Math.round(((total - (cpu.idle - last.cpu.idle)) / total) * 100);
    }
    if (last && pswpin != null && last.pswpin != null && at > last.at) {
      swapping = Math.round(((pswpin - last.pswpin) / (at - last.at)) * 1000);
    }
    last = { at, cpu, pswpin };
    const cpuP = parsePressure(pc);
    const memP = parsePressure(pm);
    const ioP = parsePressure(pi);
    const r = {
      at,
      cores,
      cpuBusy,
      load1: parseLoadavg(loadavg),
      pressure: cpuP || memP || ioP
        ? { cpu: cpuP?.some ?? null, memory: memP?.full ?? memP?.some ?? null, io: ioP?.some ?? null }
        : null,
      swapping,
      memAvailable: parseMeminfo(meminfo),
      lagMs,
    };
    r.causes = causes(r);
    r.reasons = r.causes.map((c) => c.text);
    r.busy = r.reasons.length > 0;
    reading = r;
  }

  sample().catch(() => {});
  const timer = setInterval(() => sample().catch(() => {}), intervalMs);
  timer.unref?.();
  return {
    snapshot: () => reading,
    sample,
    stop: () => clearInterval(timer),
  };
}
