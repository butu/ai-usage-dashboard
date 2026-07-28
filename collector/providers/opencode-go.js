'use strict';

const BaseProvider = require('../src/providers/provider.js');
const {resolveDbPath, runQuery} = require('../src/opencode/usageDb.js');
const {percent, resetTimes, windowStarts} = require('../src/opencode/windows.js');

// Default limits from opencode.ai/docs/go, 2026-07-23. Configurable via
// GSettings (go-limit-5h/7d/30d), passed through by the collector CLI as
// --go-limits <5h>,<7d>,<30d> and forwarded to the constructor as
// opts.goLimits.
const DEFAULT_LIMIT_5H = 12;
const DEFAULT_LIMIT_7D = 30;
const DEFAULT_LIMIT_30D = 60;

function fmt(dollars) {
    return (Math.round(dollars * 10) / 10).toFixed(1);
}

class OpencodeGoProvider extends BaseProvider {
    constructor(opts = {}) {
        super('opencode-go', opts);
    }

    // Effective spend limits: GSettings-provided values (via opts.goLimits,
    // forwarded from the extension through --go-limits) take precedence
    // over the built-in defaults. Returns null if any effective limit is
    // not a positive finite number.
    _effectiveLimits() {
        const goLimits = this._opts && this._opts.goLimits;

        const limits = {
            h5: goLimits && goLimits.h5 !== undefined ? goLimits.h5 : DEFAULT_LIMIT_5H,
            d7: goLimits && goLimits.d7 !== undefined ? goLimits.d7 : DEFAULT_LIMIT_7D,
            d30: goLimits && goLimits.d30 !== undefined ? goLimits.d30 : DEFAULT_LIMIT_30D,
        };

        const valid = [limits.h5, limits.d7, limits.d30].every(
            n => typeof n === 'number' && Number.isFinite(n) && n > 0);

        return valid ? limits : null;
    }

    async fetch() {
        const limits = this._effectiveLimits();

        if (!limits)
            return this.errorEntry('invalid go limit config');

        const dbPath = resolveDbPath();

        if (!dbPath)
            return this.errorEntry(
                'opencode.db not found (checked $OPENCODE_DATA_DIR, $XDG_DATA_HOME/opencode, ~/.local/share/opencode)');

        const starts = windowStarts(Date.now());

        const result = await runQuery(dbPath, starts);

        if (result.error)
            return this.errorEntry(result.error);

        let parsed;

        try {
            parsed = JSON.parse(result.stdout);
        } catch (e) {
            return this.errorEntry('unexpected local usage data');
        }

        return this.mapUsage(parsed, limits, starts);
    }

    mapUsage(parsed, limits, starts) {
        const w5h = parsed && parsed.w5h;
        const w7d = parsed && parsed.w7d;
        const w30d = parsed && parsed.w30d;

        if (!w5h || !w7d || !w30d
            || typeof w5h.cost !== 'number' || typeof w7d.cost !== 'number'
            || typeof w30d.cost !== 'number')
            return this.errorEntry('unexpected local usage data');

        const {h5: LIMIT_5H, d7: LIMIT_7D, d30: LIMIT_30D} = limits;

        const detail = `5h $${fmt(w5h.cost)}/${LIMIT_5H} · `
            + `7d $${fmt(w7d.cost)}/${LIMIT_7D} · `
            + `30d $${fmt(w30d.cost)}/${LIMIT_30D}`;

        const buildWindows = (resetsAtByWindow) => [
            {
                label: '5h',
                percent: percent(w5h.cost, LIMIT_5H),
                used: `$${fmt(w5h.cost)}`,
                limit: `$${LIMIT_5H}`,
                resetsAt: resetsAtByWindow.w5h,
            },
            {
                label: '7d',
                percent: percent(w7d.cost, LIMIT_7D),
                used: `$${fmt(w7d.cost)}`,
                limit: `$${LIMIT_7D}`,
                resetsAt: resetsAtByWindow.w7d,
            },
            {
                label: '30d',
                percent: percent(w30d.cost, LIMIT_30D),
                used: `$${fmt(w30d.cost)}`,
                limit: `$${LIMIT_30D}`,
                resetsAt: resetsAtByWindow.w30d,
            },
        ];

        if (w5h.count === 0 && w7d.count === 0 && w30d.count === 0) {
            return this.okEntry({
                usedPercent: 0,
                detail,
                resetsAt: null,
                windows: buildWindows({w5h: null, w7d: null, w30d: null}),
            });
        }

        // Per-window reset timestamps. 5h keeps the trailing approximation
        // (when the oldest contributing message ages out of the rolling
        // window); 7d and 30d use opencode's fixed UTC boundaries so the
        // displayed "resets at" matches the console.
        const ratioWindows = [
            {key: 'w5h', ratio: w5h.cost / LIMIT_5H, oldest: w5h.oldest, count: w5h.count},
            {key: 'w7d', ratio: w7d.cost / LIMIT_7D, oldest: w7d.oldest, count: w7d.count},
            {key: 'w30d', ratio: w30d.cost / LIMIT_30D, oldest: w30d.oldest, count: w30d.count},
        ];

        let maxWindow = ratioWindows[0];

        for (const w of ratioWindows) {
            if (w.ratio > maxWindow.ratio)
                maxWindow = w;
        }

        const usedPercent = percent(maxWindow.ratio, 1);
        const resetsAtByWindow = resetTimes({w5h, w7d, w30d}, starts);

        const resetsAt = resetsAtByWindow[maxWindow.key] || null;

        return this.okEntry({
            usedPercent,
            detail,
            resetsAt,
            windows: buildWindows(resetsAtByWindow),
        });
    }
}

module.exports = OpencodeGoProvider;
