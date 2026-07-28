'use strict';

const fs = require('fs');

const {PROVIDERS} = require('./generated/providerCatalog.js');

const DEFAULT_PROVIDERS_ENABLED = Object.fromEntries(
    PROVIDERS.map(provider => [provider.id, true]));
const DEFAULT_CONFIG = {
    refreshSeconds: 300,
    nodePath: null,
    providers: DEFAULT_PROVIDERS_ENABLED,
};

function mergeConfig(parsed, defaults = DEFAULT_CONFIG) {
    const providers = {...defaults.providers};

    if (parsed && typeof parsed.providers === 'object' && parsed.providers !== null)
        Object.assign(providers, parsed.providers);

    return {
        refreshSeconds: typeof parsed?.refreshSeconds === 'number'
            ? parsed.refreshSeconds : defaults.refreshSeconds,
        nodePath: typeof parsed?.nodePath === 'string' ? parsed.nodePath : defaults.nodePath,
        providers,
    };
}

function loadConfig(configPath, writeWarning, defaults = DEFAULT_CONFIG, fileSystem = fs) {
    let raw;

    try {
        raw = fileSystem.readFileSync(configPath, 'utf8');
    } catch (e) {
        if (e.code !== 'ENOENT')
            writeWarning(`[ai-usage-collector] warning: could not read config (${e.message}), using defaults\n`);

        return mergeConfig(null, defaults);
    }

    try {
        return mergeConfig(JSON.parse(raw), defaults);
    } catch (e) {
        writeWarning(`[ai-usage-collector] warning: invalid config JSON (${e.message}), using defaults\n`);
        return mergeConfig(null, defaults);
    }
}

module.exports = {DEFAULT_CONFIG, DEFAULT_PROVIDERS_ENABLED, loadConfig, mergeConfig};
