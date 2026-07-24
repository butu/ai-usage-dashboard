# ADR 0002: Eigener Auth-Store mit eigenem OAuth-Login (Entkopplung von opencode)

## Status

Umgesetzt (2026-07-24) — Slice 10a–10e abgeschlossen.

## Kontext

Bisher liest die Extension Provider-Credentials **read-only aus fremden App-Stores** (opencode `auth.json`, `~/.gemini/oauth_creds.json`, `~/.codex`, opencode.db). Nachteile:
- Abhängig davon, ob die Fremd-App installiert ist und **regelmäßig läuft** (sonst Token abgelaufen — real passiert bei Codex/Antigravity/Gemini).
- Mehrere Konten pro Provider (z. B. OpenAI privat + Firma) sind nicht sauber abbildbar, weil jede Fremd-App nur ein aktives Konto hält.

Ziel: **völlige Entkopplung** — die Extension hält ihre **eigenen** Tokens und führt ihren **eigenen Autorisierungs-Schritt** (OAuth-Login) durch.

## Entscheidung

1. **Eigener Store:** `~/.config/ai-usage-panel/credentials.json` (chmod 600). Beliebig viele Konten je Provider:
   ```json
   { "gemini": {access, refresh, expires},
     "claude": {access, refresh, expires},
     "openai:privat": {access, refresh, expires, accountId},
     "openai:firma":  {access, refresh, expires, accountId},
     "zai": {key} }
   ```
2. **Eigener Login (Reservierungs-Schritt)** in `prefs.js`: pro Konto ein „Verbinden"-Button → OAuth mit PKCE, **Loopback-Redirect** (lokaler HTTP-Listener auf dem vom jeweiligen Client erwarteten Port) → Code gegen Token tauschen → in eigenen Store schreiben. Feasibility bestätigt (Spike 2026-07-23): Gemini/Claude/OpenAI erlauben Loopback+PKCE mit den öffentlichen CLI-Client-IDs.
   - **Client-IDs (öffentlich, aus den CLIs verifiziert):** Gemini `681255809395-...` (+Secret), Claude `9d1c250a-...`, OpenAI/Codex (auth.openai.com). Login erscheint dem Nutzer als die jeweilige CLI-App — eigene OAuth-Apps sind bei diesen inoffiziellen Endpoints nicht registrierbar.
3. **Token-Refresh im Hintergrund:** Adapter/Collector refreshen selbst (Refresh braucht keinen Browser) und schreiben in den eigenen Store. Klare Trennung: `prefs.js` = interaktiver Login, Collector = lesen+refreshen.
4. **Eigener Store als einzige Credential-Quelle:** Claude, OpenAI, Gemini und Z.ai lesen ausschließlich den eigenen Store. Fremde Credential-Stores werden nicht verwendet. opencode-go bleibt bewusst lokal (DB, kein Login und keine Credentials).
5. **Speicher:** JSON 600 (nicht Keyring) — gleiche Sicherheitsstufe wie opencode/gemini/claude selbst; Node-Collector kann direkt lesen.

## Konsequenzen

- Unabhängig von Fremd-Apps; Multi-Account trivial (Dual-OpenAI gelöst).
- Deutlich mehr Code: 3 OAuth-Flows (PKCE, Loopback-Listener, Refresh, sichere Ablage).
- Client-ID-Reuse ist ein Graubereich (technisch ok, App-Name = fremde CLI).
- Loopback-Port muss pro Provider exakt getroffen werden (Client akzeptiert ggf. nur einen redirect_uri).
- Adapter müssen quellenagnostisch werden: Token aus eigenem Store statt fixem Fremd-Pfad.

## Slice-Breakdown

- **10a – Store-Infra + Gemini-Login (Tracer Bullet):** `credentials.json`-Format, Loopback-OAuth-Helfer, „Verbinden Gemini"-Button in prefs.js, gemini-Adapter liest eigenen Store (Fallback: alter Read-only-Weg). E2E: Login → Token im Store → Quota-Abruf.
- **10b – Claude-Login** (platform.claude.com/oauth/authorize).
- **10c – OpenAI-Login, Multi-Account** (openai:privat / openai:firma; zwei „Verbinden"-Buttons; zwei Provider-Einträge).
- **10d – Z.ai Key-Feld** im eigenen Store (statt Read-only aus opencode).
- **10e – Aufräumen:** Read-only-Fremdpfade optional als Fallback behalten oder entfernen; Doku/README.
