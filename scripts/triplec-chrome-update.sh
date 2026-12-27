#!/bin/bash
#
# triplec-chrome-update — keep the Browser pane's Chrome on the latest Stable.
#
# Run by triplec-chrome-update.timer every 15 minutes. Two halves, because on Linux
# a Chrome that has been upgraded goes on running the version it started with:
#
#   install   once an hour, ask Google's own apt repository for a newer
#             google-chrome-stable and install it. Ubuntu's unattended-upgrades only
#             takes Ubuntu's packages, so nothing else on a VM does this. A held
#             package (`apt-mark hold`) stays held. Chromium and Chrome for Testing
#             (arm64) are upgraded elsewhere: by the distribution, and by install.sh.
#   restart   when the running Chrome is older than the installed one, restart it with
#             its tabs, once nobody has used it for 15 minutes: no key or pointer from
#             a Browser pane (chat-service/browser.js touches `used`), and nothing
#             asked over DevTools, which is a Claude at work in it. Until then it waits
#             for the next run.
#
# Settings, from the unit's environment: BROWSER_RUN_DIR, BROWSER_PROFILE,
# BROWSER_DEBUG_PORT and BROWSER_CHROME, as in triplec-browser.sh.
set -u

RUN="${BROWSER_RUN_DIR:?BROWSER_RUN_DIR is not set}"
PROFILE="${BROWSER_PROFILE:?BROWSER_PROFILE is not set}"
PORT="${BROWSER_DEBUG_PORT:-9222}"
SOURCES="${CHROME_SOURCES_DIR:-/etc/apt/sources.list.d}"
STATE="$(dirname "$PROFILE")"
CHECK_MINUTES=60
IDLE_MINUTES=15
CHROME="${BROWSER_CHROME:-}"
if [ -z "$CHROME" ]; then
  for c in google-chrome google-chrome-stable chromium chromium-browser; do
    if command -v "$c" >/dev/null 2>&1; then CHROME="$(command -v "$c")"; break; fi
  done
fi
[ -n "$CHROME" ] || { echo "no Chrome or Chromium on PATH" >&2; exit 1; }
mkdir -p "$STATE"

FAILED=0
as_root() { sudo -n env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 "$@"; }

# --- install ---
source_file="$(grep -lsE 'dl\.google\.com/linux/chrome' "$SOURCES"/*.sources "$SOURCES"/*.list 2>/dev/null | head -n 1)"
if [ -z "${BROWSER_CHROME:-}" ] && [ -n "$source_file" ] \
  && [ -z "$(find "$STATE/chrome-checked" -mmin "-$CHECK_MINUTES" 2>/dev/null)" ]; then
  # Only Google's list is refreshed, so this is one small request and touches no other
  # repository. The lock timeout is for an apt that is already running.
  if as_root apt-get -qq -o DPkg::Lock::Timeout=120 -o Dir::Etc::sourcelist="$source_file" \
      -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0 update \
    && as_root apt-get -qq -y -o DPkg::Lock::Timeout=120 -o Dpkg::Options::=--force-confold \
      install --only-upgrade google-chrome-stable; then
    touch "$STATE/chrome-checked"
  else
    echo "could not upgrade google-chrome-stable; trying again on the next run" >&2
    FAILED=1
  fi
fi

# --- restart ---
version_in() { grep -oE '[0-9]+(\.[0-9]+){3}' | head -n 1; }
# Read before the version is asked for, which is itself a DevTools request.
devtools="$(ss -Htin state established "( sport = :$PORT )" 2>/dev/null)"
running="$(curl -fsS --max-time 5 "http://127.0.0.1:$PORT/json/version" 2>/dev/null | grep '"Browser"' | version_in)"
installed="$("$CHROME" --version 2>/dev/null | version_in)"
[ -n "$running" ] && [ -n "$installed" ] || exit "$FAILED"
[ "$running" = "$installed" ] && exit "$FAILED"

if [ -n "$(find "$RUN/used" -mmin "-$IDLE_MINUTES" 2>/dev/null)" ]; then
  echo "Chrome $installed is installed; $running is in use in a Browser pane, so it waits"
  exit "$FAILED"
fi
# lastrcv: milliseconds since that client last sent anything. A session keeps its
# connection open long after its last call, so being connected is not being in use.
for ms in $(grep -oE 'lastrcv:[0-9]+' <<<"$devtools" | cut -d: -f2); do
  if [ "$ms" -lt $((IDLE_MINUTES * 60000)) ]; then
    echo "Chrome $installed is installed; $running is being driven over DevTools, so it waits"
    exit "$FAILED"
  fi
done

echo "restarting Chrome: $running -> $installed"
: >"$STATE/restore-tabs" # the launcher takes this as "open what was open"
pid="$(readlink "$PROFILE/SingletonLock" 2>/dev/null)"; pid="${pid##*-}"
if [ -e "$RUN/restores-tabs" ] && [[ "$pid" =~ ^[0-9]+$ ]] && kill -TERM "$pid" 2>/dev/null; then
  : # the launcher starts it again, and the screen and its viewers stay
else
  # A launcher from before restore-tabs, or no pid to be found: the whole service.
  sudo -n systemctl restart triplec-browser.service || exit 1
fi
exit "$FAILED"
