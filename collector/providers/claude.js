'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const BaseProvider = require('./base.js');

// Our own, provider-agnostic credential store (ADR 0002 / Slice 10e). This
// is the primary credential source for this adapter.
const OWN_STORE_DIR = path.join(os.homedir(), '.config', 'ai-usage-panel');
const OWN_STORE_PATH = path.join(OWN_STORE_DIR, 'credentials.json');

// TEMPORARY read-only fallbacks (re-added on user request 2026-07-24): our
// own login's token is currently stuck on Anthropic's HTTP 429 rate limit,
// while the opencode / claude-CLI logins use a different token that still
// works. When the own-store token fails at the usage API, fall back to
// these read-only sources so Claude keeps showing fresh data. The own store
// stays the primary source and is never written by the fallback path — this
// is meant to be removed again once the own login's 429 clears.
const OPENCODE_AUTH_PATH = path.join(
    os.homedir(), '.local', 'share', 'opencode', 'auth.json');
const CLAUDE_CLI_CREDENTIALS_PATH = path.join(
    os.homedir(), '.claude', '.credentials.json');

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
// Public claude-code OAuth client (PKCE, no client_secret) — same client
// used by prefs.js' own-login flow; see ADR 0002.
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const SCOPES = 'user:file_upload user:inference user:mcp_servers user:profile user:sessions:claude_code';

const TOKEN_MARGIN_MS = 60_000;

const NOT_CONNECTED_ERROR = 'not connected — open preferences to connect';
const LOGIN_EXPIRED_ERROR = 'login expired — reconnect in extension preferences';
const LOGIN_REFRESH_FAILED_ERROR = 'login refresh failed — reconnect in extension preferences';

// Read our own credential store (ADR 0002). Returns {} on any error/missing
// file so callers can treat "no claude entry" uniformly. Never throws.
function readOwnStore() {
    let raw;

    try {
        raw = fs.readFileSync(OWN_STORE_PATH, 'utf8');
    } catch (e) {
        return {};
    }

    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        return {};
    }
}

// Write the own credential store atomically (tmp + rename) with chmod 600.
// Best-effort: a write failure here must not break the current fetch.
function writeOwnStore(store) {
    try {
        fs.mkdirSync(OWN_STORE_DIR, {recursive: true});

        const tmpPath = `${OWN_STORE_PATH}.tmp-${process.pid}`;

        fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
        fs.renameSync(tmpPath, OWN_STORE_PATH);
        fs.chmodSync(OWN_STORE_PATH, 0o600);
    } catch (e) {
        // Best-effort; see comment above.
    }
}

// Refreshes an access token via Claude's public PKCE client — no
// client_secret, matching the "kein client_secret" constraint verified from
// the claude binary. Anthropic's token endpoint expects a JSON body (not
// form-urlencoded, unlike Google's) — also verified from the claude binary.
// Returns {access_token, expires_in} or null on any
// transport/HTTP/payload failure; never throws.
async function refreshAccessToken(refreshToken) {
    const body = JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
        scope: SCOPES,
    });

    let response;

    try {
        response = await fetch(TOKEN_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body,
        });
    } catch (e) {
        return null;
    }

    if (!response.ok)
        return null;

    let payload;

    try {
        payload = await response.json();
    } catch (e) {
        return null;
    }

    if (!payload || typeof payload.access_token !== 'string' || payload.access_token.length === 0)
        return null;

    if (typeof payload.expires_in !== 'number')
        return null;

    return {
        access_token: payload.access_token,
        refresh_token: typeof payload.refresh_token === 'string'
            ? payload.refresh_token : refreshToken,
        expires_in: payload.expires_in,
    };
}

// Resolve a valid access token from our own credential store, refreshing it
// in place when expired. Always returns {token, error} — never null/undefined
// — since this store is the only credential source this adapter knows
// about: a missing/expired/unrefreshable entry is surfaced to the user
// directly instead of falling back to any other tool's login state.
async function resolveOwnStoreToken() {
    const store = readOwnStore();
    const entry = store && typeof store.claude === 'object' && store.claude !== null
        ? store.claude : null;

    if (!entry)
        return {token: null, error: NOT_CONNECTED_ERROR};

    if (typeof entry.access_token === 'string' && entry.access_token.length > 0
        && typeof entry.expires === 'number' && entry.expires > Date.now() + TOKEN_MARGIN_MS)
        return {token: entry.access_token, error: null};

    const refreshToken = typeof entry.refresh_token === 'string' && entry.refresh_token.length > 0
        ? entry.refresh_token : null;

    if (!refreshToken)
        return {token: null, error: LOGIN_EXPIRED_ERROR};

    const refreshed = await refreshAccessToken(refreshToken);

    if (!refreshed)
        return {token: null, error: LOGIN_REFRESH_FAILED_ERROR};

    const expires = Date.now() + refreshed.expires_in * 1000;

    writeOwnStore({
        ...store,
        claude: {
            access_token: refreshed.access_token,
            refresh_token: refreshed.refresh_token,
            expires,
        },
    });

    return {token: refreshed.access_token, error: null};
}

