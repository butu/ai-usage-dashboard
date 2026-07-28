#!/usr/bin/env bash
# Syntax-only gate: non-syntax module evaluation failures are expected outside GNOME Shell.
set -u

if ! command -v gjs >/dev/null 2>&1; then
    printf '%s\n' 'gjs is required for the GJS syntax check.' >&2
    exit 1
fi

for module in extension.js prefs.js nodeResolver.js; do
    output=$(gjs -m "$module" 2>&1)
    status=$?

    if [[ "$output" == *SyntaxError* ]]; then
        printf '%s\n' "Syntax error in $module:" >&2
        printf '%s\n' "$output" >&2
        exit 1
    fi

    if [[ $status -ne 0 ]]; then
        printf '%s\n' "Syntax parsed: $module (runtime imports are intentionally not validated outside GNOME Shell)."
    else
        printf '%s\n' "Syntax parsed: $module"
    fi
done
