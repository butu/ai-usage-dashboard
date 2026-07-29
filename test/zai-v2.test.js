'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const ZaiProvider = require('../collector/providers/zai.js');
const {validateState} = require('../collector/src/state/schema.js');
const {requestJson} = require('../collector/src/http/jsonClient.js');

// Starts a throwaway local HTTP server bound to 127.0.0.1 whose response is
// fully controlled by `handler(req, res)`. Never talks to the real network,
// and never touches the credential store.
function startServer(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);

        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function serverUrl(server) {
    return `http://127.0.0.1:${server.address().port}/`;
}

function closeServer(server) {
    return new Promise((resolve) => server.close(resolve));
}

// Wraps a single provider entry in a minimal, otherwise-valid V2 state
// envelope so we can reuse the real schema validator instead of
// hand-rolling window assertions.
function validateEntry(entry) {
    return validateState({
        schemaVersion: 2,
        generatedAt: new Date().toISOString(),
        collector: {version: 'test', durationMs: 1},
        providers: [entry],
    });
}

function limitEntry(unit, number, percentage, nextResetTime) {
    const entry = {type: 'TOKENS_LIMIT', unit, number, percentage};

    if (nextResetTime !== undefined)
        entry.nextResetTime = nextResetTime;

    return entry;
}

test('mapPayload: both windows with valid nextResetTime include resetsAt', () => {
    const provider = new ZaiProvider();
    const entry = provider.mapPayload({
        limits: [
            limitEntry(3, 5, 12, 1_800_000_000_000),
            limitEntry(6, 1, 55, 1_800_100_000_000),
        ],
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 2);

    for (const window of entry.windows)
        assert.equal(typeof window.resetsAt, 'string');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: untouched 5h window without nextResetTime omits resetsAt entirely (not null)', () => {
    const provider = new ZaiProvider();
    const entry = provider.mapPayload({
        limits: [
            limitEntry(3, 5, 0),
            limitEntry(6, 1, 40, 1_800_100_000_000),
        ],
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 2);

    const fiveHour = entry.windows.find((w) => w.label === '5h');
    const sevenDay = entry.windows.find((w) => w.label === '7d');

    assert.equal('resetsAt' in fiveHour, false);
    assert.equal(typeof sevenDay.resetsAt, 'string');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: window with a non-numeric nextResetTime omits resetsAt entirely (not null)', () => {
    const provider = new ZaiProvider();
    const entry = provider.mapPayload({
        limits: [
            limitEntry(3, 5, 12, 'not-a-number'),
            limitEntry(6, 1, 55, 1_800_100_000_000),
        ],
    });

    assert.equal(entry.status, 'ok');
    const fiveHour = entry.windows.find((w) => w.label === '5h');

    assert.equal('resetsAt' in fiveHour, false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: missing required windows yields an internal error entry', () => {
    const provider = new ZaiProvider();
    const entry = provider.mapPayload({limits: []});

    assert.equal(entry.status, 'error');
    assert.equal(entry.windows.length, 0);
    assert.equal(entry.error.code, 'internal');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

// mapApiError() is the pure mapper that turns a raw Z.ai upstream failure
// message (observed to be bilingual — English or Chinese — and never
// meant to reach state/UI verbatim) into a stable, English, user-facing
// State V2 error entry. Exercised directly (synthetic strings only) so
// these tests don't need to mock the network or credential store.

test('mapApiError: English "token expired or incorrect" upstream message maps to auth-expired', () => {
    const provider = new ZaiProvider();
    const {code, message} = ZaiProvider.mapApiError('token expired or incorrect');
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.match(entry.error.message, /expired or invalid/i);
    assert.equal(/[\u4e00-\u9fff]/.test(entry.error.message), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapApiError: Chinese "令牌过期或错误" upstream message maps to the same auth-expired code/message', () => {
    const provider = new ZaiProvider();
    const english = ZaiProvider.mapApiError('token expired or incorrect');
    const chinese = ZaiProvider.mapApiError('令牌过期或错误');

    assert.deepEqual(chinese, english);

    const entry = provider.errorEntry(chinese.code, chinese.message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.equal(/[\u4e00-\u9fff]/.test(entry.error.message), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

// resolveNonOkError() is what fetch() calls for a non-2xx HTTP response,
// given the already-parsed (status, body) that requestJson() produced (see
// callQuotaApi()/fetch() — no synthetic Response-like wrapper). These tests
// exercise that status/body mapping directly, without mocking the network
// or credential store.

test('resolveNonOkError: HTTP 401 with English JSON msg body maps to auth-expired', () => {
    const provider = new ZaiProvider();
    const {code, message} = ZaiProvider.resolveNonOkError(401, {msg: 'API key expired'});
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.match(entry.error.message, /expired or invalid/i);
    assert.equal(/[\u4e00-\u9fff]/.test(entry.error.message), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('resolveNonOkError: HTTP 403 with Chinese JSON msg body maps to the same auth-expired code/message', () => {
    const provider = new ZaiProvider();
    const {code, message} = ZaiProvider.resolveNonOkError(403, {msg: '密钥无效'});
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.equal(/[\u4e00-\u9fff]/.test(entry.error.message), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('resolveNonOkError: HTTP 500 with a non-JSON body falls back to a generic http error, not raw upstream text', () => {
    const provider = new ZaiProvider();
    // requestJson() sets json to null when a non-2xx body wasn't parseable
    // JSON — this is the local adaptation of that already-parsed shape.
    const {code, message} = ZaiProvider.resolveNonOkError(500, null);
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'http');
    assert.equal(entry.error.message.includes('500'), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

// Major finding from the independent review: a 401/403 with a non-JSON or
// empty body previously fell through to mapApiError(`HTTP ${status}`),
// which never matches AUTH_EXPIRED_PHRASES, so the user saw a generic
// "quota API request failed" instead of the stable auth-expired message —
// even though a 401/403 always means the key was rejected. Status alone
// must be authoritative for these two codes, independent of body content.

test('resolveNonOkError: HTTP 401 with a non-JSON (null) body still maps to auth-expired', () => {
    const provider = new ZaiProvider();
    const {code, message} = ZaiProvider.resolveNonOkError(401, null);
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.equal(entry.error.message, 'Z.ai API key expired or invalid — update it in preferences');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('resolveNonOkError: HTTP 403 with an empty JSON object body still maps to auth-expired', () => {
    const provider = new ZaiProvider();
    const {code, message} = ZaiProvider.resolveNonOkError(403, {});
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.equal(entry.error.message, 'Z.ai API key expired or invalid — update it in preferences');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('resolveNonOkError: HTTP 401 with an unrelated JSON msg body still maps to auth-expired (status wins)', () => {
    const provider = new ZaiProvider();
    const {code, message} = ZaiProvider.resolveNonOkError(401, {msg: 'internal server busy, please retry later'});
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.equal(entry.error.message.includes('internal server busy'), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapApiError: non-auth upstream failure message maps to a generic http error, not the raw text', () => {
    const provider = new ZaiProvider();
    const {code, message} = ZaiProvider.mapApiError('internal server busy, please retry later');
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'http');
    assert.equal(entry.error.message.includes('internal server busy'), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

// Integration-boundary tests: real requestJson() call against a local
// HTTP server, feeding its exact (status, json) output into
// resolveNonOkError() — the same shape callQuotaApi()/fetch() pass in
// production, without a synthetic Response-like wrapper. No credential
// store or real network involved.

test('integration: a 401 with a JSON auth-expired body round-trips through requestJson() to auth-expired', async () => {
    const server = await startServer((req, res) => {
        res.writeHead(401, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({msg: 'API key expired'}));
    });

    try {
        const provider = new ZaiProvider();
        const result = await requestJson(serverUrl(server), {throwOnHttpError: false});

        assert.equal(result.ok, false);
        assert.equal(result.status, 401);

        const {code, message} = ZaiProvider.resolveNonOkError(result.status, result.json);
        const entry = provider.errorEntry(code, message);

        assert.equal(entry.error.code, 'auth-expired');
        assert.equal(entry.error.message, 'Z.ai API key expired or invalid — update it in preferences');
    } finally {
        await closeServer(server);
    }
});

test('integration: a 403 with a non-JSON/empty body still round-trips through requestJson() to auth-expired', async () => {
    const server = await startServer((req, res) => {
        // No body at all, and no Content-Type — the exact "non-JSON/empty"
        // shape observed from Z.ai on some auth failures.
        res.writeHead(403);
        res.end();
    });

    try {
        const provider = new ZaiProvider();
        const result = await requestJson(serverUrl(server), {throwOnHttpError: false});

        assert.equal(result.ok, false);
        assert.equal(result.status, 403);
        assert.equal(result.json, null);

        const {code, message} = ZaiProvider.resolveNonOkError(result.status, result.json);
        const entry = provider.errorEntry(code, message);

        assert.equal(entry.error.code, 'auth-expired');
        assert.equal(entry.error.message, 'Z.ai API key expired or invalid — update it in preferences');
        // Never surface the raw (absent) upstream body/status text/headers.
        assert.equal(entry.error.message.includes('403'), false);
    } finally {
        await closeServer(server);
    }
});
