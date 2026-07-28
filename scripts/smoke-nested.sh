#!/usr/bin/env bash
# Nested-shell smoke test for ai-usage-panel.
# Starts a nested GNOME Shell with a REALISTIC session env (PATH without nvm),
# enables the extension, and verifies: ACTIVE state, no JS errors, and that the
# collector subprocess ran (state.json generatedAt changes).
#
# Usage: scripts/smoke-nested.sh [hold_seconds]   (default hold: 60)
set -u
UUID="ai-usage-panel@jakob.local"
HOLD="${1:-60}"
LOG=/tmp/opencode/nested-shell-smoke.log
STATE="$HOME/.cache/ai-usage-panel/state.json"
READY=/tmp/opencode/nested-smoke-ready
mkdir -p /tmp/opencode
rm -f "$READY"
: > "$LOG"

BEFORE=$(jq -r '.generatedAt // "none"' "$STATE" 2>/dev/null || echo "no-state")
echo "state.json generatedAt BEFORE: $BEFORE"

# Simulate the real gnome-shell session env: PATH without nvm
env PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    HOLD="$HOLD" READY="$READY" LOG="$LOG" UUID="$UUID" \
    dbus-run-session -- bash -c '
set -u
gnome-shell --nested --wayland >>"$LOG" 2>&1 &
SHELL_PID=$!
cleanup() {
    kill "$SHELL_PID" 2>/dev/null || true
    wait "$SHELL_PID" 2>/dev/null || true
}
trap cleanup EXIT

echo "== waiting for nested shell =="
UP=0
for i in $(seq 1 40); do
    if gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.gnome.Shell.Eval "true" >/dev/null 2>&1; then
        UP=1; echo "shell up after ${i}s"; break
    fi
    sleep 1
done
if [ "$UP" != "1" ]; then
    echo "FAIL: nested shell did not come up"; tail -30 "$LOG"; exit 1
fi

echo "== enable extension =="
gnome-extensions enable "$UUID" 2>&1
sleep 12   # initial collector run + monitor + reload abwarten

echo "== gdbus GetExtensionInfo =="
if ! INFO=$(gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
    --method org.gnome.Shell.Extensions.GetExtensionInfo "$UUID" 2>&1); then
    echo "$INFO"
    echo "FAIL: GetExtensionInfo call failed"
    exit 1
fi
echo "$INFO"
if ! printf '%s\n' "$INFO" | grep -Eq "state[^<]*<1(\.0)?>"; then
    echo "FAIL: GetExtensionInfo state is not active (expected '\''state'\'': <1> or <1.0>)"
    exit 1
fi
if ! printf '%s\n' "$INFO" | grep -Eq "enabled[^<]*<true>"; then
    echo "FAIL: GetExtensionInfo enabled is not true (expected '\''enabled'\'': <true>)"
    exit 1
fi

touch "$READY"
echo "== nested shell stays open ${HOLD}s for visual check =="
sleep "$HOLD"
'
RC=$?

echo "== inner exit: $RC =="
FAILED=0
if [ "$RC" -ne 0 ]; then
    echo "FAIL: nested inner session failed"
    FAILED=1
fi
AFTER=$(jq -r '.generatedAt // "none"' "$STATE" 2>/dev/null || echo "no-state")
echo "state.json generatedAt AFTER:  $AFTER"
if [ "$BEFORE" != "$AFTER" ] && [ "$AFTER" != "no-state" ]; then
    echo "OK: collector ran from inside gnome-shell (node resolver worked without nvm PATH)"
else
    echo "FAIL: state.json was NOT refreshed by the extension"
    FAILED=1
fi

echo "== JS errors in nested shell log =="
if grep -n "JS ERROR" "$LOG"; then
    echo "FAIL: JS errors present"
    FAILED=1
else
    echo "OK: no JS ERROR in log"
fi
echo "== resolver log line =="
grep "ai-usage-panel" "$LOG" | head -2 || echo "(keine resolver-Logzeile gefunden)"
exit "$FAILED"
