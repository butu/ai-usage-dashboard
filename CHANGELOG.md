# Changelog

## [0.2.1] – 2026-07-28 (metadata `version: 3`)
- Fix: opencode go wertete die 5h/7d/30d-Fenster als **gleitend** (`jetzt − N Tage`) aus. opencode go rechnet aber **kalender-aligned** (wöchentlich Reset Montag 00:00 UTC, monatlich 1. des Monats 00:00 UTC). Dadurch zählte die Vorwochen-Nutzung im gleitenden Fenster weiter und das Wochenlimit wurde mit ~99 % statt ~0 % angezeigt. Fenster-Starts werden jetzt korrekt auf die opencode-eigenen UTC-Grenzen gesetzt (`collector/providers/opencode-go.js`).
- Robustheit opencode go: DB-Pfad wird jetzt über `$OPENCODE_DATA_DIR` / `$XDG_DATA_HOME/opencode` / `~/.local/share/opencode` gesucht (statt nur hartkodiertem Default), und die SQLite-Abfrage fällt von `python3` auf `python` zurück. Klarere Fehlermeldungen bei „DB nicht gefunden" bzw. „python3/python fehlt" — relevant für Rechner, auf denen das Binary anders heißt oder opencode einen abweichenden Datenordner nutzt.

## [0.2.0] – 2026-07-27 (metadata `version: 2`)
- Fix: Claude-Login bindet den Token jetzt über `claude.ai` an die Abo-Org (statt HTTP 429 / dauerhaft 0 %).
- Fix: „Aktualisieren" im Panel-Menü gibt sichtbares Feedback.
- Claude-Login auf Copy-Paste-Code-Flow umgestellt; Fremd-Token-Fallbacks entfernt.

## [0.1.0] – Erstveröffentlichung (metadata `version: 1`)
- Panel-Extension für Claude, Gemini, OpenAI (privat/firma), Z.ai und opencode go mit eigenem Credential-Store.
