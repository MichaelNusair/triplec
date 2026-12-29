/*
 * Typing that shows at once, however far away the box is.
 *
 * Every key still goes to the terminal as it is pressed, so a `/` opens Claude's menu
 * and Tab completes. What is local is the drawing: the character is put where the
 * cursor is, on a layer over the terminal, and comes off again when the terminal's own
 * echo arrives. The emulator's screen is never written to, so a wrong guess is a
 * character that disappears and never a screen that has drifted from tmux's.
 *
 * A guess is a list of keys sent and not yet seen, played forward from the line the
 * cursor was on. Each time the screen changes, the line is compared with every step of
 * that: the step it matches is how many keys have come back, and the rest are drawn
 * from there. What cannot be guessed (an arrow, a menu key, a wrap) is waited for.
 *
 * What is typed at a password prompt is never drawn. Except at a prompt known to echo
 * (Claude's, Codex's), nothing is until a key has been seen to come back since the
 * last Enter.
 */
window.createPredictor = ({ term, now = () => Date.now(), colors }) => {
  // One cell each, left to right. Hebrew, CJK and emoji are laid out by rules of their
  // own, so they wait for the terminal's drawing.
  const PLAIN = /^[\x20-\x7e\u00a1-\u00ac\u00ae-\u024f\u2013-\u2026]$/;
  const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;
  const PROMPT = /^[\s│┃|]*[❯›>]\s/;
  const CHOICE = /^[\s│┃|]*[❯›>]\s*\d{1,2}[.)]\s/;
  // Not keys: focus, a mouse that moved or let go, and answers to the program's questions.
  const NOISE = /^\x1b(?:\[[IO]$|\[<(?:\d+;\d+;\d+m|(?:3[2-9]|[4-9]\d|\d{3,});\d+;\d+M)$|[\]P]|\[[?>]?[\d;]*\$?[cRnuy]$)/;

  let seen = null;       // the line the cursor was on, when the screen was last whole
  let base = null;       // that line, as of the first key in `ops`
  let ops = [];          // keys sent and not yet seen: { key: 'ins'|'del'|'enter'|'other', ch, at }
  let trusted = false;   // a key has come back since the last Enter
  let doubted = false;   // a guess went wrong, and none has been right since
  let floor = 0;         // how far left Backspace may be guessed
  let rtt = 200;
  let timer = null;
  let layer = null;
  let astray = false;    // the row the guesses are drawn over holds something else now

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const patience = () => clamp(rtt * 4, 1000, 4000);
  const promptOf = (left) => (CHOICE.test(left) ? 0 : PROMPT.exec(left)?.[0].length || 0);

  function look() {
    const buffer = term.buffer.active;
    const x = buffer.cursorX;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY);
    if (!line) return null;
    // Dim text after the cursor is a suggestion or a placeholder, which typing replaces.
    const ghost = line.getCell(x)?.isDim() || line.getCell(x + 1)?.isDim();
    const all = line.translateToString(true, x);
    return { y: buffer.cursorY, x, left: line.translateToString(false, 0, x), right: ghost ? '' : all };
  }

  /** The line after each of `ops`, starting with none of them. */
  function play() {
    let s = { how: 'exact', left: base.left, right: base.right, x: base.x };
    const steps = [s];
    for (const op of ops) {
      s = step(s, op);
      steps.push(s);
    }
    return steps;
  }
  const LOST = { how: 'lost' };
  function step(s, op) {
    if (op.key === 'enter') return { how: 'entered', text: '' };
    if (op.key === 'other' || s.how === 'lost') return LOST;
    if (s.how !== 'exact') {
      if (op.key === 'ins') return { ...s, text: s.text + op.ch };
      return s.text ? { ...s, text: s.text.slice(0, -1) } : LOST;
    }
    if (op.key === 'del') {
      if (s.left.length <= floor || !PLAIN.test(s.left.at(-1))) return LOST;
      return { ...s, left: s.left.slice(0, -1), x: s.x - 1 };
    }
    const prompt = promptOf(s.left);
    // On an empty prompt these change Claude's mode rather than being typed.
    if (prompt && prompt === s.left.length && !s.right && '!?#'.includes(op.ch)) return LOST;
    if (s.x + s.right.length + 2 >= term.cols) {
      // The end of the row: where the word goes next is the program's to say.
      return s.right ? LOST : { how: 'wrapped', text: s.left.slice(prompt) + op.ch };
    }
    return { ...s, left: s.left + op.ch, x: s.x + 1 };
  }

  /** How many of `ops` the screen shows, or -1 when it matches no step. */
  function arrived(steps, line) {
    for (let k = steps.length - 1; k >= 0; k--) {
      const s = steps[k];
      if (s.how === 'exact' && s.left === line.left && s.x === line.x) return k;
      if (s.how === 'entered' && s.text && promptOf(line.left) && line.left.slice(promptOf(line.left)) === s.text) return k;
    }
    // A wrapped row holds the end of what was typed, and is shorter than the one before.
    const row = line.left.trimStart();
    if (!row || line.left.length >= base.left.length) return -1;
    return steps.findIndex((s) => s.how === 'wrapped' && s.text.endsWith(row));
  }

  /** The leftmost cell any step touched. */
  const leftmost = (steps) => Math.min(...steps.filter((s) => s.how === 'exact').map((s) => s.x));

  /** Whether output has moved the line since: what is before the guesses is not on that row. */
  function gone(steps) {
    const buffer = term.buffer.active;
    const from = leftmost(steps);
    const row = buffer.getLine(buffer.baseY + base.y)?.translateToString(false, 0, from);
    return row !== base.left.slice(0, from);
  }

  function start(line) {
    astray = false;
    base = { ...line, show: trusted || (Boolean(promptOf(line.left)) && !doubted) };
  }

  function forget() {
    ops = [];
    base = null;
    clearTimeout(timer);
    timer = null;
    draw(null);
  }

  /** The screen changed. */
  function update() {
    // Hidden, the cursor is somewhere in the middle of a redraw.
    const hidden = term._core?.coreService?.isCursorHidden;
    if (!hidden) seen = look();
    if (!base || !seen) return;
    const steps = play();
    const k = hidden ? -1 : arrived(steps, seen);
    if (k < 0) {
      // Not drawn over whatever is there now; back once the line is found again.
      astray = gone(steps);
      draw(steps);
      return;
    }
    if (k > 0) {
      const op = ops[k - 1];
      rtt = rtt * 0.8 + clamp(now() - op.at, 5, 3000) * 0.2;
      if (steps[k].how === 'wrapped') floor = seen.left.length - seen.left.trimStart().length;
      else if (steps[k].how === 'entered') floor = promptOf(seen.left);
      ops = ops.slice(k);
      if (op.key === 'ins') {
        doubted = false;
        // Not for what follows an Enter still on its way: that may be a password.
        if (!ops.some((o) => o.key === 'enter')) trusted = true;
      }
    }
    if (!ops.length) {
      forget();
      return;
    }
    start(seen);
    settle();
    draw(play());
  }

  /** Give up waiting: on a wrong guess, or on a key whose effect is not guessed at. */
  function settle() {
    clearTimeout(timer);
    const lost = play().some((s) => s.how === 'lost' || (s.how === 'entered' && !s.text));
    // Nothing is in flight once a quiet spell has outlasted the round trip.
    const due = lost ? ops.at(-1).at + clamp(rtt * 2, 150, 1000) : ops[0].at + patience();
    timer = setTimeout(() => {
      if (!lost && base?.show) {
        doubted = true;
        trusted = false;
      }
      forget();
    }, Math.max(0, due - now()));
  }

  /** Something was sent to the terminal. */
  function sent(data) {
    if (!data || NOISE.test(data)) return;
    if (!base) {
      if (!seen) return;
      const prompt = promptOf(seen.left);
      if (prompt) floor = prompt;
      else if (!trusted) floor = seen.left.length;
      start(seen);
    }
    const at = now();
    const chars = [...data];
    if (data === '\r' || data === '\n' || data === '\x03' || data === '\x04') {
      ops.push({ key: 'enter', at });
      trusted = false;
    } else if (chars.length <= 64 && chars.every((c) => c === '\x7f' || PLAIN.test(c)) && !RTL.test(base.left + base.right)) {
      for (const ch of chars) ops.push(ch === '\x7f' ? { key: 'del', at } : { key: 'ins', ch, at });
    } else {
      // A paste or a line with its own Enter may end anywhere, a password prompt included.
      if (/[\r\n]/.test(data)) trusted = false;
      ops.push({ key: 'other', at });
    }
    settle();
    draw(play());
  }

  /**
   * Where the terminal has drawn the left edge of character `n` of a row. Its letters are
   * a hair wider than its cells, so along a line they move off the grid, and a guess put
   * on the grid jumps sideways when the echo replaces it.
   */
  function edge(row, n, grid) {
    let node = null;
    let upto = 0;
    const walk = row && document.createTreeWalker(row, 4 /* text */);
    while (upto < n && walk?.nextNode()) {
      node = walk.currentNode;
      upto += node.length;
    }
    if (!node || upto < n) return grid;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, node.length - (upto - n));
    const x = range.getBoundingClientRect?.().right - row.getBoundingClientRect().left;
    // Far off, the row holds something else until it is next drawn.
    return Math.abs(x - grid) < screenCell() ? x : grid;
  }
  const screenCell = () => term.element.querySelector('.xterm-screen').clientWidth / term.cols;

  function draw(steps) {
    const last = steps?.filter((s) => s.how === 'exact').at(-1);
    const screen = term.element?.querySelector('.xterm-screen');
    if (!last || !base.show || astray || last === steps[0] || !screen) {
      layer?.remove();
      return;
    }
    if (!layer) {
      layer = document.createElement('div');
      // The emulator's own class, for its way of drawing a row.
      layer.className = 'xterm-rows term-predict';
      layer.setAttribute('aria-hidden', 'true');
    }
    const w = screen.clientWidth / term.cols;
    const h = screen.clientHeight / term.rows;
    // From the leftmost cell any step touched to the end of the row, so that nothing the
    // terminal has drawn there, echo or suggestion, shows beside the guess.
    const from = leftmost(steps);
    const text = (last.left.slice(last.left.length - (last.x - from)) + last.right).slice(0, term.cols - from);
    const rows = screen.querySelector('.xterm-rows');
    const left = edge(rows?.children[base.y], base.left.length - (base.x - from), from * w);
    Object.assign(layer.style, {
      left: `${left}px`, top: `${base.y * h}px`, width: `${term.cols * w - left}px`, height: `${h}px`, lineHeight: `${h}px`,
      fontFamily: term.options.fontFamily, fontSize: `${term.options.fontSize}px`, background: colors.background, color: colors.foreground,
      letterSpacing: rows?.style.letterSpacing || '',
    });
    const run = (chars) => {
      const el = document.createElement('span');
      el.textContent = chars;
      return el;
    };
    const at = last.x - from;
    const cursor = run(text[at] || ' ');
    cursor.style.background = colors.cursor;
    cursor.style.color = colors.background;
    layer.replaceChildren(...[run(text.slice(0, at)), cursor, run(text.slice(at + 1))].filter((el) => el.textContent));
    if (layer.parentNode !== screen) screen.append(layer);
  }

  term.onWriteParsed(update);
  // The row the guesses follow is drawn after `update`, and before the page is painted.
  term.onRender?.(() => { if (layer?.isConnected) draw(play()); });
  term.onResize(() => { seen = null; forget(); });
  return {
    sent,
    reset() { seen = null; trusted = false; doubted = false; forget(); },
    // What is drawn now, for the tests.
    shown: () => (layer?.isConnected ? layer.textContent : null),
  };
};
