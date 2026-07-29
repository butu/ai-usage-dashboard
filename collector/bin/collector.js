#!/usr/bin/env node
'use strict';

/**
 * AI Usage Panel — collector CLI.
 *
 * Fetches usage data from all enabled provider adapters and writes the
 * canonical state file (~/.cache/ai-usage-panel/state.json), atomically.
 * See docs/todos/gnome-ext-ai-usage-panel/adr/0001-architektur-collector-statefile.md
 *
 * Usage:
 *   node collector/bin/collector.js [--once] [--providers <comma-list>] [--go-limits <5h>,<7d>,<30d>]
 *   node collector/bin/collector.js --provider <name> --stdout [--go-limits <5h>,<7d>,<30d>]
 *   node collector/bin/collector.js --help
 *
 * --providers overrides the enabled-providers list from config.json. It is
 * how the GNOME extension conveys its GSettings provider toggles (GSettings
 * is the source of truth when running under the extension; config.json is
 * only consulted for standalone/config-only invocations).
 *
 * --go-limits <5h>,<7d>,<30d> conveys the opencode-go GSettings spend limits
 * (in USD) from the extension to the opencode-go provider adapter. When
 * absent or malformed, the adapter falls back to its own defaults.
 */

const {parse, parseGoLimits, usage} = require('../src/cli/args.js');
const {loadConfig} = require('../src/config.js');
const {isoNow} = require('../src/clock.js');
const {resolvePaths} = require('../src/paths.js');
const {collectAll: collectEntries, runAdapter} = require('../src/orchestrator.js');
const {mergeStale} = require('../src/state/merge.js');
const {readPreviousState, writeStateAtomic} = require('../src/state/store.js');

const {PROVIDERS} = require('../src/generated/providerCatalog.js');
const {REGISTRY} = require('../src/providers/registry.js');
// eslint-disable-next-line global-require
const {version: COLLECTOR_VERSION} = require('../../package.json');

const {configPath: CONFIG_PATH, statePath: STATE_PATH} = resolvePaths();

function activeProviderNames(config, argvProviders) {
    if (Array.isArray(argvProviders)) {
        const known = new Set(PROVIDERS.map(provider => provider.id));
        return argvProviders.filter(name => known.has(name));
    }

    return PROVIDERS.map(provider => provider.id)
        .filter(name => config.providers?.[name] !== false);
}

async function collectAll(config, argvProviders, opts = {}) {
    const names = activeProviderNames(config, argvProviders);
    return collectEntries({
        registry: REGISTRY,
        providerIds: names,
        opts,
        now: isoNow,
    });
}

async function runSingleProvider(name, stdout, opts = {}) {
    const factory = REGISTRY.get(name);
    let entry;

    if (!factory) {
        entry = {
            id: name,
            status: 'error',
            stale: false,
            fetchedAt: isoNow(),
            usedPercent: null,
            detail: null,
            note: null,
            resetsAt: null,
            windows: [],
            error: {code: 'unknown-provider', message: `unknown provider: ${name}`},
        };
    } else {
        entry = await runAdapter(factory(opts));
    }

    const output = {generatedAt: isoNow(), providers: [entry]};

    if (stdout)
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);

    // Single-provider mode never writes state.json.
}

async function runFullCollection(stdout, argvProviders, opts) {
    const startedAt = Date.now();
    const config = loadConfig(CONFIG_PATH, message => process.stderr.write(message));
    const entries = await collectAll(config, argvProviders, opts);
    const previous = readPreviousState(STATE_PATH);
    const merged = mergeStale(entries, previous);
    const state = {
        schemaVersion: 2,
        generatedAt: isoNow(),
        collector: {version: COLLECTOR_VERSION, durationMs: Date.now() - startedAt},
        providers: merged,
    };

    writeStateAtomic(STATE_PATH, state);

    if (stdout)
        process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
}

async function main() {
    const args = parse(process.argv.slice(2));

    if (args.help) {
        process.stdout.write(usage(PROVIDERS.map(provider => provider.id)));
        return;
    }

    const opts = {goLimits: args.goLimits};

    if (args.provider) {
        await runSingleProvider(args.provider, args.stdout, opts);
        return;
    }

    await runFullCollection(args.stdout, args.providers, opts);
}

function run() {
    main().catch(e => {
        process.stderr.write(`[ai-usage-collector] fatal: ${(e && e.stack) || e}\n`);
        process.exit(1);
    });
}

if (require.main === module)
    run();

module.exports = {REGISTRY, parseGoLimits, activeProviderNames, mergeStale, collectAll, main, run};
