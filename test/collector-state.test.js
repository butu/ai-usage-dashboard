'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {mergeStale} = require('../collector/src/state/merge.js');
const {readPreviousState, writeStateAtomic} = require('../collector/src/state/store.js');
const {collectAll} = require('../collector/src/orchestrator.js');

function entry(id, overrides = {}) {
    return {
        id,
        status: 'ok',
        stale: false,
        fetchedAt: '2026-07-28T12:00:00Z',
        usedPercent: null,
        detail: null,
        note: null,
        resetsAt: null,
        windows: [],
        error: null,
        ...overrides,
    };
}

function state(providers, overrides = {}) {
    return {
        schemaVersion: 2,
        generatedAt: '2026-07-28T12:00:00Z',
        collector: {version: '1.0.0', durationMs: 125},
        providers,
        ...overrides,
    };
}

test('merges stale entries without mutating either input', () => {
    const entries = [entry('claude', {status: 'error', error: {code: 'timeout', message: 'request timed out'}})];
    const previous = state([entry('claude', {usedPercent: 42})]);
    const entriesBefore = structuredClone(entries);
    const previousBefore = structuredClone(previous);

    const merged = mergeStale(entries, previous);

    assert.deepEqual(merged, [entry('claude', {usedPercent: 42, stale: true})]);
    assert.deepEqual(entries, entriesBefore);
    assert.deepEqual(previous, previousBefore);
    assert.notEqual(merged[0], previous.providers[0]);
});

test('reads valid v2 state and safely ignores missing or invalid state', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-panel-state-'));
    const statePath = path.join(dir, 'state.json');

    try {
        assert.equal(readPreviousState(statePath), null);
        fs.writeFileSync(statePath, '{invalid', 'utf8');
        assert.equal(readPreviousState(statePath), null);
        // A V1-shaped cache (no schemaVersion) is ignored, not migrated.
        fs.writeFileSync(statePath, JSON.stringify({generatedAt: '2026-07-28T12:00:00Z', providers: []}), 'utf8');
        assert.equal(readPreviousState(statePath), null);
        const valid = state([entry('claude')]);
        fs.writeFileSync(statePath, JSON.stringify(valid), 'utf8');
        assert.deepEqual(readPreviousState(statePath), valid);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('writes state atomically without leaving a temporary file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-panel-state-'));
    const statePath = path.join(dir, 'nested', 'state.json');
    const stateToWrite = state([entry('claude')]);

    try {
        writeStateAtomic(statePath, stateToWrite);
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), stateToWrite);
        assert.equal(fs.existsSync(`${statePath}.tmp`), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('collects adapters in requested order and returns timeout and rejection entries', async () => {
    const registry = new Map([
        ['slow', () => ({fetch: () => new Promise(() => {}), errorEntry: (code, message) => entry('slow', {status: 'error', error: {code, message}})})],
        ['rejects', () => ({fetch: async () => { throw new Error('failed'); }, errorEntry: (code, message) => entry('rejects', {status: 'error', error: {code, message}})})],
        ['fast', () => ({fetch: async () => entry('fast'), errorEntry: (code, message) => entry('fast', {status: 'error', error: {code, message}})})],
        ['broken-error-entry', () => ({fetch: async () => { throw new Error('failed'); }, errorEntry: () => { throw new Error('secondary'); }})],
    ]);

    const results = await collectAll({
        registry,
        providerIds: ['slow', 'rejects', 'fast', 'broken-error-entry'],
        opts: {},
        timeoutMs: 5,
        now: () => '2026-07-28T12:00:00Z',
    });

    assert.deepEqual(results.map(result => result.id), ['slow', 'rejects', 'fast', 'broken-error-entry']);
    assert.equal(results[0].error.code, 'timeout');
    assert.equal(results[1].error.code, 'internal');
    assert.equal(results[1].error.message, 'failed');
    assert.equal(results[2].status, 'ok');
    assert.equal(results[3].error.code, 'internal');
    assert.equal(results[3].error.message, 'secondary');
    assert.equal(results[3].fetchedAt, '2026-07-28T12:00:00Z');
});
