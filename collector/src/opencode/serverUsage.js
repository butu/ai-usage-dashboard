'use strict';

const {HttpTimeoutError, HttpTransportError, HttpMalformedResponseError} = require('../http/errors.js');

// Plain, testable helpers for opencode-go's optional server-usage source
// (an "opencode-go": {url, cookie} entry in credentials.json, written by
// prefs.js). Authoritative, autoritative values straight from the
// opencode.ai workspace usage page, instead of deriving usage from the
// local opencode.db. No provider/BaseProvider/CredentialStore imports here
// on purpose — this module only ever sees plain values (an entry object, a
// cookie string, a URL, an HTML string), never touches disk or the State
// v2 schema, so it stays trivially unit-testable.

const ALLOWED_HOST = 'opencode.ai';
const SERVER_TIMEOUT_MS = 15_000;

// Re-checks https+host even though prefs.js enforces this on save —
// credentials.json can be hand-edited, and the cookie must never be sent to
// any host but opencode.ai. Throws a short, cookie-free Error on failure.
function validateServerEntry(entry) {
    if (!entry || typeof entry.url !== 'string' || entry.url.length === 0)
        throw new Error('missing url');

    if (typeof entry.cookie !== 'string' || entry.cookie.length === 0)
        throw new Error('missing cookie');

    let parsedUrl;

    try {
        parsedUrl = new URL(entry.url);
    } catch (e) {
        throw new Error('invalid url');
    }

    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== ALLOWED_HOST)
        throw new Error(`url must be https://${ALLOWED_HOST}/…`);

    return {url: parsedUrl.toString(), cookie: entry.cookie};
}

// Accepts either a full Cookie header value (e.g. "auth=…" or
// "oc_locale=de; auth=…") or, for UX, a single raw auth session value
// pasted without the "auth=" prefix — recognized only when it has neither
// "=" nor ";" (a single unambiguous token), so arbitrary malformed
// multi-cookie strings are never silently rewritten. Never logs the value.
function resolveCookieHeader(cookie) {
    if (cookie.includes('=') || cookie.includes(';'))
        return cookie;

    return `auth=${cookie}`;
}

// Fetches the workspace usage page HTML with a bounded timeout. Mirrors
// ../http/jsonClient.js's {ok, status, ...} contract and reuses its typed
// errors, but returns text instead of parsing JSON (which doesn't apply to
// an HTML page) — jsonClient.js itself needs no changes for this.
async function fetchServerHtml(url, cookie, {timeoutMs = SERVER_TIMEOUT_MS} = {}) {
    const signal = AbortSignal.timeout(timeoutMs);
    let response;

    try {
        response = await fetch(url, {
            method: 'GET',
            headers: {Accept: 'text/html', Cookie: resolveCookieHeader(cookie)},
            signal,
        });
    } catch (e) {
        if (e && e.name === 'TimeoutError')
            throw new HttpTimeoutError(timeoutMs);

        throw new HttpTransportError();
    }

    if (!response.ok)
        return {ok: false, status: response.status};

    try {
        return {ok: true, status: response.status, text: await response.text()};
    } catch (e) {
        throw new HttpMalformedResponseError();
    }
}

// The usage page hydrates via `key:$R[35]={status:"ok",resetInSec:5149,
// usagePercent:33}` — not valid JSON (unquoted keys, $R refs), so this is a
// targeted extraction, not a general parser. Matching up to the first "}"
// is sufficient since these payloads are flat (no nested objects/arrays).
function extractHydrationObject(html, key) {
    const re = new RegExp(`${key}:\\$R\\[\\d+\\]=\\{([^}]*)\\}`);
    const match = re.exec(html);
    return match ? match[1] : null;
}

// Only accepts status:"ok" with a positive finite resetInSec and a finite,
// non-negative usagePercent; anything else (including a negative percent)
// is treated as absent so the caller surfaces a clear parse error instead
// of a wrong value. Website values are 0..100, but a stray >100 is clamped
// rather than rejected, so a transient server-side quirk doesn't take down
// the whole display — a negative percent, however, is never shown.
function parseHydrationWindow(raw) {
    if (typeof raw !== 'string')
        return null;

    const statusMatch = /status:"([^"]*)"/.exec(raw);

    if (!statusMatch || statusMatch[1] !== 'ok')
        return null;

    const resetMatch = /resetInSec:(-?\d+(?:\.\d+)?)/.exec(raw);
    const percentMatch = /usagePercent:(-?\d+(?:\.\d+)?)/.exec(raw);

    if (!resetMatch || !percentMatch)
        return null;

    const resetInSec = Number(resetMatch[1]);
    const usagePercent = Number(percentMatch[1]);

    if (!Number.isFinite(resetInSec) || resetInSec <= 0
            || !Number.isFinite(usagePercent) || usagePercent < 0)
        return null;

    return {resetInSec, usagePercent: Math.min(usagePercent, 100)};
}

// Parses the 5h/7d/30d hydration objects (rollingUsage/weeklyUsage/
// monthlyUsage) from the workspace usage page HTML. null if any is missing
// or malformed.
function parseServerHydration(html) {
    if (typeof html !== 'string' || html.length === 0)
        return null;

    const rollingUsage = parseHydrationWindow(extractHydrationObject(html, 'rollingUsage'));
    const weeklyUsage = parseHydrationWindow(extractHydrationObject(html, 'weeklyUsage'));
    const monthlyUsage = parseHydrationWindow(extractHydrationObject(html, 'monthlyUsage'));

    if (!rollingUsage || !weeklyUsage || !monthlyUsage)
        return null;

    return {rollingUsage, weeklyUsage, monthlyUsage};
}

module.exports = {
    SERVER_TIMEOUT_MS,
    validateServerEntry,
    resolveCookieHeader,
    fetchServerHtml,
    parseServerHydration,
};
