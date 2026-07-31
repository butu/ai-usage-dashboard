// Pure provider status/display helpers: no GI/UI imports, safe to import
// from both GJS (extension runtime) and Node (tests). The provider catalog
// import below is generated static data, not a GI/UI module.
import {PROVIDERS_BY_ID} from '../generated/providerCatalog.js';

// Classifies a V2 provider entry (by its `status` field) into one of the
// buckets used by the menu:
// - 'connected': status === 'ok', full rendering with windows/bars.
// - 'auth-missing': hidden from the menu body, only counted for the
//   footer's "N Konten verbinden…" hint.
// - 'transient': status === 'error' — compact grey single-line entry.
// - 'hidden': status === 'disabled' or anything unrecognised — not shown
//   and not counted, so unknown future statuses degrade safely.
export function classifyProvider(provider) {
    switch (provider.status) {
    case 'ok':
        return 'connected';
    case 'auth-missing':
        return 'auth-missing';
    case 'error':
        return 'transient';
    default:
        return 'hidden';
    }
}

export function displayName(id) {
    if (Object.prototype.hasOwnProperty.call(PROVIDERS_BY_ID, id))
        return PROVIDERS_BY_ID[id].displayName;

    if (!id)
        return id;

    return id.charAt(0).toUpperCase() + id.slice(1);
}
