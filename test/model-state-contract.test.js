'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('isCompatibleState accepts only V2-shaped objects with a providers array', async () => {
    const {isCompatibleState} = await import('../lib/model/stateContract.js');

    assert.equal(isCompatibleState({schemaVersion: 2, providers: []}), true);
    assert.equal(isCompatibleState({schemaVersion: 2, providers: [{id: 'claude'}]}), true);
});

test('isCompatibleState rejects missing, invalid, or non-V2 shapes', async () => {
    const {isCompatibleState} = await import('../lib/model/stateContract.js');

    assert.equal(isCompatibleState(null), false);
    assert.equal(isCompatibleState(undefined), false);
    assert.equal(isCompatibleState({}), false);
    // V1-shaped cache: no schemaVersion.
    assert.equal(isCompatibleState({generatedAt: '2026-07-28T12:00:00Z', providers: []}), false);
    // Unknown/future schema version.
    assert.equal(isCompatibleState({schemaVersion: 3, providers: []}), false);
    assert.equal(isCompatibleState({schemaVersion: 1, providers: []}), false);
    // schemaVersion right, but providers missing or wrong type.
    assert.equal(isCompatibleState({schemaVersion: 2}), false);
    assert.equal(isCompatibleState({schemaVersion: 2, providers: {}}), false);
    assert.equal(isCompatibleState({schemaVersion: 2, providers: 'nope'}), false);
    assert.equal(isCompatibleState('not an object'), false);
    assert.equal(isCompatibleState(42), false);
});

// lib/runtime/stateSource.js imports gi://GLib/gi://Gio and can only be
// executed inside GNOME Shell's GJS runtime (see tools/gjs-check.sh for its
// syntax gate), so this checks by source inspection — without executing the
// module — that it re-exports isCompatibleState from the shared model
// module rather than redefining its own copy of the V2 contract.
test('StateSource sources isCompatibleState from the shared model module', () => {
    const source = fs.readFileSync(
        path.join(__dirname, '..', 'lib', 'runtime', 'stateSource.js'), 'utf8');

    assert.match(source, /from ['"]\.\.\/model\/stateContract\.js['"]/);
    assert.match(source, /export\s*\{\s*isCompatibleState\s*\}/);
    assert.doesNotMatch(source, /schemaVersion === 2/);
});
