'use strict';

const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const collector = require('../collector/bin/collector.js');
const {activeProviderNames, mergeStale, parseGoLimits} = collector;
const OpencodeGoProvider = require('../collector/providers/opencode-go.js');
const {resolveDbPath} = require('../collector/src/opencode/usageDb.js');
const {validateState} = require('../collector/src/state/schema.js');
const {
    nextMonthStartUTC,
    percent,
    startOfMonthUTC,
    startOfWeekUTC,
    windowStarts,
} = require('../collector/src/opencode/windows.js');
const {
    resolveCookieHeader,
    validateServerEntry,
    parseServerHydration,
    fetchServerHtml,
} = require('../collector/src/opencode/serverUsage.js');
const {HttpTimeoutError} = require('../collector/src/http/errors.js');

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

function pythonBinary() {
    return ['python3', 'python'].find(bin => {
        const result = spawnSync(bin, ['-c', 'import sqlite3'], {stdio: 'ignore'});
        return result.status === 0;
    });
}

test('parses valid go limits and rejects malformed values', () => {
    assert.deepEqual(parseGoLimits('12, 30,60'), {h5: 12, d7: 30, d30: 60});

    for (const value of ['', '12,30', '12,0,60', '12,nope,60', '12,30,Infinity'])
        assert.equal(parseGoLimits(value), undefined);
});

test('selects active known providers and excludes unknown overrides', () => {
    const config = {providers: {claude: false, zai: false}};

    assert.deepEqual(activeProviderNames(config, null), [
        'gemini', 'openai-privat', 'openai-firma', 'opencode-go',
    ]);
    assert.deepEqual(activeProviderNames(config, ['zai', 'unknown', 'claude']), ['zai', 'claude']);
});

test('legacy collector wrapper re-exports the bin facade', () => {
    const legacyCollector = require('../collector/collector.js');

    assert.equal(legacyCollector.activeProviderNames, collector.activeProviderNames);
});

test('reports an unknown single provider without collecting or writing state', () => {
    const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-panel-home-'));

    try {
        const stdout = execFileSync(process.execPath, [
            'collector/bin/collector.js', '--provider', 'unknown', '--stdout',
        ], {
            cwd: path.resolve(__dirname, '..'),
            env: {...process.env, HOME: fixtureHome},
            encoding: 'utf8',
        });
        const result = JSON.parse(stdout);

        assert.equal(result.providers[0].id, 'unknown');
        assert.equal(result.providers[0].status, 'error');
        assert.deepEqual(result.providers[0].error, {code: 'unknown-provider', message: 'unknown provider: unknown'});
        assert.equal(fs.existsSync(path.join(fixtureHome, '.cache')), false);
    } finally {
        fs.rmSync(fixtureHome, {recursive: true, force: true});
    }
});

test('keeps a previous successful provider entry as stale', () => {
    const previous = {
        providers: [
            {id: 'claude', status: 'ok', stale: false, usedPercent: 42, error: null},
        ],
    };
    const entries = [
        {id: 'claude', status: 'error', stale: false, error: {code: 'timeout', message: 'request timed out'}},
        {id: 'zai', status: 'error', stale: false, error: {code: 'timeout', message: 'request timed out'}},
    ];

    assert.deepEqual(mergeStale(entries, previous), [
        {id: 'claude', status: 'ok', stale: true, usedPercent: 42, error: null},
        {id: 'zai', status: 'error', stale: false, error: {code: 'timeout', message: 'request timed out'}},
    ]);
});

test('maps opencode costs to the highest rounded window percentage', () => {
    const provider = new OpencodeGoProvider();
    const result = provider.mapUsage({
        w5h: {count: 1, cost: 1.25, oldest: 0},
        w7d: {count: 1, cost: 15.1, oldest: 0},
        w30d: {count: 1, cost: 0, oldest: 0},
    }, {h5: 12, d7: 30, d30: 60}, [0, 0, 0]);

    assert.equal(result.usedPercent, 50);
    assert.deepEqual(result.windows.map(window => window.percent), [10, 50, 0]);
});

