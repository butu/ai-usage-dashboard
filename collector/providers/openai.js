'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const BaseProvider = require('../src/providers/provider.js');

// Our own, provider-agnostic credential store (ADR 0002), keyed by an
// arbitrary storeKey per account (e.g. "openai:privat" / "openai:firma").
// This is the *only* place this adapter ever reads credentials from — no
// other tool's login state is consulted or required. A missing storeKey
// (should not happen in practice, see REGISTRY in collector.js) or a
// missing/expired own-store entry is surfaced to the user directly.
const OWN_STORE_DIR = path.join(os.homedir(), '.config', 'ai-usage-panel');
const OWN_STORE_PATH = path.join(OWN_STORE_DIR, 'credentials.json');

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
// Public Codex-CLI OAuth client (PKCE, no client_secret) — same client used
// by prefs.js' own-login flow; see ADR 0002 / Slice 10c.
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

const TOKEN_MARGIN_MS = 60_000;

const NOT_CONNECTED_ERROR = 'not connected — open preferences to connect';
const LOGIN_EXPIRED_ERROR = 'own OpenAI login expired — reconnect in extension preferences';
const LOGIN_REFRESH_FAILED_ERROR = 'own OpenAI login refresh failed — reconnect in extension preferences';

// Decode a JWT's middle segment (payload) without any signature
// verification — we only ever read claims out of a token OpenAI itself just
// issued to us over TLS, never trust an externally-supplied token. Returns
// null on any parse failure; never throws.
function decodeJwtPayload(token) {
    if (typeof token !== 'string')
        return null;

    const parts = token.split('.');

    if (parts.length < 2)
        return null;

    try {
        const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = payload + '='.repeat((4 - payload.length % 4) % 4);
        const json = Buffer.from(padded, 'base64').toString('utf8');

        return JSON.parse(json);
    } catch (e) {
        return null;
    }
}

// Extract {accountId, plan} from an OpenAI access_token JWT. Both come from
// the "https://api.openai.com/auth" claim — verified from Codex-CLI JWTs.
function claimsFromAccessToken(accessToken) {
    const claims = decodeJwtPayload(accessToken);
    const authClaims = claims && claims['https://api.openai.com/auth'];

    return {
        accountId: authClaims && typeof authClaims.chatgpt_account_id === 'string'
            ? authClaims.chatgpt_account_id : null,
        plan: authClaims && typeof authClaims.chatgpt_plan_type === 'string'
            ? authClaims.chatgpt_plan_type : null,
    };
}

// Read our own credential store (ADR 0002). Returns {} on any error/missing
// file so callers can treat "no entry" uniformly. Never throws.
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

