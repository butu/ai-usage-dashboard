---
title: "Codebase-Refactor: State v2, tiefe Module und Tests"
status: "open"
type: "task"
priority: "high"
owner: "@jakob"
section: "backend"
created_at: 2026-07-28
completed_at: null
ticket_url: null
---

## Ziel

Die gesamte AI-Usage-Panel-Codebasis auf eine testbare, wartbare und klar
geschnittene Architektur umstellen. Öffentliche Schnittstellen dürfen bewusst
neu geschnitten werden. Der Collector bleibt jedoch über eine atomar geschriebene
State-Datei vom GNOME-Shell-Renderer entkoppelt; GNOME Shell führt weiterhin kein
synchrones I/O und kein HTTP aus.

## Verbindliche Entscheidungen

- Node.js >= 20.11, `node --test`, keine Runtime- oder Dev-Abhängigkeiten.
- opencode-go nutzt weiter den Python-SQLite-Adapter hinter einem eigenen Modul.
- State v2 ist ein bewusster Schnitt: versionierter Contract, strukturierter
  Provider-Status und maschinenlesbare Fehlercodes statt Fehlertext-Regex.
- V1- und unbekannte V3-State-Dateien sind verworfene Cache-Formate: Collector
  und Extension ignorieren sie und zeigen bis zum ersten V2-Collector-Lauf
  neutralen Ladezustand. Es gibt bewusst keine Legacy-Migration.
- GSettings steuert Extension-Läufe; `~/.config/ai-usage-panel/config.json`
  bleibt für Standalone-Collector-Läufe erhalten.
- Installation bleibt repo-basiert über `install.sh`; kein selbständiges
  GNOME-Extension-Zip/Pack-Artefakt.
- Dokumentation Deutsch; Code, Modul-Interfaces und Commit-Messages Englisch.
- Auth-Provider verwenden ausschließlich den eigenen Credential-Store;
  opencode-go verwendet ausschließlich die lokale Nutzungsdatenbank.

## Verifizierte Ausgangslage

- [x] Architektur-/QA-Audit durchgeführt: keine Unit- oder Contract-Tests,
  keine Test-Toolchain und keine maschinenlesbare State-Schema-Validierung.
- [x] Bestehende ADR-Seams geprüft: Collector -> State-Datei -> Renderer sowie
  eigener Credential-Store bleiben erhalten.
- [x] Preflight-Bug bestätigt: `resolveDbPath()` wird geprüft, aber
  `runQuery(OPENCODE_DB_PATH, starts)` ignoriert das Ergebnis; abweichende
  opencode-Datenpfade funktionieren dadurch nicht.
- [x] Historisches Parent-Todo bleibt offen, da Packaging darin noch als
  Restpunkt steht; dieser Refactor wird deshalb als Kind geführt.

## Zielarchitektur

### Neutrale Verträge und Kataloge

- `shared/providers.json`: kanonischer Provider-Katalog als Datenvertrag.
- `shared/state.v2.schema.json`: dokumentierter State-v2-Contract.
- `shared/fixtures/`: nicht geheime State-, Credential- und Provider-Fixtures.
- `tools/gen-provider-catalog.mjs`: generiert getrennte Node-CJS- und
  GJS-ESM-Kataloge; keine Runtime liest JSON synchron in GNOME Shell.

### Collector (Node CJS)

- Dünner CLI-Einstieg, pure Argument-/Config-Logik, Orchestrator,
  State-Repository, Credential-Store, HTTP-Adapter und Provider-Adapter als
  getrennte Module.
- opencode-go erhält getrennte Module für DB-Zugriff und Fenster-/Kostenlogik.
- Der State-v2-Writer ist die einzige Writer-Implementation für `state.json`.

### Extension und Preferences (GJS ESM)

- `extension.js` bleibt Lifecycle/Wiring.
- GJS-Module trennen Collector-Runner, State-Quelle, Provider-Modell,
  Formatierung und Rendering.
