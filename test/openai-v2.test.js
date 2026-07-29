'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const OpenAiProvider = require('../collector/providers/openai.js');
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

test('mapPayload: both windows with valid reset_at include resetsAt', () => {
    const provider = new OpenAiProvider();
    const entry = provider.mapPayload({
        rate_limit: {
            primary_window: {used_percent: 20, limit_window_seconds: 10800, reset_at: 1_800_000_000},
            secondary_window: {used_percent: 80, limit_window_seconds: 604800, reset_at: 1_800_100_000},
        },
        plan_type: 'plus',
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 2);

    for (const window of entry.windows)
        assert.equal(typeof window.resetsAt, 'string');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: window with missing reset_at omits resetsAt entirely (not null)', () => {
    const provider = new OpenAiProvider();
    const entry = provider.mapPayload({
        rate_limit: {
            primary_window: {used_percent: 20, limit_window_seconds: 10800},
        },
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 1);
    assert.equal('resetsAt' in entry.windows[0], false);
    // Provider-level resetsAt stays nullable — unaffected by this fix.
    assert.equal(entry.resetsAt, null);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: window with a non-numeric reset_at omits resetsAt entirely (not null)', () => {
    const provider = new OpenAiProvider();
    const entry = provider.mapPayload({
        rate_limit: {
            primary_window: {used_percent: 20, limit_window_seconds: 10800, reset_at: 'not-a-number'},
        },
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 1);
    assert.equal('resetsAt' in entry.windows[0], false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: no usable rate limit data yields an internal error entry', () => {
    const provider = new OpenAiProvider();
    const entry = provider.mapPayload({rate_limit: {}});

    assert.equal(entry.status, 'error');
    assert.equal(entry.windows.length, 0);
    assert.equal(entry.error.code, 'internal');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});
