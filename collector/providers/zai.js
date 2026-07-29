'use strict';

const BaseProvider = require('../src/providers/provider.js');
const {CredentialStore} = require('../src/credentials/store.js');
const {requestJson} = require('../src/http/jsonClient.js');

// Our own, provider-agnostic credential store (ADR 0002, Slice 10d/10e,
// consolidated in Increment 4). This is the *only* place this adapter ever
// reads a key from. Unlike the OAuth providers, this is a single API key
// (no login/refresh flow), written by the "Z.ai" key field in extension
// preferences (prefs.js, GJS runtime — re-implemented there, not shared as
// a module).
const credentialStore = new CredentialStore();

const QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';

const NOT_CONNECTED_ERROR = 'not connected — open preferences to connect';

const AUTH_EXPIRED_MESSAGE = 'Z.ai API key expired or invalid — update it in preferences';

// Phrases (English + Chinese) that Z.ai's quota API is observed to return
// in body.msg when the configured API key is expired, incorrect, or
// otherwise invalid. Matched case-insensitively against the raw upstream
// string, which is never itself exposed in state/UI (see mapApiError()).
const AUTH_EXPIRED_PHRASES = [
    'expired',
    'incorrect',
    'invalid',
    '过期',
    '错误',
    '无效',
];

// Maps a raw Z.ai quota API failure (HTTP non-2xx or a JSON body reporting
// failure) to a stable, user-facing State V2 error entry. Never forwards
// the raw upstream string (which may be Chinese, English, or a mix) into
// error.message — only a fixed, English, stable message per code.
function mapApiError(rawMessage) {
    const text = typeof rawMessage === 'string' ? rawMessage.toLowerCase() : '';

    const isAuthExpired = AUTH_EXPIRED_PHRASES.some((phrase) => text.includes(phrase));

    if (isAuthExpired)
        return {code: 'auth-expired', message: AUTH_EXPIRED_MESSAGE};

    return {code: 'http', message: 'quota API request failed'};
}

// Resolve the API key to use from our own credential store (ADR 0002,
// populated by the "Z.ai" key field in prefs.js). Returns null when the
// store has no "zai" entry or the entry's key is empty/missing.
function resolveApiKey() {
    const entry = credentialStore.read().zai;

    if (!entry || typeof entry.key !== 'string' || entry.key.length === 0)
        return null;

    return entry.key;
}

// Resolves a stable {code, message} error pair from a non-2xx quota API
// response, given its already-parsed status/body (see callQuotaApi() —
// requestJson() parses the body once; this never re-reads or re-parses it).
// `body` is whatever requestJson() produced: a parsed JSON object, or null
// when the body was empty/non-JSON.
//
// A 401/403 always means the configured key was rejected — Z.ai does not
// reliably send a JSON body naming the failure on every such response (a
// non-JSON or empty body has been observed), so status alone is treated as
// authoritative for auth-expired rather than falling through to a generic
// "HTTP <status>" message that a body-less/malformed 401/403 would
// otherwise produce. Any other non-2xx status still goes through the
// bilingual body.msg phrase match (mapApiError()) with the same length
// bound as the success-path check, so upstream text can never balloon into
// state/error.message.
function resolveNonOkError(status, body) {
    if (status === 401 || status === 403)
        return {code: 'auth-expired', message: AUTH_EXPIRED_MESSAGE};

    const rawMessage = body && typeof body.msg === 'string'
            && body.msg.length > 0 && body.msg.length <= 64
        ? body.msg
        : `HTTP ${status}`;

    return mapApiError(rawMessage);
}

