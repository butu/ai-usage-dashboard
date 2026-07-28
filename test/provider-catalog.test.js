'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const EXPECTED_PROVIDERS = [
    ['claude', 1, 'Claude', 'claude-symbolic.svg', 'provider-claude', 'oauth', 'claude', 'claude'],
    ['gemini', 2, 'Gemini', 'gemini-symbolic.svg', 'provider-gemini', 'oauth', 'gemini', 'gemini'],
    ['openai-privat', 3, 'OpenAI (privat)', 'openai-privat-symbolic.svg', 'provider-openai-privat', 'oauth', 'openai:privat', 'openai'],
    ['openai-firma', 4, 'OpenAI (firma)', 'openai-firma-symbolic.svg', 'provider-openai-firma', 'oauth', 'openai:firma', 'openai'],
    ['zai', 5, 'Z.ai', 'zai-symbolic.svg', 'provider-zai', 'api-key', 'zai', 'zai'],
    ['opencode-go', 6, 'opencode go', 'opencode-go-symbolic.svg', 'provider-opencode-go', 'local', null, 'opencode-go'],
];

function providerTuple(provider) {
    return [
        provider.id,
        provider.order,
        provider.displayName,
        provider.iconFile,
        provider.settingsKey,
        provider.authKind,
        provider.storeKey,
        provider.adapter,
    ];
}

test('provider catalog generator is deterministic', async () => {
    const generator = await import('../tools/gen-provider-catalog.mjs');

    assert.deepEqual(generator.generateCatalog(), generator.generateCatalog());
});

test('provider catalog preserves approved mappings and runtime contracts', async () => {
    const providers = JSON.parse(fs.readFileSync(
        path.join(ROOT, 'shared/providers.json'), 'utf8'));
    const schema = fs.readFileSync(path.join(
        ROOT, 'schemas/org.gnome.shell.extensions.ai-usage-panel.gschema.xml'), 'utf8');
    const {PROVIDERS, PROVIDERS_BY_ID} = require('../collector/src/generated/providerCatalog.js');
    const {REGISTRY} = require('../collector/collector.js');
    const gjsCatalog = await import('../lib/generated/providerCatalog.js');

    assert.deepEqual(providers.map(providerTuple), EXPECTED_PROVIDERS);
    assert.deepEqual(PROVIDERS.map(providerTuple), EXPECTED_PROVIDERS);
    assert.deepEqual(gjsCatalog.PROVIDERS.map(providerTuple), EXPECTED_PROVIDERS);

    for (const provider of PROVIDERS) {
        assert.equal(PROVIDERS_BY_ID[provider.id], provider);
        assert.equal(gjsCatalog.SETTINGS_ID_TO_PROVIDER_ID[provider.settingsKey], provider.id);
        assert.equal(fs.existsSync(path.join(ROOT, 'icons', provider.iconFile)), true);
        assert.match(schema, new RegExp(`name="${provider.settingsKey}"`));
        assert.equal(REGISTRY.has(provider.id), true);
    }
});
