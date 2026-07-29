'use strict';

// State v2 stale merge: match by provider id, and only ever carry forward a
// previous entry whose status was 'ok' — a previously stale/error entry is
// never resurrected as "stale ok" data.
function mergeStale(entries, previousState) {
    const prevById = new Map();

    if (previousState && Array.isArray(previousState.providers)) {
        for (const provider of previousState.providers) {
            if (provider && typeof provider.id === 'string')
                prevById.set(provider.id, provider);
        }
    }

    return entries.map(entry => {
        if (entry.status === 'ok')
            return entry;

        const previous = prevById.get(entry.id);

        return previous && previous.status === 'ok' ? {...previous, stale: true} : entry;
    });
}

module.exports = {mergeStale};
