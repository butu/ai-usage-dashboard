# ADR 0001: Entkopplung Collector ↔ Extension über State-JSON

## Status

Akzeptiert (2026-07-22)

## Kontext

Die Extension soll Nutzungsdaten von 5 AI-Providern anzeigen. GNOME Shell (46, Wayland) läuft als Single-Mainloop-Prozess: synchrones I/O oder HTTP in `extension.js` friert die komplette Desktop-UI ein. Außerdem erzwingt Wayland einen Logout/Login-Zyklus zum Neuladen – enge Kopplung von Datensammlung und UI würde die Entwicklung stark bremsen.

## Entscheidung

1. **Collector-Prozess** (async via `Gio.Subprocess` aus der Extension gestartet, alternativ systemd-User-Timer) sammelt die Daten und schreibt atomar `~/.cache/ai-usage-panel/state.json`.
2. **Extension** ist ein „dummer“ Renderer: liest State-JSON, `Gio.FileMonitor` für Live-Updates, kein eigener Netzwerk-Code.
3. **Provider-Adapter** mit einheitlichem Interface:

   ```json
   {
     "generatedAt": "2026-07-22T15:30:00Z",
     "providers": [
       {
         "provider": "claude",
         "ok": true,
         "usedPercent": 42,
         "detail": "5h-Fenster",
         "resetsAt": "2026-07-22T18:00:00Z",
         "windows": [
           {"label": "5h", "percent": 14, "resetsAt": "2026-07-22T18:00:00Z"},
           {"label": "7d", "percent": 42, "resetsAt": "2026-07-27T15:00:00Z"}
         ],
         "note": null,
         "fetchedAt": "2026-07-22T15:30:00Z",
         "error": null,
         "stale": false
       }
     ]
   }
   ```

   `generatedAt` (top-level, Zeitpunkt des letzten Collector-Laufs) und `stale`
   (pro Provider-Eintrag, `true` wenn die letzte erfolgreiche Messung wegen
   eines fehlgeschlagenen Fetches weiterverwendet wird) sind seit Slice 2
   Teil des kanonischen Schemas. Die Extension toleriert auch ältere
   State-Dateien ohne diese Felder.

   `windows` (optional, Array von `{label, percent, resetsAt?, used?, limit?}`)
   und `note` (optional, string) sind seit Slice 3 Teil des Schemas und lösen
   die Aufschlüsselung von Multi-Fenster-/Multi-Modell-Kontingenten (claude,
   zai, openai: mehrere Zeitfenster; gemini: mehrere Modell-Buckets) als
   eigene UI-Elemente aus. `usedPercent` und `detail` bleiben Pflichtfelder
   für Panel-Label, `--stdout` und als Fallback: fehlt `windows` (z. B. bei
   `opencode-go` ohne Aktivität, oder in älteren State-Dateien/Demo-Daten),
   rendert die Extension stattdessen die bisherige `detail`-Textzeile.

4. Fehler eines Providers setzen nur dessen Eintrag auf `ok: false`/`error` – die anderen bleiben sichtbar (stale-Anzeige statt Totalausfall).
5. Secrets unter `~/.config/ai-usage-panel/` (0600), nicht im Extension-Code.
   Provider-Auth wird bevorzugt **read-only aus vorhandenen App-Stores**
   gelesen (opencode `~/.local/share/opencode/auth.json`, dessen Token
   opencode selbstständig refresht; `~/.claude/.credentials.json`;
   `~/.gemini/`) statt dupliziert zu werden; eine eigene Secret-Ablage unter
   `~/.config/ai-usage-panel/` kommt nur zum Einsatz, wenn ein Provider keinen
   solchen Store anbietet.

## Konsequenzen

- Collector ist separat testbar (`node collector.js --provider claude` → JSON auf stdout), ohne Shell-Neustart.
- UI-Entwicklung kann mit Demo-JSON arbeiten (Slice 1).
- Inoffizielle Provider-Endpoints können einzeln ersetzt/gefixt werden.
- Zusätzlicher Prozess-Overhead ist minimal (Refresh-Intervall Minuten-Bereich).
