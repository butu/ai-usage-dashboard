#!/usr/bin/env bash
set -euo pipefail

UUID="ai-usage-panel@jakob.local"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions"
TARGET="$EXT_DIR/$UUID"

mkdir -p "$EXT_DIR"

if [ -e "$TARGET" ] && [ ! -L "$TARGET" ]; then
    echo "Error: $TARGET already exists and is a real directory (not a symlink)." >&2
    echo "Refusing to overwrite it. Please remove or back it up manually." >&2
    exit 1
fi

if [ -L "$TARGET" ]; then
    rm "$TARGET"
fi

ln -s "$SRC_DIR" "$TARGET"
echo "Symlinked $SRC_DIR -> $TARGET"

if command -v glib-compile-schemas >/dev/null 2>&1; then
    glib-compile-schemas "$SRC_DIR/schemas"
    echo "Compiled GSettings schemas in $SRC_DIR/schemas"
else
    echo "Warning: glib-compile-schemas not found, skipping schema compilation." >&2
fi

if command -v gnome-extensions >/dev/null 2>&1; then
    if gnome-extensions enable "$UUID"; then
        echo "Enabled extension $UUID"
    else
        echo "Warning: could not enable $UUID via gnome-extensions (it may not be picked up yet)." >&2
    fi
else
    echo "Warning: gnome-extensions command not found, skipping enable step." >&2
fi

cat <<EOF

Note: On Wayland, GNOME Shell only rescans the extensions directory at
login, so a Logout/Login cycle may be required before the extension
becomes available or before code changes take effect.

For a faster dev loop without logging out, use a nested Shell session:

    dbus-run-session gnome-shell --nested --wayland

Then check logs with:

    journalctl --user -f | grep -i -E 'ai-usage|gjs|gnome-shell'
EOF
