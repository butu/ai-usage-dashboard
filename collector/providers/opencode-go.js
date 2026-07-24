'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFile} = require('child_process');

const BaseProvider = require('./base.js');

const OPENCODE_DB_PATH = path.join(
    os.homedir(), '.local', 'share', 'opencode', 'opencode.db');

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

// Read-only query, run in a subprocess since node:sqlite is not reliably
// available across the node versions this project targets (only unflagged
// since v22.21.1). Only aggregate values (count/sum/min) ever leave the DB —
// no message content is ever selected, by design.
//
// The DB path is passed as argv[1], never interpolated into the script body.
const PYTHON_SCRIPT = `
import json
import sqlite3
import sys
import time

db_path = sys.argv[1]

try:
    conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    cur = conn.cursor()
    now = int(time.time() * 1000)

    windows = {
        'w5h': ${WINDOW_5H_MS},
        'w7d': ${WINDOW_7D_MS},
        'w30d': ${WINDOW_30D_MS},
    }

    result = {}

    for key, window_ms in windows.items():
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
            (now - window_ms,),
        )
        count, cost, oldest = cur.fetchone()
        result[key] = {'count': count, 'cost': cost, 'oldest': oldest}

    conn.close()
    sys.stdout.write(json.dumps(result))
except sqlite3.Error as e:
    sys.stderr.write(str(e))
    sys.exit(1)
`;

function runQuery(dbPath) {
    return new Promise((resolve) => {
        execFile(
            'python3', ['-c', PYTHON_SCRIPT, dbPath],
            {timeout: QUERY_TIMEOUT_MS},
            (error, stdout) => {
                if (error) {
                    if (error.code === 'ENOENT')
                        resolve({error: 'python3 not found'});
                    else
                        resolve({error: 'opencode.db query failed'});

                    return;
                }

                resolve({stdout});
            },
        );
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

        if (!fs.existsSync(OPENCODE_DB_PATH))
            return this.errorEntry('opencode.db not found');

        const result = await runQuery(OPENCODE_DB_PATH);

        if (result.error)
            return this.errorEntry(result.error);

        let parsed;

        try {
            parsed = JSON.parse(result.stdout);
        } catch (e) {
            return this.errorEntry('unexpected local usage data');
        }

        return this.mapUsage(parsed, limits);
    }

    mapUsage(parsed, limits) {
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

        // Trailing-window approximation: opencode's own reset semantics for
        // these windows are not publicly documented, so "resetsAt" is
        // estimated as when the oldest contributing message ages out of the
        // busiest window.
        const ratioWindows = [
            {key: 'w5h', ratio: w5h.cost / LIMIT_5H, oldest: w5h.oldest, lengthMs: WINDOW_5H_MS, count: w5h.count},
            {key: 'w7d', ratio: w7d.cost / LIMIT_7D, oldest: w7d.oldest, lengthMs: WINDOW_7D_MS, count: w7d.count},
            {key: 'w30d', ratio: w30d.cost / LIMIT_30D, oldest: w30d.oldest, lengthMs: WINDOW_30D_MS, count: w30d.count},
        ];

        let maxWindow = ratioWindows[0];

        for (const w of ratioWindows) {
            if (w.ratio > maxWindow.ratio)
                maxWindow = w;
        }

        const usedPercent = Math.max(0, Math.min(100, Math.round(maxWindow.ratio * 100)));

        const windowResetsAt = (w) => {
            if (w.count > 0 && w.oldest) {
                try {
                    return new Date(w.oldest + w.lengthMs).toISOString();
                } catch (e) {
                    return null;
                }
            }

            return null;
        };

        const resetsAtByWindow = {
            w5h: windowResetsAt(ratioWindows[0]),
            w7d: windowResetsAt(ratioWindows[1]),
            w30d: windowResetsAt(ratioWindows[2]),
        };

        const resetsAt = windowResetsAt(maxWindow);

        return this.okEntry({
            usedPercent,
            detail,
            resetsAt,
            windows: buildWindows(resetsAtByWindow),
        });
    }
}

module.exports = OpencodeGoProvider;
