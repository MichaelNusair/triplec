# Host mode

TripleC on a Linux VM that already belongs to someone — typically a developer's
own dev VM, with no public IP, reached through the VM's private HTTPS proxy from a
laptop on the VPN, or through a tailnet from a phone. TripleC runs as that
developer and drives the same `claude` they use over SSH, in the repositories,
hooks and git setup the VM already has.

The AWS deployment ([DEPLOY.md](DEPLOY.md)) builds a machine around TripleC. Host
mode adds TripleC to a machine that has a life of its own. Installing it is
[deploy/host/README.md](../deploy/host/README.md); this page is what is different
once it runs, and how to prove it conforms.

Read [SECURITY.md, *Host mode on a developer VM*](SECURITY.md#host-mode-on-a-developer-vm)
first. Anyone past TripleC's login is the developer, on that VM's network.

## What changes

| | AWS deployment | Host mode |
| --- | --- | --- |
| Installed by | `deploy.sh` + `bootstrap.sh`, as root, once per instance | `deploy/host/install.sh`, as the developer, any number of times |
| Runs as | `coder` | the developer (`TRIPLEC_MODE=host`, `WORKSPACE_USER`, `HOME`) |
| Claude home | `/workspace/claude` | the developer's `~/.claude` and `~/.claude.json` |
| Projects | every directory under `/workspace/projects` | an explicit registry, `projects: [{name, path}]` |
| Claude provider | Bedrock, via the instance role | `claude.authMode`: `login` (the developer's `claude /login`), `vertex`, `apiKey` or `bedrock` |
| Default model | the Bedrock id in `defaultModel` | none — the CLI's own default — unless `defaultModel` is set |
| Default permission mode | `bypassPermissions` | `manual` or `acceptEdits`, with approvals relayed to the chat |
| CLI's PATH | the unit's | the developer's login shell's (Homebrew, `~/.local/bin`, `~/go/bin`, …) |
| Secrets | AWS Secrets Manager | `~/.config/triplec/secrets.env` (0600), or the environment |
| Git credentials | a PAT from Secrets Manager | the VM's own `gh` login or SSH key |
| In front | ALB → nginx on :8080 | the VM's own HTTPS proxy → one nginx site on `127.0.0.1:8080`; or Tailscale Serve → the app port |
| Login | `password` or `oidc` (ALB) | `password`, and/or `trusted-header` (Tailscale identity) |
| Features | all | flags: `editor voice polish push mux admin retire browser` |
| How much of the Mux | `mux` in the config: 10 slots, 8 panes, 5 workspaces by default | the same `mux` key; a project's `slots.count` may lower its own slots, not raise them past `mux.slots` |

Nothing on the AWS deployment changes: with `TRIPLEC_MODE` unset every default is
the one it always had, and `chat-service/host.js` is the only file that knows both.

## Running

**Claude.** In `login` mode the service sets no provider variable at all — it
removes any it inherited — and passes no `--model` unless `defaultModel` is set, so
a chat runs exactly as `claude` does in the developer's terminal. The CLI is driven
headless (`--print --input-format stream-json`), which works with `claude /login`
credentials the same way it does with an API key. Whether an organisation's
agreement with Anthropic covers that use of a subscription login is a question
for that organisation; `apiKey` and `vertex` are there for when the answer is no.

**Permissions.** Every chat starts the CLI with `--permission-prompt-tool stdio`.
In any mode that asks, the CLI then sends a `control_request` (`can_use_tool`) on
stdout instead of refusing, and the service relays it to every device attached to
that chat as an approve/deny card — and as a push notification, with push on. The
first answer is written back as a `control_response`; the others are told it was
answered. An interrupt withdraws the question. Requests and decisions are audited.
Verified against Claude Code 2.1.312: `manual` (which the CLI reports as
`default`) asks for a shell command that writes, approve runs it, deny blocks it
with the message the model is shown.

That relay is the chat's. A terminal pane in the Mux — what a new pane opens — is the
interactive CLI itself, started by `cc` as `claude` in the slot's tmux session with
no flags, so it takes the developer's own settings and asks for approval in the
terminal, exactly as it does over SSH.

**Hooks and settings.** The CLI is run unmodified — no `--settings`,
`--setting-sources`, `--mcp-config` or `--bare` — with the developer's `HOME`, so it
loads the same user, project and local settings, hooks, skills and MCP servers as
over SSH. Hooks run under every permission mode, `bypassPermissions` included:
verified with a project `PreToolUse` hook that exits 2, which blocked a `Write` in
`bypassPermissions` and surfaced the hook's own message.

**Slots.** A registered project gets `slots.count` worktrees (at most `mux.slots`,
ten by default) under `.claude/worktrees/slot-N`, each on a branch of that name.
`slots.postCreate` is a shell command run once in a newly created slot — install
dependencies, so the repository's commit hooks can run there — in the background
and one slot at a time per project. Opening a slot waits for it; a failure is shown
in the mux pane with the end of its output, and the slot stays usable. A slot
removed from under TripleC (a reaper for idle worktrees, a `git worktree remove`) is
recreated the next time it is opened, from its branch, and its past conversations
stay listed throughout. No git call TripleC makes passes `--depth`, `--deepen` or
`--unshallow`: a shallow clone stays shallow.

**Registry.** With `projects` set, those are the only projects. Creating or cloning
a registered name uses its declared path. Creating or cloning a new name from the
app makes it in `projectsRoot` and adds it to the registry: to `projects.json`,
which the service reads, and to `config.json` beside it, so the next install or
upgrade keeps it. With `retire` off there is no route that deletes a directory at
all.

**Limits.** `maxLiveSessions` (default 8) caps the `claude` processes the service
runs; joining a live chat never counts against it, and a new one past it is refused
with a message saying so. The admin page shows memory per session.

**Connections.** The service binds loopback only, and refuses anything else unless
`allowPublicBind` is set. It serves the app under `/chat/` and redirects the bare
root itself — to the Mux, `/chat/mux`, or to the chat list with `features.mux` off —
so it works whether or not nginx is in front. Cookies are `Secure` behind any TLS
proxy that says `X-Forwarded-Proto: https` from loopback.
Every chat socket gets an application ping every 25 seconds, which the page
watches: after 75 seconds of silence it reconnects and reattaches, which replays
anything it missed — so a turn that is quiet for longer than a proxy's idle
timeout still shows its end.

**From a phone.** Point Tailscale Serve at the app port —
`tailscale serve --bg --https=443 http://127.0.0.1:9997` — and set `auth.mode`
to `trusted-header` with the owner's tailnet login in
`auth.trustedHeader.allowedEmails`. Serve adds `Tailscale-User-Login` (with
`-Name` and `-Profile-Pic`) for requests from tailnet users — including users of
other tailnets the device has been shared with, which is why the allowlist is what
decides — strips any copy a client sent, and adds none for Funnel or for tagged
devices, which therefore cannot sign in this way (checked against Tailscale's Serve
documentation, 2026-10-29). The
service believes the header only from a socket owned by `tailscaled` (uid 0) — see
[SECURITY.md](SECURITY.md#trusted-header-host-mode-over-a-tailnet). The PWA and
push work on any HTTPS origin, so both the proxy hostname and the tailnet hostname
can be installed.

**Browser.** `features.browser` is on unless the config sets it to `false`: the browser
is part of TripleC, and turning it off removes its service. `triplec-browser.service`
runs a real Chrome on a virtual screen — the VM's own Chrome or Chromium if it has one,
otherwise Google Chrome from Google's package on amd64, or on arm64, for which Google
publishes no Chrome package, Chrome for Testing's current Stable build under
`installDir/chrome-for-testing`, refreshed by every install — and the mux's **Browser** link shows it in a pane —
tabs, address bar, extensions and a profile kept in `stateDir/browser/profile`. The
screen is resized to whoever is looking, so a phone gets a phone-shaped browser. The
picture is streamed as H.264
video (ffmpeg on the VM, WebCodecs in the page), so scrolling a full page runs at 30
frames a second at a few megabits — or 60, with `browser.fps`, which also shows a
scroll sooner, for about 1.6 cores instead of one. Both the browser's unit and the
chat service (which runs the encoder) get ten times the default CPU share
(`CPUWeight=1000`; see *A busy box* below), so when the box is busy the picture keeps its frame rate and the
terminals and the editor wait instead; a browser without WebCodecs falls back to VNC's
own picture, and `?vnc` on the page's address forces that. `browser.scale` sets how
many screen pixels Chrome draws per CSS pixel: 1 (the
default) scrolls smoothly, 2 is sharp on a high-DPI display but scrolls at about a
third of the rate, because every frame carries four times the pixels. There is no bar around it: Ctrl/⌘+V carries the device's clipboard across, a
copy in the browser lands on the device's clipboard, ⌘ on a Mac is sent as Ctrl, and
a phone gets one floating ⌨ button for its keyboard. Chrome's DevTools listen on `127.0.0.1:9222`, so a
Claude on the VM can drive the same tabs you are watching — for example
`claude mcp add chrome -- npx chrome-devtools-mcp@latest --browser-url=http://127.0.0.1:9222`,
or Playwright's MCP server with `--cdp-endpoint http://127.0.0.1:9222`. Set
`browser.account` to a Google account's address and Chrome always opens in the profile
signed in as it — sign in once, in the pane, and every start after that (a restart, a
reboot, closing the last window) comes back to it. Restarting
the unit closes every open tab; the profile, and so every login, survives it.

**A busy box.** The chat unit carries ten times the default CPU share
(`CPUWeight=1000`), and the agents' sessions are the tmux unit's, so when the CPU is
short the page's requests are answered first and a build waits. It also carries `MemoryLow=1G`: when agents' builds and test
runs fill memory and the VM starts swapping, the kernel takes their pages before the
first gigabyte of the chat service's, so the server, and the `git` calls behind the
project list and the slots, answer in seconds rather than waiting on swap. A load
average far above the core count with requests stuck pending is usually that, not CPU:
`cat /sys/fs/cgroup/system.slice/triplec-chat.service/{cpu,io,memory}.pressure` says
which. When a read is still out after four seconds the Mux says so at the bottom of the
screen, and why, from `GET /api/load`: the machine's CPU, memory and disk pressure,
sampled every two seconds and answered from memory, so it still answers when the
rest of the server is slow (`chat-service/load.js`).

**Logs.** Both units log to the journal (`journalctl -u triplec-chat`). Audit
events are single JSON lines starting `{"audit":"triplec"`; a log agent that ships
the journal or syslog ships them with no further configuration.

## Conformance

```bash
scripts/host-conformance.sh                       # the installed system, read-only
scripts/host-conformance.sh --live --exercise     # plus a real chat, the relay, and a slot removed and recreated
scripts/host-conformance.sh --static              # no install needed; what CI runs
```

One line per requirement ID with `PASS` or `FAIL`, exit 0 only when nothing failed.
`--expect-tools "claude node go"` names the commands that must resolve on the
login-shell PATH; `--public-url https://…` also checks the address the VM's proxy
serves. The same requirements are covered without a VM by
`chat-service/host-test.js` (part of `npm test`) and, for the installer, by
`deploy/host/test/container-test.sh` in an Ubuntu 24.04 container.

Two checks need a person, and the script says what is left for one:

- **PWA and push.** Install the app on iOS and on Android over the tailnet, let a
  turn in a Mux terminal finish while the app is closed, and confirm the
  notification; then confirm a laptop session through the VM's proxy.
- **Permission prompts.** In a chat in `manual` mode, ask for something that
  writes; approve one request and deny another from a phone, and find both in the
  audit log.

And one is best done side by side: trigger an edit that a repository's own
`PreToolUse` hook blocks, once from a TripleC chat and once from `claude` over
SSH, and compare the two messages. They come from the same hook, so they should be
identical.

## What stays with the VM's owner

- **Running the installer.** A VM provisioned by cloud-init runs it once, at
  creation; TripleC's installer is a separate, repeatable step that belongs after
  boot (a post-boot unit, or by hand).
- **`claude /login`**, `gh auth login`, and joining a tailnet, all as the developer.
- **`slots.postCreate`** for each project — whatever a fresh checkout needs before
  it builds and its hooks pass.
- **Network reach.** Whether a VM that runs TripleC should also be able to reach
  production databases. TripleC cannot narrow it; see SECURITY.md.
- Optionally, exempting `.claude/worktrees/slot-*` from a worktree reaper. Not
  needed — a reaped slot comes back — but it saves re-running `postCreate`.
