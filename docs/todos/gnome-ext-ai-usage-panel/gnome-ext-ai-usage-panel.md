---
title: "GNOME Extension: AI Usage Panel (Kontingente aller AI-Accounts)"
status: "open"
type: "feature"
priority: "medium"
owner: "@jakob"
section: "frontend"
created_at: 2026-07-22
completed_at: null
ticket_url: null
---

## Ziel

GNOME-Shell-Extension (Shell 46, Wayland), die im Panel die Kontingent-Nutzung aller AI-Accounts anzeigt: **Claude, Gemini, OpenAI/ChatGPT, Z.ai (GLM), opencode go**.

Popup je Provider: Name, genutztes Kontingent (%, gern auch absolut), Fortschrittsbalken mit Ampelfarben, Reset-Zeitpunkt des Fensters. Refresh per Timer + manuell per Klick.

## Empfohlene Architektur

Entkopplung Collector ↔ UI (siehe `adr/0001-architektur-collector-statefile.md`):

- **Collector** (ausführbare Skripte, Node oder gjs) holt die Nutzungsdaten je Provider und schreibt `~/.cache/ai-usage-panel/state.json`.
- **Extension** liest nur die JSON-Datei (mit `Gio.FileMonitor` auf Änderungen hören) und rendert Panel-Indikator + Popup. Sie triggert den Collector async via `Gio.Subprocess` (Timer + on-popup-open).
- **Secrets** (Cookies, API-Keys, OAuth-Tokens) in `~/.config/ai-usage-panel/` mit `chmod 600` – niemals im gnome-shell-Prozess hart verdrahten.
- **Niemals synchrones I/O oder HTTP in der Extension** – blockiert den Shell-Mainloop und friert die UI ein.

## Datenquellen je Provider

**Zentrale Erkenntnis (Slice-3-Research):** opencode pflegt in `~/.local/share/opencode/auth.json` einen zentralen Auth-Store und **refresht OAuth-Tokens selbstständig** (App läuft täglich). Vorhanden: `anthropic` (OAuth access/refresh/expires), `openai` (OAuth access/refresh/accountId/expires), `google` (API-Key), `zai` + `zai-coding-plan` (API-Keys), `opencode-go` (API-Key). → Alle Adapter lesen bevorzugt **read-only** daraus; kein eigener Refresh nötig.

| Provider | Datenquelle (Status) | Auth |
|---|---|---|
| Claude | ✅ **VERIFIZIERT + implementiert:** `GET https://api.anthropic.com/api/oauth/usage` (Header `anthropic-beta: oauth-2025-04-20`), liefert `five_hour`/`seven_day` utilization+resets_at | opencode auth.json `anthropic.access` (read-only); Fallback `~/.claude/.credentials.json` (read-only) |
| Gemini | ✅ **VERIFIZIERT + implementiert:** `POST https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota` (Body `{}`) → `buckets[]` je Modell (`remainingFraction`, `resetTime`, tägliches Fenster). Anzeige bewusst als einzelnes `24h`-Fenster mit dem höchsten Verbrauch aller Buckets; keine Modellnamen, da Google kein 5h-/Wochenlimit liefert. Token primär aus eigenem Store; CLI-Pfad vorerst Read-only-Fallback bis 10e. | s. links |
| ~~Antigravity-Umweg~~ | ❌ Sackgasse (dokumentiert, nicht erneut versuchen): Token in `~/.config/Antigravity/User/globalStorage/state.vscdb` (doppelt base64-kodiertes Protobuf), aber Antigravity seit ~4 Monaten ungenutzt → Refresh-Token bei beiden Client-Paaren `invalid_grant`. Client-Paare stehen in `/usr/share/antigravity/resources/app/out/main.js` (Modul `cloudCode/common/oauthClient.js`) | – |
| OpenAI/ChatGPT | ✅ **VERIFIZIERT + implementiert:** `GET https://chatgpt.com/backend-api/wham/usage` (Header `ChatGPT-Account-Id: <accountId>`) → `rate_limit.primary_window`/`secondary_window` (used_percent, limit_window_seconds, reset_at in Epoch-**Sekunden**; Fenster können null sein, Label aus Fensterdauer ableiten), `plan_type` | opencode auth.json `openai.access` + `accountId` (read-only); zusätzlich existiert `~/.codex/auth.json` (Codex CLI) als mögliche Fallback-Quelle |
| Z.ai (GLM) | ✅ **VERIFIZIERT + implementiert:** `GET https://api.z.ai/api/monitor/usage/quota/limit` → `data.limits[]`: 2× `TOKENS_LIMIT` (5h über `unit=3, number=5`; Woche über `unit=6, number=1`) + `TIME_LIMIT` (monatl. Tool-Kontingent) + `level` (Plan) | eigener Store `credentials.json.zai.key`; opencode auth.json vorerst Read-only-Fallback bis 10e |
| opencode go | ✅ **VERIFIZIERT + implementiert (LOKAL, kein API):** kein öffentlicher Usage-Endpoint (api.opencode.ai = Catch-All-Stub, keine Rate-Limit-Header auf `/zen/go/v1/...`). Stattdessen Auswertung von `~/.local/share/opencode/opencode.db` (Tabelle `message`, JSON-Felder `providerID`/`role`/`cost`/`time.created`) → Trailing-Fenster 5h/7d/30d vs. dokumentierte Limits $12/$30/$60 (opencode.ai/docs/go). Privacy-by-design: nur Aggregatwerte (count/sum/min), kein Inhalt. DB-Zugriff via python3-Subprocess (node:sqlite nicht zuverlässig verfügbar) | keine (rein lokal) |