function toIsoOrNull(raw) {
    if (!raw)
        return null;

    try {
        return new Date(raw).toISOString();
    } catch (e) {
        return null;
    }
}

// TEMPORARY read-only fallback: opencode's stored anthropic OAuth token.
// Never writes; returns a valid non-expired access token or null.
function readOpencodeToken() {
    let parsed;

    try {
        parsed = JSON.parse(fs.readFileSync(OPENCODE_AUTH_PATH, 'utf8'));
    } catch (e) {
        return null;
    }

    const entry = parsed && parsed.anthropic;

    if (!entry || entry.type !== 'oauth'
        || typeof entry.access !== 'string' || entry.access.length === 0)
        return null;

    if (typeof entry.expires !== 'number' || entry.expires <= Date.now() + TOKEN_MARGIN_MS)
        return null;

    return entry.access;
}

// TEMPORARY read-only fallback: the claude CLI's own stored OAuth token.
function readClaudeCliToken() {
    let parsed;

    try {
        parsed = JSON.parse(fs.readFileSync(CLAUDE_CLI_CREDENTIALS_PATH, 'utf8'));
    } catch (e) {
        return null;
    }

    const entry = parsed && parsed.claudeAiOauth;

    if (!entry || typeof entry.accessToken !== 'string' || entry.accessToken.length === 0)
        return null;

    if (typeof entry.expiresAt !== 'number' || entry.expiresAt <= Date.now() + TOKEN_MARGIN_MS)
        return null;

    return entry.accessToken;
}

async function callUsageApi(access) {
    const response = await fetch(USAGE_URL, {
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${access}`,
            'anthropic-beta': 'oauth-2025-04-20',
            'Content-Type': 'application/json',
        },
    });

    return response;
}

class ClaudeProvider extends BaseProvider {
    constructor(opts = {}) {
        super('claude', opts);
    }

    async fetch() {
        // Primary: our own login (own credential store). Then TEMPORARY
        // read-only fallbacks (opencode -> claude CLI) so a rate-limited or
        // otherwise failing own token still yields fresh data. The own store
        // is never overwritten by the fallback path.
        const resolved = await resolveOwnStoreToken();

        const attempts = [];

        if (resolved.token)
            attempts.push(resolved.token);

        const opencodeToken = readOpencodeToken();

        if (opencodeToken)
            attempts.push(opencodeToken);

        const cliToken = readClaudeCliToken();

        if (cliToken)
            attempts.push(cliToken);

        if (attempts.length === 0)
            return this.errorEntry(resolved.error || NOT_CONNECTED_ERROR);

        let lastError = null;

        for (const token of attempts) {
            let response;

            try {
                response = await callUsageApi(token);
            } catch (e) {
                lastError = e && e.message ? e.message : String(e);
                continue;
            }

            if (response.ok) {
                let payload;

                try {
                    payload = await response.json();
                } catch (e) {
                    lastError = 'unexpected usage payload';
                    continue;
                }

                return this.mapPayload(payload);
            }

            lastError = response.status === 401
                ? LOGIN_EXPIRED_ERROR : `usage API HTTP ${response.status}`;
        }

        return this.errorEntry(lastError || `usage API HTTP error`);
    }

    mapPayload(payload) {
        const fiveHour = payload && payload.five_hour;
        const sevenDay = payload && payload.seven_day;

        const fivePercent = fiveHour && typeof fiveHour.utilization === 'number'
            ? fiveHour.utilization : null;
        const sevenPercent = sevenDay && typeof sevenDay.utilization === 'number'
            ? sevenDay.utilization : null;

        if (fivePercent === null && sevenPercent === null)
            return this.errorEntry('unexpected usage payload');

        let usedPercent;
        let resetsAtRaw;

        if (fivePercent === null) {
            usedPercent = sevenPercent;
            resetsAtRaw = sevenDay.resets_at;
        } else if (sevenPercent === null) {
            usedPercent = fivePercent;
            resetsAtRaw = fiveHour.resets_at;
        } else if (fivePercent >= sevenPercent) {
            usedPercent = fivePercent;
            resetsAtRaw = fiveHour.resets_at;
        } else {
            usedPercent = sevenPercent;
            resetsAtRaw = sevenDay.resets_at;
        }

        const detail = `5h ${fivePercent === null ? '–' : Math.round(fivePercent)}% · `
            + `7d ${sevenPercent === null ? '–' : Math.round(sevenPercent)}%`;

        let resetsAt = null;

        if (resetsAtRaw) {
            try {
                resetsAt = new Date(resetsAtRaw).toISOString();
            } catch (e) {
                resetsAt = null;
            }
        }

        const windows = [
            {
                label: '5h',
                percent: fivePercent === null ? null : Math.round(fivePercent),
                resetsAt: toIsoOrNull(fiveHour && fiveHour.resets_at),
            },
            {
                label: '7d',
                percent: sevenPercent === null ? null : Math.round(sevenPercent),
                resetsAt: toIsoOrNull(sevenDay && sevenDay.resets_at),
            },
        ];

        return this.okEntry({
            usedPercent: Math.round(usedPercent),
            detail,
            resetsAt,
            windows,
        });
    }
}

module.exports = ClaudeProvider;
