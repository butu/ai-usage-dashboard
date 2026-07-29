'use strict';

const DEFAULT_TIMEOUT_MS = 30000;

function withTimeout(promise, timeoutMs, timeoutValue) {
    let timer;
    const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve(timeoutValue), timeoutMs);
    });

    return Promise.race([promise, timeoutPromise]).finally(() => {
        clearTimeout(timer);
    });
}

async function runAdapter(adapter, {timeoutMs = DEFAULT_TIMEOUT_MS} = {}) {
    try {
        const fetchPromise = Promise.resolve(adapter.fetch());
        fetchPromise.catch(() => {});

        return await withTimeout(
            fetchPromise, timeoutMs, adapter.errorEntry('timeout', 'request timed out'));
    } catch (e) {
        return adapter.errorEntry('internal', e && e.message ? e.message : String(e));
    }
}

// Used when even adapter.errorEntry() itself throws (a defensively broken
// adapter) or the adapter promise rejects outright — built by hand so it
// never depends on the failing adapter.
function defensiveErrorEntry(provider, reason, now) {
    return {
        id: provider,
        status: 'error',
        stale: false,
        fetchedAt: now(),
        usedPercent: null,
        detail: null,
        note: null,
        resetsAt: null,
        windows: [],
        error: {code: 'internal', message: reason?.message ?? String(reason)},
    };
}

async function collectAll({registry, providerIds, opts = {}, timeoutMs = DEFAULT_TIMEOUT_MS, now}) {
    const adapters = providerIds.map(provider => ({
        provider,
        instance: registry.get(provider)(opts),
    }));
    const settled = await Promise.allSettled(
        adapters.map(adapter => runAdapter(adapter.instance, {timeoutMs})));

    return adapters.map((adapter, index) => {
        const result = settled[index];

        return result.status === 'fulfilled'
            ? result.value
            : defensiveErrorEntry(adapter.provider, result.reason, now);
    });
}

module.exports = {DEFAULT_TIMEOUT_MS, withTimeout, runAdapter, collectAll};
