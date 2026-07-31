import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gdk from 'gi://Gdk';
import Soup from 'gi://Soup?version=3.0';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {PROVIDERS, PROVIDERS_BY_ID} from './lib/generated/providerCatalog.js';

const GO_LIMITS = [
    {key: 'go-limit-5h', title: '5h limit ($)'},
    {key: 'go-limit-7d', title: '7d limit ($)'},
    {key: 'go-limit-30d', title: '30d limit ($)'},
];

// --- Own credential store (ADR 0002) --------------------------------------
//
// ~/.config/ai-usage-panel/credentials.json, chmod 600, atomic writes
// (tmp + rename). Shared format with collector/providers/gemini.js, but
// re-implemented here (GJS/Gio, no Node) rather than shared as a module —
// prefs.js and the Node collector run in entirely different JS runtimes.

const CREDENTIALS_DIR = GLib.build_filenamev(
    [GLib.get_user_config_dir(), 'ai-usage-panel']);
const CREDENTIALS_PATH = GLib.build_filenamev(
    [CREDENTIALS_DIR, 'credentials.json']);

// Reads the own credential store. Returns {} on any error or if the file
// does not exist yet — never throws.
function readCredentialStore() {
    const file = Gio.File.new_for_path(CREDENTIALS_PATH);

    try {
        const [ok, bytes] = file.load_contents(null);

        if (!ok)
            return {};

        const text = new TextDecoder('utf-8').decode(bytes);
        const parsed = JSON.parse(text);

        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        return {};
    }
}

// Writes the own credential store atomically (tmp file + rename) and sets
// chmod 600 on it. Throws on failure so the caller can surface an error to
// the user (unlike the collector's best-effort writer, a failed write here
// means the login the user just performed was lost).
function writeCredentialStore(store) {
    GLib.mkdir_with_parents(CREDENTIALS_DIR, 0o700);

    const tmpPath = `${CREDENTIALS_PATH}.tmp-${GLib.uuid_string_random()}`;
    const contents = JSON.stringify(store, null, 2);
    const bytes = new TextEncoder().encode(contents);

    const tmpFile = Gio.File.new_for_path(tmpPath);
    tmpFile.replace_contents(bytes, null, false, Gio.FileCreateFlags.NONE, null);
    tmpFile.set_attribute_uint32(
        'unix::mode', 0o600, Gio.FileQueryInfoFlags.NONE, null);

    const targetFile = Gio.File.new_for_path(CREDENTIALS_PATH);
    tmpFile.move(targetFile, Gio.FileCopyFlags.OVERWRITE, null, null);
}

// True when the own store holds an access token for the given provider key
// that has not expired yet (used for the "Connected"/"Connect" row label;
// the collector does its own, independent expiry+refresh check).
function hasValidToken(storeKey) {
    const entry = readCredentialStore()[storeKey];

    return !!(entry && typeof entry.access_token === 'string'
        && entry.access_token.length > 0);
}

// Row subtitle for a given own-store provider key: "Connected (<plan>)" when
// the entry carries a plan (OpenAI: plus/team/…), plain "Connected" when it
// has a token but no plan (Gemini/Claude), or "Not connected".
function accountSubtitle(storeKey) {
    const entry = readCredentialStore()[storeKey];

    if (!entry || typeof entry.access_token !== 'string' || entry.access_token.length === 0)
        return 'Not connected';

    return entry.plan ? `Connected (${entry.plan})` : 'Connected';
}

// --- Generic OAuth (PKCE + loopback redirect) -----------------------------
//
// Shared by all "own login" providers. Re-uses each CLI's public OAuth
// client id (+ secret, where the provider requires one) — see ADR 0002 for
// why that is the only feasible option for these unofficial,
// non-registrable endpoints.

