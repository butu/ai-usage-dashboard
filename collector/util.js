'use strict';

/**
 * Current time formatted as ISO-8601 without milliseconds, e.g.
 * "2026-07-22T15:30:00Z". Matches the canonical state-file schema.
 */
function isoNow() {
    return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

module.exports = {isoNow};
