'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const ClaudeProvider = require('../collector/providers/claude.js');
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

test('mapPayload: both windows present yields two schema-valid windows', () => {
    const provider = new ClaudeProvider();
    const entry = provider.mapPayload({
        five_hour: {utilization: 12.4, resets_at: '2026-01-01T00:00:00Z'},
        seven_day: {utilization: 55.6, resets_at: '2026-01-02T00:00:00Z'},
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.error, null);
    assert.equal(entry.windows.length, 2);

    for (const window of entry.windows) {
        assert.equal(typeof window.percent, 'number');
        assert.ok(Number.isFinite(window.percent));
        assert.notEqual(window.percent, null);
    }

    assert.deepEqual(entry.windows.map((w) => w.label), ['5h', '7d']);
    assert.equal(entry.windows[0].percent, 12);
    assert.equal(entry.windows[1].percent, 56);
    assert.equal(entry.usedPercent, 56);
    assert.equal(entry.detail, '5h 12% · 7d 56%');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: only one valid window (partial payload) omits the missing one, no null percent', () => {
    const provider = new ClaudeProvider();

    // seven_day missing entirely; five_hour has a usable utilization.
    const entry = provider.mapPayload({
        five_hour: {utilization: 33, resets_at: '2026-01-01T00:00:00Z'},
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.error, null);
    assert.equal(entry.windows.length, 1);
    assert.equal(entry.windows[0].label, '5h');
    assert.equal(entry.windows[0].percent, 33);
    assert.notEqual(entry.windows[0].percent, null);
    assert.equal(entry.usedPercent, 33);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: only seven_day valid (five_hour non-numeric utilization) omits the 5h window', () => {
    const provider = new ClaudeProvider();

    const entry = provider.mapPayload({
        five_hour: {utilization: 'not-a-number', resets_at: '2026-01-01T00:00:00Z'},
        seven_day: {utilization: 71, resets_at: '2026-01-02T00:00:00Z'},
    });

    assert.equal(entry.status, 'ok');
    assert.equal(entry.windows.length, 1);
    assert.equal(entry.windows[0].label, '7d');
    assert.equal(entry.windows[0].percent, 71);
    assert.equal(entry.usedPercent, 71);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: both windows missing/invalid yields an internal error entry', () => {
    const provider = new ClaudeProvider();

    const entry = provider.mapPayload({});

    assert.equal(entry.status, 'error');
    assert.equal(entry.windows.length, 0);
    assert.ok(entry.error);
    assert.equal(entry.error.code, 'internal');

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});

test('mapPayload: window without a usable resets_at omits the resetsAt field entirely (not null)', () => {
    const provider = new ClaudeProvider();

    const entry = provider.mapPayload({
        five_hour: {utilization: 10},
    });

    assert.equal(entry.windows.length, 1);
    assert.equal('resetsAt' in entry.windows[0], false);

    assert.deepEqual(validateEntry(entry), {ok: true, errors: []});
});