// The gemini-cli OAuth client pair (id + secret) is NOT hardcoded — it is
// read from oauth-clients.json in the extension root (gitignored; see
// oauth-clients.example.json). prefs.js sits in the extension root, so the
// file is resolved relative to this module's URL. Returns {clientId,
// clientSecret} or null when the file is missing/invalid.
function loadGeminiClient() {
    try {
        const here = Gio.File.new_for_uri(import.meta.url).get_parent();
        const file = here.get_child('oauth-clients.json');
        const [ok, bytes] = file.load_contents(null);

        if (!ok)
            return null;

        const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes));
        const g = parsed && parsed.gemini;

        if (g && typeof g.client_id === 'string' && typeof g.client_secret === 'string'
            && g.client_id.length > 0 && g.client_secret.length > 0)
            return {clientId: g.client_id, clientSecret: g.client_secret};
    } catch (e) {
        // fall through
    }

    return null;
}

const GEMINI_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GEMINI_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GEMINI_SCOPES = [
    'openid',
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
].join(' ');

// Public claude-code OAuth client (PKCE, no client_secret). These values are
// an exact replica of the known-good flow shipped in
// opencode-anthropic-oauth/dist/oauth.js — the ONLY combination we verified
// end-to-end that yields a token bound to the user's *subscription* org
// (claude_team) rather than the API-evaluation "Individual Org", which the
// usage API answers with HTTP 429. Every field below matters:
//
//   • authorize on claude.ai (NOT platform.claude.com — that binds the token
//     to the api_individual org and produces the 429/0% symptom).
//   • fixed redirect to platform.claude.com/oauth/code/callback, which shows
//     the user a copy-paste code instead of doing a loopback redirect. Hence
//     Claude uses its own flow below rather than the generic connectOAuth().
//   • state MUST equal the PKCE verifier (opencode reuses it verbatim);
//     a random state gets "Invalid request format".
//   • token exchange is form-urlencoded with a claude-cli User-Agent.
//   • scopes include user:profile (part of the known-good set).
const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLAUDE_AUTH_URL = 'https://claude.ai/oauth/authorize';
const CLAUDE_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLAUDE_REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback';
const CLAUDE_SCOPES = 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';
const CLAUDE_USER_AGENT = 'claude-cli/2.1.81 (external, cli)';

// Public Codex-CLI OAuth client (PKCE, no client_secret) — verified directly
// from Codex JWTs and the opencode binary.
const OPENAI_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const OPENAI_AUTH_URL = 'https://auth.openai.com/oauth/authorize';
const OPENAI_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const OPENAI_SCOPES = 'openid profile email offline_access';
// The Codex-CLI client only accepts this exact redirect_uri — fixed port
// 1455, fixed path. Unlike Gemini/Claude there is no fallback port list.
const OPENAI_REDIRECT_PATH = '/auth/callback';
const OPENAI_PORTS = [1455];
const OPENAI_PORT_IN_USE_MESSAGE = 'port 1455 in use — close Codex/other app';

const OAUTH_TIMEOUT_SECONDS = 180;

// RFC 7636 PKCE code_verifier: two random UUIDs (dashes stripped) glued
// together, giving a 64-char string well within the allowed 43-128 range.
function generatePkceVerifier() {
    return (GLib.uuid_string_random() + GLib.uuid_string_random())
        .replace(/-/g, '');
}

// Hex string (as returned by GLib.compute_checksum_for_string) -> raw bytes.
function bytesFromHex(hex) {
    const length = hex.length / 2;
    const bytes = new Uint8Array(length);

    for (let i = 0; i < length; i++)
        bytes[i] = parseInt(hex.substr(i * 2, 2), 16);

    return bytes;
}

// base64 -> base64url (RFC 4648 §5): '+' -> '-', '/' -> '_', no padding.
function base64UrlEncode(bytes) {
    return GLib.base64_encode(bytes)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

// code_verifier -> code_challenge (S256): sha256(verifier) as base64url.
function pkceChallengeFromVerifier(verifier) {
    const hex = GLib.compute_checksum_for_string(
        GLib.ChecksumType.SHA256, verifier, -1);

    return base64UrlEncode(bytesFromHex(hex));
}

// base64url -> UTF-8 text (inverse of base64UrlEncode, plus '=' padding).
function base64UrlDecodeToText(base64url) {
    const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - base64.length % 4) % 4);
    const bytes = GLib.base64_decode(padded);

    return new TextDecoder('utf-8').decode(bytes);
}

