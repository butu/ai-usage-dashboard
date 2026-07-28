'use strict';

function mergeStale(entries, previousState) {
    const prevByProvider = new Map();

    if (previousState && Array.isArray(previousState.providers)) {
        for (const provider of previousState.providers) {
            if (provider && typeof provider.provider === 'string')
                prevByProvider.set(provider.provider, provider);
        }
    }

    return entries.map(entry => {
        if (entry.ok)
            return entry;

        const previous = prevByProvider.get(entry.provider);

        return previous && previous.ok ? {...previous, stale: true} : entry;
    });
}

module.exports = {mergeStale};
