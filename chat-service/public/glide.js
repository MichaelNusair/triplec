/*
 * The wheel moves the text at once, however far away the box is.
 *
 * What scrolls lives on the box: Claude's transcript is Claude's, a shell's history is
 * tmux's, and either answers a wheel event one round trip later, in jumps. So the rows
 * seen so far are kept here as a strip, and the wheel slides that over the terminal, by
 * the pixel. The real screen, out of sight under it, is driven a little further the same
 * way, which is how the rows about to be needed get here. When the wheel stops the real
 * screen is brought to the row the strip is on, and the strip comes off.
 *
 * Where the real screen is gets read off its rows, never assumed: how far one wheel event
 * goes is the program's choice, and Claude goes further the faster they come. A screen
 * that cannot be placed ends the glide, and shows itself. Nothing here writes to the
 * emulator.
 */
window.createGlide = ({ term, scroll, now = () => performance.now(), frame = (f) => requestAnimationFrame(f) }) => {
  const TOP = 1;        // the first row: Claude's reminder of the prompt, or copy mode's position
  const BURST = 8;      // wheel events in one request; more at once and Claude skips rows
  const STILL = 140;    // ms without a wheel event: the hand has stopped
  const LATE = 700;     // ms after which a request is taken to have moved nothing
  const BUSY = 300;     // ms a carried-out request may still take to show: Claude, writing, draws late
  const REST = 60;      // and to show the rest of it, once some has shown
  const RULE = /^\s*[─━╭╰]{8,}/;
  const PROMPT = /^[\s│┃|]*[❯›>](\s|$)/;
  const KEEP = 4000;    // rows in the strip

  let strip = new Map(); // row number -> { text, el, depth }
  let real = 0;          // the row number at the top of the real region
  let bottom = 0;        // the region is rows TOP to bottom
  let view = 0;          // the row number at the top of what is shown, with a fraction
  let want = 0;          // where the wheel has asked for: the view, once the rows are here
  let on = false;
  let layer = null;
  let sheet = null;
  let last = 0;          // when the wheel last moved
  let way = 0;           // and which way
  let asked = [];        // requests out: { id, to, rows still expected, at, from }
  let ids = 0;
  let end = { up: -Infinity, down: Infinity };
  let tries = 0;
  let nothing = 0;       // requests in a row that moved nothing
  let gain = 1.7;        // rows one wheel event of a burst goes, about
  let trip = 200;        // ms from asking to seeing it
  let speed = 0;         // rows a second, lately
  let misses = 0;
  let offUntil = 0;
  let dirty = false;     // written to since it was last drawn
  let wrote = 0;
  let ticking = false;

  const height = () => bottom - TOP;
  const screen = () => term.element?.querySelector('.xterm-screen');
  const cell = () => (screen()?.clientHeight || 0) / term.rows;

  function read() {
    const buffer = term.buffer.active;
    const rows = [];
    for (let y = 0; y < term.rows; y++) rows.push(buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? '');
    return rows;
  }
  /** Where the part that scrolls ends: above Claude's input box, or tmux's status line. */
  function floorOf(rows) {
    for (let y = rows.length - 2; y >= rows.length / 3; y--) if (RULE.test(rows[y]) && PROMPT.test(rows[y + 1])) return y;
    return rows.length - 1;
  }

  /** How well the screen fits with its region starting at row `at` of the strip. */
  function fit(rows, at) {
    let same = 0;
    let known = 0;
    for (let y = TOP; y < bottom; y++) {
      const kept = strip.get(at + y - TOP);
      if (!kept || (!kept.text && !rows[y])) continue;
      known += 1;
      if (kept.text === rows[y]) same += 1;
    }
    return { same, known };
  }
  /** The row number the screen is at now, or null when it is nowhere in the strip. */
  function place(rows) {
    let best = null;
    const reach = height();
    for (let step = 0; step <= reach; step++) {
      for (const at of step ? [real + way * step, real - way * step] : [real]) {
        const f = fit(rows, at);
        // A screen with next to nothing on it can only be told to be where it was.
        const enough = f.same >= 3 || (!step && f.same === f.known);
        if (enough && f.same >= f.known * 0.6 && (!best || f.same - (f.known - f.same) > best.score)) {
          best = { at, score: f.same - (f.known - f.same) };
        }
      }
    }
    return best ? best.at : null;
  }
  function keep(rows) {
    const drawn = term.element.querySelector('.xterm-rows')?.children;
    if (!drawn) return;
    for (let y = TOP; y < bottom; y++) {
      const n = real + y - TOP;
      // Near an edge a row may be under something of the program's, like Claude's "Jump to
      // bottom", so what was seen of it further in stays.
      const depth = Math.min(y - TOP, bottom - 1 - y, 8);
      const kept = strip.get(n);
      if (!drawn[y] || (kept && (kept.depth > depth || (kept.text === rows[y] && kept.depth === depth)))) continue;
      const el = drawn[y].cloneNode(true);
      el.style.position = 'absolute';
      el.style.left = '0';
      kept?.el.remove();
      strip.set(n, { text: rows[y], el, depth });
    }
    if (strip.size <= KEEP) return;
    for (const n of [...strip.keys()].sort((a, b) => Math.abs(b - real) - Math.abs(a - real)).slice(0, strip.size - KEEP)) {
      strip.get(n).el.remove();
      strip.delete(n);
    }
  }
  function restart(rows) {
    for (const { el } of strip.values()) el.remove();
    strip = new Map();
    real = 0;
    bottom = floorOf(rows);
    end = { up: -Infinity, down: Infinity };
    keep(rows);
  }

  function paint() {
    const h = cell();
    if (!layer) {
      layer = document.createElement('div');
      // The emulator's own class, for its colours and fonts.
      layer.className = 'xterm-rows term-glide';
      layer.setAttribute('aria-hidden', 'true');
      sheet = document.createElement('div');
      layer.append(sheet);
    }
    Object.assign(layer.style, {
      top: `${TOP * h}px`, height: `${height() * h}px`, background: term.options.theme?.background || '#000',
      letterSpacing: screen().querySelector('.xterm-rows')?.style.letterSpacing || '',
    });
    const from = Math.floor(view) - 1;
    const to = Math.ceil(view) + height() + 1;
    for (const [n, { el }] of strip) {
      if (n < from || n > to) el.remove();
      else {
        el.style.top = `${(n - from) * h}px`;
        if (el.parentNode !== sheet) sheet.append(el);
      }
    }
    sheet.style.transform = `translateY(${(from - view) * h}px)`;
    if (layer.parentNode !== screen()) screen().append(layer);
  }

  function stop() {
    on = false;
    asked = [];
    layer?.remove();
  }
  function lose() {
    stop();
    strip = new Map();
    sheet?.replaceChildren();
    misses += 1;
    // Something that does not scroll as rows: split panes, an editor. The plain way, for a while.
    if (misses >= 2) offUntil = now() + 60_000;
  }

  /** Ask for the real screen to move by `rows`, as wheel events. */
  function ask(rows) {
    const want = Math.round(Math.abs(rows));
    const events = want <= 3 ? want : Math.max(3, Math.min(BURST, Math.floor(want / gain)));
    const to = Math.sign(rows);
    ids += 1;
    asked.push({ id: ids, to, rows: events * (events > 1 ? gain : 1), events, went: 0, at: now(), from: real, done: 0, moved: 0 });
    scroll(to * events, ids);
  }

  /** The screen has been drawn: see where it is now. */
  function look() {
    const rows = read();
    const at = place(rows);
    if (at === null) return false;
    let moved = Math.abs(at - real);
    if (moved) {
      const to = Math.sign(at - real);
      misses = 0;
      real = at;
      if (real < end.up) end.up = -Infinity;
      if (real > end.down) end.down = Infinity;
      const first = asked.find((a) => a.to === to && a.rows > 0.5) || asked.find((a) => a.to === to);
      if (first) {
        if (!first.went) trip = trip * 0.8 + Math.min(1000, now() - first.at) * 0.2;
        first.went += moved;
        first.moved = now();
        first.rows = Math.max(0, first.rows - moved);
      }
    }
    keep(rows);
    return true;
  }

  /** Whether all that comes of a request has been seen. Letting go sooner shows the rest as a jump. */
  function spent(a, t) {
    if (t - a.at > LATE && !a.done) return true;
    if (a.done && a.went && asked.length > 1) return true; // the ones behind it are waited for
    return Boolean(a.done) && t - Math.max(a.done, a.moved) > (a.went ? REST : BUSY);
  }

  let lost = 0; // since when the screen has been nowhere in the strip
  function tick() {
    ticking = false;
    if (!on) return;
    const t = now();
    // Drawn, and quiet for a moment: not half of a redraw.
    if (wrote && !dirty && t - wrote >= 8) {
      wrote = 0;
      if (look()) lost = 0;
      else lost ||= t;
    }
    if (lost && t - lost > 250) {
      lost = 0;
      lose();
      return;
    }
    const still = t - last > STILL;
    while (asked.length && !wrote && !dirty && spent(asked[0], t)) {
      const first = asked.shift();
      if (first.events > 1 && first.went) gain = Math.min(5, Math.max(1, gain * 0.6 + (first.went / first.events) * 0.4));
      // Nothing came of it, twice: that way there is no more. Once proves nothing, as Claude
      // may leave out the first wheel event after a turn.
      if (first.went) nothing = 0;
      if (first.done && !lost && first.from === real && !first.went) {
        nothing += 1;
        if (nothing < 2) continue;
        if (first.to < 0) end.up = real;
        else if (way > 0) end.down = real; // on the way up, only a correction that was left out
      } else if (first.done && !lost && first.to > 0 && first.events > 3 && first.went < first.events) {
        // An event goes a row at least. Fewer is the bottom, moving only as lines are written.
        end.down = real;
      }
    }
    // Up, a few rows may be shown before they are here; past the end, none.
    // What the wheel asked for beyond that is kept, and caught up with as the rows come.
    if (still && way > 0 && want >= end.down && !lost) {
      // The bottom: the newest line, wherever it has got to since.
      stop();
      return;
    }
    want = clampGoal(want);
    view += (want - view) * 0.35;
    if (Math.abs(want - view) < 0.02) view = want;
    view = Math.max(view, end.up, real - height() / 2);
    view = Math.min(view, end.down, edge());
    const ahead = Math.min(height() * 0.7, 2 + speed * (trip / 1000) * 1.4);
    const goal = Math.round(still ? want : want + way * ahead);
    const coming = asked.reduce((n, a) => n + a.to * a.rows, 0);
    const need = clampGoal(goal) - (real + coming);
    if (still) {
      want = goal;
      if (!asked.length && !wrote && !dirty && !lost) {
        if (real === goal) {
          if (view === goal) {
            stop();
            return;
          }
        } else if (tries < (way > 0 ? 12 : 6)) {
          tries += 1;
          ask(goal - real);
        } else {
          // It will not land there: go to where it is.
          stop();
          return;
        }
      }
    } else if (need * way >= 1 && t - (asked.at(-1)?.at ?? 0) > 50 && Math.abs(coming) < height() * 1.6 && asked.length < 8) ask(need);
    paint();
    again();
  }
  const clampGoal = (n) => Math.min(end.down, Math.max(end.up, n));
  /** The last row number the region could start at with every row known. */
  function edge() {
    let n = Math.round(real);
    while (strip.has(n + height())) n += 1;
    return n;
  }
  function again() {
    if (ticking) return;
    ticking = true;
    frame(tick);
  }

  term.onWriteParsed?.(() => { dirty = true; wrote = now(); });
  term.onRender?.(() => { dirty = false; });
  term.onResize?.(() => { stop(); strip = new Map(); sheet?.replaceChildren(); misses = 0; offUntil = 0; });

  return {
    /** The wheel moved by `pixels`. False when it is for the caller to pass on as it is. */
    wheel(pixels) {
      const h = cell();
      if (!pixels || !h || now() < offUntil || !term.onWriteParsed) return false;
      if (!on) {
        const rows = read();
        way = Math.sign(pixels);
        const at = strip.size && bottom === floorOf(rows) ? place(rows) : null;
        if (at === null) restart(rows);
        else {
          real = at;
          keep(rows);
          // Where the history starts stays so; where it ends moves with every new line.
          end.down = Infinity;
        }
        if (height() < 6) return false;
        view = real;
        want = real;
        on = true;
        lost = 0;
        asked = [];
        nothing = 0;
      }
      const t = now();
      const pace = Math.abs(pixels / h) / Math.max(0.008, Math.min(0.2, (t - last) / 1000));
      speed = t - last > STILL ? 0 : speed * 0.8 + pace * 0.2;
      last = t;
      tries = 0;
      const turn = Math.sign(pixels);
      if (turn !== way) {
        end.down = Infinity;
        nothing = 0;
      }
      way = turn;
      view += pixels / h;
      want += pixels / h;
      again();
      return true;
    },
    /** The box has carried out request `id`. */
    done(id) {
      const one = asked.find((a) => a.id === id);
      if (one) one.done = now();
    },
    /** Something is typed, or clicked: the real screen, now. */
    stop() { if (on) stop(); },
    // For the tests.
    state: () => ({ on, view, want, real, bottom, rows: strip.size, off: now() < offUntil }),
  };
};
