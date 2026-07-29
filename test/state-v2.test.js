'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {STATE_VERSION, validateState} = require('../collector/src/state/schema.js');

const fixturesDir = path.join(__dirname, '..', 'shared', 'fixtures', 'state');

function fixture(name) {
    return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8'));
}

test('accepts the golden and stale V2 state fixtures', () => {
    assert.equal(STATE_VERSION, 2);
    assert.deepEqual(validateState(fixture('v2-golden.json')), {ok: true, errors: []});
    assert.deepEqual(validateState(fixture('v2-stale.json')), {ok: true, errors: []});
});

test('accepts demo-state.json as a valid V2 fixture', () => {
    const demoStatePath = path.join(__dirname, '..', 'demo-state.json');
    const demoState = JSON.parse(fs.readFileSync(demoStatePath, 'utf8'));

    assert.deepEqual(validateState(demoState), {ok: true, errors: []});
});

test('rejects V1 and future-version cache shapes without throwing', () => {
    const v1 = {
        generatedAt: '2026-07-28T12:00:00Z',
        providers: [{provider: 'claude', ok: true}],
    };
    const v3 = {
        schemaVersion: 3,
        generatedAt: '2026-07-28T12:00:00Z',
        collector: {version: '2.0.0', durationMs: 125},
        providers: [],
    };

    for (const input of [v1, v3]) {
        assert.doesNotThrow(() => validateState(input));
        assert.equal(validateState(input).ok, false);
    }
});
