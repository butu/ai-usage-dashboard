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
