'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const GeminiProvider = require('../collector/providers/gemini.js');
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

test('mapPayload: bucket with a valid resetTime includes resetsAt', () => {
    const provider = new GeminiProvider();
    const entry = provider.mapPayload({
        buckets: [
            {remainingFraction: 0.4, resetTime: '2026-01-01T00:00:00Z'},
        ],
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 1);
    assert.equal(entry.windows[0].label, '24h');
    assert.equal(entry.windows[0].percent, 60);
    assert.equal(entry.windows[0].resetsAt, '2026-01-01T00:00:00.000Z');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: bucket with missing resetTime omits resetsAt entirely (not null)', () => {
    const provider = new GeminiProvider();
    const entry = provider.mapPayload({
        buckets: [
            {remainingFraction: 0.9},
        ],
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 1);
    assert.equal('resetsAt' in entry.windows[0], false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: bucket with an invalid resetTime omits resetsAt entirely (not null)', () => {
    const provider = new GeminiProvider();
    const entry = provider.mapPayload({
        buckets: [
            {remainingFraction: 0.5, resetTime: 'not-a-date'},
        ],
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 1);
    assert.equal('resetsAt' in entry.windows[0], false);
    // Provider-level resetsAt stays nullable — unaffected by this fix.
    assert.equal(entry.resetsAt, null);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: no usable buckets yields an internal error entry', () => {
    const provider = new GeminiProvider();
    const entry = provider.mapPayload({buckets: []});

    assert.equal(entry.status, 'error');
    assert.equal(entry.windows.length, 0);
    assert.equal(entry.error.code, 'internal');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});
