/*
 * The Mux's task manager: a drawer listing the terminal sessions on this box, with
 * a button to put one in a pane and to end one or all of them, and behind a switch what
 * Chrome and the system's services are using. The box page's Terminal
 * section, reachable without leaving the panes: the list itself, its numbers and the
 * rules for ending things are terminals.js, which both pages share.
 *
 * Closed until asked for, and while it is closed it asks the server nothing: an
 * overview costs a `ps` and a tmux call, and this page is open all day.
 *
 * A file of its own, loaded after mux.js, so an error here costs the drawer and not
 * the Mux.
 */
(() => {
  const $ = (sel) => document.querySelector(sel);
  const drawer = $('#mux-tasks');
  const opener = $('#mux-tasks-open');
  if (!drawer || !opener) return;
  const T = window.Terminals;
  const note = $('#mux-tasks-note');
  const endAllBtn = $('#mux-tasks-end-all');
  const POLL_MS = 2000;

  let open = false;
  let timer = null;
  let loading = null;
  let ending = false;

  const draw = T.terminalList($('#mux-tasks-list'), {
    onEnd: (s) => ended(() => T.endOne('tmux', s.name, T.sessionLabel(s), T.doing(s))),
    onOpen: window.muxOpenSession && ((s) => {
      setOpen(false);
      window.muxOpenSession(s.name);
    }),
  });

  const SYSTEM_KEY = 'triplec-tasks-system';
  const systemSwitch = $('#mux-tasks-system');
  const systemBox = $('#mux-tasks-system-list');
  const drawSystem = T.systemList(systemBox);
  // Storage can be refused (private windows); then the switch just is not remembered.
  try { systemSwitch.checked = localStorage.getItem(SYSTEM_KEY) === '1'; } catch {}
  const showSystem = () => systemBox.classList.toggle('hidden', !systemSwitch.checked);
  showSystem();
  systemSwitch.addEventListener('change', () => {
    showSystem();
    try { localStorage.setItem(SYSTEM_KEY, systemSwitch.checked ? '1' : '0'); } catch {}
  });

  function render(data) {
    const cpu = draw(data);
    drawSystem(cpu); // hidden or not, so the switch has something to show at once
    const sessions = data.surfaces.tmux;
    const total = sessions.reduce((sum, s) => sum + (s.rssKb || 0), 0);
    const box = cpu.box == null ? '' : ` of ${T.percent(cpu.box)} in use`;
    note.textContent = sessions.length
      ? `${sessions.length} terminal${sessions.length === 1 ? '' : 's'} · CPU ${T.percent(cpu.terminals)}${box} · ${T.size(total)}`
      : '';
    note.title = cpu.box == null ? '' : 'What the terminals use, of what the whole machine is using. 100% is every core.';
    const n = T.SURFACES.tmux.targets(sessions).length;
    endAllBtn.textContent = `End all ${n}`;
    // With one, its own button does the same thing.
    endAllBtn.classList.toggle('hidden', n < 2);
  }

  /** One read at a time: on a loaded box one can outlast the interval. */
  function refresh() {
    loading ||= T.overview()
      .then(render)
      .catch((err) => { note.textContent = `Couldn't load: ${err.message}`; })
      .finally(() => { loading = null; });
    return loading;
  }

  /** Runs one of terminals.js's endings, then shows what is left and what went wrong. */
  async function ended(end) {
    if (ending) return;
    ending = true;
    try {
      const result = await end();
      if (!result) return;
      await loading; // a read begun before the kill would still list it
      await refresh();
      if (result.error) note.textContent = result.error;
    } catch (err) {
      note.textContent = err.message;
    } finally {
      ending = false;
    }
  }

  function setOpen(next) {
    if (open === next) return;
    open = next;
    // On a phone the button is inside the sidebar's own drawer; one at a time.
    if (open) $('#mux-scrim')?.click();
    document.body.classList.toggle('tasks-open', open);
    opener.setAttribute('aria-expanded', String(open));
    drawer.inert = !open;
    clearInterval(timer);
    if (open) {
      refresh().then(() => setTimeout(() => { if (open && !ending) refresh(); }, T.FIRST_CPU_MS));
      timer = setInterval(() => { if (document.visibilityState === 'visible' && !ending) refresh(); }, POLL_MS);
      $('#mux-tasks-close').focus();
    } else {
      opener.focus();
    }
  }

  opener.addEventListener('click', () => setOpen(!open));
  $('#mux-tasks-close').addEventListener('click', () => setOpen(false));
  $('#mux-tasks-scrim').addEventListener('click', () => setOpen(false));
  endAllBtn.addEventListener('click', () => ended(() => T.endAll('tmux')));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) setOpen(false); });
})();