// Refreshes an access token via OpenAI's public Codex-CLI PKCE client — no
// client_secret. Token endpoint expects form-urlencoded (verified: the
// endpoint accepts form). Returns {access_token, expires_in} or null on any
// transport/HTTP/payload failure; never throws.
async function refreshAccessToken(refreshToken) {
    const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
    });

    let response;

    try {
        response = await fetch(TOKEN_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: body.toString(),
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

    return {access_token: payload.access_token, expires_in: payload.expires_in};
}

// Resolve a valid access token + accountId from our own credential store
// for the given storeKey, refreshing it in place when expired. Always
// returns {token, accountId, error} — never null — a missing/expired/
// unrefreshable entry is surfaced to the user directly instead of falling
// back to any other tool's login state.
async function resolveOwnStoreToken(storeKey) {
    if (!storeKey)
        return {token: null, accountId: null, code: 'auth-missing', error: NOT_CONNECTED_ERROR};

    const store = readOwnStore();
    const entry = store && typeof store[storeKey] === 'object' && store[storeKey] !== null
        ? store[storeKey] : null;

    if (!entry || typeof entry.access_token !== 'string' || entry.access_token.length === 0)
        return {token: null, accountId: null, code: 'auth-missing', error: NOT_CONNECTED_ERROR};

    if (typeof entry.expires === 'number' && entry.expires > Date.now() + TOKEN_MARGIN_MS)
        return {token: entry.access_token, accountId: entry.accountId || null, error: null};

    const refreshToken = typeof entry.refresh_token === 'string' && entry.refresh_token.length > 0
        ? entry.refresh_token : null;

    if (!refreshToken)
        return {token: null, accountId: null, code: 'auth-expired', error: LOGIN_EXPIRED_ERROR};

    const refreshed = await refreshAccessToken(refreshToken);

    if (!refreshed)
        return {token: null, accountId: null, code: 'auth-expired', error: LOGIN_REFRESH_FAILED_ERROR};

    const expires = Date.now() + refreshed.expires_in * 1000;
    const {accountId: newAccountId, plan: newPlan} = claimsFromAccessToken(refreshed.access_token);
    const accountId = newAccountId || entry.accountId || null;
    const plan = newPlan || entry.plan || null;

    writeOwnStore({
        ...store,
        [storeKey]: {
            access_token: refreshed.access_token,
            refresh_token: refreshToken,
            expires,
            accountId,
            plan,
        },
    });

    return {token: refreshed.access_token, accountId, error: null};
}

async function callUsageApi(access, accountId) {
    const response = await fetch(USAGE_URL, {
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${access}`,
            'ChatGPT-Account-Id': accountId,
            'Content-Type': 'application/json',
        },
    });

    return response;
}

// Derive a short window label from its length in seconds, e.g. 3h / 7d.
function windowLabel(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
        return 'window';

    if (seconds < 86400)
        return `${Math.round(seconds / 3600)}h`;

    return `${Math.round(seconds / 86400)}d`;
}

class OpenAiProvider extends BaseProvider {
    // A storeKey must always be passed in opts (e.g.
    // new OpenAiProvider('openai-privat', {storeKey: 'openai:privat'})) —
    // see REGISTRY in collector.js. Without one, fetch() reports
    // "not connected" rather than reading any credential from elsewhere.
    constructor(name = 'openai', opts = {}) {
        super(name, opts);
    }

    async fetch() {
        const storeKey = this._opts && this._opts.storeKey;
        const resolved = await resolveOwnStoreToken(storeKey);

        if (!resolved.token)
            return this.errorEntry(resolved.code || 'auth-missing', resolved.error);

        if (!resolved.accountId)
            return this.errorEntry('not-configured', 'no openai accountId in own store — reconnect in extension preferences');

        return this._fetchAndMap(resolved.token, resolved.accountId);
    }

    async _fetchAndMap(access, accountId) {
        let response;

        try {
            response = await callUsageApi(access, accountId);
        } catch (e) {
            return this.errorEntry('unavailable', e && e.message ? e.message : String(e));
        }

        if (response.status === 401)
            return this.errorEntry('auth-expired', LOGIN_EXPIRED_ERROR);

        if (!response.ok)
            return this.errorEntry('http', `usage API HTTP ${response.status}`);

        let payload;

        try {
            payload = await response.json();
        } catch (e) {
            return this.errorEntry('internal', 'unexpected usage payload');
        }

        return this.mapPayload(payload);
    }

    mapPayload(payload) {
        const rateLimit = payload && payload.rate_limit;

        const windows = [
            rateLimit && rateLimit.secondary_window,
            rateLimit && rateLimit.primary_window,
        ].filter((w) => w && typeof w.used_percent === 'number');

        if (windows.length === 0)
            return this.errorEntry('internal', 'no rate limit data');

        let maxWindow = windows[0];

        for (const w of windows) {
            if (w.used_percent > maxWindow.used_percent)
                maxWindow = w;
        }

        let usedPercent = Math.round(maxWindow.used_percent);

        if (rateLimit.limit_reached === true && usedPercent < 100)
            usedPercent = 100;

        const sorted = windows.slice().sort((a, b) => {
            const aSeconds = typeof a.limit_window_seconds === 'number'
                ? a.limit_window_seconds : Infinity;
            const bSeconds = typeof b.limit_window_seconds === 'number'
                ? b.limit_window_seconds : Infinity;

            return aSeconds - bSeconds;
        });

        let detail = sorted
            .map((w) => `${windowLabel(w.limit_window_seconds)} ${Math.round(w.used_percent)}%`)
            .join(' · ');

        const planType = typeof payload.plan_type === 'string' && payload.plan_type.length > 0
            ? payload.plan_type : null;

        if (planType)
            detail += ` · ${planType}`;

        let resetsAt = null;

        if (typeof maxWindow.reset_at === 'number') {
            try {
                resetsAt = new Date(maxWindow.reset_at * 1000).toISOString();
            } catch (e) {
                resetsAt = null;
            }
        }

        const outputWindows = sorted.map((w) => {
            let windowResetsAt = null;

            if (typeof w.reset_at === 'number') {
                try {
                    windowResetsAt = new Date(w.reset_at * 1000).toISOString();
                } catch (e) {
                    windowResetsAt = null;
                }
            }

            const window = {
                label: windowLabel(w.limit_window_seconds),
                percent: Math.round(w.used_percent),
            };

            // State V2's window schema only permits `resetsAt` when it is a
            // valid ISO string — omit it entirely rather than emit null
            // when reset_at is absent/invalid (mirrors claude.js).
            if (windowResetsAt)
                window.resetsAt = windowResetsAt;

            return window;
        });

        return this.okEntry({
            usedPercent,
            detail,
            resetsAt,
            windows: outputWindows,
            note: planType,
        });
    }
}

module.exports = OpenAiProvider;
