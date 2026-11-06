#!/usr/bin/env bash
# The fleet watchdog (STEP-5-PLAN item 7). Runs once per timer tick as the owner, outside the fleet.
# systemd already restarts crashed units; this catches hung ones, alerts through the Worker on its own
# key, and sends the heartbeat the Worker's cron watches. It runs only the fixed commands below.
set -u

CONF=${FLEET_WATCHDOG_CONF:-$HOME/.config/fleet/watchdog.env}
# shellcheck disable=SC1090
[ -r "$CONF" ] && . "$CONF"
WORKER_URL=${WORKER_URL:-}
KEY_FILE=${WATCHDOG_KEY_FILE:-$HOME/.config/fleet/watchdog.key}
STATE=${WATCHDOG_STATE:-$HOME/.cache/fleet/watchdog}
FLEETD_SOCK=${FLEETD_SOCK:-/home/fleet/run/fleetd.sock}
ROUTER_URL=${ROUTER_URL:-http://127.0.0.1:11434/status}
BEAT_EVERY=${BEAT_EVERY:-300}          # seconds (owner, 2026-11-05: 5 min; the Worker alerts after 15)
MAX_RESTARTS=${MAX_RESTARTS:-3}        # per service per RESTART_WINDOW, then stop and alert
RESTART_WINDOW=${RESTART_WINDOW:-600}
NOW=${WATCHDOG_NOW:-$(date +%s)}
mkdir -p "$STATE"

log() { echo "fleet-watchdog: $*" >&2; }

post() {   # post <path> <json>; best effort, never fails the run
  [ -n "$WORKER_URL" ] && [ -r "$KEY_FILE" ] || { log "no Worker configured; would post $1 $2"; return 0; }
  curl -s -m 10 -o /dev/null -X POST "$WORKER_URL$1" \
    -H "Authorization: Bearer $(tr -d '\n' < "$KEY_FILE")" -H 'Content-Type: application/json' -d "$2" \
    || log "post $1 failed"
}

json_str() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n' ' '; }

alert() {  # alert <service> <open|resolved> <text>; one alert per incident, one recovery message
  local f="$STATE/$1.incident"
  if [ "$2" = open ]; then
    [ -e "$f" ] && return 0
    echo "$NOW" > "$f"
  else
    [ -e "$f" ] || return 0
    rm -f "$f"
  fi
  log "$1 $2: $3"
  post /watchdog/alert "{\"service\":\"$1\",\"state\":\"$2\",\"text\":\"$(json_str "$3")\",\"at\":$NOW}"
}

may_restart() {  # true when <service> has had fewer than MAX_RESTARTS within RESTART_WINDOW; records this one
  local f="$STATE/$1.restarts" n=0 t
  touch "$f"
  : > "$f.new"
  while read -r t; do
    [ $((NOW - t)) -lt "$RESTART_WINDOW" ] && { echo "$t" >> "$f.new"; n=$((n + 1)); }
  done < "$f"
  mv "$f.new" "$f"
  [ "$n" -lt "$MAX_RESTARTS" ] || return 1
  echo "$NOW" >> "$f"
}

check() {  # check <service> <probe cmd> <restart cmd> <log cmd>
  local svc=$1 probe=$2 restart=$3 logs=$4
  if eval "$probe"; then
    alert "$svc" resolved "$svc is healthy again"
    return 0
  fi
  if may_restart "$svc"; then
    log "$svc unhealthy; restarting"
    eval "$restart" || log "$svc restart command failed"
  else
    alert "$svc" open "$svc is unhealthy and was restarted $MAX_RESTARTS times in $((RESTART_WINDOW / 60)) min; giving up. Last log lines: $(eval "$logs" 2>&1 | tail -n 5)"
  fi
}

# Any HTTP answer counts as alive: fleetd answers 410 to an unattached status, the router 401 without a key.
fleetd_probe="code=\$(curl -s -m 5 --unix-socket '$FLEETD_SOCK' -X POST http://fleetd/v1/status -d '{}' -o /dev/null -w '%{http_code}'); [ \"\${code:-000}\" != 000 ]"
router_probe="code=\$(curl -s -m 5 -o /dev/null -w '%{http_code}' '$ROUTER_URL'); [ \"\${code:-000}\" != 000 ]"
rc_probe="systemctl --user is-active --quiet fleet-rc.service"

check fleetd "$fleetd_probe" "sudo -n systemctl --user -M fleet@ restart fleetd.service" \
  "sudo -n journalctl _UID=$(id -u fleet) _SYSTEMD_USER_UNIT=fleetd.service -n 20 --no-pager"
check router "$router_probe" "systemctl --user restart llama-server-router.service" \
  "journalctl --user -u llama-server-router.service -n 20 --no-pager"
[ "${RC_ENABLED:-1}" = 1 ] && check rc "$rc_probe" "systemctl --user restart fleet-rc.service" \
  "journalctl --user -u fleet-rc.service -n 20 --no-pager"

last=$(cat "$STATE/last-beat" 2>/dev/null || echo 0)
if [ $((NOW - last)) -ge "$BEAT_EVERY" ]; then
  post /watchdog/beat "{\"at\":$NOW}"
  echo "$NOW" > "$STATE/last-beat"
fi
exit 0
