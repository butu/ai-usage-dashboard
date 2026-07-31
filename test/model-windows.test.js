'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('windowDurationSeconds parses hour/day labels and sorts unknowns last', async () => {
    const {windowDurationSeconds} = await import('../lib/model/windows.js');

    assert.equal(windowDurationSeconds('5h'), 5 * 3600);
    assert.equal(windowDurationSeconds('24h'), 24 * 3600);
    assert.equal(windowDurationSeconds('7d'), 7 * 86400);
    assert.equal(windowDurationSeconds('30d'), 30 * 86400);
    assert.equal(windowDurationSeconds(' 5h '), 5 * 3600);
    assert.equal(windowDurationSeconds('bogus'), Infinity);
    assert.equal(windowDurationSeconds(''), Infinity);
    assert.equal(windowDurationSeconds(null), Infinity);
    assert.equal(windowDurationSeconds(undefined), Infinity);
    assert.equal(windowDurationSeconds(42), Infinity);
});

test('shortestWindow picks the shortest duration (5h before 7d before 30d)', async () => {
    const {shortestWindow} = await import('../lib/model/windows.js');

    const w5h = {label: '5h', percent: 10};
    const w7d = {label: '7d', percent: 20};
    const w30d = {label: '30d', percent: 30};

    assert.equal(shortestWindow([w30d, w7d, w5h]), w5h);
    assert.equal(shortestWindow([w7d, w30d]), w7d);
    assert.equal(shortestWindow([w30d]), w30d);
});

test('shortestWindow skips falsy entries when a known duration exists', async () => {
    const {shortestWindow} = await import('../lib/model/windows.js');

    const w5h = {label: '5h', percent: 10};

    assert.equal(shortestWindow([null, undefined, w5h]), w5h);
});

test('shortestWindow falls back to windows[0] when every duration is unknown', async () => {
    const {shortestWindow} = await import('../lib/model/windows.js');

    const unknownA = {label: 'weird', percent: 1};
    const unknownB = {label: null, percent: 2};

    assert.equal(shortestWindow([unknownA, unknownB]), unknownA);
    assert.equal(shortestWindow([]), null);
});

test('windowLabel expands compact labels to spelled-out German, singular vs plural', async () => {
    const {windowLabel} = await import('../lib/model/windows.js');

    assert.equal(windowLabel('1h'), '1 Stunde');
    assert.equal(windowLabel('5h'), '5 Stunden');
    assert.equal(windowLabel('24h'), '24 Stunden');
    assert.equal(windowLabel('1d'), '1 Tag');
    assert.equal(windowLabel('7d'), '7 Tage');
    assert.equal(windowLabel('30d'), '30 Tage');
});

test('windowLabel passes unknown formats through unchanged, and non-strings become empty', async () => {
    const {windowLabel} = await import('../lib/model/windows.js');

    assert.equal(windowLabel('monthly'), 'monthly');
    assert.equal(windowLabel(''), '');
    assert.equal(windowLabel(null), '');
    assert.equal(windowLabel(undefined), '');
});
