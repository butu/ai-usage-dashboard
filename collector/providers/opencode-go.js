'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFile} = require('child_process');

const BaseProvider = require('./base.js');

const OPENCODE_DB_PATH = path.join(
    os.homedir(), '.local', 'share', 'opencode', 'opencode.db');

// opencode's data directory can live outside the default
// ~/.local/share/opencode — e.g. when XDG_DATA_HOME is set, or opencode was
// started with a custom data dir. Probe the common locations and return the
// first one that actually exists, so the provider works across machines
// without a hardcoded path.
function resolveDbPath() {
    const candidates = [];

    const dataDir = process.env.OPENCODE_DATA_DIR;
    if (dataDir)
        candidates.push(path.join(dataDir, 'opencode.db'));

    const xdg = process.env.XDG_DATA_HOME;
    if (xdg)
        candidates.push(path.join(xdg, 'opencode', 'opencode.db'));

    candidates.push(OPENCODE_DB_PATH);

    for (const candidate of candidates) {
        if (fs.existsSync(candidate))
            return candidate;
    }

    return null;
}

// opencode-go has no remote usage API (verified: api.opencode.ai is a
// catch-all stub, no rate-limit headers). Usage is derived locally from
// opencode's own SQLite message log instead.
const QUERY_TIMEOUT_MS = 15_000;

// Default limits from opencode.ai/docs/go, 2026-07-23. Configurable via
// GSettings (go-limit-5h/7d/30d), passed through by the collector CLI as
// --go-limits <5h>,<7d>,<30d> and forwarded to the constructor as
// opts.goLimits.
const DEFAULT_LIMIT_5H = 12;
const DEFAULT_LIMIT_7D = 30;
const DEFAULT_LIMIT_30D = 60;

const WINDOW_5H_MS = 5 * 60 * 60 * 1000;
const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
const WINDOW_30D_MS = 30 * 24 * 60 * 60 * 1000;

// opencode go resets its weekly and monthly limits on fixed UTC
// boundaries — NOT on a trailing "now - N days" window. Weekly resets on
// Monday 00:00 UTC, monthly on the 1st of the month 00:00 UTC (verified
// against the opencode console's "resets in …" countdown). Using trailing
// windows double-counts the previous period, which is what made the weekly
// bar sit at ~99% while the real weekly usage was already back to ~0%.
function startOfWeekUTC(nowMs) {
    const d = new Date(nowMs);
    const day = d.getUTCDay(); // 0 = Sun .. 6 = Sat
    const daysSinceMonday = (day + 6) % 7;
    return Date.UTC(
        d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
    ) - daysSinceMonday * 24 * 60 * 60 * 1000;
}

function startOfMonthUTC(nowMs) {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function nextMonthStartUTC(nowMs) {
    const d = new Date(nowMs);
    const m = d.getUTCMonth() + 1;
    const y = d.getUTCFullYear() + (m > 11 ? 1 : 0);
    const nm = m > 11 ? 0 : m;
    return Date.UTC(y, nm, 1);
}

// Read-only query, run in a subprocess since node:sqlite is not reliably
// available across the node versions this project targets (only unflagged
// since v22.21.1). Only aggregate values (count/sum/min) ever leave the DB —
// no message content is ever selected, by design.
//
// argv[1] = DB path, argv[2..4] = window start timestamps (ms) for the
// 5h / 7d / 30d windows, computed on the Node side so the boundaries match
// opencode's own reset semantics (5h trailing, 7d Monday 00:00 UTC, 30d 1st
// 00:00 UTC). The values are passed as argv, never interpolated into the
// script body.
const PYTHON_SCRIPT = `
import json
import sqlite3
import sys

db_path = sys.argv[1]
starts = [int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])]

try:
    conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    cur = conn.cursor()

    windows = {
        'w5h': starts[0],
        'w7d': starts[1],
        'w30d': starts[2],
    }

    result = {}

    for key, start_ms in windows.items():
        cur.execute(
            """
            SELECT COUNT(*),
                   COALESCE(SUM(json_extract(data, '$.cost')), 0),
                   COALESCE(MIN(json_extract(data, '$.time.created')), 0)
            FROM message
            WHERE json_extract(data, '$.providerID') = 'opencode-go'
              AND json_extract(data, '$.role') = 'assistant'
              AND json_extract(data, '$.time.created') > ?
            """,
            (start_ms,),
        )
        count, cost, oldest = cur.fetchone()
        result[key] = {'count': count, 'cost': cost, 'oldest': oldest}

    conn.close()
    sys.stdout.write(json.dumps(result))
except sqlite3.Error as e:
    sys.stderr.write(str(e))
    sys.exit(1)
`;

function runQuery(dbPath, starts) {
    return new Promise((resolve) => {
        const args = ['-c', PYTHON_SCRIPT, dbPath, String(starts[0]), String(starts[1]), String(starts[2])];

        // opencode-go has no remote usage API (verified: api.opencode.ai is a
        // catch-all stub, no rate-limit headers). Usage is derived locally from
        // opencode's own SQLite message log instead. Some systems only ship
        // `python` (not `python3`); try both before giving up.
        const tryExec = (bin) => {
            execFile(
                bin, args,
                {timeout: QUERY_TIMEOUT_MS},
                (error, stdout) => {
                    if (error) {
                        if (error.code === 'ENOENT' && bin === 'python3') {
                            tryExec('python');
                            return;
                        }

                        if (error.code === 'ENOENT')
                            resolve({error: 'python3/python not found'});
                        else
                            resolve({error: 'opencode.db query failed'});

                        return;
                    }

                    resolve({stdout});
                },
            );
        };

        tryExec('python3');
    });
}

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

        const now = Date.now();
        const starts = [
            now - WINDOW_5H_MS,   // 5h: rolling/trailing window
            startOfWeekUTC(now),  // 7d: Monday 00:00 UTC
            startOfMonthUTC(now), // 30d: 1st of month 00:00 UTC
        ];

        const result = await runQuery(OPENCODE_DB_PATH, starts);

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
                percent: Math.max(0, Math.min(100, Math.round((w5h.cost / LIMIT_5H) * 100))),
                used: `$${fmt(w5h.cost)}`,
                limit: `$${LIMIT_5H}`,
                resetsAt: resetsAtByWindow.w5h,
            },
            {
                label: '7d',
                percent: Math.max(0, Math.min(100, Math.round((w7d.cost / LIMIT_7D) * 100))),
                used: `$${fmt(w7d.cost)}`,
                limit: `$${LIMIT_7D}`,
                resetsAt: resetsAtByWindow.w7d,
            },
            {
                label: '30d',
                percent: Math.max(0, Math.min(100, Math.round((w30d.cost / LIMIT_30D) * 100))),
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

        const usedPercent = Math.max(0, Math.min(100, Math.round(maxWindow.ratio * 100)));

        const resetsAtByWindow = {
            w5h: (w5h.count > 0 && w5h.oldest)
                ? new Date(w5h.oldest + WINDOW_5H_MS).toISOString()
                : null,
            w7d: new Date(starts[1] + WINDOW_7D_MS).toISOString(),
            w30d: new Date(nextMonthStartUTC(starts[2])).toISOString(),
        };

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
