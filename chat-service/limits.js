/**
 * How much of the Mux this deployment offers — slots per project, panes,
 * workspaces per repository — whether slots are opened by people, whether devices
 * share one layout, which messages it shows, and which of its optional parts it has. The `mux` key of the deployment's config, whose
 * defaults and bounds are scripts/mux-config.mjs; it reaches this service as
 * the TRIPLEC_MUX_* variables below (bootstrap.sh on
 * AWS, deploy/host/config.mjs on a host install).
 *
 * The bounds are repeated here rather than imported, because this directory is what
 * ships as the service and scripts/ is not always beside it. mux-test.js asserts the
 * two agree. A value out of range or not a number falls back to the default with a
 * line in the journal: the config's own validation is where a bad value is refused,
 * and a service that would not start over a slot count is worse than one with ten.
 */

export const DEFAULTS = {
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
// What a workspace is called where people read it. One plain word: it travels in a
// systemd unit, a shell assignment and an HTML attribute, and is quoted in none.
export const WORD = /^[A-Za-z][A-Za-z0-9-]{0,19}$/;
export const BOUNDS = { slots: [1, 32], panes: [1, 16], workspaces: [1, 20], lagSeconds: [1, 600] };

const ENV = {
  slots: 'TRIPLEC_MUX_SLOTS',
  panes: 'TRIPLEC_MUX_PANES',
  workspaces: 'TRIPLEC_MUX_WORKSPACES',
  lagSeconds: 'TRIPLEC_MUX_LAG_SECONDS',
};

function readFlag(env, name, fallback, log) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  log(`${name}=${JSON.stringify(raw)} is not true or false; using ${fallback}`);
  return fallback;
}

export function readLimits(env = process.env, log = console.warn) {
  const out = {};
  for (const [key, name] of Object.entries(ENV)) {
    const raw = env[name];
    const [lo, hi] = BOUNDS[key];
    if (raw === undefined || raw === '') {
      out[key] = DEFAULTS[key];
      continue;
    }
    const n = Number(raw);
    if (Number.isInteger(n) && n >= lo && n <= hi) {
      out[key] = n;
    } else {
      log(`${name}=${JSON.stringify(raw)} is not a whole number from ${lo} to ${hi}; using ${DEFAULTS[key]}`);
      out[key] = DEFAULTS[key];
    }
  }
  out.slotTerminals = readFlag(env, 'TRIPLEC_MUX_SLOT_TERMINALS', DEFAULTS.slotTerminals, log);
  out.syncLayout = readFlag(env, 'TRIPLEC_MUX_SYNC_LAYOUT', DEFAULTS.syncLayout, log);
  const word = env.TRIPLEC_MUX_WORKSPACE_WORD;
  if (word === undefined || word === '') out.workspaceWord = DEFAULTS.workspaceWord;
  else if (WORD.test(word)) out.workspaceWord = word;
  else {
    log(`TRIPLEC_MUX_WORKSPACE_WORD=${JSON.stringify(word)} is not one word of letters, digits and hyphens; using ${DEFAULTS.workspaceWord}`);
    out.workspaceWord = DEFAULTS.workspaceWord;
  }
  out.show = Object.fromEntries(Object.entries(DEFAULTS.show).map(([key, fallback]) => [
    key, readFlag(env, `TRIPLEC_MUX_SHOW_${key.toUpperCase()}`, fallback, log),
  ]));
  out.features = Object.fromEntries(Object.entries(DEFAULTS.features).map(([key, fallback]) => [
    key, readFlag(env, `TRIPLEC_MUX_FEATURE_${key.toUpperCase()}`, fallback, log),
  ]));
  return out;
}

export const LIMITS = readLimits();

/**
 * The word for a workspace in the forms a sentence needs: "epic", "epics", "Epic",
 * "an epic". mux.js has the same four lines for the page.
 */
export function workspaceWords(word = LIMITS.workspaceWord) {
  const an = `${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}`;
  return { one: word, many: `${word}s`, One: word[0].toUpperCase() + word.slice(1), an, An: `A${an.slice(1)}` };
}

/** The Mux page's <meta name="limits">, filled in when the page is served. */
export function applyLimits(html, limits = LIMITS) {
  const value = [
    ...['slots', 'panes', 'workspaces', 'lagSeconds'].filter((k) => limits[k] !== undefined).map((k) => `${k}=${limits[k]}`),
    ...(limits.slotTerminals === undefined ? [] : [`slotTerminals=${Number(limits.slotTerminals)}`]),
    ...(limits.syncLayout === undefined ? [] : [`syncLayout=${Number(limits.syncLayout)}`]),
    ...(limits.workspaceWord && WORD.test(limits.workspaceWord) ? [`workspaceWord=${limits.workspaceWord}`] : []),
    ...Object.entries(limits.show || {}).map(([k, on]) => `show.${k}=${Number(on)}`),
    ...Object.entries(limits.features || {}).map(([k, on]) => `features.${k}=${Number(on)}`),
  ].join(' ');
  return html.replace(/(<meta name="limits" content=")([^"]*)(")/i, (_, before, _c, after) => `${before}${value}${after}`);
}
