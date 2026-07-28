'use strict';

const WINDOW_5H_MS = 5 * 60 * 60 * 1000;
const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;

function startOfWeekUTC(nowMs) {
    const date = new Date(nowMs);
    const daysSinceMonday = (date.getUTCDay() + 6) % 7;

    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
        - daysSinceMonday * 24 * 60 * 60 * 1000;
}

function startOfMonthUTC(nowMs) {
    const date = new Date(nowMs);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function nextMonthStartUTC(nowMs) {
    const date = new Date(nowMs);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

function windowStarts(nowMs) {
    return [nowMs - WINDOW_5H_MS, startOfWeekUTC(nowMs), startOfMonthUTC(nowMs)];
}

function percent(cost, limit) {
    return Math.max(0, Math.min(100, Math.round((cost / limit) * 100)));
}

function resetTimes(windows, starts) {
    return {
        w5h: (windows.w5h.count > 0 && windows.w5h.oldest)
            ? new Date(windows.w5h.oldest + WINDOW_5H_MS).toISOString()
            : null,
        w7d: new Date(starts[1] + WINDOW_7D_MS).toISOString(),
        w30d: new Date(nextMonthStartUTC(starts[2])).toISOString(),
    };
}

module.exports = {
    WINDOW_5H_MS,
    WINDOW_7D_MS,
    nextMonthStartUTC,
    percent,
    resetTimes,
    startOfMonthUTC,
    startOfWeekUTC,
    windowStarts,
};
