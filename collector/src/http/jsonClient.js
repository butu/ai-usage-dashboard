'use strict';

const {
    HttpTimeoutError,
    HttpTransportError,
    HttpStatusError,
    HttpAuthError,
    HttpMalformedResponseError,
} = require('./errors.js');

// Shared, timeout-capable Node HTTP JSON adapter (Increment 4, Slice 2).
// Node built-ins only: global fetch(), AbortController/AbortSignal. Used by
// every authenticated provider adapter for both token-refresh calls and
// usage/quota calls, and by the token-refresh orchestration seam
// (collector/src/credentials/tokenRefresh.js).
const DEFAULT_TIMEOUT_MS = 10_000;

// Performs a single HTTP request and parses its JSON body.
//
// - `timeoutMs` (default 10s) bounds the whole request via
//   AbortSignal.timeout(); an optional caller-supplied `signal` is combined
//   in via AbortSignal.any() so external cancellation works too.
// - On a 2xx response, the body is always parsed as JSON; a parse failure
//   throws HttpMalformedResponseError (the body text itself is never
//   retained or exposed).
// - On a non-2xx response, when `throwOnHttpError` (default true) the call
//   throws HttpAuthError (401/403) or HttpStatusError (any other non-2xx)
//   without attempting to read the body. Some providers (e.g. Z.ai) need to
//   inspect the non-2xx body themselves for their own error mapping — pass
//   `throwOnHttpError: false` to instead get back `{status, ok: false,
//   json}` (json is null when the body wasn't parseable JSON, never
//   throwing for that case).
// - Any transport-level failure (DNS/TLS/connection reset/refused/...)
//   throws HttpTransportError; a timeout throws HttpTimeoutError. Neither
//   ever includes request headers, request body, or credentials.
async function requestJson(url, {
    method = 'GET',
    headers = {},
    body = undefined,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal: externalSignal = null,
    throwOnHttpError = true,
} = {}) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal
        ? AbortSignal.any([timeoutSignal, externalSignal])
        : timeoutSignal;

    let response;

    try {
        response = await fetch(url, {method, headers, body, signal});
    } catch (e) {
        if (e && e.name === 'TimeoutError')
            throw new HttpTimeoutError(timeoutMs);

        // An externally-aborted signal (caller cancellation) is reported as
        // a transport failure too — this adapter has no separate category
        // for caller-initiated cancellation.
        throw new HttpTransportError();
    }

    if (response.ok) {
        let json;

        try {
            json = await response.json();
        } catch (e) {
            throw new HttpMalformedResponseError();
        }

        return {status: response.status, ok: true, json};
    }

    if (throwOnHttpError) {
        if (response.status === 401 || response.status === 403)
            throw new HttpAuthError(response.status);

        throw new HttpStatusError(response.status);
    }

    let json = null;

    try {
        json = await response.json();
    } catch (e) {
        json = null;
    }

    return {status: response.status, ok: false, json};
}

module.exports = {requestJson, DEFAULT_TIMEOUT_MS};