- `prefs.js` bleibt Window-Assembly; CredentialStore, PKCE/OAuth-Kern und
  provider-spezifische Flows liegen in separaten GJS-Modulen.

### State v2

- Top-Level: `schemaVersion: 2`, `generatedAt`, Collector-Metadaten,
  `providers`.
- Provider: `id`, `status` (`ok`, `auth-missing`, `error`, `disabled`),
  `stale`, `fetchedAt`, Anzeige-Felder und `error: {code, message} | null`.
- Fenster: `used`/`limit` als numerische `{value, unit}`-Objekte; Darstellung
  von Währung/Prozent liegt im GJS-Renderer.
- Additive Felder bleiben kompatibel; semantische Änderung oder Umbenennung
  erhöht die Schema-Version.

## Inkremente und Abnahmekriterien

### 1. Testfundament und opencode-go-Preflight

- [x] Root-`package.json` mit Node >=20.11, zero-dependency `node --test`-
  Scripts sowie Check-Kommandos anlegen.
- [x] Test-Helfer für temporäres HOME und erste Unit-Tests für CLI-Limits,
  Provider-Auswahl, Stale-Merge und opencode-Fensterlogik anlegen.
- [x] Preflight-Bug beheben: den von `resolveDbPath()` gelieferten Pfad an
  `runQuery()` übergeben und XDG-/Custom-Pfad per Fixture prüfen.
- [x] GJS- und Node-Syntax-Gate als Tools anlegen; bestehendes Nested-Smoke
  unverändert als Runtime-Gate behalten.
- [x] Aggregiertes `npm run check` so verdrahten, dass es `npm test` und beide
  Syntax-Gates ausführt.
- [x] Nested-Smoke-Statuscheck von `gnome-extensions show` auf direkten
  `org.gnome.Shell.Extensions.GetExtensionInfo`-D-Bus-Aufruf umstellen und
  ACTIVE/enabled verbindlich prüfen sowie Fehler der Nested-Session, des
  Collector-Refreshs und der JS-Log-Prüfung mit nonzero propagieren
  (Service-Activation im Nested-D-Bus ist nicht aussagekräftig).
- [x] Verifizieren: `npm test`, Collector-`--help`, Custom-DB-Pfad-Test,
  Node-/GJS-Syntax-Checks und ein Nested-Smoke sind grün.

Status 2026-07-28: `npm test` (6/6), `npm run check`, CLI-Help und
Custom-DB-Pfad-Fixture sind grün; unabhängiger Review APPROVE. Der Nested-Smoke
hat Exit 0, State-Aktualisierung und keine JS-Fehler geliefert, konnte ACTIVE
aber wegen eines GNOME-Shell-Connect-Fehlers nicht bestätigen. Runtime-Diagnose
abgeschlossen: `gnome-extensions` nutzt einen im Nested-D-Bus nicht lauffähigen
Bridge-Prozess; direkter Shell-D-Bus ist erreichbar. Smoke-Statuscheck wird
deshalb vor Abschluss des Inkrements korrigiert. Finaler Smoke grün:
`state: <1.0>`, `enabled: <true>`, Collector-Freshness und keine JS-Fehler.

### 2. Kanonischer Provider-Katalog

- [x] `shared/providers.json`, Katalog-Generator und generierte Node-/GJS-
  Katalogmodule anlegen.
- [x] Doppelte Provider-Metadaten in Collector, Extension und Preferences auf
  den generierten Katalog umstellen.
- [x] Contract-Tests für Katalog <-> Icons <-> GSettings-Keys <-> Registry
  ergänzen; Generator-Drift im Check-Gate erkennen.
- [x] Verifizieren: Provider-Reihenfolge, Icons, Toggles und Collector-Auswahl
  bleiben unverändert; Generator ist idempotent.

### 3. Collector in tiefe Module schneiden (State v1 unverändert)

- [x] 3a: Pure CLI-Args, Config/Paths und Clock aus `collector/collector.js`
  extrahieren; den bestehenden Einstieg als verhaltensgleichen Facade behalten.
