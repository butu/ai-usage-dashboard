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
 *   node collector.js [--once] [--providers <comma-list>] [--go-limits <5h>,<7d>,<30d>]
 *   node collector.js --provider <name> --stdout [--go-limits <5h>,<7d>,<30d>]
 *   node collector.js --help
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

const fs = require('fs');

const {parse, parseGoLimits, usage} = require('./src/cli/args.js');
const {loadConfig} = require('./src/config.js');
const {isoNow} = require('./src/clock.js');
const {resolvePaths} = require('./src/paths.js');

const ClaudeProvider = require('./providers/claude.js');
const GeminiProvider = require('./providers/gemini.js');
const OpenAiProvider = require('./providers/openai.js');
const ZaiProvider = require('./providers/zai.js');
const OpencodeGoProvider = require('./providers/opencode-go.js');
const {PROVIDERS} = require('./src/generated/providerCatalog.js');

// Fixed order, also defines the order providers appear in the state file.
//
// Values are factory functions (opts) => adapterInstance, not classes,
// so a single adapter class can back multiple provider ids with different
// construction args — used for OpenAI's two independent accounts (ADR
// 0002 / Slice 10c: "openai" is replaced by "openai-privat"/"openai-firma",
// each reading its own credentials.json entry, no shared "openai" id).
const REGISTRY = new Map([
    ['claude', (opts) => new ClaudeProvider(opts)],
    ['gemini', (opts) => new GeminiProvider(opts)],
    ['openai-privat', (opts) => new OpenAiProvider('openai-privat', {...opts, storeKey: 'openai:privat'})],
    ['openai-firma', (opts) => new OpenAiProvider('openai-firma', {...opts, storeKey: 'openai:firma'})],
    ['zai', (opts) => new ZaiProvider(opts)],
    ['opencode-go', (opts) => new OpencodeGoProvider(opts)],
]);

const ADAPTER_TIMEOUT_MS = 30000;

const {configPath: CONFIG_PATH, cacheDir: CACHE_DIR, statePath: STATE_PATH} = resolvePaths();


function withTimeout(promise, ms, timeoutValue) {
    let timer;

    const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve(timeoutValue), ms);
    });

    return Promise.race([promise, timeoutPromise]).finally(() => {
        clearTimeout(timer);
    });
}

async function runAdapter(adapter) {
    try {
        return await withTimeout(
            adapter.fetch(), ADAPTER_TIMEOUT_MS, adapter.errorEntry('timeout'));
    } catch (e) {
        return adapter.errorEntry(e && e.message ? e.message : String(e));
    }
}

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
    const adapters = names.map(name => {
        const factory = REGISTRY.get(name);
        return {name, instance: factory(opts)};
    });

    const settled = await Promise.allSettled(
        adapters.map(a => runAdapter(a.instance)));

    return adapters.map((a, i) => {
        const result = settled[i];

        if (result.status === 'fulfilled')
            return result.value;

        // Should not happen (runAdapter never throws), but stay defensive.
        return {
            provider: a.name,
            ok: false,
            usedPercent: null,
            detail: null,
            resetsAt: null,
            fetchedAt: isoNow(),
            error: result.reason?.message ?? String(result.reason),
            stale: false,
        };
    });
}

function readPreviousState() {
    try {
        const raw = fs.readFileSync(STATE_PATH, 'utf8');
        return JSON.parse(raw);
    } catch (e) {
        return null;
    }
}

function mergeStale(entries, previousState) {
    const prevByProvider = new Map();

    if (previousState && Array.isArray(previousState.providers)) {
        for (const p of previousState.providers) {
            if (p && typeof p.provider === 'string')
                prevByProvider.set(p.provider, p);
        }
    }

    return entries.map(entry => {
        if (entry.ok)
            return entry;

        const prev = prevByProvider.get(entry.provider);

        if (prev && prev.ok)
            return {...prev, stale: true};

        return entry;
    });
}

function writeStateAtomic(state) {
    fs.mkdirSync(CACHE_DIR, {recursive: true});
    const tmpPath = `${STATE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, STATE_PATH);
}

async function runSingleProvider(name, stdout, opts = {}) {
    const factory = REGISTRY.get(name);
    let entry;

    if (!factory) {
        entry = {
            provider: name,
            ok: false,
            usedPercent: null,
            detail: null,
            resetsAt: null,
            fetchedAt: isoNow(),
            error: `unknown provider: ${name}`,
            stale: false,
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
    const config = loadConfig(CONFIG_PATH, message => process.stderr.write(message));
    const entries = await collectAll(config, argvProviders, opts);
    const previous = readPreviousState();
    const merged = mergeStale(entries, previous);
    const state = {generatedAt: isoNow(), providers: merged};

    writeStateAtomic(state);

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

if (require.main === module) {
    main().catch(e => {
        process.stderr.write(`[ai-usage-collector] fatal: ${(e && e.stack) || e}\n`);
        process.exit(1);
    });
}

module.exports = {REGISTRY, parseGoLimits, activeProviderNames, mergeStale};
