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
const os = require('os');
const path = require('path');

const {isoNow} = require('./util.js');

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

const CONFIG_PATH = path.join(
    os.homedir(), '.config', 'ai-usage-panel', 'config.json');
const CACHE_DIR = path.join(os.homedir(), '.cache', 'ai-usage-panel');
const STATE_PATH = path.join(CACHE_DIR, 'state.json');

const DEFAULT_PROVIDERS_ENABLED = Object.fromEntries(
    PROVIDERS.map(provider => [provider.id, true]));

const DEFAULT_CONFIG = {
    refreshSeconds: 300,
    nodePath: null,
    providers: DEFAULT_PROVIDERS_ENABLED,
};

function printHelp() {
    process.stdout.write(`ai-usage-panel collector

Usage:
  node collector.js [--once] [--providers <comma-list>]
                                           Run enabled adapters, write state.json
  node collector.js --provider <name> --stdout
                                           Fetch a single provider, print JSON to stdout, no write
  node collector.js --help                Show this help

Providers: ${PROVIDERS.map(provider => provider.id).join(', ')}

--providers <comma-list>   Override which providers are collected (e.g.
                           "claude,zai"). Takes precedence over
                           config.json's "providers" map. This is how the
                           GNOME extension passes its GSettings provider
                           toggles; config.json is only a fallback for
                           standalone invocations without the extension.

--go-limits <5h>,<7d>,<30d>
                           Override the opencode-go spend limits in USD
                           (e.g. "12,30,60"). This is how the GNOME
                           extension passes its GSettings go-limit-* values;
                           if omitted, the opencode-go adapter uses its own
                           built-in defaults.

Config (optional): ~/.config/ai-usage-panel/config.json
  { "refreshSeconds": 300, "nodePath": null, "providers": { "claude": true, ... } }
  (providers is ignored when --providers is given on the command line)

State file: ~/.cache/ai-usage-panel/state.json
`);
}

function parseArgs(argv) {
    const args = {
        once: true,
        provider: null,
        stdout: false,
        help: false,
        providers: null,
        goLimits: undefined,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === '--once') {
            args.once = true;
        } else if (arg === '--provider') {
            i += 1;
            args.provider = argv[i] ?? null;
        } else if (arg === '--providers') {
            i += 1;
            const raw = argv[i] ?? '';
            args.providers = raw
                .split(',')
                .map(name => name.trim())
                .filter(name => name.length > 0);
        } else if (arg === '--go-limits') {
            i += 1;
            args.goLimits = parseGoLimits(argv[i] ?? '');
        } else if (arg === '--stdout') {
            args.stdout = true;
        } else if (arg === '--help' || arg === '-h') {
            args.help = true;
        }
    }

    return args;
}

// Parses "--go-limits <5h>,<7d>,<30d>" into {h5, d7, d30}. Returns undefined
// when the value is missing or any of the three parts is not a positive
// number, so callers can safely fall back to adapter defaults.
function parseGoLimits(raw) {
    const parts = raw.split(',').map(part => part.trim());

    if (parts.length !== 3)
        return undefined;

    const [h5, d7, d30] = parts.map(Number);

    if (![h5, d7, d30].every(n => typeof n === 'number' && Number.isFinite(n) && n > 0))
        return undefined;

    return {h5, d7, d30};
}

function loadConfig() {
    let raw;

    try {
        raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    } catch (e) {
        if (e.code !== 'ENOENT') {
            process.stderr.write(
                `[ai-usage-collector] warning: could not read config (${e.message}), using defaults\n`);
        }

        return {
            refreshSeconds: DEFAULT_CONFIG.refreshSeconds,
            nodePath: DEFAULT_CONFIG.nodePath,
            providers: {...DEFAULT_PROVIDERS_ENABLED},
        };
    }

    let parsed;

    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        process.stderr.write(
            `[ai-usage-collector] warning: invalid config JSON (${e.message}), using defaults\n`);

        return {
            refreshSeconds: DEFAULT_CONFIG.refreshSeconds,
            nodePath: DEFAULT_CONFIG.nodePath,
            providers: {...DEFAULT_PROVIDERS_ENABLED},
        };
    }

    const providers = {...DEFAULT_PROVIDERS_ENABLED};

    if (parsed && typeof parsed.providers === 'object' && parsed.providers !== null)
        Object.assign(providers, parsed.providers);

    return {
        refreshSeconds: typeof parsed?.refreshSeconds === 'number'
            ? parsed.refreshSeconds : DEFAULT_CONFIG.refreshSeconds,
        nodePath: typeof parsed?.nodePath === 'string' ? parsed.nodePath : DEFAULT_CONFIG.nodePath,
        providers,
    };
}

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
    const config = loadConfig();
    const entries = await collectAll(config, argvProviders, opts);
    const previous = readPreviousState();
    const merged = mergeStale(entries, previous);
    const state = {generatedAt: isoNow(), providers: merged};

    writeStateAtomic(state);

    if (stdout)
        process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
}

async function main() {
    const args = parseArgs(process.argv.slice(2));

    if (args.help) {
        printHelp();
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