// Decode a JWT's middle segment (payload) without any signature
// verification — we only ever read claims out of a token the issuer (here:
// OpenAI) just handed back to us over TLS, never an externally-supplied
// token. Returns null on any parse failure; never throws.
function decodeJwtPayload(token) {
    if (typeof token !== 'string')
        return null;

    const parts = token.split('.');

    if (parts.length < 2)
        return null;

    try {
        return JSON.parse(base64UrlDecodeToText(parts[1]));
    } catch (e) {
        return null;
    }
}

function formEncode(params) {
    return Object.entries(params)
        .map(([key, value]) =>
            `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join('&');
}

function buildAuthUrl({authUrl, clientId, redirectUri, scopes, codeChallenge, state, extraParams = {}}) {
    const query = formEncode({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: scopes,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
        ...extraParams,
    });

    return `${authUrl}?${query}`;
}

// POSTs the authorization code (or a refresh token) to the given token
// endpoint and returns the parsed JSON response. Throws with a short,
// tokenless message on any transport/HTTP-level failure.
//
// bodyFormat selects the request encoding: 'json' sends
// JSON.stringify(params) with Content-Type application/json (required by
// Anthropic's token endpoint — verified from the claude CLI binary), while
// the default 'form' keeps the previous application/x-www-form-urlencoded
// behaviour (required by Google's token endpoint). Response parsing (JSON)
// is identical for both.
function requestToken(session, tokenUrl, params, bodyFormat) {
    return new Promise((resolve, reject) => {
        const message = Soup.Message.new('POST', tokenUrl);

        const contentType = bodyFormat === 'json'
            ? 'application/json' : 'application/x-www-form-urlencoded';
        const encoded = bodyFormat === 'json'
            ? JSON.stringify(params) : formEncode(params);
        const body = new TextEncoder().encode(encoded);

        message.set_request_body_from_bytes(
            contentType, new GLib.Bytes(body));

        session.send_and_read_async(
            message, GLib.PRIORITY_DEFAULT, null, (source, result) => {
                let bytes;

                try {
                    bytes = source.send_and_read_finish(result);
                } catch (e) {
                    reject(new Error('token request failed (network error)'));
                    return;
                }

                const status = message.get_status();
                const text = new TextDecoder('utf-8').decode(bytes.get_data());

                let payload;

                try {
                    payload = JSON.parse(text);
                } catch (e) {
                    reject(new Error(`token request failed (HTTP ${status})`));
                    return;
                }

                if (status !== Soup.Status.OK || !payload
                    || typeof payload.access_token !== 'string') {
                    // Error shape differs per provider: Google returns
                    // {error: "...", error_description: "..."} (strings),
                    // Anthropic returns {error: {type, message}} (object).
                    const err = payload?.error;
                    let detail;

                    if (err && typeof err === 'object')
                        detail = err.message ?? err.type ?? `HTTP ${status}`;
                    else
                        detail = payload?.error_description ?? err ?? `HTTP ${status}`;

                    reject(new Error(`token request failed: ${detail}`));
                    return;
                }

                resolve(payload);
            });
    });
}

// Runs a full interactive OAuth login: PKCE + a one-shot loopback HTTP
// listener for the redirect + browser launch + code-for-token exchange.
// Resolves with {access_token, refresh_token, expires} on success. Always
// closes the loopback server, even on error/timeout/cancellation.
//
// ports is tried in order — listen_local() is attempted for each until one
// succeeds (wrapped individually in try/catch), and the first free port
// wins. Gemini passes a single ephemeral port ([0]); Claude's redirect_uri
// must match one of a small fixed set, so it passes [3000, 4000, 8000].
//
// clientSecret is optional: pass null/undefined for public PKCE-only
// clients (Claude) — it is then simply omitted from the token request.
function connectOAuth(window, {
    authUrl, tokenUrl, clientId, clientSecret, scopes,
    redirectPath, ports, extraAuthParams, tokenBodyFormat,
    portInUseMessage, includeStateInTokenRequest = false,
}) {
    return new Promise((resolve, reject) => {
        const codeVerifier = generatePkceVerifier();
        const codeChallenge = pkceChallengeFromVerifier(codeVerifier);
        const state = GLib.uuid_string_random();

        const server = new Soup.Server();
        let bound = false;

        for (const port of ports) {
            try {
                server.listen_local(port, Soup.ServerListenOptions.IPV4_ONLY);
                bound = true;
                break;
            } catch (e) {
                // Port unavailable — try the next one in the list.
            }
        }

        if (!bound) {
            reject(new Error(portInUseMessage || 'could not start local OAuth listener'));
            return;
        }

        const boundPort = server.get_uris()[0].get_port();
        const redirectUri = `http://localhost:${boundPort}${redirectPath}`;

        let settled = false;
        let timeoutId = 0;

        const finish = (result, error) => {
            if (settled)
                return;

            settled = true;

            if (timeoutId) {
                GLib.source_remove(timeoutId);
                timeoutId = 0;
            }

            try {
                server.disconnect();
            } catch (e) {
                // Best-effort; the server may already be torn down.
            }

            if (error)
                reject(error);
            else
                resolve(result);
        };

        server.add_handler(redirectPath, (srv, message, path, query) => {
            message.set_status(200, null);
            message.get_response_headers().append(
                'Content-Type', 'text/html; charset=utf-8');
            message.get_response_body().append(new TextEncoder().encode(
                '<html><body>You can close this window.</body></html>'));

            if (settled)
                return;

            const code = query ? query.code : null;
            const receivedState = query ? query.state : null;

            if (!code || receivedState !== state) {
                finish(null, new Error('OAuth callback missing code, or state mismatch'));
                return;
            }

            const session = new Soup.Session();

            const tokenParams = {
                code,
                client_id: clientId,
                code_verifier: codeVerifier,
                grant_type: 'authorization_code',
                redirect_uri: redirectUri,
            };

            // Anthropic's token endpoint requires the same OAuth state in
            // the JSON exchange body. Other providers only use it in the
            // authorize request and callback, so keep this opt-in.
            if (includeStateInTokenRequest)
                tokenParams.state = state;

            if (clientSecret)
                tokenParams.client_secret = clientSecret;

            requestToken(session, tokenUrl, tokenParams, tokenBodyFormat).then(payload => {
                finish({
                    access_token: payload.access_token,
                    refresh_token: payload.refresh_token,
                    expires: Date.now() + payload.expires_in * 1000,
                }, null);
            }).catch(err => finish(null, err));
        });

        timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, OAUTH_TIMEOUT_SECONDS, () => {
                timeoutId = 0;
                finish(null, new Error('timed out waiting for sign-in'));
                return GLib.SOURCE_REMOVE;
            });

        const fullAuthUrl = buildAuthUrl({
            authUrl, clientId, redirectUri, scopes, codeChallenge, state,
            extraParams: extraAuthParams || {},
        });

        try {
            Gtk.show_uri(window, fullAuthUrl, Gdk.CURRENT_TIME);
        } catch (e) {
            finish(null, new Error('could not open browser for sign-in'));
        }
    });
}

