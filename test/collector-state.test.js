'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {mergeStale} = require('../collector/src/state/merge.js');
const {readPreviousState, writeStateAtomic} = require('../collector/src/state/store.js');
const {collectAll} = require('../collector/src/orchestrator.js');

function entry(provider, overrides = {}) {
    return {
        provider,
        ok: true,
        usedPercent: null,
        detail: null,
        resetsAt: null,
        fetchedAt: '2026-07-28T12:00:00Z',
        error: null,
        stale: false,
        ...overrides,
    };
}

test('merges stale entries without mutating either input', () => {
    const entries = [entry('claude', {ok: false, error: 'timeout'})];
    const previous = {providers: [entry('claude', {usedPercent: 42})]};
    const entriesBefore = structuredClone(entries);
    const previousBefore = structuredClone(previous);

    const merged = mergeStale(entries, previous);

    assert.deepEqual(merged, [entry('claude', {usedPercent: 42, stale: true})]);
    assert.deepEqual(entries, entriesBefore);
    assert.deepEqual(previous, previousBefore);
    assert.notEqual(merged[0], previous.providers[0]);
});

test('reads valid v1 state and safely ignores missing or invalid state', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-panel-state-'));
    const statePath = path.join(dir, 'state.json');

    try {
        assert.equal(readPreviousState(statePath), null);
        fs.writeFileSync(statePath, '{invalid', 'utf8');
        assert.equal(readPreviousState(statePath), null);
        fs.writeFileSync(statePath, JSON.stringify({generatedAt: '2026-07-28T12:00:00Z', providers: []}), 'utf8');
        assert.deepEqual(readPreviousState(statePath), {generatedAt: '2026-07-28T12:00:00Z', providers: []});
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('writes state atomically without leaving a temporary file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-panel-state-'));
    const statePath = path.join(dir, 'nested', 'state.json');
    const state = {generatedAt: '2026-07-28T12:00:00Z', providers: [entry('claude')]};

    try {
        writeStateAtomic(statePath, state);
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), state);
        assert.equal(fs.existsSync(`${statePath}.tmp`), false);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('collects adapters in requested order and returns timeout and rejection entries', async () => {
    const registry = new Map([
        ['slow', () => ({fetch: () => new Promise(() => {}), errorEntry: message => entry('slow', {ok: false, error: message})})],
        ['rejects', () => ({fetch: async () => { throw new Error('failed'); }, errorEntry: message => entry('rejects', {ok: false, error: message})})],
        ['fast', () => ({fetch: async () => entry('fast'), errorEntry: message => entry('fast', {ok: false, error: message})})],
        ['broken-error-entry', () => ({fetch: async () => { throw new Error('failed'); }, errorEntry: () => { throw new Error('secondary'); }})],
    ]);

    const results = await collectAll({
        registry,
        providerIds: ['slow', 'rejects', 'fast', 'broken-error-entry'],
        opts: {},
        timeoutMs: 5,
        now: () => '2026-07-28T12:00:00Z',
    });

    assert.deepEqual(results.map(result => result.provider), ['slow', 'rejects', 'fast', 'broken-error-entry']);
    assert.equal(results[0].error, 'timeout');
    assert.equal(results[1].error, 'failed');
    assert.equal(results[2].ok, true);
    assert.equal(results[3].error, 'secondary');
    assert.equal(results[3].fetchedAt, '2026-07-28T12:00:00Z');
});
