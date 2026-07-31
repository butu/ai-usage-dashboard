// Provider icon resolution: returns a Gio.Icon for a provider — its
// bundled custom symbolic SVG from icons/ when known, otherwise a themed
// fallback. Extracted unchanged from extension.js as a focused UI module.
// The extension dir is injected so this module stays free of extension.js
// coupling/cycles, and never owns actors (it only hands back Gio.Icon
// instances for the caller's actors to consume).
import Gio from 'gi://Gio';

import {PROVIDERS_BY_ID} from '../generated/providerCatalog.js';

// Generic themed fallback icon: used both when a known provider has no
// bundled icon and for the standalone "no providers connected" panel
// indicator (two fallback meanings that share the one icon name).
export const FALLBACK_ICON_NAME = 'utilities-system-monitor-symbolic';

// Returns a Gio.Icon for a provider: its bundled custom symbolic SVG from
// icons/ when known, otherwise a themed fallback icon.
//
// extensionDir is the extension's Gio.File dir (Extension.prototype.dir);
// it is only used here to resolve the bundled icon files, never stored.
export function providerGicon(extensionDir, id) {
    const file = PROVIDERS_BY_ID[id]?.iconFile;

    if (file) {
        const iconFile = extensionDir.get_child('icons').get_child(file);

        if (iconFile.query_exists(null))
            return new Gio.FileIcon({file: iconFile});
    }

    return new Gio.ThemedIcon({name: FALLBACK_ICON_NAME});
}
