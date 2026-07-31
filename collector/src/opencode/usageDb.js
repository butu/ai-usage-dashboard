'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFile} = require('child_process');

const QUERY_TIMEOUT_MS = 15_000;

function resolveDbPath({env = process.env, homeDir = os.homedir(), exists = fs.existsSync} = {}) {
    const candidates = [];

    if (env.OPENCODE_DATA_DIR)
        candidates.push(path.join(env.OPENCODE_DATA_DIR, 'opencode.db'));

    if (env.XDG_DATA_HOME)
        candidates.push(path.join(env.XDG_DATA_HOME, 'opencode', 'opencode.db'));

    candidates.push(path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db'));

    return candidates.find(candidate => exists(candidate)) || null;
}

// Read-only query, run in a subprocess since node:sqlite is not reliably
// available across the node versions this project targets. Only aggregate
// values (count/sum/min) ever leave the DB — no message content is selected.
//
// All three windows are aggregated in a single pass over `message` instead
// of one query per window: the explicit `time_created` column (a cheap
// integer compare, no JSON parsing) first narrows rows down to the widest
// window, and only those survivors get `json_extract`'d for
// providerID/role/cost. Against an 18 GB opencode.db, three full JSON scans
// blew the query timeout; one column-filtered scan does not.
const PYTHON_SCRIPT = `
import json
import sqlite3
import sys

db_path = sys.argv[1]
starts = [int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])]
earliest = min(starts)

try:
    conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    cur = conn.cursor()

    cur.execute(
        """
        WITH filtered AS (
            SELECT time_created, json_extract(data, '$.cost') AS cost
            FROM message
            WHERE time_created > ?
              AND json_extract(data, '$.providerID') = 'opencode-go'
              AND json_extract(data, '$.role') = 'assistant'
        )
        SELECT
            COALESCE(SUM(CASE WHEN time_created > ? THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN time_created > ? THEN cost ELSE 0 END), 0),
            COALESCE(MIN(CASE WHEN time_created > ? THEN time_created END), 0),
            COALESCE(SUM(CASE WHEN time_created > ? THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN time_created > ? THEN cost ELSE 0 END), 0),
            COALESCE(MIN(CASE WHEN time_created > ? THEN time_created END), 0),
            COALESCE(SUM(CASE WHEN time_created > ? THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN time_created > ? THEN cost ELSE 0 END), 0),
            COALESCE(MIN(CASE WHEN time_created > ? THEN time_created END), 0)
        FROM filtered
        """,
        (
            earliest,
            starts[0], starts[0], starts[0],
            starts[1], starts[1], starts[1],
            starts[2], starts[2], starts[2],
        ),
    )
    row = cur.fetchone()
    result = {
        'w5h': {'count': row[0], 'cost': row[1], 'oldest': row[2]},
        'w7d': {'count': row[3], 'cost': row[4], 'oldest': row[5]},
        'w30d': {'count': row[6], 'cost': row[7], 'oldest': row[8]},
    }

    conn.close()
    sys.stdout.write(json.dumps(result))
except sqlite3.Error as e:
    sys.stderr.write(str(e))
    sys.exit(1)
`;

function runQuery(dbPath, starts) {
    return new Promise(resolve => {
        const args = ['-c', PYTHON_SCRIPT, dbPath, String(starts[0]), String(starts[1]), String(starts[2])];

        const tryExec = bin => {
            execFile(bin, args, {timeout: QUERY_TIMEOUT_MS}, (error, stdout) => {
                if (error) {
                    if (error.code === 'ENOENT' && bin === 'python3') {
                        tryExec('python');
                        return;
                    }

                    resolve({error: error.code === 'ENOENT'
                        ? 'python3/python not found' : 'opencode.db query failed'});
                    return;
                }

                resolve({stdout});
            });
        };

        tryExec('python3');
    });
}

module.exports = {resolveDbPath, runQuery};
