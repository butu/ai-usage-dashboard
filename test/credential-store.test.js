'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {CredentialStore} = require('../collector/src/credentials/store.js');

// A fresh temporary directory per test — never touches the real
// ~/.config/ai-usage-panel/credentials.json, and never inspects real
// credential contents.
function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-cred-store-test-'));
}

test('read() returns {} when the store file does not exist yet', () => {
    const dir = makeTempDir();
    const store = new CredentialStore({dir});

    assert.deepEqual(store.read(), {});
});

test('read() returns {} for a corrupt (non-JSON) store file, never throws', () => {
    const dir = makeTempDir();
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'credentials.json'), 'not json{{{', 'utf8');

    const store = new CredentialStore({dir});

    assert.deepEqual(store.read(), {});
});

test('read() returns {} for a JSON file whose top level is not an object', () => {
    const dir = makeTempDir();
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'credentials.json'), '"just a string"', 'utf8');

    const store = new CredentialStore({dir});

    assert.deepEqual(store.read(), {});
});

test('read() returns {} for a JSON file whose top level is null', () => {
    const dir = makeTempDir();
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'credentials.json'), 'null', 'utf8');

    const store = new CredentialStore({dir});

    assert.deepEqual(store.read(), {});
});

test('write() then read() round-trips an arbitrary provider entry', () => {
    const dir = makeTempDir();
    const store = new CredentialStore({dir});

    const payload = {
        claude: {access_token: 'token-a', refresh_token: 'refresh-a', expires: 123456},
        'openai:privat': {access_token: 'token-b', accountId: 'acct-1'},
    };

    store.write(payload);

    assert.deepEqual(store.read(), payload);
});

test('write() creates the target directory when missing', () => {
    const parent = makeTempDir();
    const dir = path.join(parent, 'nested', 'does', 'not', 'exist');
    const store = new CredentialStore({dir});

    store.write({zai: {key: 'k'}});

    assert.ok(fs.existsSync(store.path));
    assert.deepEqual(store.read(), {zai: {key: 'k'}});
});

test('write() applies a 0600 file mode', {skip: process.platform === 'win32'}, () => {
    const dir = makeTempDir();
    const store = new CredentialStore({dir});

    store.write({gemini: {access_token: 'x'}});

    const mode = fs.statSync(store.path).mode & 0o777;

    assert.equal(mode, 0o600);
});

test('write() never leaves a stale .tmp-<pid> file behind on success', () => {
    const dir = makeTempDir();
    const store = new CredentialStore({dir});

    store.write({claude: {access_token: 'x'}});

    const entries = fs.readdirSync(dir);

    assert.deepEqual(entries, ['credentials.json']);
});

test('write() is atomic: the file is always fully valid JSON, never a partial write', () => {
    const dir = makeTempDir();
    const store = new CredentialStore({dir});

    // Two sequential writes with different payload sizes/shapes; after
    // each, the on-disk file must parse as complete, valid JSON matching
    // exactly what was written (rename is atomic on POSIX, so a reader can
    // never observe a half-written temp file at the final path).
    store.write({claude: {access_token: 'short'}});
    assert.deepEqual(
        JSON.parse(fs.readFileSync(store.path, 'utf8')),
        {claude: {access_token: 'short'}},
    );

    const bigger = {claude: {access_token: 'a'.repeat(500), refresh_token: 'b'.repeat(500)}};
    store.write(bigger);
    assert.deepEqual(JSON.parse(fs.readFileSync(store.path, 'utf8')), bigger);
});

test('write() cleans up its tmp file when the atomic rename fails, without throwing', () => {
    const dir = makeTempDir();
    const store = new CredentialStore({dir});

    // Force renameSync(tmpPath, store.path) to fail deterministically by
    // making the destination an existing directory instead of a file —
    // writeFileSync(tmpPath, ...) still succeeds, so this exercises the
    // "tmp file was created but never renamed away" cleanup path.
    fs.mkdirSync(store.path, {recursive: true});

    assert.doesNotThrow(() => store.write({claude: {access_token: 'x'}}));

    const entries = fs.readdirSync(dir);

    // The credentials.json directory is still there (write() never removes
    // the destination it failed to replace), but no .tmp-<pid> artifact
    // must be left behind.
    assert.deepEqual(entries, ['credentials.json']);
    assert.ok(fs.statSync(store.path).isDirectory());
});

test('write() best-effort: does not throw when the directory cannot be created', () => {
    // Point the store dir at a path whose parent is actually a file, so
    // mkdirSync(..., {recursive:true}) must fail with ENOTDIR.
    const parent = makeTempDir();
    const blockerFile = path.join(parent, 'blocker');
    fs.writeFileSync(blockerFile, 'x', 'utf8');

    const store = new CredentialStore({dir: path.join(blockerFile, 'credentials-dir')});

    assert.doesNotThrow(() => store.write({claude: {access_token: 'x'}}));
    // No credentials should have been written; read() must still be safe.
    assert.deepEqual(store.read(), {});
});

test('default constructor points at ~/.config/ai-usage-panel/credentials.json', () => {
    const store = new CredentialStore();

    assert.equal(
        store.path,
        path.join(os.homedir(), '.config', 'ai-usage-panel', 'credentials.json'),
    );
});
