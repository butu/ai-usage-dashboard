'use strict';

function isoNow() {
    return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

module.exports = {isoNow};