test('mapUsage: all-zero usage (empty windows) omits resetsAt on every window (not null)', () => {
    const provider = new OpencodeGoProvider();
    const result = provider.mapUsage({
        w5h: {count: 0, cost: 0, oldest: null},
        w7d: {count: 0, cost: 0, oldest: null},
        w30d: {count: 0, cost: 0, oldest: null},
    }, {h5: 12, d7: 30, d30: 60}, [0, 0, 0]);

    assert.equal(result.status, 'ok');
    assert.equal(result.resetsAt, null);

    for (const window of result.windows)
        assert.equal('resetsAt' in window, false);

    assert.deepEqual(validateEntry(result), {ok: true, errors: []});
});

test('mapUsage: untouched 5h window (count 0) omits resetsAt while active windows keep it (not null)', () => {
    const provider = new OpencodeGoProvider();
    const starts = windowStarts(Date.now());
    const result = provider.mapUsage({
        w5h: {count: 0, cost: 0, oldest: null},
        w7d: {count: 3, cost: 15.1, oldest: starts[1] + 1000},
        w30d: {count: 3, cost: 15.1, oldest: starts[2] + 1000},
    }, {h5: 12, d7: 30, d30: 60}, starts);

    assert.equal(result.status, 'ok');

    const fiveHour = result.windows.find((w) => w.label === '5h');
    const sevenDay = result.windows.find((w) => w.label === '7d');
    const thirtyDay = result.windows.find((w) => w.label === '30d');

    assert.equal('resetsAt' in fiveHour, false);
    assert.equal(typeof sevenDay.resetsAt, 'string');
    assert.equal(typeof thirtyDay.resetsAt, 'string');

    assert.deepEqual(validateEntry(result), {ok: true, errors: []});
});

test('calculates opencode UTC windows and bounded percentages', () => {
    const now = Date.UTC(2026, 6, 28, 15, 30);

    assert.deepEqual(windowStarts(now), [
        now - 5 * 60 * 60 * 1000,
        Date.UTC(2026, 6, 27),
        Date.UTC(2026, 6, 1),
    ]);
    assert.equal(startOfWeekUTC(now), Date.UTC(2026, 6, 27));
    assert.equal(startOfMonthUTC(now), Date.UTC(2026, 6, 1));
    assert.equal(nextMonthStartUTC(now), Date.UTC(2026, 7, 1));
    assert.equal(percent(15.1, 30), 50);
    assert.equal(percent(100, 30), 100);
    assert.equal(percent(-1, 30), 0);
});

test('resolves an OPENCODE_DATA_DIR database before XDG and defaults', () => {
    const root = path.join(os.tmpdir(), 'opencode-data');
    const dataDb = path.join(root, 'data', 'opencode.db');
    const xdgDb = path.join(root, 'xdg', 'opencode', 'opencode.db');

    assert.equal(resolveDbPath({
        env: {OPENCODE_DATA_DIR: path.join(root, 'data'), XDG_DATA_HOME: path.join(root, 'xdg')},
        homeDir: path.join(root, 'home'),
        exists: candidate => candidate === dataDb || candidate === xdgDb,
    }), dataDb);
});