Hinweis: Inoffizielle Endpoints ändern sich häufig → jeder Provider ist ein **Adapter-Modul** mit einheitlichem Interface (kanonisches Schema via okEntry/errorEntry), damit ein kaputter Provider die Anzeige der anderen nicht blockiert (Fehler als „stale/error“-State im UI).

## Umsetzungs-Slices (Tracer Bullets)

- [x] **Slice 1 – Scaffold:** Extension-Gerüst (`metadata.json` mit `shell-version: ["46"]`, `extension.js` ESM, `PanelMenu.Button`), zeigt statisches Demo-JSON aus `~/.cache/ai-usage-panel/state.json` im Panel + Popup. Dev-Loop verifizieren.
- [x] **Slice 2 – Collector-Grundgerüst:** Adapter-Interface, State-JSON-Schema, Refresh-Timer (`GLib.timeout_add_seconds`), Async-Subprocess-Aufruf, Fehler-/Stale-Handling.
- [x] **Slice 3 – Claude-Adapter** (höchster Nutzwert, primäres Tool).
- [x] **Slice 4 – Gemini-Adapter.** (nach Slice 5; HITL: einmaliger gemini-CLI-Login)
- [x] **Slice 5 – OpenAI/ChatGPT-Adapter.** (auf User-Wunsch nach Slice 6)
- [x] **Slice 6 – Z.ai-Adapter.** (vorgezogen auf User-Wunsch, nach Slice 3)
- [x] **Slice 7 – opencode-go-Adapter.** (kein API — lokale DB-Auswertung)
- [x] **Slice 8 – UI-Polish:** Ampelfarben, Balken-Widgets, Reset-Zeiten. (Prefs-Dialog ausgelagert in Slice 8b)
- [x] **Slice 8b – Prefs-Dialog:** Refresh-Intervall + Provider-Toggle als GNOME-Einstellungen (prefs.js + GSettings-Schema).
- [ ] **Slice 9 – Packaging:** Install-Script (Symlink), `gnome-extensions pack`, README mit Screenshot.
- [x] **Slice 10 – Eigener Auth-Store (Entkopplung von opencode):** eigener Credential-Store (JSON 600) + eigener OAuth-Login (PKCE/Loopback) für Claude/OpenAI/Gemini, Z.ai=Key-Feld, opencode-go bleibt lokal. Siehe `adr/0002-own-auth-store.md`. Inkrementell:
  - [x] 10a – Store-Infra + Gemini-Login (Tracer Bullet)
  - [x] 10b – Claude-Login
  - [x] 10c – OpenAI-Login (Multi-Account: privat + firma → zwei Provider)
  - [x] 10d – Z.ai Key-Feld im eigenen Store
  - [x] 10e – Aufräumen (Fremd-Read-only entfernt), README

## Status

### 2026-07-24 – Panel-Indikatoren + Custom-Icons + Reset-Zeiten ✅

