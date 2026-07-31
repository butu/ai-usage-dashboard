'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

// Fixed-time fake clock adapter matching lib/model/timeFormat.js's contract
// (parseLocal(isoString) / nowLocal()), built from plain UTC Date math so
// tests never depend on system time or locale. This intentionally does not
// replicate GLib.DateTime's locale-aware formatting semantics — it only
// needs to mimic the exact fields/methods the pure model functions read,
// with %H:%M-style pattern support sufficient for the two patterns used.
function isoParts(isoString) {
    const date = new Date(isoString);

    if (Number.isNaN(date.getTime()))
        return null;

    const dayOfYear = Math.floor(
        (Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) -
            Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000) + 1;

    const pad = n => String(n).padStart(2, '0');

    return {
        year: date.getUTCFullYear(),
        dayOfYear,
        unixSeconds: Math.floor(date.getTime() / 1000),
        format(pattern) {
            return pattern
                .replace('%d', pad(date.getUTCDate()))
                .replace('%m', pad(date.getUTCMonth() + 1))
                .replace('%H', pad(date.getUTCHours()))
                .replace('%M', pad(date.getUTCMinutes()))
                .replace('%S', pad(date.getUTCSeconds()));
        },
    };
}

function fakeClock(nowIso) {
    const now = isoParts(nowIso);

    return {
        parseLocal: isoString => {
            if (!isoString)
                return null;

            return isoParts(isoString);
        },
        nowLocal: () => now,
    };
}

test('formatUpdatedTime shows HH:MM:SS for same-day, date-prefixed for other days', async () => {
    const {formatUpdatedTime} = await import('../lib/model/timeFormat.js');
    const clock = fakeClock('2026-07-28T12:00:00Z');

    assert.equal(formatUpdatedTime('2026-07-28T09:14:33Z', clock), '09:14:33');
    assert.equal(formatUpdatedTime('2026-07-27T09:14:33Z', clock), '27.07. 09:14:33');
});

test('formatUpdatedTime returns empty string for missing/invalid input', async () => {
    const {formatUpdatedTime} = await import('../lib/model/timeFormat.js');
    const clock = fakeClock('2026-07-28T12:00:00Z');

    assert.equal(formatUpdatedTime('', clock), '');
    assert.equal(formatUpdatedTime(null, clock), '');
    assert.equal(formatUpdatedTime(undefined, clock), '');
    assert.equal(formatUpdatedTime('not-a-date', clock), '');
});

test('formatResetTime shows HH:MM for same-day, date-prefixed for other days', async () => {
    const {formatResetTime} = await import('../lib/model/timeFormat.js');
    const clock = fakeClock('2026-07-28T12:00:00Z');

    assert.equal(formatResetTime('2026-07-28T15:00:00Z', clock), '15:00');
    assert.equal(formatResetTime('2026-07-31T09:14:00Z', clock), '31.07. 09:14');
});

test('formatResetTime returns empty string for missing/invalid input', async () => {
    const {formatResetTime} = await import('../lib/model/timeFormat.js');
    const clock = fakeClock('2026-07-28T12:00:00Z');

    assert.equal(formatResetTime('', clock), '');
    assert.equal(formatResetTime(null, clock), '');
    assert.equal(formatResetTime('garbage', clock), '');
});

test('formatResetRelative: minutes, hours, singular/plural days, and "jetzt" for past/now', async () => {
    const {formatResetRelative} = await import('../lib/model/timeFormat.js');
    const clock = fakeClock('2026-07-28T12:00:00Z');

    assert.equal(formatResetRelative('2026-07-28T12:00:00Z', clock), 'jetzt');
    assert.equal(formatResetRelative('2026-07-28T11:00:00Z', clock), 'jetzt');
    assert.equal(formatResetRelative('2026-07-28T12:45:00Z', clock), 'in 45 Min.');
    assert.equal(formatResetRelative('2026-07-28T15:00:00Z', clock), 'in 3 Std.');
    assert.equal(formatResetRelative('2026-07-29T12:00:00Z', clock), 'in 1 Tag');
    assert.equal(formatResetRelative('2026-07-30T12:00:00Z', clock), 'in 2 Tagen');
});

test('formatResetRelative clamps sub-minute future gaps up to "in 1 Min."', async () => {
    const {formatResetRelative} = await import('../lib/model/timeFormat.js');
    const clock = fakeClock('2026-07-28T12:00:00Z');

    assert.equal(formatResetRelative('2026-07-28T12:00:30Z', clock), 'in 1 Min.');
});

test('formatResetRelative returns empty string for missing/invalid input', async () => {
    const {formatResetRelative} = await import('../lib/model/timeFormat.js');
    const clock = fakeClock('2026-07-28T12:00:00Z');

    assert.equal(formatResetRelative('', clock), '');
    assert.equal(formatResetRelative(null, clock), '');
    assert.equal(formatResetRelative('garbage', clock), '');
});

test('buildResetLineText combines absolute and relative, and is null when no reset is known', async () => {
    const {buildResetLineText} = await import('../lib/model/timeFormat.js');
    const clock = fakeClock('2026-07-28T12:00:00Z');

    assert.equal(
        buildResetLineText('2026-07-31T15:00:00Z', clock),
        'Reset 31.07. 15:00 · in 3 Tagen');
    assert.equal(
        buildResetLineText('2026-07-28T12:00:00Z', clock),
        'Reset 12:00 · jetzt');
    assert.equal(buildResetLineText(null, clock), null);
    assert.equal(buildResetLineText('', clock), null);
    assert.equal(buildResetLineText('garbage', clock), null);
});
