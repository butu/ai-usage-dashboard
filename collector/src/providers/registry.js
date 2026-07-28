'use strict';

const ClaudeProvider = require('../../providers/claude.js');
const GeminiProvider = require('../../providers/gemini.js');
const OpenAiProvider = require('../../providers/openai.js');
const ZaiProvider = require('../../providers/zai.js');
const OpencodeGoProvider = require('../../providers/opencode-go.js');
const {PROVIDERS} = require('../generated/providerCatalog.js');

const FACTORIES = new Map([
    ['claude', opts => new ClaudeProvider(opts)],
    ['gemini', opts => new GeminiProvider(opts)],
    ['openai-privat', opts => new OpenAiProvider('openai-privat', {...opts, storeKey: 'openai:privat'})],
    ['openai-firma', opts => new OpenAiProvider('openai-firma', {...opts, storeKey: 'openai:firma'})],
    ['zai', opts => new ZaiProvider(opts)],
    ['opencode-go', opts => new OpencodeGoProvider(opts)],
]);

const REGISTRY = new Map(PROVIDERS.map(provider => [provider.id, FACTORIES.get(provider.id)]));

module.exports = {REGISTRY};
