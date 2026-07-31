// Panel/menu view: owns the top-panel PanelMenu.Button indicator, its
// [icon][percent] content, and the popup menu (connected/transient/window
// rows, footer, reload action). Extracted from extension.js so the
// extension stays a runtime/data coordinator.
//
// This module never imports extension.js (no cycle) and never duplicates
// model computations — all thresholds, colours, labels, display names,
// ordering keys and time text come from lib/model/* and the generated
// provider catalog. Cairo bar drawing lives in ./percentBar.js and icon
// resolution in ./providerIcon.js.
//
// Boundary to the extension:
//   - Plain-data snapshot via render()/scheduleRender():
//       {state, stateReady, collectorError}
//     (state = parsed V2 cache or null; stateReady = whether a compatible
//      V2 cache has been read; collectorError = collector error string or
//      null). Running/busy status is queried live via getRunning() so the
//      reload item's label/sensitivity tracks the collector exactly, as
//      before.
//   - Action callbacks: onReload() (manual refresh item) and
//     onOpenPreferences() ("N Konten verbinden…" item).
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {PROVIDERS_BY_ID} from '../generated/providerCatalog.js';
import {percentClass} from '../model/percent.js';
import {classifyProvider, displayName} from '../model/providerStatus.js';
import {shortestWindow, windowLabel} from '../model/windows.js';
import {formatUpdatedTime, buildResetLineText} from '../model/timeFormat.js';
import {createPercentBar} from './percentBar.js';
import {FALLBACK_ICON_NAME, providerGicon} from './providerIcon.js';

// GLib-backed clock adapter for lib/model/timeFormat.js: the pure model
// functions never touch GLib directly (so they stay Node-testable with a
// fixed-time fake), but the actual ISO-8601 parsing and locale/timezone
// formatting here is unchanged GLib.DateTime behaviour.
const glibClock = {
    parseLocal(isoString) {
        const dateTime = GLib.DateTime.new_from_iso8601(isoString, null);

        if (!dateTime)
            return null;

        const local = dateTime.to_local();

        return {
            year: local.get_year(),
            dayOfYear: local.get_day_of_year(),
            unixSeconds: local.to_unix(),
            format: pattern => local.format(pattern),
        };
    },

    nowLocal() {
        const now = GLib.DateTime.new_now_local();

        return {
            year: now.get_year(),
            dayOfYear: now.get_day_of_year(),
            unixSeconds: now.to_unix(),
        };
    },
};

// Neutral snapshot before the first compatible V2 cache is read: keeps the
// initial render — and any missing/invalid/incompatible cache read
// afterwards — showing the "still refreshing" status instead of the
// misleading "no accounts connected" footer that an empty providers array
// would otherwise produce.
const NEUTRAL_SNAPSHOT = Object.freeze({
    state: null,
    stateReady: false,
    collectorError: null,
});

export class PanelMenuView {
    // options:
    //   role              - status area role (extension uuid)
    //   name              - indicator accessible name (metadata.name)
    //   extensionDir      - Gio.File for the extension dir (icon lookup)
    //   onReload          - () => void, called from "Aktualisieren"
    //   onOpenPreferences - () => void, from "N Konten verbinden…"
    //   getRunning        - () => boolean, live collector-running flag for
    //                       the reload item's label/sensitivity
    constructor({role, name, extensionDir, onReload, onOpenPreferences, getRunning}) {
        this._extensionDir = extensionDir;
        this._onReload = onReload;
        this._onOpenPreferences = onOpenPreferences;
        this._getRunning = getRunning;

        // Latest data snapshot fed by the extension. The snapshot object is
        // always reassigned wholesale (never field-mutated), so sharing the
        // frozen neutral default is safe.
        this._snapshot = NEUTRAL_SNAPSHOT;

        this._busyRebuildId = 0;

        this._indicator = new PanelMenu.Button(0.0, name, false);

        // The top-panel content: up to 6 connected providers, each shown
        // as [provider icon][percent] for the window whose reset comes
        // soonest. Rebuilt on every render().
        this._panelBox = new St.BoxLayout({
            style_class: 'panel-status-menu-box ai-usage-panelbox',
        });

        this._indicator.add_child(this._panelBox);

        this._openStateChangedId = this._indicator.menu.connect(
            'open-state-changed', (menu, open) => {
                if (open)
                    this._rebuild();
            });

        // Widen the popup a bit so the per-window bars get enough room to
        // breathe (see .ai-usage-menu in stylesheet.css).
        this._indicator.menu.box.add_style_class_name('ai-usage-menu');

        Main.panel.addToStatusArea(role, this._indicator);
    }

