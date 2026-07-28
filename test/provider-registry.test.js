'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {PROVIDERS} = require('../collector/src/generated/providerCatalog.js');
const {REGISTRY} = require('../collector/src/providers/registry.js');

test('registry has concrete factories in generated catalog order', () => {
    assert.deepEqual([...REGISTRY.keys()], PROVIDERS.map(provider => provider.id));

    for (const provider of PROVIDERS) {
        const adapter = REGISTRY.get(provider.id)({});

        assert.equal(adapter.name, provider.id);
        assert.equal(typeof adapter.fetch, 'function');
    }
});
