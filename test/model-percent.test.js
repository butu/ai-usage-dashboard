'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('percentClass thresholds: <70 normal, 70..89 warn, >=90 critical', async () => {
    const {percentClass, WARN_THRESHOLD, CRITICAL_THRESHOLD} = await import('../lib/model/percent.js');

    assert.equal(WARN_THRESHOLD, 70);
    assert.equal(CRITICAL_THRESHOLD, 90);

    assert.equal(percentClass(0), null);
    assert.equal(percentClass(69), null);
    assert.equal(percentClass(70), 'ai-usage-warn');
    assert.equal(percentClass(89), 'ai-usage-warn');
    assert.equal(percentClass(90), 'ai-usage-critical');
    assert.equal(percentClass(100), 'ai-usage-critical');
});

test('percentClass treats null/undefined/non-finite/non-number as normal (no class)', async () => {
    const {percentClass} = await import('../lib/model/percent.js');

    assert.equal(percentClass(null), null);
    assert.equal(percentClass(undefined), null);
    assert.equal(percentClass('70'), null);
    assert.equal(percentClass(NaN), null);
    assert.equal(percentClass(Infinity), null);
});

test('percentColorHex matches percentClass thresholds exactly', async () => {
    const {percentColorHex} = await import('../lib/model/percent.js');

    assert.equal(percentColorHex(0), '#3584e4');
    assert.equal(percentColorHex(69), '#3584e4');
    assert.equal(percentColorHex(70), '#e5a50a');
    assert.equal(percentColorHex(89), '#e5a50a');
    assert.equal(percentColorHex(90), '#e01b24');
    assert.equal(percentColorHex(100), '#e01b24');
    assert.equal(percentColorHex(null), '#3584e4');
});
