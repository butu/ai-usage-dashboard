'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const ZaiProvider = require('../collector/providers/zai.js');
const {validateState} = require('../collector/src/state/schema.js');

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

// resolveNonOkError() is what fetch() calls for a non-2xx HTTP response
// before this fix, a 401/403 with a JSON body naming the auth failure was
// never inspected — only the generic "HTTP <status>" string reached
// mapApiError(), so auth-expired was missed. These tests exercise that
// body-parsing step directly via a synthetic {status, json()} response,
// without mocking the network or credential store.

test('resolveNonOkError: HTTP 401 with English JSON msg body maps to auth-expired', async () => {
    const provider = new ZaiProvider();
    const response = {
        status: 401,
        json: async () => ({msg: 'API key expired'}),
    };

    const {code, message} = await ZaiProvider.resolveNonOkError(response);
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.match(entry.error.message, /expired or invalid/i);
    assert.equal(/[\u4e00-\u9fff]/.test(entry.error.message), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('resolveNonOkError: HTTP 403 with Chinese JSON msg body maps to the same auth-expired code/message', async () => {
    const provider = new ZaiProvider();
    const response = {
        status: 403,
        json: async () => ({msg: '密钥无效'}),
    };

    const {code, message} = await ZaiProvider.resolveNonOkError(response);
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'auth-expired');
    assert.equal(/[\u4e00-\u9fff]/.test(entry.error.message), false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('resolveNonOkError: HTTP 500 with a non-JSON body falls back to a generic http error, not raw upstream text', async () => {
    const provider = new ZaiProvider();
    const response = {
        status: 500,
        json: async () => {
            throw new SyntaxError('Unexpected token in JSON');
        },
    };

    const {code, message} = await ZaiProvider.resolveNonOkError(response);
    const entry = provider.errorEntry(code, message);

    assert.equal(entry.status, 'error');
    assert.equal(entry.error.code, 'http');
    assert.equal(entry.error.message.includes('500'), false);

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