test('uses an OPENCODE_DATA_DIR database for the local query', t => {
    const python = pythonBinary();

    if (!python)
        t.skip('Python with sqlite3 is unavailable');

    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-panel-opencode-'));
    const homeDir = path.join(fixtureDir, 'home');
    const dataDir = path.join(fixtureDir, 'opencode-data');
    const dbPath = path.join(dataDir, 'opencode.db');

    try {
        fs.mkdirSync(dataDir, {recursive: true});
        execFileSync(python, ['-c', `
import json
import sqlite3
import sys
import time

now_ms = int(time.time() * 1000)

conn = sqlite3.connect(sys.argv[1])
conn.execute('CREATE TABLE message (time_created INTEGER NOT NULL, data TEXT)')
conn.execute(
    'INSERT INTO message (time_created, data) VALUES (?, ?)',
    (now_ms, json.dumps({'providerID': 'opencode-go', 'role': 'assistant', 'cost': 6, 'time': {'created': now_ms}})),
)
conn.commit()
conn.close()
`, dbPath]);

        const stdout = execFileSync(process.execPath, ['-e', `
const Provider = require('./collector/providers/opencode-go.js');
new Provider().fetch().then(result => process.stdout.write(JSON.stringify(result)));
`], {
            cwd: path.resolve(__dirname, '..'),
            env: {...process.env, HOME: homeDir, OPENCODE_DATA_DIR: dataDir},
            encoding: 'utf8',
        });
        const result = JSON.parse(stdout);

        assert.equal(result.status, 'ok');
        assert.equal(result.usedPercent, 50);
        assert.equal(result.windows[0].percent, 50);
        assert.deepEqual(result.windows[0].used, {value: 6, unit: 'USD'});
    } finally {
        fs.rmSync(fixtureDir, {recursive: true, force: true});
    }
});

// --- opencode-go server usage (optional credentials.json entry) ----------
//
// Same throwaway-local-http-server convention as test/http-json-client.test.js
// (127.0.0.1, ephemeral port) — never talks to the real network, no live
// credentials involved anywhere below.

