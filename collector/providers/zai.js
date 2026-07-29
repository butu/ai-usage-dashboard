'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const BaseProvider = require('../src/providers/provider.js');

// Our own, provider-agnostic credential store (ADR 0002, Slice 10d/10e).
// This is the *only* place this adapter ever reads a key from. Unlike the
// OAuth providers, this is a single API key (no login/refresh flow),
// written by the "Z.ai" key field in extension preferences (prefs.js, GJS
// runtime — re-implemented there, not shared as a module).
const OWN_STORE_DIR = path.join(os.homedir(), '.config', 'ai-usage-panel');
const OWN_STORE_PATH = path.join(OWN_STORE_DIR, 'credentials.json');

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

// Read our own credential store. Returns {} on any error/missing file so
// callers can treat "no zai entry" uniformly. Never throws.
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

// Resolve the API key to use from our own credential store (ADR 0002,
// populated by the "Z.ai" key field in prefs.js). Returns null when the
// store has no "zai" entry or the entry's key is empty/missing.
function resolveApiKey() {
    const entry = readOwnStore().zai;

    if (!entry || typeof entry.key !== 'string' || entry.key.length === 0)
        return null;

    return entry.key;
}

// Resolves a stable {code, message} error pair from a non-2xx quota API
// response. Z.ai sometimes returns a JSON body with a `msg` field (e.g. on
// 401/403) that carries the same bilingual auth-expired phrasing as the
// success-path failure body — without this, those responses fell through
// to a generic "HTTP <status>" message and never matched
// AUTH_EXPIRED_PHRASES. Uses only the standard Response#json() API, is
// resilient to a non-JSON or unreadable body, and bounds the message
// length identically to the success-path check so upstream text can never
// balloon into state/error.message.
async function resolveNonOkError(response) {
    let body = null;

    try {
        body = await response.json();
    } catch (e) {
        body = null;
    }

    const rawMessage = body && typeof body.msg === 'string'
            && body.msg.length > 0 && body.msg.length <= 64
        ? body.msg
        : `HTTP ${response.status}`;

    return mapApiError(rawMessage);
}

async function callQuotaApi(key) {
    const response = await fetch(QUOTA_URL, {
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${key}`,
            'Content-Type': 'application/json',
        },
    });

    return response;
}

class ZaiProvider extends BaseProvider {
    constructor(opts = {}) {
        super('zai', opts);
    }

    async fetch() {
        const key = resolveApiKey();

        if (!key)
            return this.errorEntry('auth-missing', NOT_CONNECTED_ERROR);

        let response;

        try {
            response = await callQuotaApi(key);
        } catch (e) {
            return this.errorEntry('unavailable', e && e.message ? e.message : String(e));
        }

        if (!response.ok) {
            const {code, message} = await resolveNonOkError(response);

            return this.errorEntry(code, message);
        }

        let body;

        try {
            body = await response.json();
        } catch (e) {
            return this.errorEntry('internal', 'unexpected quota payload');
        }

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

// Exposed as a static for unit testing the non-2xx body-parsing logic in
// isolation, using a synthetic {status, json()} response stand-in — no
// network or credential store mocking required.
ZaiProvider.resolveNonOkError = resolveNonOkError;

module.exports = ZaiProvider;