- **Panel zeigt bis zu 6 Provider** (statt einem Icon): je Provider-Icon + farbige Prozentzahl des **kürzesten** Fensters (5h vor 7d vor 30d). Auswahl bewusst „kürzestes Fenster" statt „frühester Reset", weil ungenutzte 5h-Fenster (Z.ai/opencode-go) kein `resetsAt` tragen und sonst fälschlich 7d gewählt wurde. Nur verbundene Provider. Aufbau flach (Icon + Label direkt in der Panel-Box); Label mit Ellipsis aus + `min-width`, sonst wurde `35%` zu `…`/„2 Punkten" gekürzt.
- **Custom Brand-Icons:** eigene symbolic SVGs unter `icons/` (Claude/Gemini/OpenAI privat+firma/Z.ai/opencode-go), auf `currentColor` normalisiert (fill bzw. stroke), via `Gio.FileIcon` aus dem Extension-Verzeichnis geladen. User hat Logos in `~/Downloads/ai-icons` geliefert; Gemini/opencode auf Silhouette reduziert. Icons erscheinen auch **links neben dem Provider-Titel** im ausgeklappten Menü.
- **Reset-Zeit unter dem Balken** statt im Label; zusätzlich relative Restdauer („in 3 Std./Tagen"). Datum wird ergänzt, wenn der Reset nicht heute ist (7d/30d).
- **Fenster-Labels ausgeschrieben:** `5 Stunden`, `7 Tage`, `24 Stunden`, `30 Tage`.
- **Plan/Note entfernt:** kein `plus`/`team` und keine `tools 0/1000`-Zeile mehr.
- **Refresh-Intervall** auf 300s gesetzt; Claude-Adapter temporär mit read-only-Fallback (opencode/claude-CLI) versehen, da eigener Token 429 hat (eigener Store bleibt primär + Backup).
- Validiert: gjs ok, Nested-Smoke 0 eigene JS-Fehler; alle Icons vom User im Nested-Desktop bestätigt.

### 2026-07-24 – Slice 10e fertig ✅ (vollständige Credential-Entkopplung)

- **Eigener Store als einzige Credential-Quelle:** Claude, Gemini, OpenAI privat/firma und Z.ai lesen ausschließlich `~/.config/ai-usage-panel/credentials.json` und erneuern OAuth-Tokens dort.
- **Entfernt:** opencode-`auth.json`-, Gemini-CLI-, Claude-CLI-, Codex- und alter Gemini-Token-Cache-Code. Bestehende Fremd-/Cache-Dateien wurden aus Safety-Gründen nicht gelöscht, werden aber nicht mehr gelesen.
- **Bewusste Ausnahme:** opencode-go liest weiter `~/.local/share/opencode/opencode.db`; das ist die lokale Nutzungsquelle, kein Credential-Fallback.
- **Einheitliche Fehler:** fehlende Credentials liefern bei allen fünf Account-Adaptern `not connected — open preferences to connect`; abgelaufene/fehlgeschlagene Refreshes verweisen auf Reconnect in den Einstellungen.
- **README:** neu angelegt mit Installation, Konten-Verbindung, Store/Sicherheit, Anzeige, Refresh/429-Hinweis und Nested-Smoke.
- **Validiert:** Syntax/diff clean; leerer isolierter Store liefert bei allen fünf Adaptern exakt den einheitlichen Auth-Fehler. Isoliertes HOME mit ausschließlich eigenem Store: Gemini/OpenAI×2/Z.ai live `ok:true`; Claude erreicht mit eigenem Token den Usage-Endpunkt, ist aktuell jedoch wegen vorheriger Testlast HTTP 429. Real-HOME: Gemini/OpenAI×2/Z.ai/opencode-go `ok:true`. Fremdpfad-Grep sauber (abgesehen von Property-Namen `store.claude`/`store.gemini`).

### 2026-07-24 – UI-Relaunch (Panel-Menü) ✅ gebaut

Nach „grill-me"-Design-Review umgesetzter visueller Relaunch (Ziel: eleganter). Betroffen: `extension.js`, `stylesheet.css`, `demo-state.json`.

- **Panel-Button:** nur Icon (keine Prozentzahl mehr; `_label`/`_updatePanelLabel` entfernt).
- **Provider-Klassifizierung:** `connected` (ok) → volle Darstellung; `auth-missing` (ok:false + Error-Regex `/preferences|api key|not connected|logged in|reconnect/i`) → **versteckt**, nur im Footer gezählt; `transient` (alle anderen Fehler) → kompakte graue Einzeiler (nicht rot).
- **Connected-Eintrag:** feste Reihenfolge (unsortiert), Titel nur Anzeigename (+`(stale)`/dim, kein Max-%), pro Fenster eine Zeile `Label · Balken · %`, alle Fenster (kein Collapse), Note als dim-Zeile.
- **Fenster-Label:** Name + Reset `HH:MM` (z. B. `7d · 12:39`); Dollarbeträge werden bewusst nicht angezeigt.
- **Glatte Balken:** `St.DrawingArea` + Cairo, pill-förmig, Höhe 8px und feste Breite 250px. Die feste Breite ist nötig, weil GNOME Shell 46 ein `x_expand`-DrawingArea in diesem Popup nur mit ~1px allokiert. Track `rgba(255,255,255,0.22)`, Fill-Farbe nach Prozent (`#3584e4` normal / `#e5a50a` ≥70 / `#e01b24` ≥90) via eigenem Hex→RGBA-Helper.
- **Farbwelt:** Akzent Blau + amber/rot (kein Grün mehr für „normal"); Prozent-Text neutral/dim, Farbe nur vom Balken.
- **Footer:** „Aktualisiert HH:MM" (aus Top-Level `generatedAt`), „Aktualisieren" (→ `_runCollector()`), „N Konten verbinden…" (→ `openPreferences()`) nur wenn auth-missing>0; „Keine Konten verbunden" wenn leer. Collector-/Demo-Hinweise oben beibehalten.
- **Display-Namen:** Mapping (Claude, Gemini, OpenAI (privat)/(firma), Z.ai, opencode go) + Fallback-Kapitalisierung.
- **Validierung:** `gjs -m extension.js` nur ImportError; `demo-state.json` gültiges JSON; `scripts/smoke-nested.sh` lief real (Extension ACTIVE, Collector lief, **0 JS ERROR** im Log), diff clean.
- **Polish (nach User-Feedback):** Dollar-Beträge (`used/limit`, v. a. opencode-go) entfernt; Fenster-Label feste Breite; Popup auf 440px verbreitert. Da GNOME Shell das expandierende DrawingArea nur ~1px breit allokierte, sind Balken jetzt explizit 250px breit. Validiert: gjs OK, Nested-Smoke 0 JS ERROR.
- **HITL bestanden:** User bestätigte im Nested-Desktop, dass Breite, Darstellung und Balken jetzt passen.

### 2026-07-24 – Slice 10d fertig ✅ (Z.ai-Key im eigenen Store)

- **Einstellungen:** Z.ai-Zeile mit verdecktem API-Key-Feld sowie Save-/Remove-Aktionen; bestehende Secrets werden nie vorausgefüllt oder angezeigt. Leeres Speichern überschreibt keinen vorhandenen Key.
- **Eigener Store:** Key liegt unter `credentials.json.zai.key`; atomare Speicherung mit Dateimodus 600. Collector bevorzugt den eigenen Store, der bisherige opencode-Pfad bleibt bis zur Entscheidung in 10e als Read-only-Fallback erhalten.
- **Validiert:** UI vom User geprüft und Key gespeichert; zunächst versehentlich eingefügte Key-ID erkannt, anschließend den bestehenden funktionierenden Key mit Zustimmung sicher übernommen. Live-Collector aus eigenem Store: `ok:true`, Z.ai-Nutzung 62 %. Syntax, Diff und Fallback ebenfalls erfolgreich geprüft.

### 2026-07-24 – Slice 10c fertig ✅ (OpenAI Multi-Account: privat + firma → zwei getrennte Provider)

- **Verifiziert (aus Codex-JWTs + opencode-Binary):** client_id `app_EMoamEEZ73f0CkXaXp7hrann` (public, kein secret), authorize/token `auth.openai.com/oauth/{authorize,token}`, Redirect fest `http://localhost:1455/auth/callback`, PKCE S256, **Token-Body form-urlencoded** (Endpoint-Probe bestätigt), extraAuthParam `id_token_add_organizations=true`. accountId + plan aus dem access_token-JWT-Claim `https://api.openai.com/auth`.
- **Architektur:** REGISTRY von Klassen auf **Factory-Funktionen** umgestellt → openai-Adapter parametrisierbar (`storeKey`, `name`); zwei Registrierungen `openai-privat` (store `openai:privat`) + `openai-firma` (store `openai:firma`); bares `openai` entfernt. Andere Adapter-Konstruktoren minimal auf `(opts)` vereinheitlicht (Verhalten unverändert, Regression geprüft: claude/gemini/zai/opencode-go weiter ok).
- **GSettings:** `provider-openai` → `provider-openai-privat` + `provider-openai-firma`; Schema neu kompiliert. prefs.js Toggle-Liste + extension.js `_enabledProviderIds` angepasst.
- **prefs.js:** zwei „Connect"-Buttons (OpenAI privat/firma), gemeinsamer Flow parametrisiert per storeKey; JWT-Decode für accountId/plan; Port-1455-in-use-Fehlermeldung.
- **Validiert:** Regression (alle anderen ok), --help zeigt 6 Provider, Own-Store-Read + „not connected"-Pfad; **beide Logins vom User durchgeführt** → Store hat privat (c2d31389/plus) + firma (b3365221/team) mit unterschiedlichen accountIds (mode 600); Collector: openai-privat 7d 7% · plus, openai-firma 7d 0% · team. **Ursprüngliches Zwei-Konten-Ziel gelöst.**
- **Real-Session:** braucht Relogin, damit die laufende Shell neues Schema + extension.js (neue Provider-IDs im `--providers`) lädt; erst dann erscheinen beide OpenAI-Zeilen im Panel. prefs-Login selbst funktioniert ohne Relogin (eigener Prozess).

### 2026-07-24 – Slice 10b in Arbeit (Claude-Login) – Fixes + Rate-Limit-Block

- Coder-Vent (berechtigt): meine „verifizierten Fakten" für Claude-Redirect (`/oauth/callback` + fixe Ports) stammten aus grobem strings-Grep, nicht aus Dekompilierung. **Learning:** OAuth-Flows vor „genau so"-Vorgaben präzise dekompilieren, nicht nur greppen.
- **Korrigiert (aus Binary verifiziert):** (1) Redirect = `http://localhost:<ephemererPort>/callback` (nicht `/oauth/callback`, kein fixer Port). (2) Claude-Token-Endpoint `platform.claude.com/v1/oauth/token` erwartet **JSON-Body** (`application/json`), nicht form-urlencoded — betraf Login-Tausch (prefs.js) UND Refresh (claude.js). (3) Fehler-Anzeige: Anthropic liefert `{error:{type,message}}` (Objekt) → `[object Object]` gefixt, zeigt jetzt `error.message`.
- **Aktueller Blocker:** `platform.claude.com/v1/oauth/token` antwortet nach den Login-Versuchen + Diagnose-Proben mit **HTTP 429 (rate_limit_error)**. Vermutlich Ursache der letzten „token request failed". Muss abkühlen (~10–15 min), dann ein einzelner sauberer Retry. Nicht weiter proben (verlängert das Limit).
- Auth-URL bleibt vorerst `platform.claude.com/oauth/authorize` (Code-Rückgabe klappte, kein redirect_uri_mismatch); falls nach Rate-Limit weiter Fehler → `claude.com/cai/oauth/authorize` (claude.ai-Subscription-Variante aus dem Binary) als Alternative testen.

### 2026-07-23 – Slice 10a fertig ✅ (Eigener Auth-Store + Gemini-Login, Tracer Bullet für ADR 0002)

- **Feasibility-Spike:** Aus den installierten CLIs verifiziert, dass Gemini/Claude/OpenAI eigenen OAuth-Login per **PKCE + Loopback-Redirect** mit den öffentlichen Client-IDs erlauben. Details + Slice-Breakdown in `adr/0002-own-auth-store.md`.
- **Eigener Store:** `~/.config/ai-usage-panel/credentials.json` (chmod 600, atomar). Von prefs.js (GJS) geschrieben, vom Collector (Node) gelesen/refresht — getrennte Runtimes, je eigene Read/Write-Impl.
- **prefs.js:** Abschnitt „Accounts (own login)" mit „Connect Gemini"-Button → eigener OAuth-Flow: PKCE (SHA256→base64url), `Soup.Server`-Loopback auf ephemerem Port, Browser via `Gtk.show_uri`, Code→Token-Tausch, state-CSRF-Check, 180s-Timeout, Server wird immer geschlossen, keine Token-Logs.
- **gemini.js:** Token-Kette vorangestellt: eigener Store (mit Selbst-Refresh + Rückschreiben) → sonst bisheriger Fallback (`~/.gemini` read-only). Nichts bricht ohne eigenen Login.
- **Validiert:** node -c/gjs ok; Store-Read + Auto-Refresh + Fallback automatisch getestet; **interaktiver Login vom User durchgeführt** → credentials.json enthält gemini-Eintrag (access+refresh, mode 600), Collector nutzt den eigenen Login-Token (ok:true). Kein Relogin nötig (prefs.js wird pro Aufruf frisch geladen; Collector wird pro Lauf frisch gespawnt).
- **Nächste Sub-Slices:** 10b Claude-Login, 10c OpenAI Multi-Account (privat/firma), 10d Z.ai-Key-Feld, 10e Aufräumen/README.

### 2026-07-23 – Fix: opencode-go-Limits konfigurierbar (Diagnose + Korrektur)

- **Diagnose:** Anzeige war ~50%, User-Console aber 100%/90%/45%. Unsere `cost`-Summe stimmte (per-message gegen Docs-Preise verifiziert); nur die **hartcodierten Limits ($12/$30/$60 aus der Doku) waren für diesen Account falsch**. Rechnung ging mit **$6/$15/$30** (genau halb) exakt auf: $6.05/$6=100%, $13.56/$15=90%, $13.56/$30=45%. Ursache: Erstmonats-Promo („$5 first month") → halber Preis → halbe Limits.
- **Fix:** 3 GSettings-Keys `go-limit-5h/7d/30d` (Defaults $12/$30/$60), in prefs.js als SpinRows, Extension reicht sie per `--go-limits a,b,c` an den Collector, opencode-go-Adapter nutzt effektive Limits (Base-Konstruktor bekommt opts). `account_rate_limit` etc. im opencode-Binary bestätigen, dass die echten Werte serverseitig kommen — lokale DB bleibt eine Approximation, aber mit korrekten Limits jetzt konsistent zur Console.
- **Validiert:** `--go-limits 6,15,30` → usedPercent 100, detail „5h $6.0/6 · 7d $13.6/15 · 30d $13.6/30"; Defaults-Fallback ($12/$30/$60 → ~50%); Nested-E2E mit Settings 6/15/30 → 100%/90%/45%; dconf-Werte persistent (dconf read = 6/15/30).
- **User-Aktion:** einmal Relogin, damit die echte Session den neuen Code (configurable-limits) lädt; danach opencode-go korrekt. (dconf-Werte 6/15/30 sind schon gesetzt.)

### 2026-07-23 – Slice 8b fertig ✅ (Prefs-Dialog + GSettings)

- **GSettings wird Single Source of Truth** für Refresh-Intervall + Provider-Toggle. Schema `org.gnome.shell.extensions.ai-usage-panel` (refresh-interval i=300 + 5 provider-* booleans), `schemas/gschemas.compiled` wird in `install.sh` kompiliert. `metadata.json` um `settings-schema` ergänzt.
- **Collector-Brücke:** Extension sammelt aktivierte Provider aus den 5 Booleans und übergibt sie per `--providers claude,gemini,...` an den Collector (Node kann kein GSettings). Collector `--providers`-argv überschreibt config.json. Letzteres bleibt Fallback für Standalone-Aufrufe.
- **prefs.js:** Adwaita (`Adw.PreferencesPage` + `Adw.SpinRow` für Refresh 60–3600s + 5× `Adw.SwitchRow` für Provider), alles via `settings.bind()`.
- **extension.js:** `getSettings()`, Timer-Neustart bei `changed::refresh-interval`, `_enabledProviderIds()`, disconnect in disable.
- **Validiert:** Schema kompiliert; `gsettings get/set` (refresh-interval=300, provider-gemini false→true); Collector `--providers claude,zai` → state.json nur diese; **E2E-Toggle: gemini=off → state.json zeigt nur 4 Provider + Nested-Smoke ACTIVE/null JS ERROR**; prefs.js Syntax ok; **Prefs-Dialog visuell bestätigt** (Adwaita-Dialog mit Refresh-Spinner + 5 Schaltern). Hinweis: echte Session braucht Relogin, damit die Shell die neuen Metadaten (settings-schema) erkennt — in Nested-Session sofort da.

### 2026-07-23 – Slice 8a fertig ✅ (UI-Polish: Fenster-Balken + Ampelfarben)

- **Schema erweitert (abwärtskompatibel):** optionale Felder `windows[]` ({label, percent, resetsAt?, used?, limit?}) und `note` pro Provider. Fehlen sie (z. B. demo-state.json) → UI fällt auf detail-Text zurück. ADR 0001 aktualisiert.
- **Alle 5 Adapter** emitten jetzt `windows` aus ohnehin berechneten Daten (keine neue Logik): claude/zai [5h,7d], openai [Fenster]+note=plan_type, gemini [Modell-Buckets], opencode-go [5h,7d,30d mit $used/$limit]; zai note=tools, opencode-go used/limit.
- **UI (extension.js):** pro Provider Titelzeile (Name + farbige Gesamt-%) + bis zu 3 Fensterzeilen mit je einem **segmentierten Mini-Balken** (10 Segmente à 12px = 120px, Farbe via CSS-Klassen) + „label used/limit percent%". Ampelfarben: <70 normal, 70–89 warn (#e5a50a), ≥90 critical (#e01b24) — auf Balken-Füllung, Prozent-Text und Panel-Label. `MAX_WINDOW_ROWS=3`, Rest als „… +N". Balken-Implementierung bewusst als Segmente (nicht DrawingArea): feste Pixel via `set_size()` umgeht St-CSS-Breiten-Probleme + Theme-Node-Timing; 10 %-Granularität reicht für Auf-einen-Blick.
- **Validiert:** windows-Daten aller 5 Provider korrekt; Leak-Checks clean (claude/gemini/opencode-go); `gjs`/`node -c` ok; Nested-Smoke (ACTIVE, null JS ERROR); **visueller Check durch User: „deutlich besser"** (konkret: opencode-go jetzt 3 separate Balken statt abgeschnittener Textwurst — das ursprüngliche Pain-Point gelöst).
- **Ausgelagert (Slice 8b):** Prefs-Dialog (prefs.js + GSettings-Schema). Offene Frage dort: config.json → GSettings migrieren oder parallel betreiben?

### 2026-07-23 – Slice 7 fertig ✅ (opencode-go-Adapter) → ALLE 5 PROVIDER LIVE 🎉

- **Research-Ergebnis:** Kein öffentlicher Usage-Endpoint (api.opencode.ai = Catch-All mit leeren Bodies, keine Rate-Limit-Header auf chat-Completions, `/zen/go/v1/usage` = 404). Lösung stattdessen **lokal**: Auswertung von `~/.local/share/opencode/opencode.db` (Tabelle `message`), Summe von `cost` über Trailing-Fenster 5h/7d/30d, nur für `providerID='opencode-go'` & `role='assistant'`. Limits laut Doku (23.07.2026): $12 / $30 / $60.
- **Adapter:** `collector/providers/opencode-go.js` (python3-Subprocess für SQLite, da node:sqlite nur in v22.21.1 verfügbar; Privacy-by-design – nur Aggregatwerte). resetsAt = älteste beitragende Nachricht + Fensterlänge (Trailing-Window-Näherung, da offizielle Reset-Semantik unbekannt).
- **Validiert:** Live-Werte 5h $6.0/12, 7d $13.6/30, 30d $13.6/60; Fehlerpfad (DB verschoben → sauberer errorEntry → zurück → ok); Laufzeit 3s; Nested-Smoke (ACTIVE, null JS ERROR).
- **User-Feedback (Display-Verbesserung für Slice 8):** opencode-go zeigt zwar alle 3 Fenster im Detail-String, aber in der Popup-Zeile ist schlecht erkennbar, welches Fenster wie voll ist → Slice 8 soll Multi-Fenster-Details (claude/zai/opencode-go/openai haben alle mehrere Fenster) pro Provider als Mini-Balken oder gestaffelte Zeilen darstellen.
- **Meilenstein:** Alle 5 Provider liefern Live-Daten (claude 42 %, gemini 0 %, openai 7 %, zai 58 %, opencode-go 50 %).

### 2026-07-23 – Slice 4 fertig ✅ (Gemini-Adapter; HITL-Login erledigt)

- **Research-Umweg dokumentiert:** Antigravity-Pfad zuerst untersucht (state.vscdb, doppelt kodiertes Protobuf, Client-Paare im Binary gefunden) → Sackgasse, da Antigravity seit März ungenutzt (Refresh-Token invalid). Erkenntnis: User nutzt Gemini aktuell praktisch nicht.
- **Lösung:** gemini-cli installiert (`@google/gemini-cli` 0.52.0, global via nvm), User-Login einmalig durchgeführt (23.07., ~16:01). Client-Paar aus dem installierten Paket verifiziert (nicht aus Antigravity übernommen!).
- **Adapter:** `collector/providers/gemini.js`: eigener Credential-Store mit CLI-Read-only-Fallback und Selbst-Refresh. `retrieveUserQuota` mit `{}`-Body liefert Buckets je Modell, aber kein accountweites 5h-/Wochenfenster. Darstellung daher als einzelnes `24h`-Fenster: `used = round((1−remainingFraction)×100)`, konservativ höchster Verbrauch aller Buckets; keine Modellnamen. Live validiert mit `detail: "24h 0%"` und genau einem Window.
- **Validiert:** Live-Run ok:true (alle Modelle 0 % — frischer Account), Cache-Datei 0600, Leak-Check „clean", Nested-Smoke (ACTIVE, null JS ERROR), visueller Check bestätigt (4 Provider live, 1 Stub rot).

### 2026-07-23 – Slice 5 fertig ✅ (OpenAI/ChatGPT-Adapter)

- **Research:** Endpoint `GET https://chatgpt.com/backend-api/wham/usage` mit Bearer (opencode `openai`-OAuth, gültig bis 31.07., wird von opencode refresht) + Header `ChatGPT-Account-Id` auf Anhieb HTTP 200. Response: `rate_limit.primary_window` (7d-Fenster, 7 %), `secondary_window` null, `plan_type: plus`. `~/.codex/auth.json` (Codex CLI) als mögliche Fallback-Quelle notiert.
- **Adapter:** `collector/providers/openai.js` ersetzt: Fenster-Label aus `limit_window_seconds` abgeleitet (nicht aus primary/secondary geraten), max used_percent, `limit_reached` → 100, Detail „7d 7 % · plus", Reset des Max-Fensters (Epoch-s × 1000).
- **Validiert:** Live-Run ok:true, Leak-Check „clean", Nested-Smoke (ACTIVE, null JS ERROR), visueller Check bestätigt (3 Provider live, 2 Stubs rot).

### 2026-07-23 – Slice 6 fertig ✅ (Z.ai/GLM-Adapter, auf User-Wunsch vorgezogen)

- **Research:** opencode-Binary verrät Coding-Plan-Base (`api.z.ai/api/coding/paas/v4`); Quota-Endpoint `GET https://api.z.ai/api/monitor/usage/quota/limit` mit `Authorization: Bearer <zai-coding-plan.key>` auf Anhieb HTTP 200. Response: 2× TOKENS_LIMIT (5h-Fenster 9 %, Wochen-Fenster 58 %), TIME_LIMIT (tools 0/1000 monatlich), level „pro".
- **Adapter:** `collector/providers/zai.js` ersetzt (Stil wie claude.js): eigener Key-Store mit opencode-Read-only-Fallback. TOKENS_LIMIT-Zuordnung über API-Metadaten (`unit=3, number=5` → 5h; `unit=6, number=1` → Woche), da ein ungenutztes 5h-Fenster kein `nextResetTime` enthält. `usedPercent` = max, Detail „5h 0% · 7d 62% · tools 0/1000", Reset = Max-Fenster. Body-Validierung (`success`/`code`/`limits`), msg-Durchreich nur ≤ 64 Zeichen.
- **Validiert:** Live-Run ok:true (58 %), Leak-Check lautlos „clean", `node -c` ok, Nested-Smoke (ACTIVE, generatedAt aktualisiert, null JS ERROR), visueller Check bestätigt (Label „58 %", zai + claude normal, 3 Stubs rot).

### 2026-07-23 – Slice 3 fertig ✅ (Claude-Adapter mit Live-Daten)

- **Research-Ergebnis:** Offizieller Weg statt Scraping: `GET https://api.anthropic.com/api/oauth/usage` mit Bearer-Token + `anthropic-beta: oauth-2025-04-20` (Endpoint + Header im claude-Binary verifiziert, 401-Probe + Live-200-Probe durchgeführt). Token-Quelle: **opencode `auth.json` (read-only)** — opencode refresht selbst, daher kein eigener Refresh/Write-Back nötig (Safety-Frage damit elegant gelöst). Fallback: `~/.claude/.credentials.json` (read-only).
- **Adapter:** `collector/providers/claude.js` ersetzt: Token-Validität mit 60 s-Marge, 401-Retry mit Fallback-Token, Mapping `usedPercent` = max(5h, 7d), `detail` = „5h x% · 7d y%", `resetsAt` = Reset des Max-Fensters. Token nur im Speicher, nie in Logs/state.json (Leak-Check via grep verifiziert).
- **Live-Werte beim Test:** 5h 21 %, 7d 40 % (Team-Subscription WEBprofil).
- **ADR 0001:** Secrets-Punkt ergänzt (Read-only aus App-Stores bevorzugen).
- **Smoke-Skript ins Repo übernommen:** `scripts/smoke-nested.sh [hold_seconds]` (/tmp wird zwischen Sessions geleert). Nested-Run: ACTIVE, generatedAt aktualisiert, null JS ERROR, visueller Check bestätigt (Claude 40 % normal, Rest rot).
- **Prozess-Learning:** Token-Leak-Checks so formulieren, dass kein Token-Präfix in Reports/Logs landet (Präfix nur in Variable halten, Treffer ja/nein ausgeben).

### 2026-07-22 – Slice 2 fertig ✅

- **Neu:** `collector/` (Node CJS, null Dependencies): `collector.js` (CLI: `--once`/`--provider X --stdout`/`--help`, Config aus `~/.config/ai-usage-panel/config.json` optional, Adapter-Timeout 30 s, Stale-Merge mit Vor-State, atomares Schreiben via tmp+rename), `providers/base.js` (okEntry/errorEntry, kanonisches Schema inkl. `stale`), 5 Stub-Adapter (`error: not implemented`).
- **Neu:** `nodeResolver.js` (nur GLib/Gio → standalone mit gjs testbar). Auflösungsreihenfolge: config.json `nodePath` → PATH → nvm-Glob (höchste Semver) → feste Kandidaten. Grund: **gnome-shell hat kein nvm im PATH** (verifiziert via `/proc/<gnome-shell>/environ`).
- **Extension erweitert:** `_runCollector()` (Gio.Subprocess async, Guard, 120 s Kill-Timeout, Spawn-Fehler → Menü-Hinweis), Refresh-Timer (Default 300 s, config.json `refreshSeconds` override), Initial-Run in enable(), `Gio.FileMonitor` auf Cache-Dir mit 500 ms Debounce + lazy `_ensureMonitor()`, Stale-Suffix „(stale)" gedimmt, „Reload" triggert Collector, disable() räumt alle Sources/Monitor/Subprocess ab.
- **ADR 0001:** JSON-Sketch auf kanonisches Schema (`generatedAt`, `stale`) aktualisiert.
- **Validiert:** Collector-CLI (full/single/2× hintereinander/stale-Pfad), Resolver-Test mit `PATH=/usr/bin:/bin` → nvm-Fallback greift (v22.21.1, höchste installierte Version). Nested-Smoke **mit realistischem Shell-Env (PATH ohne nvm)**: Status ACTIVE, state.json `generatedAt` wurde von der Extension selbst aktualisiert (Subprocess + Resolver funktionieren in der echten Session-Umgebung), null JS ERROR, visueller Check bestätigt (5 rote Error-Zeilen, Label „—", kein Demo-Hinweis). Smoke-Skript: `/tmp/opencode/nested-smoke2.sh`.

### 2026-07-22 – Slice 1 fertig ✅

- Angelegt im Projekt-Root (= Extension-Root): `metadata.json` (UUID `ai-usage-panel@jakob.local`, shell-version 46), `extension.js` (ESM, async State-Load mit Demo-Fallback, Popup-Rebuild bei Öffnen + „Reload"-Item, sauberes disable()), `demo-state.json` (5 Provider, inkl. error-State), `stylesheet.css`, `install.sh`.
- Statisch validiert: JSON via `jq` OK; `gjs -m extension.js` → ImportError (Shell-Resourcen, erwartbar), **kein** SyntaxError.
- Installiert: Symlink nach `~/.local/share/gnome-shell/extensions/ai-usage-panel@jakob.local` liegt; Extension steht in dconf `enabled-extensions` → lädt nach dem nächsten echten Login automatisch in der Haupt-Session.
- **Runtime validiert in nested Session:** `gnome-extensions show` → Status ACTIVE, **null** JS ERROR im gesamten Shell-Log (inkl. async State-Load + Menu-Rebuild), visueller Check durch User bestätigt (Icon + „87%" im Panel, Popup mit 5 Providern + Demo-Hinweis).
- Smoke-Test-Skript für künftige Slices: `/tmp/opencode/nested-smoke.sh` (nested Shell starten, Extension enablen, State prüfen, Log auf JS ERROR greppen). Bei Bedarf ins Repo übernehmen.

### 2026-07-22 – vorher: Slice 1 implementiert (Notizen)

- Install-Hinweis: `gnome-extensions enable` in der laufenden Wayland-Haupt-Session schlägt fehl, weil sie das Extensions-Verzeichnis erst beim Login neu scannt → Dev-Loop = nested Session.

## Dev-Workflow (GNOME 46 / Wayland)

```bash
# Install per Symlink
ln -s "$PWD" ~/.local/share/gnome-shell/extensions/ai-usage-panel@jakob.local
gnome-extensions enable ai-usage-panel@jakob.local

# Testen OHNE Logout: nested Session (Fenster mit eigener Shell)
dbus-run-session gnome-shell --nested --wayland

# Logs
journalctl --user -f | grep -i -E 'ai-usage|gjs|gnome-shell'
```

Wayland: echte Shell lädt Extensions nur bei Login neu → nested Session ist der Dev-Loop.

## Referenzen

- GJS GNOME 46: ESM (`export default class extends Extension`), `Soup 3.0`, `St`, `Gio`, `GLib`
- Beispiel-Extensions lokal: `~/.local/share/gnome-shell/extensions/` (z. B. clipboard-history)
- ccusage / Claude-Code-Usage-Monitor (Log-Parsing), gemini-cli-quota-Checker (Community)