async function callQuotaApi(key) {
    return requestJson(QUOTA_URL, {
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${key}`,
            'Content-Type': 'application/json',
        },
        throwOnHttpError: false,
    });
}

class ZaiProvider extends BaseProvider {
    constructor(opts = {}) {
        super('zai', opts);
    }

    async fetch() {
        const key = resolveApiKey();

        if (!key)
            return this.errorEntry('auth-missing', NOT_CONNECTED_ERROR);

        let result;

        try {
            result = await callQuotaApi(key);
        } catch (e) {
            if (e && e.type === 'timeout')
                return this.errorEntry('timeout', 'quota API request timed out');

            if (e && e.type === 'malformed-response')
                return this.errorEntry('internal', 'unexpected quota payload');

            return this.errorEntry('unavailable', 'quota API request failed');
        }

        if (!result.ok) {
            const {code, message} = resolveNonOkError(result.status, result.json);

            return this.errorEntry(code, message);
        }

        const body = result.json;

        if (!body || body.success !== true || body.code !== 200
                || !body.data || !Array.isArray(body.data.limits)) {
            if (body && typeof body.msg === 'string' && body.msg.length > 0
                    && body.msg.length <= 64) {
                const {code, message} = mapApiError(body.msg);

                return this.errorEntry(code, message);
            }

            return this.errorEntry('internal', 'unexpected quota payload');
        }

        return this.mapPayload(body.data);
    }

    mapPayload(data) {
        const tokenLimits = data.limits.filter((entry) => entry
            && entry.type === 'TOKENS_LIMIT'
            && typeof entry.percentage === 'number');

        // Z.ai identifies quota windows via unit + number. The untouched 5h
        // window may omit nextResetTime entirely, so reset-time sorting would
        // drop it and mislabel the weekly window as 5h.
        const fiveHour = tokenLimits.find((entry) =>
            entry.unit === 3 && entry.number === 5);
        const sevenDay = tokenLimits.find((entry) =>
            entry.unit === 6 && entry.number === 1);

        if (!fiveHour || !sevenDay)
            return this.errorEntry('internal', 'unexpected quota payload');

        const fivePercent = fiveHour.percentage;
        const sevenPercent = sevenDay.percentage;

        const usedPercent = Math.max(fivePercent, sevenPercent);

        const maxWindow = sevenPercent >= fivePercent
            ? sevenDay : fiveHour;

        let resetsAt = null;

        try {
            resetsAt = new Date(maxWindow.nextResetTime).toISOString();
        } catch (e) {
            resetsAt = null;
        }

        let detail = `5h ${Math.round(fivePercent)}% · `
            + `7d ${Math.round(sevenPercent)}%`;

        const timeLimit = data.limits.find((entry) => entry && entry.type === 'TIME_LIMIT'
            && typeof entry.usage === 'number' && typeof entry.currentValue === 'number');

        const note = timeLimit
            ? `tools ${timeLimit.currentValue}/${timeLimit.usage}` : null;

        if (note)
            detail += ` · ${note}`;

        const toIsoOrNull = (ms) => {
            if (typeof ms !== 'number')
                return null;

            try {
                return new Date(ms).toISOString();
            } catch (e) {
                return null;
            }
        };

        // State V2's window schema only permits `resetsAt` when it is a
        // valid ISO string — omit it entirely rather than emit null when
        // toIsoOrNull() can't produce one (e.g. the untouched 5h window
        // often has no nextResetTime; mirrors claude.js).
        const fiveWindow = {label: '5h', percent: Math.round(fivePercent)};
        const fiveResetsAt = toIsoOrNull(fiveHour.nextResetTime);

        if (fiveResetsAt)
            fiveWindow.resetsAt = fiveResetsAt;

        const sevenWindow = {label: '7d', percent: Math.round(sevenPercent)};
        const sevenResetsAt = toIsoOrNull(sevenDay.nextResetTime);

        if (sevenResetsAt)
            sevenWindow.resetsAt = sevenResetsAt;

        const windows = [fiveWindow, sevenWindow];

        return this.okEntry({
            usedPercent: Math.round(usedPercent),
            detail,
            resetsAt,
            windows,
            note,
        });
    }
}

// Exposed as a static for unit testing the pure mapping logic in
// isolation, without needing to mock the network/credential store.
ZaiProvider.mapApiError = mapApiError;

// Exposed as a static for unit testing the non-2xx status/body mapping in
// isolation, using plain (status, body) arguments — no network, no
// Response-like stand-in, and no credential store mocking required.
ZaiProvider.resolveNonOkError = resolveNonOkError;

module.exports = ZaiProvider;