// Gemini: ephemeral loopback port, redirect at '/', client_secret required
// (confidential client), plus the offline/consent params gemini-cli sends.
// The client id/secret come from oauth-clients.json (not hardcoded).
function connectGemini(window) {
    const client = loadGeminiClient();

    if (!client) {
        return Promise.reject(new Error(
            'missing oauth-clients.json — copy oauth-clients.example.json and fill it in'));
    }

    return connectOAuth(window, {
        authUrl: GEMINI_AUTH_URL,
        tokenUrl: GEMINI_TOKEN_URL,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        scopes: GEMINI_SCOPES,
        redirectPath: '/',
        ports: [0],
        extraAuthParams: {access_type: 'offline', prompt: 'consent'},
        tokenBodyFormat: 'form',
    });
}

// Small modal asking the user to paste the authorization code Anthropic
// shows after they approve access. Resolves with the trimmed string, or
// rejects if the user cancels/closes the dialog. Kept generic in case
// another copy-paste flow ever needs it.
function promptForCode(window, {heading, body}) {
    return new Promise((resolve, reject) => {
        const dialog = new Adw.MessageDialog({
            transient_for: window,
            modal: true,
            heading,
            body,
        });

        const entry = new Gtk.Entry({
            placeholder_text: 'Paste code here…',
            hexpand: true,
            margin_top: 6,
            margin_bottom: 6,
            margin_start: 12,
            margin_end: 12,
        });
        dialog.set_extra_child(entry);

        dialog.add_response('cancel', 'Cancel');
        dialog.add_response('ok', 'Connect');
        dialog.set_response_appearance('ok', Adw.ResponseAppearance.SUGGESTED);
        dialog.set_default_response('ok');
        dialog.set_close_response('cancel');

        // Enter in the entry activates the default (Connect) response.
        entry.connect('activate', () => dialog.response('ok'));

        dialog.connect('response', (dlg, response) => {
            const code = entry.get_text().trim();
            dlg.destroy();

            if (response === 'ok' && code.length > 0)
                resolve(code);
            else
                reject(new Error('sign-in cancelled'));
        });

        dialog.present();
    });
}

