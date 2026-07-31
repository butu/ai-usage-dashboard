'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('classifyProvider buckets by status, unknown/disabled hidden', async () => {
    const {classifyProvider} = await import('../lib/model/providerStatus.js');

    assert.equal(classifyProvider({status: 'ok'}), 'connected');
    assert.equal(classifyProvider({status: 'auth-missing'}), 'auth-missing');
    assert.equal(classifyProvider({status: 'error'}), 'transient');
    assert.equal(classifyProvider({status: 'disabled'}), 'hidden');
    assert.equal(classifyProvider({status: 'something-unrecognised'}), 'hidden');
    assert.equal(classifyProvider({}), 'hidden');
});

test('displayName resolves known catalog ids to their display name', async () => {
    const {displayName} = await import('../lib/model/providerStatus.js');

    assert.equal(displayName('claude'), 'Claude');
    assert.equal(displayName('gemini'), 'Gemini');
    assert.equal(displayName('openai-privat'), 'OpenAI (privat)');
    assert.equal(displayName('opencode-go'), 'opencode go');
});

test('displayName falls back to a capitalised id for unknown providers', async () => {
    const {displayName} = await import('../lib/model/providerStatus.js');

    assert.equal(displayName('mystery-provider'), 'Mystery-provider');
    assert.equal(displayName(''), '');
    assert.equal(displayName(null), null);
    assert.equal(displayName(undefined), undefined);
});
