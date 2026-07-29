'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Shared, provider-agnostic credential store (ADR 0002 / Slice 10e,
// consolidated in Increment 4). This is the *only* place any authenticated
// provider adapter reads/writes credentials from — no other tool's login
// state is consulted or required.
//
// The on-disk shape is a single flat JSON object keyed by an arbitrary
// per-provider/account key (e.g. "claude", "gemini", "openai:privat",
// "zai") whose value is provider-defined (access_token/refresh_token/
// expires, or a plain API key for zai). This store never interprets those
// values — it only reads/writes the whole JSON object.
const DEFAULT_DIR = path.join(os.homedir(), '.config', 'ai-usage-panel');
const FILE_NAME = 'credentials.json';

class CredentialStore {
    // `dir` may be overridden (tests only) to point at a temporary
    // directory instead of the real `~/.config/ai-usage-panel`.
    constructor({dir = DEFAULT_DIR} = {}) {
        this.dir = dir;
        this.path = path.join(dir, FILE_NAME);
    }

    // Returns {} on any error/missing file so callers can treat "no entry"
    // uniformly. Never throws.
    read() {
        let raw;

        try {
            raw = fs.readFileSync(this.path, 'utf8');
        } catch (e) {
            return {};
        }

        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (e) {
            return {};
        }
    }

    // Writes the whole store atomically (tmp file + rename into place) and
    // applies a secure 0600 file mode where the platform supports it.
    // Best-effort: a write failure here must not break the caller's
    // current operation, so all errors are swallowed — including any
    // failure while cleaning up a leftover tmp file below.
    write(store) {
        let tmpPath = null;

        try {
            fs.mkdirSync(this.dir, {recursive: true});

            tmpPath = `${this.path}.tmp-${process.pid}`;

            fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
            fs.renameSync(tmpPath, this.path);
            tmpPath = null; // renamed away; nothing left to clean up

            try {
                fs.chmodSync(this.path, 0o600);
            } catch (e) {
                // Not all platforms/filesystems support chmod; best-effort.
            }
        } catch (e) {
            // Best-effort; see comment above. If the tmp file was created
            // but the rename didn't happen (e.g. renameSync itself threw),
            // remove it so a failed write never leaves a
            // credentials.json.tmp-<pid> artifact behind.
            if (tmpPath) {
                try {
                    fs.unlinkSync(tmpPath);
                } catch (cleanupError) {
                    // Best-effort; never throw from write().
                }
            }
        }
    }
}

module.exports = {CredentialStore};