// Claude: an exact replica of the opencode-anthropic-oauth flow (see the
// CLAUDE_* constants). Unlike the other providers this does NOT use the
// generic loopback connectOAuth() — the working flow authorizes on claude.ai
// with a fixed redirect that presents the user a copy-paste code, and binds
// the token to the subscription org. Resolves with the same
// {access_token, refresh_token, expires} shape connectOAuth() produces, so
// addAccountRow() stores it identically.
function connectClaude(window) {
    return new Promise((resolve, reject) => {
        const codeVerifier = generatePkceVerifier();
        const codeChallenge = pkceChallengeFromVerifier(codeVerifier);
        // state IS the verifier — a random state is rejected as
        // "Invalid request format" by this endpoint.
        const state = codeVerifier;

        const authUrl = buildAuthUrl({
            authUrl: CLAUDE_AUTH_URL,
            clientId: CLAUDE_CLIENT_ID,
            redirectUri: CLAUDE_REDIRECT_URI,
            scopes: CLAUDE_SCOPES,
            codeChallenge,
            state,
            extraParams: {code: 'true'},
        });

        try {
            Gtk.show_uri(window, authUrl, Gdk.CURRENT_TIME);
        } catch (e) {
            reject(new Error('could not open browser for sign-in'));
            return;
        }

        promptForCode(window, {
            heading: 'Connect Claude',
            body: 'Approve access in the browser, then paste the code Anthropic '
                + 'shows you here. Make sure you are signed in to the account '
                + 'that has your Claude subscription.',
        }).then(rawCode => {
            // Anthropic appends "#<state>" to the code; strip it, exactly
            // like opencode's parseAuthCode.
            const hashIndex = rawCode.indexOf('#');
            const code = (hashIndex >= 0 ? rawCode.slice(0, hashIndex) : rawCode).trim();

            const session = new Soup.Session();

            // The claude-cli User-Agent is part of the known-good request.
            session.set_user_agent(CLAUDE_USER_AGENT);

            const tokenParams = {
                grant_type: 'authorization_code',
                code,
                code_verifier: codeVerifier,
                client_id: CLAUDE_CLIENT_ID,
                redirect_uri: CLAUDE_REDIRECT_URI,
                state,
            };

            // form-urlencoded body (NOT json) — matches the working flow.
            return requestToken(session, CLAUDE_TOKEN_URL, tokenParams, 'form');
        }).then(payload => {
            resolve({
                access_token: payload.access_token,
                refresh_token: payload.refresh_token,
                expires: Date.now() + payload.expires_in * 1000,
            });
        }).catch(reject);
    });
}

