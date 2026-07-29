'use strict';

const fs = require('fs');
const path = require('path');

const {validateState} = require('./schema.js');

// Only a valid State v2 cache is ever used as "previous state". A V1 cache
// (no schemaVersion), a future/unsupported schemaVersion (e.g. V3), or any
// other invalid shape is treated the same as "no previous state" — there is
// no migration path; see shared/docs/state-contract.md.
function readPreviousState(statePath) {
    let parsed;

    try {
        parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch (e) {
        return null;
    }

    return validateState(parsed).ok ? parsed : null;
}

// Refuses to write a state that does not conform to the State v2 contract,
// so a broken collector run can never corrupt the on-disk cache the
// extension reads.
function writeStateAtomic(statePath, state) {
    const {ok, errors} = validateState(state);

    if (!ok)
        throw new Error(`refusing to write invalid state: ${errors.join('; ')}`);

    fs.mkdirSync(path.dirname(statePath), {recursive: true});
    const temporaryPath = `${statePath}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(temporaryPath, statePath);
}

module.exports = {readPreviousState, writeStateAtomic};
