'use strict';

const BaseProvider = require('../src/providers/provider.js');
const {CredentialStore} = require('../src/credentials/store.js');
const {resolveOAuthToken} = require('../src/credentials/tokenRefresh.js');
const {requestJson} = require('../src/http/jsonClient.js');

// Our own, provider-agnostic credential store (ADR 0002 / Slice 10e,
// consolidated in Increment 4). This is the *only* place this adapter ever
// reads credentials from — no other tool's login state is consulted or
// required. (The temporary read-only opencode / claude-CLI fallbacks were
// removed again as intended.)
const credentialStore = new CredentialStore();

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
// Public claude-code OAuth client (PKCE, no client_secret) — same client
// used by prefs.js' own-login flow; see ADR 0002.
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

const TOKEN_MARGIN_MS = 60_000;

const NOT_CONNECTED_ERROR = 'not connected — open preferences to connect';
const LOGIN_EXPIRED_ERROR = 'login expired — reconnect in extension preferences';
const LOGIN_REFRESH_FAILED_ERROR = 'login refresh failed — reconnect in extension preferences';
const NO_SUBSCRIPTION_ORG_ERROR =
    'no quota for the connected organization — reconnect and pick the org with your Claude subscription';

// Refreshes an access token via Claude's public PKCE client — no
// client_secret, matching the "kein client_secret" constraint verified from
// the claude binary. Anthropic's token endpoint expects a JSON body (not
// form-urlencoded, unlike Google's) — also verified from the claude binary.
// Returns {access_token, expires_in} or null on any
// transport/HTTP/payload failure; never throws.
async function refreshAccessToken(refreshToken) {
    // NOTE: no `scope` here. Anthropic's token endpoint rejects a scope
    // parameter on refresh_token grants with 400 invalid_scope (verified);
    // the refreshed token keeps the scopes granted at authorization time.
    const body = JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
    });

    let result;

    try {
        result = await requestJson(TOKEN_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body,
        });
    } catch (e) {
        return null;
    }

    const payload = result.json;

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
    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'claude',
        isMissing: (entry) => !entry,
        isValid: (entry) => typeof entry.access_token === 'string' && entry.access_token.length > 0
            && typeof entry.expires === 'number' && entry.expires > Date.now() + TOKEN_MARGIN_MS,
        getRefreshToken: (entry) => typeof entry.refresh_token === 'string'
            && entry.refresh_token.length > 0 ? entry.refresh_token : null,
        refresh: refreshAccessToken,
        buildEntry: (refreshed) => ({
            access_token: refreshed.access_token,
            refresh_token: refreshed.refresh_token,
            expires: Date.now() + refreshed.expires_in * 1000,
        }),
    });

    switch (result.status) {
        case 'valid':
        case 'refreshed':
            return {token: result.token, error: null};
        case 'no-refresh-token':
            return {token: null, code: 'auth-expired', error: LOGIN_EXPIRED_ERROR};
        case 'refresh-failed':
            return {token: null, code: 'auth-expired', error: LOGIN_REFRESH_FAILED_ERROR};
        case 'missing':
        default:
            return {token: null, code: 'auth-missing', error: NOT_CONNECTED_ERROR};
    }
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

async function callUsageApi(access) {
    return requestJson(USAGE_URL, {
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${access}`,
            'anthropic-beta': 'oauth-2025-04-20',
            'Content-Type': 'application/json',
        },
        throwOnHttpError: false,
    });
}

class ClaudeProvider extends BaseProvider {
    constructor(opts = {}) {
        super('claude', opts);
    }

    async fetch() {
        // Own credential store only — no other tool's login is consulted.
        const resolved = await resolveOwnStoreToken();

        if (!resolved.token)
            return this.errorEntry(resolved.code || 'auth-missing', resolved.error || NOT_CONNECTED_ERROR);

        let result;

        try {
            result = await callUsageApi(resolved.token);
        } catch (e) {
            if (e && e.type === 'timeout')
                return this.errorEntry('timeout', 'usage API request timed out');

            if (e && e.type === 'malformed-response')
                return this.errorEntry('internal', 'unexpected usage payload');

            return this.errorEntry('unavailable', 'usage API request failed');
        }

        if (!result.ok) {
            if (result.status === 401)
                return this.errorEntry('auth-expired', LOGIN_EXPIRED_ERROR);

            // A 429 here is almost never a real rate limit: the usage API
            // answers this way when the token is bound to an organization
            // without a Claude subscription (e.g. an `api_individual` /
            // api_evaluation org). Verified by comparing two tokens of the
            // same account at the same moment — the one bound to the
            // subscription org returned 200. Say so, otherwise this looks
            // like a transient hiccup and the panel silently keeps showing
            // stale numbers.
            if (result.status === 429)
                return this.errorEntry('not-configured', NO_SUBSCRIPTION_ORG_ERROR);

            return this.errorEntry('http', `usage API HTTP ${result.status}`);
        }

        return this.mapPayload(result.json);
    }

    mapPayload(payload) {
        const fiveHour = payload && payload.five_hour;
        const sevenDay = payload && payload.seven_day;

        const fivePercent = fiveHour && typeof fiveHour.utilization === 'number'
            ? fiveHour.utilization : null;
        const sevenPercent = sevenDay && typeof sevenDay.utilization === 'number'
            ? sevenDay.utilization : null;

        if (fivePercent === null && sevenPercent === null)
            return this.errorEntry('internal', 'unexpected usage payload');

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

        // State V2's window schema requires a finite numeric `percent` (no
        // null placeholder) and, when present, an ISO-string `resetsAt` —
        // so only the windows that actually have a usable percentage are
        // included here; the other one is simply omitted rather than
        // emitted with a null percent that would fail schema validation.
        const windows = [];

        if (fivePercent !== null) {
            const window = {label: '5h', percent: Math.round(fivePercent)};
            const fiveResetsAt = toIsoOrNull(fiveHour && fiveHour.resets_at);

            if (fiveResetsAt)
                window.resetsAt = fiveResetsAt;

            windows.push(window);
        }

        if (sevenPercent !== null) {
            const window = {label: '7d', percent: Math.round(sevenPercent)};
            const sevenResetsAt = toIsoOrNull(sevenDay && sevenDay.resets_at);

            if (sevenResetsAt)
                window.resetsAt = sevenResetsAt;

            windows.push(window);
        }

        return this.okEntry({
            usedPercent: Math.round(usedPercent),
            detail,
            resetsAt,
            windows,
        });
    }
}

module.exports = ClaudeProvider;
