'use strict';

const fs = require('fs');
const path = require('path');

function readPreviousState(statePath) {
    try {
        return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch (e) {
        return null;
    }
}

function writeStateAtomic(statePath, state) {
    fs.mkdirSync(path.dirname(statePath), {recursive: true});
    const temporaryPath = `${statePath}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(temporaryPath, statePath);
}

module.exports = {readPreviousState, writeStateAtomic};
