'use strict';

const BaseProvider = require('../src/providers/provider.js');
const {CredentialStore} = require('../src/credentials/store.js');
const {resolveDbPath, runQuery} = require('../src/opencode/usageDb.js');
const {percent, resetTimes, windowStarts} = require('../src/opencode/windows.js');
const {
    validateServerEntry,
    fetchServerHtml,
    parseServerHydration,
} = require('../src/opencode/serverUsage.js');

// Own credential store (ADR 0002, consolidated in Increment 4). The
// optional "opencode-go" entry ({url, cookie}), written by prefs.js,
// decides whether this adapter calls the workspace's own usage page
// instead of deriving usage from opencode.db.
const credentialStore = new CredentialStore();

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

// State v2 window amounts are numeric {value, unit}, not formatted strings —
// see shared/state.v2.schema.json's $defs/amount.
function usdAmount(dollars) {
    return {value: Math.round(dollars * 10) / 10, unit: 'USD'};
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
        // Opt-in server-usage path: once configured, it is authoritative
        // and never falls back to the local-DB path (no silently divergent
        // numbers), even when the entry itself turns out to be invalid.
        const serverEntry = credentialStore.read()['opencode-go'];

        if (serverEntry && typeof serverEntry === 'object')
            return this.fetchServerUsage(serverEntry);

        const limits = this._effectiveLimits();

        if (!limits)
            return this.errorEntry('not-configured', 'invalid go limit config');

        const dbPath = resolveDbPath();

        if (!dbPath) {
            return this.errorEntry('not-configured',
                'opencode.db not found (checked $OPENCODE_DATA_DIR, $XDG_DATA_HOME/opencode, ~/.local/share/opencode)');
        }

        const starts = windowStarts(Date.now());
        const result = await runQuery(dbPath, starts);

        if (result.error)
            return this.errorEntry('internal', result.error);

        let parsed;

        try {
            parsed = JSON.parse(result.stdout);
        } catch (e) {
            return this.errorEntry('internal', 'unexpected local usage data');
        }

        return this.mapUsage(parsed, limits, starts);
    }

    // Any HTTP/transport/parse failure becomes a distinct, stable State v2
    // error — never containing the cookie.
    async fetchServerUsage(entry) {
        let validated;

        try {
            validated = validateServerEntry(entry);
        } catch (e) {
            return this.errorEntry('not-configured', `server usage config invalid: ${e.message}`);
        }

        let result;

        try {
            result = await fetchServerHtml(validated.url, validated.cookie);
        } catch (e) {
            if (e && e.type === 'timeout')
                return this.errorEntry('timeout', 'server usage request timed out');

            if (e && e.type === 'malformed-response')
                return this.errorEntry('internal', 'unexpected server usage response');

            return this.errorEntry('unavailable', 'server usage request failed');
        }

        if (!result.ok)
            return this.errorEntry('http', `server usage HTTP ${result.status}`);

        const parsed = parseServerHydration(result.text);

        if (!parsed)
            return this.errorEntry('internal', 'unexpected server usage payload');

        return this.mapServerUsage(parsed);
    }

    mapServerUsage(parsed) {
        const now = Date.now();

        const windows = [
            {label: '5h', usage: parsed.rollingUsage},
            {label: '7d', usage: parsed.weeklyUsage},
            {label: '30d', usage: parsed.monthlyUsage},
        ].map(w => ({
            label: w.label,
            percent: Math.round(w.usage.usagePercent),
            resetsAt: new Date(now + w.usage.resetInSec * 1000).toISOString(),
        }));

        const detail = windows.map(w => `${w.label} ${w.percent}%`).join(' · ');

        let maxWindow = windows[0];

        for (const w of windows) {
            if (w.percent > maxWindow.percent)
                maxWindow = w;
        }

        return this.okEntry({
            usedPercent: maxWindow.percent,
            detail,
            resetsAt: maxWindow.resetsAt,
            windows,
        });
    }

    mapUsage(parsed, limits, starts) {
        const w5h = parsed && parsed.w5h;
        const w7d = parsed && parsed.w7d;
        const w30d = parsed && parsed.w30d;

        if (!w5h || !w7d || !w30d
            || typeof w5h.cost !== 'number' || typeof w7d.cost !== 'number'
            || typeof w30d.cost !== 'number')
            return this.errorEntry('internal', 'unexpected local usage data');

        const {h5: LIMIT_5H, d7: LIMIT_7D, d30: LIMIT_30D} = limits;

        const detail = `5h $${fmt(w5h.cost)}/${LIMIT_5H} · `
            + `7d $${fmt(w7d.cost)}/${LIMIT_7D} · `
            + `30d $${fmt(w30d.cost)}/${LIMIT_30D}`;

        // State V2's window schema only permits `resetsAt` when it is a
        // valid ISO string — omit it entirely rather than emit null when
        // resetsAtByWindow has no value for that window (notably the
        // untouched/empty 5h window, which has no oldest message to derive
        // a reset time from; mirrors claude.js).
        const buildWindow = (label, cost, limit, resetsAtValue) => {
            const window = {
                label,
                percent: percent(cost, limit),
                used: usdAmount(cost),
                limit: usdAmount(limit),
            };

            if (resetsAtValue)
                window.resetsAt = resetsAtValue;

            return window;
        };

        const buildWindows = (resetsAtByWindow) => [
            buildWindow('5h', w5h.cost, LIMIT_5H, resetsAtByWindow.w5h),
            buildWindow('7d', w7d.cost, LIMIT_7D, resetsAtByWindow.w7d),
            buildWindow('30d', w30d.cost, LIMIT_30D, resetsAtByWindow.w30d),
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