- [x] 3a: Node-Syntax-Gate auf alle neuen `collector/src/**`-Module erweitern.
- [x] 3b: Orchestrator sowie State-Store/Stale-Merge in getrennte Node-Module
  schneiden und mit v1-Fixtures gegen den bisherigen Output absichern.
- [x] 3b: Node-Syntax-Gate rekursiv für aktuelle und künftige
  `collector/**/*.js`-Module machen, statt neue Unterordner manuell anzuhängen.
- [x] 3c: Provider-Registry, Provider-Basis-Interface, opencode-DB-Adapter und
  Fensterlogik aus ihren bisherigen Mischmodulen herauslösen.
- [x] 3d: Dünnen Collector-Einstieg unter `collector/bin/collector.js` einführen
  und Extension-/README-/Smoke-Referenzen erst danach koordiniert umstellen.
- [x] Unit- und Integrations-Tests für Args, Config, Orchestrator, Stale-Merge,
  atomaren State-Write und opencode-Fixture-DB ergänzen.
- [x] Verifizieren: CLI-Output und State-v1-Verhalten vor/nach dem Schnitt
  (volatile Zeitfelder ausgenommen) sind gleich; Nested-Smoke ist grün.

### 4. Node-Credential- und HTTP-Seams konsolidieren

- [x] Gemeinsamen Node-CredentialStore mit atomarem Write und Modus 0600
  einführen; vier duplizierte Store-Implementierungen entfernen.
- [x] Token-Ablauf/Refresh-Orchestrierung und timeout-fähigen HTTP-Adapter
  herauslösen; Provider auf dünne Request-/Mapping-Adapter reduzieren.
- [x] Typed Auth-/Timeout-/HTTP-Fehler intern erzeugen, ohne Secrets in Logs,
  State oder Testausgaben zu leaken.
- [x] Tests für Store-Roundtrip, fehlgeschlagenen Refresh ohne Store-Änderung,
  Dateimodus und Secret-Redaction ergänzen.
- [ ] Vor Live-Verifikation Credential-Store sichern; Live-Collector aller
   Provider und Store-Modus prüfen.
  Status: Auf Wunsch des Users am 2026-07-29 bewusst nicht ausgeführt; die
  lokale Verifikation umfasst 81/81 Tests und unabhängige Reviews.

### 5. State v2 als koordinierter Breaking Change

- [x] 5a: State-v2-Schema, Fixture-Satz, Contract-Dokumentation, Validator und
  Cache-Inkompatibilitätsstrategie ohne Legacy-Migration vorbereiten, ohne den
  Laufzeit-Writer zu ändern.
- [x] 5b: Alle Provider, Orchestrator, State-Store und Collector-Stdout in
  einem Arbeitsstand auf V2 umstellen; `id`, `status`, strukturierte Fehler,
  Array-Fenster und numerische Einheiten verwenden; V1/V3 als Vor-State
  ignorieren.
- [x] 5c: Extension und Demo-State im selben Arbeitsstand auf V2 umstellen,
  Error-Text-Regex entfernen und V1/V3-State neutral behandeln.
- [x] 5d: Contract-Tests für V2, stale sowie ignorierte V1/V3-Caches ergänzen
  und den Writer+Renderer-Schnitt als einen Commit verifizieren.
- [x] Verifizieren: V1- oder V3-Cache wird beim Collector-Lauf durch V2 ersetzt,
  UI bleibt ohne JS-Fehler und User prüft Popup/Panel visuell.
- [x] Unabhängigen Reviewer für State-Contract, Cache-Inkompatibilität und Privacy-Risiken
  einsetzen; Findings vor dem nächsten Inkrement beheben.

### 6. Extension in Runtime-, Model-, Format- und UI-Module schneiden

- [x] `nodeResolver`, CollectorRunner und asynchrone StateSource als Runtime-
  Adapter extrahieren; FileMonitor-, Debounce- und Lifecycle-Cleanup bewahren.