function startServer(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function serverUrl(server, urlPath = '/') {
    return `http://127.0.0.1:${server.address().port}${urlPath}`;
}

function closeServer(server) {
    return new Promise((resolve) => server.close(resolve));
}

const HYDRATION_HTML = `
rollingUsage:$R[35]={status:"ok",resetInSec:5149,usagePercent:33}
weeklyUsage:$R[36]={status:"ok",resetInSec:412345,usagePercent:27}
monthlyUsage:$R[37]={status:"ok",resetInSec:987654,usagePercent:64}
`;

test('resolveCookieHeader: normalizes a raw auth value, preserves full cookie headers as-is', () => {
    assert.equal(resolveCookieHeader('sess_fake_9f8c2b7a'), 'auth=sess_fake_9f8c2b7a');
    assert.equal(resolveCookieHeader('auth=sess_fake_9f8c2b7a'), 'auth=sess_fake_9f8c2b7a');
    assert.equal(
        resolveCookieHeader('oc_locale=de; auth=sess_fake_9f8c2b7a'),
        'oc_locale=de; auth=sess_fake_9f8c2b7a');
    // Malformed ";"-only string (no "=" anywhere) must never be silently
    // rewritten — passed through unchanged.
    assert.equal(resolveCookieHeader('foo;bar'), 'foo;bar');
});

test('validateServerEntry: only accepts https://opencode.ai, rejects other hosts/schemes/missing fields', () => {
    const valid = validateServerEntry({url: 'https://opencode.ai/workspace/wrk_1/go', cookie: 'auth=x'});

    assert.equal(valid.url, 'https://opencode.ai/workspace/wrk_1/go');
    assert.equal(valid.cookie, 'auth=x');

    assert.throws(() => validateServerEntry({url: 'http://opencode.ai', cookie: 'auth=x'}));
    assert.throws(() => validateServerEntry({url: 'https://evil.example.com', cookie: 'auth=x'}));
    assert.throws(() => validateServerEntry({url: 'https://opencode.ai'}));
    assert.throws(() => validateServerEntry({cookie: 'auth=x'}));
});

test('parseServerHydration: maps rollingUsage/weeklyUsage/monthlyUsage, rejects negative and clamps >100', () => {
    const parsed = parseServerHydration(HYDRATION_HTML);

    assert.deepEqual(parsed.rollingUsage, {resetInSec: 5149, usagePercent: 33});
    assert.deepEqual(parsed.weeklyUsage, {resetInSec: 412345, usagePercent: 27});
    assert.deepEqual(parsed.monthlyUsage, {resetInSec: 987654, usagePercent: 64});

    assert.equal(parseServerHydration(HYDRATION_HTML.replace('usagePercent:33', 'usagePercent:-5')), null);
    assert.equal(
        parseServerHydration(HYDRATION_HTML.replace('usagePercent:64', 'usagePercent:142'))
            .monthlyUsage.usagePercent,
        100);
    assert.equal(parseServerHydration(HYDRATION_HTML.replace('status:"ok"', 'status:"error"')), null);
});

test('mapServerUsage: maps a valid hydration payload to 5h/7d/30d windows and the highest percentage', () => {
    const provider = new OpencodeGoProvider();
    const result = provider.mapServerUsage(parseServerHydration(HYDRATION_HTML));

    assert.equal(result.status, 'ok');
    assert.equal(result.usedPercent, 64);
    assert.equal(result.detail, '5h 33% · 7d 27% · 30d 64%');
    assert.deepEqual(result.windows.map(w => w.percent), [33, 27, 64]);
    assert.deepEqual(validateEntry(result), {ok: true, errors: []});
});

test('fetchServerHtml: sends the normalized Cookie header and returns the response text (real local server)', async () => {
    let seenCookie = null;
    let seenAccept = null;

    const server = await startServer((req, res) => {
        seenCookie = req.headers.cookie;
        seenAccept = req.headers.accept;
        res.writeHead(200, {'Content-Type': 'text/html'});
        res.end(HYDRATION_HTML);
    });

    try {
        const result = await fetchServerHtml(serverUrl(server), 'sess_fake_raw_value');

        assert.equal(result.ok, true);
        assert.equal(result.status, 200);
        assert.equal(result.text, HYDRATION_HTML);
        assert.equal(seenCookie, 'auth=sess_fake_raw_value');
        assert.equal(seenAccept, 'text/html');
    } finally {
        await closeServer(server);
    }
});

test('fetchServerHtml: a non-2xx response is reported as {ok:false, status}, not thrown', async () => {
    const server = await startServer((req, res) => {
        res.writeHead(500, {'Content-Type': 'text/html'});
        res.end('boom');
    });

    try {
        const result = await fetchServerHtml(serverUrl(server), 'auth=x');

        assert.equal(result.ok, false);
        assert.equal(result.status, 500);
    } finally {
        await closeServer(server);
    }
});

test('fetchServerHtml: throws HttpTimeoutError when the server never responds within timeoutMs', async () => {

    const server = await startServer((req, res) => {
        setTimeout(() => res.end('too late'), 2000);
    });

    try {
        await assert.rejects(
            () => fetchServerHtml(serverUrl(server), 'auth=x', {timeoutMs: 50}),
            (err) => {
                assert.ok(err instanceof HttpTimeoutError);
                return true;
            },
        );
    } finally {
        await closeServer(server);
    }
});

test('fetchServerUsage: an invalid entry (wrong host) is rejected before any request is made', async () => {
    let requestWasMade = false;

    const server = await startServer((req, res) => {
        requestWasMade = true;
        res.writeHead(200, {'Content-Type': 'text/html'});
        res.end(HYDRATION_HTML);
    });

    try {
        // A real, reachable server, but its URL is not https://opencode.ai —
        // validateServerEntry must reject it before fetchServerHtml is ever
        // called, proving there is no fallback to the local-DB path either
        // (the error is clearly a server-usage config error, not
        // "opencode.db not found").
        const result = await new OpencodeGoProvider().fetchServerUsage({
            url: serverUrl(server), cookie: 'auth=x',
        });

        assert.equal(result.status, 'error');
        assert.equal(result.error.code, 'not-configured');
        assert.match(result.error.message, /server usage config invalid/);
        assert.equal(requestWasMade, false);
    } finally {
        await closeServer(server);
    }
});
