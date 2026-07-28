'use strict';

function usage(providerIds) {
    return `ai-usage-panel collector

Usage:
  node collector.js [--once] [--providers <comma-list>]
                                           Run enabled adapters, write state.json
  node collector.js --provider <name> --stdout
                                           Fetch a single provider, print JSON to stdout, no write
  node collector.js --help                Show this help

Providers: ${providerIds.join(', ')}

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
`;
}

function parse(argv) {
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
            args.providers = raw.split(',').map(name => name.trim()).filter(name => name.length > 0);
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

function parseGoLimits(raw) {
    const parts = raw.split(',').map(part => part.trim());

    if (parts.length !== 3)
        return undefined;

    const [h5, d7, d30] = parts.map(Number);

    if (![h5, d7, d30].every(n => typeof n === 'number' && Number.isFinite(n) && n > 0))
        return undefined;

    return {h5, d7, d30};
}

module.exports = {parse, parseGoLimits, usage};
