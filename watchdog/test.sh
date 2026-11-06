#!/usr/bin/env bash
# Self-test for fleet-watchdog.sh with stubbed curl, systemctl, sudo and journalctl. Run: bash watchdog/test.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
mkdir -p "$t/bin" "$t/state"
# Stubs: health comes from files; every call is logged.
cat > "$t/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "$T/calls"
case "$*" in
  *fleetd.sock*) [ -e "$T/fleetd-down" ] && { printf 000; exit 7; }; printf 410 ;;
  *11434*) [ -e "$T/router-down" ] && { printf 000; exit 7; }; printf 401 ;;
  *) : ;;
esac
EOF
cat > "$t/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "$T/calls"
case "$*" in *is-active*) [ ! -e "$T/rc-down" ] ;; *) true ;; esac
EOF
printf '#!/usr/bin/env bash\necho "sudo $*" >> "$T/calls"\nshift; "$@"\n' > "$t/bin/sudo"
printf '#!/usr/bin/env bash\necho "log line"\n' > "$t/bin/journalctl"
chmod +x "$t/bin/"*
echo k > "$t/key"
run() { T=$t PATH="$t/bin:$PATH" WORKER_URL=https://w.example WATCHDOG_KEY_FILE=$t/key WATCHDOG_STATE=$t/state \
  FLEET_WATCHDOG_CONF=/nonexistent WATCHDOG_NOW=$1 bash "$here/fleet-watchdog.sh" 2>/dev/null; }
calls() { grep -c -- "$1" "$t/calls" || true; }
fail() { echo "FAIL: $*"; exit 1; }

: > "$t/calls"; run 1000
[ "$(calls /watchdog/beat)" = 1 ] || fail "first run beats"
[ "$(calls restart)" = 0 ] || fail "healthy: no restart"
[ "$(calls /watchdog/alert)" = 0 ] || fail "healthy: no alert"

: > "$t/calls"; run 1100
[ "$(calls /watchdog/beat)" = 0 ] || fail "no beat within 5 min"

touch "$t/fleetd-down"
for n in 1 2 3; do run $((1100 + n)); done
[ "$(calls 'sudo -n systemctl --user -M fleet@ restart fleetd.service')" = 3 ] || fail "three restarts"
[ "$(calls /watchdog/alert)" = 0 ] || fail "no alert while restarting"
run 1110; run 1111
[ "$(calls 'sudo -n systemctl --user -M fleet@ restart fleetd.service')" = 3 ] || fail "gives up after three"
[ "$(calls /watchdog/alert)" = 1 ] || fail "exactly one alert per incident"
grep -q '"state":"open"' "$t/calls" || fail "alert is open"

rm "$t/fleetd-down"; : > "$t/calls"; run 1200; run 1201
[ "$(calls /watchdog/alert)" = 1 ] || fail "one recovery message"
grep -q '"state":"resolved"' "$t/calls" || fail "recovery is resolved"

touch "$t/fleetd-down"; : > "$t/calls"; run 1900
[ "$(calls 'sudo -n systemctl --user -M fleet@ restart fleetd.service')" = 1 ] || fail "window expired: restarts again"
rm "$t/fleetd-down"

touch "$t/router-down" "$t/rc-down"; : > "$t/calls"; run 2300
[ "$(calls 'systemctl --user restart llama-server-router.service')" = 1 ] || fail "router restart"
[ "$(calls 'systemctl --user restart fleet-rc.service')" = 1 ] || fail "rc restart"
[ "$(calls /watchdog/beat)" = 1 ] || fail "beat after 5 min"
echo "watchdog self-test: pass"
