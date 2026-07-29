'use strict';

const fs = require('fs');
const path = require('path');

const BaseProvider = require('../src/providers/provider.js');
const {CredentialStore} = require('../src/credentials/store.js');
const {resolveOAuthToken} = require('../src/credentials/tokenRefresh.js');
const {requestJson} = require('../src/http/jsonClient.js');

// Our own, provider-agnostic credential store (ADR 0002 / Slice 10e,
// consolidated in Increment 4). This is the *only* place this adapter ever
// reads credentials from — no other tool's login state is consulted or
// required.
const credentialStore = new CredentialStore();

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

    let result;

    try {
        result = await requestJson(REFRESH_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: body.toString(),
        });
    } catch (e) {
        return null;
    }

    const payload = result.json;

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
    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'gemini',
        isMissing: (entry) => !entry,
        isValid: (entry) => typeof entry.access_token === 'string' && entry.access_token.length > 0
            && typeof entry.expires === 'number' && entry.expires > Date.now() + TOKEN_MARGIN_MS,
        getRefreshToken: (entry) => typeof entry.refresh_token === 'string'
            && entry.refresh_token.length > 0 ? entry.refresh_token : null,
        refresh: refreshAccessToken,
        buildEntry: (refreshed, entry, refreshToken) => ({
            access_token: refreshed.access_token,
            refresh_token: refreshToken,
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

async function callQuotaApi(accessToken) {
    return requestJson(QUOTA_URL, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
        throwOnHttpError: false,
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

        let result;

        try {
            result = await callQuotaApi(resolved.token);
        } catch (e) {
            if (e && e.type === 'timeout')
                return this.errorEntry('timeout', 'quota API request timed out');

            if (e && e.type === 'malformed-response')
                return this.errorEntry('internal', 'unexpected quota payload');

            return this.errorEntry('unavailable', 'quota API request failed');
        }

        if (!result.ok)
            return this.errorEntry('http', `quota API HTTP ${result.status}`);

        return this.mapPayload(result.json);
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