    // Synchronous full render (panel + menu) from a plain-data snapshot.
    // snapshot: {state, stateReady, collectorError}
    render(snapshot) {
        this._snapshot = snapshot;
        this._rebuild();
    }

    // Same as render() but deferred to idle. Used when the re-render can
    // be reached from the reload item's own activate handler (manual
    // refresh): _rebuild() calls menu.removeAll(), which would destroy the
    // actor whose event handler is still unwinding. The idle and its
    // cleanup are owned by this view (see destroy()).
    scheduleRender(snapshot) {
        this._snapshot = snapshot;

        if (this._busyRebuildId)
            GLib.source_remove(this._busyRebuildId);

        this._busyRebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._busyRebuildId = 0;
            this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Cancels the idle rebuild, disconnects the menu signal and destroys
    // the indicator/panel box. Safe to call even when idle. Nulls the
    // extension-backed callbacks/dir so the view cannot retain stale
    // extension state — or call into a disabled extension — across
    // disable/re-enable.
    destroy() {
        if (this._busyRebuildId) {
            GLib.source_remove(this._busyRebuildId);
            this._busyRebuildId = 0;
        }

        if (this._indicator) {
            if (this._openStateChangedId) {
                this._indicator.menu.disconnect(this._openStateChangedId);
                this._openStateChangedId = 0;
            }

            this._indicator.destroy();
            this._indicator = null;
        }

        this._panelBox = null;
        this._extensionDir = null;
        this._onReload = null;
        this._onOpenPreferences = null;
        this._getRunning = null;
        this._snapshot = NEUTRAL_SNAPSHOT;
    }

    // Builds the dim reset line shown under a window's bar, combining the
    // absolute reset time with the relative "in …" countdown, e.g.
    // "Reset 27.07. 15:00 · in 3 Tagen". Returns null when no reset is
    // known. Text is computed by the pure lib/model/timeFormat.js, fed by
    // the GLib-backed glibClock adapter (unchanged parsing/formatting
    // semantics).
    _buildResetLabel(resetsAt) {
        const text = buildResetLineText(resetsAt, glibClock);

        if (!text)
            return null;

        return new St.Label({
            text,
            style_class: 'ai-usage-reset',
        });
    }

    // Rebuilds the top-panel content: one [icon][percent] pair per connected
    // provider (up to 6), using the window whose reset is soonest. Falls
    // back to the generic icon alone when nothing is connected.
    _updatePanelIndicators() {
        if (!this._panelBox)
            return;

        this._panelBox.destroy_all_children();

        const providers = this._snapshot.state?.providers ?? [];

        const connected = providers.filter(p => p && p.status === 'ok'
            && Array.isArray(p.windows) && p.windows.length > 0);

        const shown = connected.slice(0, 6);

        if (shown.length === 0) {
            this._panelBox.add_child(new St.Icon({
                icon_name: FALLBACK_ICON_NAME,
                style_class: 'system-status-icon',
            }));
            return;
        }

        // Flat layout: icon + percent label added directly to the panel box
        // (no nested entry box). Nested BoxLayouts in the panel were leaving
        // the label with zero height, so it never showed. The trailing space
        // in the label text visually separates one provider from the next.
        for (const provider of shown) {
            const win = shortestWindow(provider.windows);
            const percent = win && typeof win.percent === 'number' ? win.percent : null;

            const icon = new St.Icon({
                gicon: providerGicon(this._extensionDir, provider.id),
                style_class: 'system-status-icon ai-usage-panel-icon',
                y_align: Clutter.ActorAlign.CENTER,
            });
            icon.icon_size = 16;

            const percentLabel = new St.Label({
                text: percent !== null ? `${percent}%` : '–',
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'ai-usage-panel-percent',
            });

            // In the panel the label was allocated too little width and got
            // ellipsized to "…". Disable ellipsis / force single line so the
            // full "35%" always shows at its natural width.
            const ct = percentLabel.get_clutter_text();
            ct.set_ellipsize(0); // Pango.EllipsizeMode.NONE
            ct.set_line_wrap(false);
            ct.set_single_line_mode(true);

            const cls = percentClass(percent);

            if (cls)
                percentLabel.add_style_class_name(cls);

            this._panelBox.add_child(icon);
            this._panelBox.add_child(percentLabel);
        }
    }

    _rebuild() {
        this._updatePanelIndicators();

        if (!this._indicator)
            return;

        this._indicator.menu.removeAll();

        if (this._snapshot.collectorError) {
            const errorItem = new PopupMenu.PopupMenuItem(
                `collector: ${this._snapshot.collectorError}`, {
                    reactive: false,
                    can_focus: false,
                });
            errorItem.label.add_style_class_name('ai-usage-dim');
            this._indicator.menu.addMenuItem(errorItem);
            this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        const providers = this._snapshot.state?.providers ?? [];

        // Fixed display order: the catalog's id order, then any
        // remaining providers (e.g. unknown ids) in state-file order.
        const ordered = [...providers].sort((a, b) => {
            const ai = PROVIDERS_BY_ID[a.id]?.order ?? Number.MAX_SAFE_INTEGER;
            const bi = PROVIDERS_BY_ID[b.id]?.order ?? Number.MAX_SAFE_INTEGER;
            return ai - bi;
        });

        let authMissingCount = 0;
        let visibleCount = 0;

        for (const provider of ordered) {
            const cls = classifyProvider(provider);

            if (cls === 'hidden')
                continue;

            if (cls === 'auth-missing') {
                authMissingCount += 1;
                continue;
            }

            visibleCount += 1;

            if (cls === 'connected')
                this._indicator.menu.addMenuItem(this._buildConnectedItem(provider));
            else
                this._indicator.menu.addMenuItem(this._buildTransientItem(provider));
        }

        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        if (visibleCount === 0) {
            // Before the first compatible V2 cache is read (initial state,
            // or a missing/invalid/incompatible cache on disk), show a
            // neutral "still refreshing" message instead of the "no
            // accounts connected" footer — that message is reserved for a
            // successfully loaded V2 state that genuinely has zero
            // providers.
            const text = this._snapshot.stateReady
                ? 'Keine Konten verbunden' : 'Aktualisiere Nutzungsdaten …';
            const emptyItem = new PopupMenu.PopupMenuItem(text, {
                reactive: false,
                can_focus: false,
            });
            emptyItem.label.add_style_class_name('ai-usage-dim');
            this._indicator.menu.addMenuItem(emptyItem);
        }

        const updatedText = formatUpdatedTime(
            this._snapshot.state?.generatedAt, glibClock);

        if (updatedText) {
            const updatedItem = new PopupMenu.PopupMenuItem(
                `Aktualisiert ${updatedText}`, {
                    reactive: false,
                    can_focus: false,
                });
            updatedItem.label.add_style_class_name('ai-usage-dim');
            this._indicator.menu.addMenuItem(updatedItem);
        }

        // Manual refresh. Two deliberate deviations from a plain menu item:
        //
        // 1. `activate` is overridden instead of connecting to the 'activate'
        //    signal, because PopupBaseMenuItem.activate() closes the whole
        //    menu before emitting. Closing it hides the only feedback there
        //    is (the "Aktualisiert" line and the refreshed bars), which made
        //    the button look broken even though it worked. Overriding the
        //    instance method covers both pointer and keyboard activation.
        // 2. While a run is in flight the item shows a busy label and goes
        //    insensitive — onReload ignores re-entrant runs, so without this
        //    a second click would silently do nothing.
        const running = this._getRunning?.() ?? false;

        const reloadItem = new PopupMenu.PopupMenuItem(
            running ? 'Aktualisiere…' : 'Aktualisieren');

        if (running) {
            reloadItem.setSensitive(false);
            reloadItem.label.add_style_class_name('ai-usage-dim');
        } else {
            reloadItem.activate = () => {
                this._onReload?.();
            };
        }

        this._indicator.menu.addMenuItem(reloadItem);

        if (authMissingCount > 0) {
            const label = authMissingCount === 1
                ? '1 Konto verbinden…' : `${authMissingCount} Konten verbinden…`;
            const connectItem = new PopupMenu.PopupMenuItem(label);
            connectItem.connect('activate', () => {
                this._onOpenPreferences?.();
            });
            this._indicator.menu.addMenuItem(connectItem);
        }
    }

    // Compact single grey line for transient (non-auth) errors: no
    // bars/windows/notes, deliberately understated (not red — that's
    // reserved for... nothing anymore; transient errors are just dim).
    _buildTransientItem(provider) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });

