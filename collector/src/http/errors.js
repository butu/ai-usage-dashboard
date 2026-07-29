'use strict';

// Typed errors thrown by the shared HTTP JSON adapter (collector/src/http/
// jsonClient.js). Every instance carries only non-sensitive metadata (an
// internal `type` category, and where useful a numeric HTTP status or a
// timeout duration) — never request/response headers, request bodies,
// access/refresh tokens, API keys, or raw upstream response bodies. Callers
// (provider adapters) are expected to catch these and produce their own
// stable, user-facing State v2 error entries; the messages here are for
// internal/developer use only and are deliberately generic.

class HttpAdapterError extends Error {
    constructor(type, message) {
        super(message);
        this.name = 'HttpAdapterError';
        // One of: 'timeout' | 'transport' | 'http-status' | 'auth' |
        // 'malformed-response'.
        this.type = type;
    }
}

class HttpTimeoutError extends HttpAdapterError {
    constructor(timeoutMs) {
        super('timeout', `request timed out after ${timeoutMs}ms`);
        this.name = 'HttpTimeoutError';
        this.timeoutMs = timeoutMs;
    }
}

// A network-level failure (DNS, TLS, connection reset, ...). Node's own
// fetch() error messages sometimes embed the request URL; that is not a
// secret, but nothing else about the failed request is retained here.
class HttpTransportError extends HttpAdapterError {
    constructor() {
        super('transport', 'request failed');
        this.name = 'HttpTransportError';
    }
}

// A non-2xx HTTP response that is not classified as an auth failure. Only
// the numeric status is retained.
class HttpStatusError extends HttpAdapterError {
    constructor(status) {
        super('http-status', `unexpected HTTP status ${status}`);
        this.name = 'HttpStatusError';
        this.status = status;
    }
}

// A 401/403 HTTP response — surfaced as its own category since almost every
// authenticated provider needs to special-case "the token was rejected"
// distinctly from other HTTP failures.
class HttpAuthError extends HttpAdapterError {
    constructor(status) {
        super('auth', `authentication failed (HTTP ${status})`);
        this.name = 'HttpAuthError';
        this.status = status;
    }
}

// The response body could not be parsed as JSON. The raw body text is
// intentionally never attached to this error.
class HttpMalformedResponseError extends HttpAdapterError {
    constructor() {
        super('malformed-response', 'response body was not valid JSON');
        this.name = 'HttpMalformedResponseError';
    }
}

module.exports = {
    HttpAdapterError,
    HttpTimeoutError,
    HttpTransportError,
    HttpStatusError,
    HttpAuthError,
    HttpMalformedResponseError,
};
