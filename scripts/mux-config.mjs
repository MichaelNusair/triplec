/**
 * The `mux` setting: how much of the Mux a deployment offers. Its defaults and its
 * rules, shared by both deployment types.
 *
 * Imported by infra/config.js (an AWS deployment's triplec.config.json) and by
 * deploy/host/config.mjs (a host install's config.json). The chat service reads the
 * resolved numbers from its environment (chat-service/limits.js), and
 * chat-service/mux-test.js checks that its bounds are these.
 *
 *   slots       worktree slots per project: <project>/.claude/worktrees/slot-1 … slot-N
 *   panes       panes in the Mux, shared between every window that shows it
 *   workspaces  full clones of one repository, counting the original
 *
 * and how it behaves:
 *
 *   slotTerminals  whether people open terminals in slots. Off (recommended): a
 *                  worktree is Claude's own way to split up its work, a project has
 *                  one terminal in its checkout, and a second one is a workspace. On:
 *                  standing slots, made with the project and opened from the sidebar.
 *   syncLayout     whether a device starts out sharing the deployment's layout: what
 *                  is in which pane and how many are on screen follow you from the
 *                  laptop to the phone. On by default. Off, each device starts with
 *                  its own. Either way one device can change its mind, with the
 *                  button in the Mux's sidebar.
 *   workspaceWord  what a clone of a project for one piece of work is called where
 *                  people read it: "epic" by default, so "+ New epic". One word of
 *                  letters, digits and hyphens. It is a workspace in the code, the
 *                  config and on disk whatever this says.
 *   lagSeconds     how late an answer is before the "waiting for the server" banner
 *   show.*         which messages the Mux shows. Errors are always shown.
 *     lag            the "waiting for the server" banner
 *     progress       toasts that something started or finished
 *     notes          the line in a pane about what it was started on
 *     details        the small print under a sidebar row: branch, changed, unpushed
 *     account        which Claude account a terminal is on
 *   features.*     parts of the Mux that can be turned off, each on by default
 *     keep           a terminal switched away from stays connected, out of sight, so
 *                    going back to it is live at once (ten at most, two on a phone)
 *     screens        a pane opens on its session's last screen while it connects;
 *                    the box reads every session's screen every few seconds for it
 *     groups         custom groups in the sidebar, kept in groups.json beside the
 *                    project registry (an install without one has none either way)
 *     minimize       a pane's close button is drawn as a minimize, since it only
 *                    takes the session off screen; off, it is an ✕
 *     twice          a session already in one pane opens in the focused pane too
 *                    when picked in the sidebar; off, its pane is shown instead
 *     windows        a session with more than one tmux window has a tab for each
 *                    under its pane's header; off, only tmux's own keys switch
 *     links          /chat/mux?tmux=<name> opens that running tmux session in a
 *                    pane, for other pages; off, the address is ignored
 *     outbox         what is typed with no connection waits, and is sent when the
 *                    session is back (by itself only to Claude's prompt); off, dropped
 *
 * Each number is a ceiling, not a quota to fill: slots are made on first use and a
 * workspace only when asked for. Lowering one hides what is above it and deletes
 * nothing: a slot past the new count keeps its worktree, its branch and its work,
 * and comes back when the number goes up again.
 *
 * No dependencies and no filesystem: deploy/host/config.mjs runs before
 * `npm install`, on whatever node the developer had.
 */

export const MUX_DEFAULTS = {
  slots: 10,
  panes: 8,
  workspaces: 5,
  lagSeconds: 4,
  slotTerminals: false,
  syncLayout: true,
  workspaceWord: 'epic',
  show: { lag: true, progress: true, notes: true, details: true, account: true },
  features: { keep: true, screens: true, groups: true, minimize: true, twice: true, windows: true, links: true, outbox: true },
};

/** The range each may be set to. Above these a box runs out of memory, not features. */
export const MUX_LIMITS = {
  slots: [1, 32],
  panes: [1, 16],
  workspaces: [1, 20],
  lagSeconds: [1, 600],
};

/** What workspaceWord may be: a word that needs no quoting anywhere it travels. */
export const MUX_WORD = /^[A-Za-z][A-Za-z0-9-]{0,19}$/;

/**
 * What is wrong with a `mux` value, as [dotted key, message] pairs. Empty when it
 * is fine. An unknown key is an error, because a typo here is a limit that silently
 * stays at its default.
 */
export function muxErrors(mux, at = 'mux') {
  if (mux === undefined) return [];
  if (!mux || typeof mux !== 'object' || Array.isArray(mux)) return [[at, 'must be an object']];
  const errors = [];
  for (const key of Object.keys(mux)) {
    if (!(key in MUX_DEFAULTS)) {
      errors.push([`${at}.${key}`, `unknown key (known: ${Object.keys(MUX_DEFAULTS).join(', ')})`]);
    }
  }
  for (const [key, [lo, hi]] of Object.entries(MUX_LIMITS)) {
    if (mux[key] === undefined) continue;
    if (!Number.isInteger(mux[key]) || mux[key] < lo || mux[key] > hi) {
      errors.push([`${at}.${key}`, `must be a whole number from ${lo} to ${hi}. Got ${JSON.stringify(mux[key])}`]);
    }
  }
  const bool = (value, key) => {
    if (value !== undefined && typeof value !== 'boolean') errors.push([key, `must be true or false. Got ${JSON.stringify(value)}`]);
  };
  bool(mux.slotTerminals, `${at}.slotTerminals`);
  bool(mux.syncLayout, `${at}.syncLayout`);
  if (mux.workspaceWord !== undefined && !(typeof mux.workspaceWord === 'string' && MUX_WORD.test(mux.workspaceWord))) {
    errors.push([`${at}.workspaceWord`, `must be one word of up to 20 letters, digits and hyphens, starting with a letter. Got ${JSON.stringify(mux.workspaceWord)}`]);
  }
  for (const group of ['show', 'features']) {
    if (mux[group] === undefined) continue;
    if (!mux[group] || typeof mux[group] !== 'object' || Array.isArray(mux[group])) errors.push([`${at}.${group}`, 'must be an object']);
    else {
      for (const [key, value] of Object.entries(mux[group])) {
        if (key in MUX_DEFAULTS[group]) bool(value, `${at}.${group}.${key}`);
        else errors.push([`${at}.${group}.${key}`, `unknown key (known: ${Object.keys(MUX_DEFAULTS[group]).join(', ')})`]);
      }
    }
  }
  return errors;
}

/** The config's value over the defaults. */
export function resolveMux(mux) {
  const own = mux && typeof mux === 'object' ? mux : {};
  return {
    ...MUX_DEFAULTS, ...own,
    show: { ...MUX_DEFAULTS.show, ...(own.show || {}) },
    features: { ...MUX_DEFAULTS.features, ...(own.features || {}) },
  };
}