        const name = displayName(provider.id);
        const errorText = provider.error?.message ?? 'unknown error';

        const label = new St.Label({
            text: `${name} · ${errorText}`,
            style_class: 'ai-usage-dim',
        });

        item.add_child(label);

        return item;
    }

    _buildConnectedItem(provider) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });

        const box = new St.BoxLayout({
            vertical: true,
            style_class: 'ai-usage-panel-menu-item ai-usage-provider',
        });

        const name = displayName(provider.id);
        const staleSuffix = provider.stale ? ' (stale)' : '';

        // Title row: provider brand icon + name.
        const titleRow = new St.BoxLayout({style_class: 'ai-usage-title-row'});

        const titleIcon = new St.Icon({
            gicon: providerGicon(this._extensionDir, provider.id),
            style_class: 'ai-usage-title-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        titleIcon.icon_size = 16;

        titleRow.add_child(titleIcon);

        const nameLabel = new St.Label({
            text: `${name}${staleSuffix}`,
            style_class: 'ai-usage-name',
            y_align: Clutter.ActorAlign.CENTER,
        });

        if (provider.stale)
            nameLabel.add_style_class_name('ai-usage-dim');

        titleRow.add_child(nameLabel);
        box.add_child(titleRow);

        const windows = Array.isArray(provider.windows) ? provider.windows : [];

        for (const win of windows)
            box.add_child(this._buildWindowRow(win));

        // provider.note (e.g. OpenAI plan "plus"/"team", Z.ai "tools 0/1000")
        // is intentionally not rendered — user only wants the quota windows.

        item.add_child(box);

        return item;
    }

    // One window/model bucket, laid out vertically:
    //   [fixed-width label] [flexible smooth bar] [fixed-width percent]
    //   Reset <date/time> · in <relative>          (dim, directly below)
    _buildWindowRow(win) {
        const container = new St.BoxLayout({
            vertical: true,
            style_class: 'ai-usage-window',
        });

        const row = new St.BoxLayout({style_class: 'ai-usage-window-row'});

        // Label = spelled-out window name (e.g. "7 Tage"). Fixed label width
        // (see stylesheet.css) so every bar starts at the same x. Dollar
        // amounts are intentionally not shown.
        row.add_child(new St.Label({
            text: windowLabel(win.label ?? ''),
            style_class: 'ai-usage-window-label',
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        row.add_child(createPercentBar(win.percent));

        const percentText = typeof win.percent === 'number' ? `${win.percent}%` : '–%';

        row.add_child(new St.Label({
            text: percentText,
            style_class: 'ai-usage-dim',
            x_expand: false,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        container.add_child(row);

        // Reset time + relative countdown, on its own line right below the bar.
        const resetLine = this._buildResetLabel(win.resetsAt);

        if (resetLine)
            container.add_child(resetLine);

        return container;
    }
}
