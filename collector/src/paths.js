'use strict';

const os = require('os');
const path = require('path');

function resolvePaths(environment = {}) {
    const home = environment.home ?? environment.HOME ?? environment.env?.HOME ?? os.homedir();
    const configPath = path.join(home, '.config', 'ai-usage-panel', 'config.json');
    const cacheDir = path.join(home, '.cache', 'ai-usage-panel');

    return {configPath, cacheDir, statePath: path.join(cacheDir, 'state.json')};
}

module.exports = {resolvePaths};