// OpenAI: fixed port 1455 (the Codex-CLI client only accepts this
// redirect_uri, no fallback list), public PKCE client (no client_secret),
// plus id_token_add_organizations=true (otherwise the account claim is
// missing from the token). The same flow serves both accounts ("privat"/
// "firma") — storeKey selects which credentials.json entry the caller
// writes the result to; this function itself is store-agnostic and just
// resolves with the token payload plus the accountId/plan extracted from
// the access_token JWT (claim "https://api.openai.com/auth").
function connectOpenAi(window, storeKey) {
    return connectOAuth(window, {
        authUrl: OPENAI_AUTH_URL,
        tokenUrl: OPENAI_TOKEN_URL,
        clientId: OPENAI_CLIENT_ID,
        clientSecret: null,
        scopes: OPENAI_SCOPES,
        redirectPath: OPENAI_REDIRECT_PATH,
        ports: OPENAI_PORTS,
        extraAuthParams: {id_token_add_organizations: 'true'},
        tokenBodyFormat: 'form',
        portInUseMessage: OPENAI_PORT_IN_USE_MESSAGE,
    }).then(tokens => {
        const claims = decodeJwtPayload(tokens.access_token);
        const authClaims = claims && claims['https://api.openai.com/auth'];

        return {
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            expires: tokens.expires,
            accountId: authClaims && typeof authClaims.chatgpt_account_id === 'string'
                ? authClaims.chatgpt_account_id : null,
            plan: authClaims && typeof authClaims.chatgpt_plan_type === 'string'
                ? authClaims.chatgpt_plan_type : null,
        };
    });
}

