# AI Usage Panel

Eine GNOME-Shell-Extension, die im Top-Panel anzeigt, wie viel Kontingent
("Quota") deine KI-Accounts gerade verbraucht haben — für **Claude**,
**Gemini**, **OpenAI** (zwei unabhängige Accounts: privat/firma), **Z.ai**
und **opencode go**.

Ein kleiner Node.js-"Collector" ruft im Hintergrund die jeweiligen
Nutzungs-APIs ab und schreibt das Ergebnis in eine State-Datei; die
Extension liest diese State-Datei und zeigt sie im Panel an. Für Claude,
Gemini, OpenAI und Z.ai verwaltet die Extension dafür einen eigenen,
provider-übergreifenden Credential-Store (siehe unten) — es werden keine
Logins anderer Tools (z. B. der Gemini-CLI, der Claude-CLI, Codex oder
opencode) mitbenutzt oder vorausgesetzt. Einzige Ausnahme ist
**opencode go**: Ohne weitere Konfiguration liest dieser Provider
ausschließlich lokale Nutzungsdaten aus der SQLite-Datenbank von
[opencode](https://opencode.ai) (`~/.local/share/opencode/opencode.db`)
und benötigt keinerlei Zugangsdaten. Optional lässt sich stattdessen eine
Server-Quelle konfigurieren (siehe "opencode go: optionale Server-Nutzung"
unten) — dann sind die autoritativen Werte der opencode.ai-Website zu
sehen statt der lokalen Schätzung.

## Voraussetzungen

- GNOME Shell **46** (siehe `metadata.json`, `shell-version`)
- **Node.js** (für den Collector-Prozess; wird von der Extension beim
  Start automatisch als Subprozess gestartet)
- Nach der Installation/Aktivierung ist unter **Wayland** ein
  **Ab-/Anmelden (Re-Login)** nötig, damit GNOME Shell die neue Extension
  vollständig lädt. Unter X11 reicht meist `Alt+F2`, `r`, Enter.

## OAuth-Client-Konfiguration (einmalig)

Der Gemini-Login benötigt das (öffentliche) gemini-cli OAuth-Client-Paar.
Dieses wird nicht im Repository gespeichert, sondern lokal:

```bash
cp oauth-clients.example.json oauth-clients.json
# oauth-clients.json öffnen und client_id/client_secret eintragen
chmod 600 oauth-clients.json
```

`oauth-clients.json` ist per `.gitignore` ausgeschlossen und wird nie
committet. Ohne diese Datei meldet der Gemini-Login „missing
oauth-clients.json".

## Installation

```bash
./install.sh
```

Das Skript verlinkt dieses Repository nach
`~/.local/share/gnome-shell/extensions/ai-usage-panel@jakob.local`,
kompiliert die GSettings-Schemas (`glib-compile-schemas`) und versucht,
die Extension über `gnome-extensions enable` zu aktivieren. Unter Wayland
danach einmal ab- und wieder anmelden.

## Einstellungen öffnen

```bash
gnome-extensions prefs ai-usage-panel@jakob.local
```

Hier lassen sich einzelne Provider ein-/ausschalten, das Refresh-Intervall
sowie die Ausgaben-Limits für opencode go einstellen — und vor allem die
Accounts verbinden.

## Konten verbinden

In den Einstellungen gibt es pro Account einen **Connect**-Button:

- **Claude** — OAuth-Login über `claude.ai`. Es öffnet sich ein Browser;
  nach dem Zustimmen zeigt Anthropic einen **Autorisierungs-Code**, den du
  in den Dialog der Extension **einfügst** (Copy-Paste). Wichtig: Melde dich
  mit dem Account an, der dein **Claude-Abo** hat — ein Login über die
  falsche Organisation liefert kein Kontingent (siehe unten, "Refresh-
  Intervall und Rate Limits").
- **Gemini** — OAuth-Login (öffnet einen Browser, automatischer Rücksprung)
- **OpenAI (privat)** und **OpenAI (firma)** — jeweils ein eigener
  OAuth-Login; beide Accounts sind vollständig unabhängig voneinander
- **Z.ai** — kein OAuth, sondern ein API-Key-Textfeld zum Einfügen

Nach einem erfolgreichen Login zeigt die Zeile **"Connected"** (bzw. bei
OpenAI zusätzlich den Plan, z. B. "Connected (plus)"); vorher steht dort
**"Connect"**, danach **"Reconnect"**.

Wichtig: Gib niemals API-Keys, Access- oder Refresh-Tokens, Cookies im Chat, in
Issues oder ins Repository ein — Secrets gehören ausschließlich in den
lokalen Credential-Store (siehe unten) bzw. in das Key-/Cookie-Feld der
Einstellungen.

## Eigener Credential-Store

Alle über die Extension verbundenen Accounts (Claude, Gemini, OpenAI
privat/firma, Z.ai) landen in genau einer Datei:

```
~/.config/ai-usage-panel/credentials.json
```

Diese Datei wird von der Extension mit den Rechten `chmod 600`
angelegt/aktualisiert (nur der eigene Benutzer kann sie lesen). Die
Collector-Adapter lesen und aktualisieren (Token-Refresh) Zugangsdaten
**ausschließlich** aus dieser Datei — nicht aus `auth.json` von opencode,
nicht aus der Gemini-CLI, der Claude-CLI oder Codex, und nicht aus
irgendwelchen alten Token-Caches. Fehlt ein Eintrag oder ist er
abgelaufen und nicht mehr erneuerbar, zeigt die Extension das jeweilige
Konto als "nicht verbunden" an und verweist auf die Einstellungen.

Die einzige Ausnahme ist **opencode go**: Ohne konfigurierte Server-Nutzung
braucht dieser Provider gar keine Zugangsdaten aus `credentials.json`,
sondern liest ausschließlich lokal aus
`~/.local/share/opencode/opencode.db`. Wird die optionale Server-Nutzung
konfiguriert (siehe unten), landet dafür ein `{url, cookie}`-Eintrag unter
dem Schlüssel `opencode-go` in derselben Datei — auch dort greift chmod
600, kein Zusatz-Fallback.

## opencode go: optionale Server-Nutzung

Standardmäßig schätzt opencode go lokal aus `opencode.db`. Wer stattdessen
die **autoritativen Werte der opencode.ai-Website** sehen will, kann in
den Einstellungen unter "opencode go — server usage" eine Workspace-URL
und das zugehörige Cookie hinterlegen:

- Die **URL** muss `https://opencode.ai/…` sein (exakter Host, sonst lehnt
  die Extension den Eintrag ab) — so kann das Cookie nie an einen anderen
  Host geschickt werden.
- Das **Cookie** ist ein Passwort-Feld: Der bestehende Wert wird nie
  angezeigt, nur "Configured"/"Not configured". Akzeptiert wird entweder
  ein kompletter Cookie-Header (z. B. `auth=…` oder `oc_locale=de; auth=…`)
  oder nur der rohe `auth`-Wert allein.
- Sobald ein Eintrag existiert, ist er **maßgeblich** — es gibt dann
  keinen stillen Rückfall auf die lokale Schätzung mehr, auch nicht bei
  einem Server-Fehler (der wird stattdessen klar als Fehler angezeigt).
- Gib das Cookie niemals im Chat, in Issues oder ins Repository ein —
  siehe "Konten verbinden" oben.

## Anzeige im Panel

Für jeden aktivierten und verbundenen Provider zeigt das Menü jedes
relevante Zeitfenster als eigenen Balken (z. B. 5h/7d bei Claude und
Z.ai, die verfügbaren Rate-Limit-Fenster bei OpenAI und ein 24h-Fenster
bei Gemini). Die Farbe jedes Balkens richtet sich nach dem Verbrauch:

- **Blau** — normal, unter 70 %
- **Amber** — Warnung, 70–89 %
- **Rot** — kritisch, ab 90 %

Kann ein Wert gerade nicht neu abgerufen werden (z. B. wegen eines
vorübergehenden API-Fehlers), zeigt die Extension weiterhin den letzten
bekannten guten Wert an und markiert ihn als **"(stale)"**, statt einfach
nichts anzuzeigen. Ist ein Account gar nicht verbunden, wird er im
Menü-Body ausgeblendet und nur in der Fußzeile mitgezählt.

## Refresh-Intervall und Rate Limits

Das Standard- und empfohlene Refresh-Intervall ist **300 Sekunden (5
Minuten)**, einstellbar in den Preferences. Ein kürzeres Intervall wird
nicht empfohlen, um die Anbieter-APIs nicht unnötig zu belasten. Bei einem
vorübergehenden API-Fehler bleibt die Anzeige auf dem letzten bekannten
Wert (**stale**), statt einen Fehler zu zeigen.

Bekommt Claude dauerhaft **HTTP 429** (die Anzeige bleibt dann auf
"(stale)" bzw. 0 % stehen), liegt das in aller Regel **nicht** am
Intervall, sondern daran, dass der Login an die **falsche Organisation**
gebunden ist — z. B. an eine API-/Evaluation-Org ohne Claude-Abo. Deren
Usage-API liefert kein Kontingent. Abhilfe: In den Einstellungen bei Claude
**Reconnect** klicken und dabei den Account mit dem Claude-Abo verwenden
(siehe "Konten verbinden"). Die Extension zeigt in diesem Fall den Hinweis
*"no quota for the connected organization — reconnect and pick the org with
your Claude subscription"*.

## Entwicklung / Smoke-Test

Für einen End-to-End-Test in einer verschachtelten GNOME-Shell-Session
(prüft u. a. ACTIVE-Status, Abwesenheit von JS-Fehlern und dass der
Collector tatsächlich läuft):

```bash
scripts/smoke-nested.sh 60
```

Der Parameter (hier `60`) ist die Haltezeit der verschachtelten Session
in Sekunden.

Für manuelle Collector-Aufrufe ist `collector/bin/collector.js` der primäre
Einstieg, zum Beispiel `node collector/bin/collector.js --help`.

## Datenschutz und Sicherheit

- Es werden ausschließlich die Nutzungs-/Quota-Endpunkte der jeweiligen
  Anbieter abgefragt (Anthropic, Google, OpenAI, Z.ai) sowie lokal die
  opencode-Datenbank gelesen. Ist opencode go optional auf Server-Nutzung
  konfiguriert, wird das Cookie ausschließlich an `https://opencode.ai`
  gesendet (Host wird vor jedem Request geprüft), an keinen anderen Host.
- Zugangsdaten liegen nur lokal in `~/.config/ai-usage-panel/credentials.json`
  (Modus 600) sowie temporär im Arbeitsspeicher des Collector-Prozesses.
- Es werden keine Zugangsdaten protokolliert oder an Dritte übertragen.
- Die letzten abgerufenen Nutzungswerte (keine Secrets) werden zwischen
  Läufen in `~/.cache/ai-usage-panel/state.json` zwischengespeichert, um
  bei vorübergehenden Fehlern eine "stale"-Anzeige statt eines leeren
  Panels zu ermöglichen.
