'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {CredentialStore} = require('../collector/src/credentials/store.js');
const {resolveOAuthToken} = require('../collector/src/credentials/tokenRefresh.js');

// A fresh temporary directory per test — never touches the real
// ~/.config/ai-usage-panel/credentials.json, and never inspects real
// credential contents. All tokens/keys below are synthetic test fixtures.
function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-token-refresh-test-'));
}

// A minimal, provider-agnostic entry shape (mirrors claude.js/gemini.js)
// used to exercise the seam without any real provider's endpoint logic.
const isMissing = (entry) => !entry;
const isValid = (entry) => typeof entry.access_token === 'string' && entry.access_token.length > 0
    && typeof entry.expires === 'number' && entry.expires > Date.now() + 60_000;
const getRefreshToken = (entry) => typeof entry.refresh_token === 'string'
    && entry.refresh_token.length > 0 ? entry.refresh_token : null;
const buildEntry = (refreshed) => ({
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token,
    expires: Date.now() + refreshed.expires_in * 1000,
});

test('resolveOAuthToken: returns status "missing" when there is no stored entry, never calls refresh()', async () => {
    const dir = makeTempDir();
    const credentialStore = new CredentialStore({dir});
    let refreshCalls = 0;

    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'demo',
        isMissing,
        isValid,
        getRefreshToken,
        refresh: async () => { refreshCalls += 1; return null; },
        buildEntry,
    });

    assert.equal(result.status, 'missing');
    assert.equal(result.token, undefined);
    assert.equal(refreshCalls, 0);
    assert.deepEqual(credentialStore.read(), {});
});

test('resolveOAuthToken: returns the stored token unchanged when still fresh, never calls refresh()', async () => {
    const dir = makeTempDir();
    const credentialStore = new CredentialStore({dir});
    let refreshCalls = 0;

    credentialStore.write({
        demo: {access_token: 'still-fresh-token', refresh_token: 'unused-refresh', expires: Date.now() + 3_600_000},
    });

    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'demo',
        isMissing,
        isValid,
        getRefreshToken,
        refresh: async () => { refreshCalls += 1; return null; },
        buildEntry,
    });

    assert.equal(result.status, 'valid');
    assert.equal(result.token, 'still-fresh-token');
    assert.equal(refreshCalls, 0);
});

test('resolveOAuthToken: returns "no-refresh-token" and never writes when the entry is expired with no refresh token', async () => {
    const dir = makeTempDir();
    const credentialStore = new CredentialStore({dir});

    const before = {demo: {access_token: 'expired-token', expires: Date.now() - 1000}};

    credentialStore.write(before);

    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'demo',
        isMissing,
        isValid,
        getRefreshToken,
        refresh: async () => ({access_token: 'should-not-be-used', refresh_token: 'x', expires_in: 3600}),
        buildEntry,
    });

    assert.equal(result.status, 'no-refresh-token');
    assert.equal(result.token, undefined);
    assert.deepEqual(credentialStore.read(), before);
});

test('resolveOAuthToken: a failed refresh() (returns falsy) preserves the existing store entry exactly', async () => {
    const dir = makeTempDir();
    const credentialStore = new CredentialStore({dir});

    const before = {
        demo: {access_token: 'old-access', refresh_token: 'old-refresh', expires: Date.now() - 1000},
        other: {access_token: 'unrelated', expires: Date.now() + 3_600_000},
    };

    credentialStore.write(before);

    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'demo',
        isMissing,
        isValid,
        getRefreshToken,
        refresh: async () => null,
        buildEntry,
    });

    assert.equal(result.status, 'refresh-failed');
    assert.equal(result.token, undefined);
    assert.deepEqual(credentialStore.read(), before);
});

test('resolveOAuthToken: a refresh() that throws is treated as a failed refresh, preserving the store', async () => {
    const dir = makeTempDir();
    const credentialStore = new CredentialStore({dir});

    const before = {demo: {access_token: 'old-access', refresh_token: 'old-refresh', expires: Date.now() - 1000}};

    credentialStore.write(before);

    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'demo',
        isMissing,
        isValid,
        getRefreshToken,
        refresh: async () => { throw new Error('token endpoint exploded'); },
        buildEntry,
    });

    assert.equal(result.status, 'refresh-failed');
    assert.deepEqual(credentialStore.read(), before);
});

test('resolveOAuthToken: a successful refresh persists the new entry and returns the new token', async () => {
    const dir = makeTempDir();
    const credentialStore = new CredentialStore({dir});

    credentialStore.write({
        demo: {access_token: 'old-access', refresh_token: 'old-refresh', expires: Date.now() - 1000},
        other: {access_token: 'unrelated', expires: Date.now() + 3_600_000},
    });

    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'demo',
        isMissing,
        isValid,
        getRefreshToken,
        refresh: async (refreshToken) => {
            assert.equal(refreshToken, 'old-refresh');
            return {access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600};
        },
        buildEntry,
    });

    assert.equal(result.status, 'refreshed');
    assert.equal(result.token, 'new-access');

    const stored = credentialStore.read();

    assert.equal(stored.demo.access_token, 'new-access');
    assert.equal(stored.demo.refresh_token, 'new-refresh');
    assert.ok(stored.demo.expires > Date.now());
    // Unrelated store entries must survive untouched.
    assert.deepEqual(stored.other, {access_token: 'unrelated', expires: stored.other.expires});
});

test('resolveOAuthToken: buildEntry() receives the previous entry so provider-specific fields can be preserved', async () => {
    const dir = makeTempDir();
    const credentialStore = new CredentialStore({dir});

    credentialStore.write({
        demo: {
            access_token: 'old-access',
            refresh_token: 'old-refresh',
            expires: Date.now() - 1000,
            accountId: 'acct-123',
        },
    });

    const result = await resolveOAuthToken({
        credentialStore,
        entryKey: 'demo',
        isMissing,
        isValid,
        getRefreshToken,
        refresh: async () => ({access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600}),
        buildEntry: (refreshed, previousEntry, refreshToken) => ({
            access_token: refreshed.access_token,
            refresh_token: refreshToken,
            expires: Date.now() + refreshed.expires_in * 1000,
            accountId: previousEntry.accountId,
        }),
    });

    assert.equal(result.status, 'refreshed');
    assert.equal(result.entry.accountId, 'acct-123');
    // getRefreshToken()'s return value (the pre-refresh refresh token) is what
    // buildEntry() received as its third argument here — the provider's own
    // token-rotation decision, not something the seam second-guesses.
    assert.equal(result.entry.refresh_token, 'old-refresh');
    assert.equal(credentialStore.read().demo.accountId, 'acct-123');
});
