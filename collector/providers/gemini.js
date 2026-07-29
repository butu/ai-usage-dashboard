'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const BaseProvider = require('../src/providers/provider.js');

// Our own, provider-agnostic credential store (ADR 0002 / Slice 10e). This
// is the *only* place this adapter ever reads credentials from — no other
// tool's login state is consulted or required.
const OWN_STORE_DIR = path.join(os.homedir(), '.config', 'ai-usage-panel');
const OWN_STORE_PATH = path.join(OWN_STORE_DIR, 'credentials.json');

const QUOTA_URL = 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota';
const REFRESH_URL = 'https://oauth2.googleapis.com/token';

// The gemini-cli OAuth client pair (id + secret) is NOT hardcoded — it lives
// in oauth-clients.json in the extension root (gitignored; see
// oauth-clients.example.json). Loaded lazily so a missing file degrades to a
// clear "not connected" error rather than a crash. path: this file is at
// collector/providers/, so the extension root is two levels up.
const OAUTH_CLIENTS_PATH = path.join(__dirname, '..', '..', 'oauth-clients.json');

function geminiClient() {
    try {
        const raw = fs.readFileSync(OAUTH_CLIENTS_PATH, 'utf8');
        const parsed = JSON.parse(raw);
        const g = parsed && parsed.gemini;

        if (g && typeof g.client_id === 'string' && typeof g.client_secret === 'string'
            && g.client_id.length > 0 && g.client_secret.length > 0)
            return {clientId: g.client_id, clientSecret: g.client_secret};
    } catch (e) {
        // fall through
    }

    return null;
}

const TOKEN_MARGIN_MS = 60_000;

const NOT_CONNECTED_ERROR = 'not connected — open preferences to connect';
const LOGIN_EXPIRED_ERROR = 'own Gemini login expired — reconnect in extension preferences';
const LOGIN_REFRESH_FAILED_ERROR = 'own Gemini login refresh failed — reconnect in extension preferences';

// Read our own credential store (ADR 0002). Returns {} on any error/missing
// file so callers can treat "no gemini entry" uniformly. Never throws.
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

async function refreshAccessToken(refreshToken) {
    const client = geminiClient();

    if (!client)
        return null;

    const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: client.clientId,
        client_secret: client.clientSecret,
    });

    const response = await fetch(REFRESH_URL, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: body.toString(),
    });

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

// Resolve a valid access token from our own credential store, refreshing it
// in place when expired. Always returns {token, error} — never null/undefined
// — since this store is the only credential source this adapter knows
// about: a missing/expired/unrefreshable entry is surfaced to the user
// directly instead of falling back to any other tool's login state.
async function resolveOwnStoreToken() {
    const store = readOwnStore();
    const entry = store && typeof store.gemini === 'object' && store.gemini !== null
        ? store.gemini : null;

    if (!entry)
        return {token: null, code: 'auth-missing', error: NOT_CONNECTED_ERROR};

    if (typeof entry.access_token === 'string' && entry.access_token.length > 0
        && typeof entry.expires === 'number' && entry.expires > Date.now() + TOKEN_MARGIN_MS)
        return {token: entry.access_token, error: null};

    const refreshToken = typeof entry.refresh_token === 'string' && entry.refresh_token.length > 0
        ? entry.refresh_token : null;

    if (!refreshToken)
        return {token: null, code: 'auth-expired', error: LOGIN_EXPIRED_ERROR};

    let refreshed;

    try {
        refreshed = await refreshAccessToken(refreshToken);
    } catch (e) {
        refreshed = null;
    }

    if (!refreshed)
        return {token: null, code: 'auth-expired', error: LOGIN_REFRESH_FAILED_ERROR};

    const expires = Date.now() + refreshed.expires_in * 1000;

    writeOwnStore({
        ...store,
        gemini: {access_token: refreshed.access_token, refresh_token: refreshToken, expires},
    });

    return {token: refreshed.access_token, error: null};
}

async function callQuotaApi(accessToken) {
    return fetch(QUOTA_URL, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
    });
}

class GeminiProvider extends BaseProvider {
    constructor(opts = {}) {
        super('gemini', opts);
    }

    async fetch() {
        const resolved = await resolveOwnStoreToken();

        if (!resolved.token)
            return this.errorEntry(resolved.code || 'auth-missing', resolved.error);

        let response;

        try {
            response = await callQuotaApi(resolved.token);
        } catch (e) {
            return this.errorEntry('unavailable', e && e.message ? e.message : String(e));
        }

        if (!response.ok)
            return this.errorEntry('http', `quota API HTTP ${response.status}`);

        let payload;

        try {
            payload = await response.json();
        } catch (e) {
            return this.errorEntry('internal', 'unexpected quota payload');
        }

        return this.mapPayload(payload);
    }

    mapPayload(payload) {
        const buckets = payload && Array.isArray(payload.buckets) ? payload.buckets : null;

        if (!buckets || buckets.length === 0)
            return this.errorEntry('internal', 'no quota buckets');

        const entries = [];

        for (const bucket of buckets) {
            if (!bucket || typeof bucket.remainingFraction !== 'number'
                || !Number.isFinite(bucket.remainingFraction))
                continue;

            let used = Math.round((1 - bucket.remainingFraction) * 100);

            used = Math.max(0, Math.min(100, used));

            entries.push({
                used,
                resetTime: bucket.resetTime,
            });
        }

        if (entries.length === 0)
            return this.errorEntry('internal', 'no quota buckets');

        let maxEntry = entries[0];

        for (const entry of entries) {
            if (entry.used > maxEntry.used)
                maxEntry = entry;
        }

        let resetsAt = null;

        if (maxEntry.resetTime) {
            try {
                resetsAt = new Date(maxEntry.resetTime).toISOString();
            } catch (e) {
                resetsAt = null;
            }

            if (Number.isNaN(Date.parse(maxEntry.resetTime)))
                resetsAt = null;
        }

        // Google only documents a daily, model-agnostic CLI quota; the API
        // exposes per-model buckets instead. We conservatively surface the
        // highest used% across all buckets as a single 24h window, without
        // naming any model.
        const detail = `24h ${maxEntry.used}%`;

        // State V2's window schema only permits `resetsAt` when it is a
        // valid ISO string — omit it entirely rather than emit null when
        // the quota API didn't send a usable resetTime (mirrors claude.js).
        const window = {
            label: '24h',
            percent: maxEntry.used,
        };

        if (resetsAt)
            window.resetsAt = resetsAt;

        const windows = [window];

        return this.okEntry({
            usedPercent: maxEntry.used,
            detail,
            resetsAt,
            windows,
        });
    }
}

module.exports = GeminiProvider;