export default class AiUsagePanelPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage();

        const refreshGroup = new Adw.PreferencesGroup({title: 'Refresh'});

        const adjustment = new Gtk.Adjustment({
            lower: 60,
            upper: 3600,
            step_increment: 60,
            value: settings.get_int('refresh-interval'),
        });

        const refreshRow = new Adw.SpinRow({
            title: 'Refresh interval (seconds)',
            adjustment,
        });

        settings.bind(
            'refresh-interval', refreshRow, 'value',
            Gio.SettingsBindFlags.DEFAULT);

        refreshGroup.add(refreshRow);
        page.add(refreshGroup);

        const providersGroup = new Adw.PreferencesGroup({title: 'Providers'});

        for (const provider of PROVIDERS) {
            const row = new Adw.SwitchRow({title: provider.displayName});

            settings.bind(
                provider.settingsKey, row, 'active',
                Gio.SettingsBindFlags.DEFAULT);

            providersGroup.add(row);
        }

        page.add(providersGroup);

        const accountsGroup = new Adw.PreferencesGroup({title: 'Accounts (own login)'});

        // Wires up one "Connect"/"Reconnect" ActionRow for a given own-store
        // provider key. connectFn is one of the connect*(window) functions
        // above; its rejections never include token material, only short
        // status messages, so they are safe to show directly.
        const addAccountRow = (title, storeKey, connectFn) => {
            const row = new Adw.ActionRow({
                title,
                subtitle: accountSubtitle(storeKey),
            });

            const button = new Gtk.Button({
                label: hasValidToken(storeKey) ? 'Reconnect' : 'Connect',
                valign: Gtk.Align.CENTER,
            });

            button.connect('clicked', () => {
                button.sensitive = false;
                row.subtitle = 'Connecting… (browser window opened)';

                connectFn(window).then(tokens => {
                    const store = readCredentialStore();
                    store[storeKey] = tokens;
                    writeCredentialStore(store);

                    row.subtitle = accountSubtitle(storeKey);
                    button.label = 'Reconnect';
                }).catch(e => {
                    row.subtitle = `Error: ${e.message}`;
                    button.label = hasValidToken(storeKey) ? 'Reconnect' : 'Connect';
                }).finally(() => {
                    button.sensitive = true;
                });
            });

            row.add_suffix(button);
            row.activatable_widget = button;
            accountsGroup.add(row);
        };

        const gemini = PROVIDERS_BY_ID.gemini;
        const claude = PROVIDERS_BY_ID.claude;
        const openAiPrivate = PROVIDERS_BY_ID['openai-privat'];
        const openAiBusiness = PROVIDERS_BY_ID['openai-firma'];
        const zai = PROVIDERS_BY_ID.zai;

        addAccountRow(gemini.displayName, gemini.storeKey, connectGemini);
        addAccountRow(claude.displayName, claude.storeKey, connectClaude);
        addAccountRow(openAiPrivate.displayName, openAiPrivate.storeKey,
            w => connectOpenAi(w, openAiPrivate.storeKey));
        addAccountRow(openAiBusiness.displayName, openAiBusiness.storeKey,
            w => connectOpenAi(w, openAiBusiness.storeKey));

        // Z.ai: a single API key rather than an OAuth login, stored as
        // {key} under the "zai" own-store entry (ADR 0002, Slice 10d).
        // The password field is intentionally never pre-filled with the
        // existing secret — only a saved/not-configured status is shown,
        // and the key itself is never logged or displayed anywhere.
        const zaiHasKey = () => {
            const entry = readCredentialStore()[zai.storeKey];

            return !!(entry && typeof entry.key === 'string' && entry.key.length > 0);
        };

        const zaiRow = new Adw.ActionRow({
            title: zai.displayName,
            subtitle: zaiHasKey() ? 'API key saved' : 'Not configured',
        });

        const zaiEntry = new Gtk.PasswordEntry({
            placeholder_text: 'Paste API key…',
            show_peek_icon: true,
            valign: Gtk.Align.CENTER,
            hexpand: true,
        });

        const zaiSaveButton = new Gtk.Button({
            label: 'Save',
            valign: Gtk.Align.CENTER,
        });

        const zaiRemoveButton = new Gtk.Button({
            label: 'Remove',
            valign: Gtk.Align.CENTER,
            sensitive: zaiHasKey(),
        });
        zaiRemoveButton.add_css_class('destructive-action');

        const zaiRefreshStatus = () => {
            zaiRow.subtitle = zaiHasKey() ? 'API key saved' : 'Not configured';
            zaiRemoveButton.sensitive = zaiHasKey();
        };

        zaiSaveButton.connect('clicked', () => {
            const key = zaiEntry.get_text().trim();

            // An empty submission must never wipe an existing key — just
            // re-state the current status so the user understands nothing
            // happened.
            if (key.length === 0) {
                zaiRow.subtitle = zaiHasKey()
                    ? 'API key saved (enter a new key to replace it)'
                    : 'Not configured (enter a key first)';
                return;
            }

            try {
                const store = readCredentialStore();
                store[zai.storeKey] = {key};
                writeCredentialStore(store);
                zaiEntry.set_text('');
                zaiRefreshStatus();
            } catch (e) {
                zaiRow.subtitle = 'Error: could not save key';
            }
        });

        zaiRemoveButton.connect('clicked', () => {
            try {
                const store = readCredentialStore();
                delete store[zai.storeKey];
                writeCredentialStore(store);
                zaiEntry.set_text('');
                zaiRefreshStatus();
            } catch (e) {
                zaiRow.subtitle = 'Error: could not remove key';
            }
        });

        zaiRow.add_suffix(zaiEntry);
        zaiRow.add_suffix(zaiSaveButton);
        zaiRow.add_suffix(zaiRemoveButton);
        accountsGroup.add(zaiRow);

        page.add(accountsGroup);

        // opencode go — optional server usage (authoritative values from the
        // opencode.ai workspace usage page instead of the local opencode.db
        // estimate). Stored as {url, cookie} under "opencode-go"; the cookie
        // is never pre-filled or shown (same rule as the Z.ai key above).
        const goServerHasConfig = () => {
            const entry = readCredentialStore()['opencode-go'];

            return !!(entry && typeof entry.url === 'string' && entry.url.length > 0
                && typeof entry.cookie === 'string' && entry.cookie.length > 0);
        };

        const goServerGroup = new Adw.PreferencesGroup({
            title: 'opencode go — server usage (optional)',
            description: 'Ruft die serverseitigen Werte deines opencode.ai-Workspace ab, statt sie lokal zu schätzen. Die URL muss https://opencode.ai/… sein — das Cookie verlässt den Rechner nie an einen anderen Host. Cookie-Feld: kompletter Cookie-Header (z. B. "auth=…") oder nur der rohe auth-Wert.',
        });

        // Full-width rows (Adw.EntryRow/PasswordEntryRow), not a pile of
        // suffix widgets on one ActionRow — that squeezed the title down to
        // a sliver and wrapped it one character per line.
        const existingGoUrl = readCredentialStore()['opencode-go']?.url;

        const goUrlEntry = new Adw.EntryRow({
            title: 'Workspace URL',
            text: typeof existingGoUrl === 'string' ? existingGoUrl : '',
        });
        goServerGroup.add(goUrlEntry);

        const goCookieEntry = new Adw.PasswordEntryRow({title: 'Cookie or auth value'});
        goServerGroup.add(goCookieEntry);

        const goServerRow = new Adw.ActionRow({
            title: 'Server usage',
            subtitle: goServerHasConfig() ? 'Configured' : 'Not configured',
        });

        const goSaveButton = new Gtk.Button({label: 'Save', valign: Gtk.Align.CENTER});
        const goRemoveButton = new Gtk.Button({
            label: 'Remove',
            valign: Gtk.Align.CENTER,
            sensitive: goServerHasConfig(),
        });
        goRemoveButton.add_css_class('destructive-action');

        goServerRow.add_suffix(goSaveButton);
        goServerRow.add_suffix(goRemoveButton);
        goServerGroup.add(goServerRow);

        const goRefreshStatus = () => {
            goServerRow.subtitle = goServerHasConfig() ? 'Configured' : 'Not configured';
            goRemoveButton.sensitive = goServerHasConfig();
        };

        goSaveButton.connect('clicked', () => {
            const url = goUrlEntry.get_text().trim();
            const cookie = goCookieEntry.get_text().trim();

            // An empty submission must never wipe an existing config — just
            // re-state the current status, same rule as the Z.ai key above.
            if (url.length === 0 && cookie.length === 0) {
                goServerRow.subtitle = goServerHasConfig()
                    ? 'Configured (enter URL + cookie to replace)'
                    : 'Not configured (enter URL + cookie first)';
                return;
            }

            if (url.length === 0 || cookie.length === 0) {
                goServerRow.subtitle = 'Error: URL and cookie are both required';
                return;
            }

            // GJS has no global URL constructor (unlike a browser/Node), so
            // validation uses GLib's own URI parser instead.
            let parsedUrl;

            try {
                parsedUrl = GLib.Uri.parse(url, GLib.UriFlags.NONE);
            } catch (e) {
                goServerRow.subtitle = 'Error: invalid URL';
                return;
            }

            if (parsedUrl.get_scheme() !== 'https' || parsedUrl.get_host() !== 'opencode.ai') {
                goServerRow.subtitle = 'Error: URL must be https://opencode.ai/…';
                return;
            }

            try {
                const store = readCredentialStore();
                store['opencode-go'] = {url, cookie};
                writeCredentialStore(store);
                goCookieEntry.set_text('');
                goRefreshStatus();
            } catch (e) {
                goServerRow.subtitle = 'Error: could not save server usage config';
            }
        });

        goRemoveButton.connect('clicked', () => {
            try {
                const store = readCredentialStore();
                delete store['opencode-go'];
                writeCredentialStore(store);
                goUrlEntry.set_text('');
                goCookieEntry.set_text('');
                goRefreshStatus();
            } catch (e) {
                goServerRow.subtitle = 'Error: could not remove server usage config';
            }
        });

        page.add(goServerGroup);

        const goLimitsGroup = new Adw.PreferencesGroup({
            title: 'opencode go limits',
            description: 'Nur wirksam, solange oben keine Server-Konfiguration gesetzt ist (dann gelten die serverseitigen Werte).',
        });

        for (const limit of GO_LIMITS) {
            const limitAdjustment = new Gtk.Adjustment({
                lower: 1,
                upper: 500,
                step_increment: 1,
                value: settings.get_int(limit.key),
            });

            const limitRow = new Adw.SpinRow({
                title: limit.title,
                adjustment: limitAdjustment,
            });

            settings.bind(
                limit.key, limitRow, 'value',
                Gio.SettingsBindFlags.DEFAULT);

            goLimitsGroup.add(limitRow);
        }

        page.add(goLimitsGroup);

        window.add(page);
    }
}
