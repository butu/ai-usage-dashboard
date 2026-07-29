'use strict';

const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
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

conn = sqlite3.connect(sys.argv[1])
conn.execute('CREATE TABLE message (data TEXT)')
conn.execute(
    'INSERT INTO message (data) VALUES (?)',
    (json.dumps({'providerID': 'opencode-go', 'role': 'assistant', 'cost': 6, 'time': {'created': int(time.time() * 1000)}}),),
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
