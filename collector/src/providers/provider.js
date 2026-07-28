'use strict';

const {isoNow} = require('../../util.js');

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

    okEntry({usedPercent = null, detail = null, resetsAt = null, windows = null, note = null} = {}) {
        return {
            provider: this.name,
            ok: true,
            usedPercent,
            detail,
            resetsAt,
            windows,
            note,
            fetchedAt: isoNow(),
            error: null,
            stale: false,
        };
    }

    errorEntry(message) {
        return {
            provider: this.name,
            ok: false,
            usedPercent: null,
            detail: null,
            resetsAt: null,
            fetchedAt: isoNow(),
            error: message,
            stale: false,
        };
    }

    // eslint-disable-next-line class-methods-use-this
    async fetch() {
        throw new Error('not implemented');
    }
}

module.exports = BaseProvider;
