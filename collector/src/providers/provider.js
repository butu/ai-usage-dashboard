'use strict';

const {isoNow} = require('../clock.js');

/**
 * Base class for provider adapters. Concrete adapters extend this and
 * implement fetch(), returning either okEntry(...) or errorEntry(...).
 * The canonical per-provider schema (see ADR 0001) is produced here so
 * every adapter stays consistent.
 */
class BaseProvider {
    constructor(name, opts = {}) {
        this.name = name;
        this._opts = opts;
    }

    okEntry({usedPercent = null, detail = null, resetsAt = null, windows = [], note = null} = {}) {
        return {
            id: this.name,
            status: 'ok',
            stale: false,
            fetchedAt: isoNow(),
            usedPercent,
            detail,
            note,
            resetsAt,
            windows: windows || [],
            error: null,
        };
    }

    // code must be one of the State v2 error codes (see
    // shared/state.v2.schema.json): auth-missing, auth-expired, timeout,
    // http, unavailable, not-configured, internal, unknown-provider.
    // status is 'auth-missing' when code is 'auth-missing', otherwise
    // 'error' — the coarse status the extension renders against, while
    // error.code keeps the precise reason.
    errorEntry(code, message) {
        return {
            id: this.name,
            status: code === 'auth-missing' ? 'auth-missing' : 'error',
            stale: false,
            fetchedAt: isoNow(),
            usedPercent: null,
            detail: null,
            note: null,
            resetsAt: null,
            windows: [],
            error: {code, message},
        };
    }

    // eslint-disable-next-line class-methods-use-this
    async fetch() {
        throw new Error('not implemented');
    }
}

module.exports = BaseProvider;
