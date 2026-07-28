'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {parse, parseGoLimits} = require('../collector/src/cli/args.js');
const {DEFAULT_CONFIG, loadConfig, mergeConfig} = require('../collector/src/config.js');
const {resolvePaths} = require('../collector/src/paths.js');
const {isoNow} = require('../collector/src/clock.js');

test('parses collector flags including provider overrides and go limits', () => {
    assert.deepEqual(parse(['--providers', 'claude, zai', '--go-limits', '12, 30,60', '--stdout']), {
        once: true,
        provider: null,
        stdout: true,
        help: false,
        providers: ['claude', 'zai'],
        goLimits: {h5: 12, d7: 30, d30: 60},
    });
    assert.equal(parseGoLimits('12,0,60'), undefined);
    assert.equal(parse(['--provider', 'unknown']).provider, 'unknown');
});

test('merges config defaults and warns while falling back for malformed config', () => {
    const defaults = {
        ...DEFAULT_CONFIG,
        providers: {claude: true, zai: true},
    };
    assert.deepEqual(mergeConfig({refreshSeconds: 60, nodePath: '/usr/bin/node', providers: {zai: false}}, defaults), {
        refreshSeconds: 60,
        nodePath: '/usr/bin/node',
        providers: {claude: true, zai: false},
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-panel-config-'));
    const configPath = path.join(dir, 'config.json');
    const warnings = [];
    fs.writeFileSync(configPath, '{invalid', 'utf8');

    try {
        assert.deepEqual(loadConfig(configPath, message => warnings.push(message), defaults), defaults);
        assert.match(warnings[0], /invalid config JSON/);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('resolves all collector paths from an injected home without touching real home', () => {
    const home = path.join(os.tmpdir(), 'ai-usage-panel-synthetic-home');

    assert.deepEqual(resolvePaths({home}), {
        configPath: path.join(home, '.config', 'ai-usage-panel', 'config.json'),
        cacheDir: path.join(home, '.cache', 'ai-usage-panel'),
        statePath: path.join(home, '.cache', 'ai-usage-panel', 'state.json'),
    });
});

test('formats current timestamps as ISO UTC without milliseconds', () => {
    assert.match(isoNow(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});