- [x] Reines UsageModel sowie Zeit-/Einheitenformatierung aus `extension.js`
  herauslösen und per Node-Test testbar halten.
- [x] Panel-Indicator, Menu, Items und Cairo-Bar in UI-Module zerlegen;
  visuelles Verhalten beibehalten.
- [x] Purity-Check ergänzen: Shell-nahe Module enthalten kein synchrones I/O,
  HTTP oder unzulässige `gi://`-Abhängigkeiten in purem Modellcode.
- [ ] Verifizieren: Unit-Tests, GJS-Selftest, Syntax-Gate sowie
   Enable/Disable/Enable-Nested-Smoke ohne doppelte Timer oder JS-Fehler.
  Status: Nested-Smoke auf Wunsch des Users am 2026-07-29 bewusst nicht
  ausgeführt; lokale Tests, Syntax-/Purity-Gates und unabhängige Reviews sind
  grün.

### 7. Preferences und OAuth-Module vertiefen

- [ ] GJS-CredentialStore, reine OAuth-Encoding-Helfer, PKCE-Adapter,
  generischen OAuth-Flow und Provider-Auth-Konfigurationen extrahieren.
- [ ] Preferences-Widget-Gruppen (Accounts, Provider-Toggles, Go-Limits) aus
  `prefs.js` auslagern; `prefs.js` auf Window-Assembly reduzieren.
- [ ] Claude-Paste-Code-Flow, Gemini-Loopback, OpenAI-Port-1455-Flow und Z.ai-
  Key-Verwaltung als explizite Provider-Adapter erhalten.
- [ ] Reine OAuth-Encoding-/JWT-/URL-Tests ergänzen und vorhandenen
  Credential-Store vor manuellen OAuth-Checks sichern.
- [ ] Verifizieren: Preferences visuell prüfen, je ein vorhandenes Konto
  reconnecten und Collector-Ergebnis danach gegen State v2 prüfen.

### 8. Dokumentation, historisches Todo und repo-basierte Installation bereinigen

- [ ] ADR 0001 mit Verweisen auf ADR 0002 (Credential-Store) und neue ADR 0003
  (Modularisierung/State v2) als teilweise überholt markieren, ohne Historie
  umzuschreiben.
- [ ] ADR 0003 mit Layout-, State-v2-, Katalog-, Test- und Runtime-Entscheidungen
  erstellen.
- [ ] Historisches Parent-Todo fachlich aktualisieren: veraltete Auth-/Regex-
  Aussagen korrigieren und ursprüngliches Zip-Packaging als bewusst nicht
  umgesetzt markieren; es bleibt wegen repo-basierter Installation offen oder
  wird nach expliziter Entscheidung geschlossen.
- [ ] README und CHANGELOG auf neue Module, State v2, `npm run check`,
  repo-basierte Installation und Breaking-Change-Reload-Hinweis aktualisieren.
- [ ] `.idea`-Tracking und sonstige lokale IDE-Artefakte bewerten; nur nach
  expliziter Bestätigung aus Git entfernen.
- [ ] Verifizieren: frischer Repo-Checkout + `install.sh`, `npm run check` und
  Nested-Smoke funktionieren; keine Test-/Tool-/Docs-Datei ist für Runtime
  vorausgesetzt.

### Gesamtabschluss

- [ ] Gesamtdiff gegen den Ausgangscommit auf State-Seam, Credential-Ownership,
  Secrets, GSettings-Migration und Provider-Reihenfolge prüfen.
- [ ] Vollständige Regression ausführen: `npm run check`, Collector-CLI,
  State-v2-Contract-Tests, realer Provider-Lauf und Nested-Smoke.
- [ ] Unabhängigen finalen Code-Review auf Wartbarkeit, Migration, Security und
  ungewollte Verhaltensänderungen durchführen lassen; Befunde beheben.
- [ ] Dieses Todo, CHANGELOG und ADR-Status erst nach allen grünen Checks
  aktualisieren bzw. schließen.
