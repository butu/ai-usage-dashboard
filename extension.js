import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {findNode} from './nodeResolver.js';

const STATE_DIR_PATH = GLib.build_filenamev(
    [GLib.get_user_cache_dir(), 'ai-usage-panel']);
const STATE_FILE_PATH = GLib.build_filenamev([STATE_DIR_PATH, 'state.json']);

const COLLECTOR_TIMEOUT_SECONDS = 120;
const DEBOUNCE_MS = 500;

// GSettings key -> provider id passed to the collector via --providers.
// Also defines the fixed display order of providers in the menu.
const PROVIDER_SETTINGS_KEYS = [
    ['provider-claude', 'claude'],
    ['provider-gemini', 'gemini'],
    ['provider-openai-privat', 'openai-privat'],
    ['provider-openai-firma', 'openai-firma'],
    ['provider-zai', 'zai'],
    ['provider-opencode-go', 'opencode-go'],
];

// Human-readable display names for known provider ids. Anything not listed
// here falls back to the id itself with its first letter capitalised.
const DISPLAY_NAMES = {
    'claude': 'Claude',
    'gemini': 'Gemini',
    'openai-privat': 'OpenAI (privat)',
    'openai-firma': 'OpenAI (firma)',
    'zai': 'Z.ai',
    'opencode-go': 'opencode go',
};

// Per-provider brand icon shown in the top panel next to that provider's
// percent. These are custom symbolic SVGs bundled under icons/ in the
// extension directory (fill/stroke = currentColor, so GNOME recolors them
// to the panel foreground). Unknown ids fall back to a theme icon.
const PROVIDER_ICON_FILES = {
    'claude': 'claude-symbolic.svg',
    'gemini': 'gemini-symbolic.svg',
    'openai-privat': 'openai-privat-symbolic.svg',
    'openai-firma': 'openai-firma-symbolic.svg',
    'zai': 'zai-symbolic.svg',
    'opencode-go': 'opencode-go-symbolic.svg',
};

const FALLBACK_ICON_NAME = 'utilities-system-monitor-symbolic';

// A provider entry with ok === false is classified as "auth-missing" (i.e.
// not connected, hidden from the menu body, only counted in the footer
// hint) when its error string matches one of these patterns. Everything
// else that is not ok is "transient" (HTTP errors, network issues, bad
// payloads, ...) and gets a compact single-line entry instead.
const AUTH_MISSING_ERROR_RE = /preferences|api key|not connected|logged in|reconnect/i;

// Percent thresholds shared by the per-window bars and percent labels:
// <70 normal, 70..89 warn, >=90 critical.
const WARN_THRESHOLD = 70;
const CRITICAL_THRESHOLD = 90;

// Fixed progress-bar geometry. GNOME Shell 46 allocates an x-expanding
// St.DrawingArea at ~1px in this popup layout, so use an explicit width.
const BAR_WIDTH = 250;
const BAR_HEIGHT = 8;

export default class AiUsagePanelExtension extends Extension {
    enable() {
        this._state = null;
        this._usingDemoData = false;
        this._openStateChangedId = 0;

        this._nodePath = undefined;
        this._collectorError = null;
        this._collectorRunning = false;
        this._collectorProc = null;

        this._refreshTimeoutId = 0;
        this._killTimeoutId = 0;
        this._busyRebuildId = 0;
        this._debounceId = 0;

        this._monitor = null;
        this._monitorChangedId = 0;

        this._settings = this.getSettings();
        this._settingsChangedId = this._settings.connect(
            'changed::refresh-interval', () => {
                this._restartRefreshTimeout();
            });

        this._indicator = new PanelMenu.Button(0.0, this.metadata.name, false);

        // The top-panel content: up to 5 connected providers, each shown as
        // [provider icon][percent] for the window whose reset comes soonest.
        // Rebuilt on every state update in _updatePanelIndicators().
        this._panelBox = new St.BoxLayout({
            style_class: 'panel-status-menu-box ai-usage-panelbox',
        });

        this._indicator.add_child(this._panelBox);

        this._openStateChangedId = this._indicator.menu.connect(
            'open-state-changed', (menu, open) => {
                if (open)
                    this._rebuildMenu();
            });

        Main.panel.addToStatusArea(this.uuid, this._indicator);

        // Widen the popup a bit so the per-window bars get enough room to
        // breathe (see .ai-usage-menu in stylesheet.css).
        this._indicator.menu.box.add_style_class_name('ai-usage-menu');

        this._loadState();
        this._ensureMonitor();

        this._restartRefreshTimeout();

        this._runCollector();
    }

    disable() {
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }

        this._settings = null;

        if (this._refreshTimeoutId) {
            GLib.source_remove(this._refreshTimeoutId);
            this._refreshTimeoutId = 0;
        }

        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }

        if (this._killTimeoutId) {
            GLib.source_remove(this._killTimeoutId);
            this._killTimeoutId = 0;
        }

        if (this._busyRebuildId) {
            GLib.source_remove(this._busyRebuildId);
            this._busyRebuildId = 0;
        }

        if (this._monitor) {
            if (this._monitorChangedId) {
                this._monitor.disconnect(this._monitorChangedId);
                this._monitorChangedId = 0;
            }

            this._monitor.cancel();
            this._monitor = null;
        }

        if (this._collectorProc) {
            try {
                this._collectorProc.force_exit();
            } catch (e) {
                // Process may already have exited; nothing to do.
            }

            this._collectorProc = null;
        }

        this._collectorRunning = false;
        this._collectorError = null;
        this._nodePath = undefined;

        if (this._indicator) {
            if (this._openStateChangedId) {
                this._indicator.menu.disconnect(this._openStateChangedId);
                this._openStateChangedId = 0;
            }

            this._indicator.destroy();
            this._indicator = null;
        }

        this._panelBox = null;
        this._state = null;
        this._usingDemoData = false;
    }

    _restartRefreshTimeout() {
        if (this._refreshTimeoutId) {
            GLib.source_remove(this._refreshTimeoutId);
            this._refreshTimeoutId = 0;
        }

        const refreshSeconds = this._settings.get_int('refresh-interval');

        this._refreshTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, refreshSeconds, () => {
                this._runCollector();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _enabledProviderIds() {
        return PROVIDER_SETTINGS_KEYS
            .filter(([key]) => this._settings.get_boolean(key))
            .map(([, id]) => id);
    }

    _runCollector() {
        if (this._collectorRunning)
            return;

        if (this._nodePath === undefined)
            this._nodePath = findNode();

        if (!this._nodePath) {
            this._collectorError = 'node not found';
            this._rebuildMenu();
            return;
        }

        this._collectorError = null;

        const collectorPath = this.dir
            .get_child('collector')
            .get_child('collector.js')
            .get_path();

        this._collectorRunning = true;

        const enabledProviders = this._enabledProviderIds();
        const goLimits = [
            this._settings.get_int('go-limit-5h'),
            this._settings.get_int('go-limit-7d'),
            this._settings.get_int('go-limit-30d'),
        ];

        let proc = null;

        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.NONE,
            });
            proc = launcher.spawnv([
                this._nodePath, collectorPath, '--once',
                '--providers', enabledProviders.join(','),
                '--go-limits', goLimits.join(','),
            ]);
        } catch (e) {
            this._collectorRunning = false;
            this._collectorError = `spawn failed: ${e.message}`;
            this._rebuildMenu();
            return;
        }

        this._collectorProc = proc;

        // Show the busy state on the reload item — but never synchronously:
        // this path can be reached from that item's own activate handler,
        // and _rebuildMenu() calls menu.removeAll(), which would destroy the
        // actor whose event handler is still unwinding. Defer to idle.
        if (this._busyRebuildId)
            GLib.source_remove(this._busyRebuildId);

        this._busyRebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._busyRebuildId = 0;
            this._rebuildMenu();
            return GLib.SOURCE_REMOVE;
        });

        this._killTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, COLLECTOR_TIMEOUT_SECONDS, () => {
                if (this._collectorProc) {
                    try {
                        this._collectorProc.force_exit();
                    } catch (e) {
                        // ignore
                    }
                }

                this._killTimeoutId = 0;
                return GLib.SOURCE_REMOVE;
            });

        proc.wait_async(null, (source, result) => {
            this._collectorRunning = false;

            if (this._killTimeoutId) {
                GLib.source_remove(this._killTimeoutId);
                this._killTimeoutId = 0;
            }

            try {
                source.wait_finish(result);
            } catch (e) {
                this._collectorError = `collector failed: ${e.message}`;
            }

            this._collectorProc = null;

            this._ensureMonitor();
            this._loadState();
        });
    }

    _ensureMonitor() {
        if (this._monitor)
            return;

        const dir = Gio.File.new_for_path(STATE_DIR_PATH);

        if (!dir.query_exists(null))
            return;

        try {
            this._monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
        } catch (e) {
            this._monitor = null;
            return;
        }

        this._monitorChangedId = this._monitor.connect('changed',
            (monitor, file, otherFile, eventType) => {
                if (file.get_basename() !== 'state.json')
                    return;

                const relevant =
                    eventType === Gio.FileMonitorEvent.CREATED ||
                    eventType === Gio.FileMonitorEvent.CHANGED ||
                    eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT;

                if (!relevant)
                    return;

                if (this._debounceId) {
                    GLib.source_remove(this._debounceId);
                    this._debounceId = 0;
                }

                this._debounceId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, DEBOUNCE_MS, () => {
                        this._debounceId = 0;
                        this._loadState();
                        return GLib.SOURCE_REMOVE;
                    });
            });
    }

    _loadState() {
        const file = Gio.File.new_for_path(STATE_FILE_PATH);

        file.load_contents_async(null, (source, result) => {
            let parsed = null;

            try {
                const [, bytes] = source.load_contents_finish(result);
                const contents = new TextDecoder('utf-8').decode(bytes);
                parsed = JSON.parse(contents);
            } catch (e) {
                parsed = null;
            }

            if (parsed && Array.isArray(parsed.providers)) {
                this._state = parsed;
                this._usingDemoData = false;
                this._rebuildMenu();
            } else {
                this._loadDemoState();
            }
        });
    }

    _loadDemoState() {
        const demoFile = this.dir.get_child('demo-state.json');

        demoFile.load_contents_async(null, (source, result) => {
            let parsed = null;

            try {
                const [, bytes] = source.load_contents_finish(result);
                const contents = new TextDecoder('utf-8').decode(bytes);
                parsed = JSON.parse(contents);
            } catch (e) {
                parsed = null;
            }

            this._state = parsed && Array.isArray(parsed.providers)
                ? parsed : {providers: []};
            this._usingDemoData = true;

            this._rebuildMenu();
        });
    }

    // null/undefined/non-number -> no class (treated as "normal").
    _percentClass(percent) {
        if (typeof percent !== 'number' || !Number.isFinite(percent))
            return null;

        if (percent >= CRITICAL_THRESHOLD)
            return 'ai-usage-critical';

        if (percent >= WARN_THRESHOLD)
            return 'ai-usage-warn';

        return null;
    }

    // Hex colour used for the bar fill for a given percent, matching
    // _percentClass()'s thresholds. Independent of CSS since the bar is
    // drawn with Cairo (see _buildBar()).
    _percentColorHex(percent) {
        const cls = this._percentClass(percent);

        if (cls === 'ai-usage-critical')
            return '#e01b24';

        if (cls === 'ai-usage-warn')
            return '#e5a50a';

        return '#3584e4';
    }

    // Classifies a raw provider entry from state.json into one of three
    // buckets used by the menu:
    // - 'connected': ok === true, full rendering with windows/bars.
    // - 'auth-missing': ok === false and the error string looks like "not
    //   connected" (missing/expired credentials) — hidden from the menu
    //   body, only counted for the footer's "N Konten verbinden…" hint.
    // - 'transient': ok === false for any other reason (HTTP errors,
    //   network issues, bad payloads, ...) — compact grey single-line entry.
    _classifyProvider(provider) {
        if (provider.ok === true)
            return 'connected';

        const error = typeof provider.error === 'string' ? provider.error : '';

        if (AUTH_MISSING_ERROR_RE.test(error))
            return 'auth-missing';

        return 'transient';
    }

    _displayName(id) {
        if (Object.prototype.hasOwnProperty.call(DISPLAY_NAMES, id))
            return DISPLAY_NAMES[id];

        if (!id)
            return id;

        return id.charAt(0).toUpperCase() + id.slice(1);
    }

    // Formats a reset timestamp for display. When the reset happens later
    // than today (e.g. the 7d/30d/monthly windows, whose reset day is
    // otherwise unknowable from just "HH:MM"), the local date is prefixed,
    // e.g. "27.07. 09:14". Resets still happening today show only "HH:MM".
    // Like _formatResetTime, but with seconds: this stamps the last collector
    // run, and two manual refreshes within the same minute must be
    // distinguishable — otherwise the button looks like it did nothing.
    _formatUpdatedTime(isoString) {
        if (!isoString)
            return '';

        const dateTime = GLib.DateTime.new_from_iso8601(isoString, null);

        if (!dateTime)
            return '';

        const local = dateTime.to_local();
        const now = GLib.DateTime.new_now_local();

        const sameDay = local.get_year() === now.get_year()
            && local.get_day_of_year() === now.get_day_of_year();

        return sameDay
            ? local.format('%H:%M:%S')
            : local.format('%d.%m. %H:%M:%S');
    }

    _formatResetTime(isoString) {
        if (!isoString)
            return '';

        const dateTime = GLib.DateTime.new_from_iso8601(isoString, null);

        if (!dateTime)
            return '';

        const local = dateTime.to_local();
        const now = GLib.DateTime.new_now_local();

        const sameDay = local.get_year() === now.get_year()
            && local.get_day_of_year() === now.get_day_of_year();

        return sameDay
            ? local.format('%H:%M')
            : local.format('%d.%m. %H:%M');
    }

    // Human, German relative time from now until the reset, e.g. "in 45 Min.",
    // "in 3 Std.", "in 2 Tagen". Returns '' for missing/past/invalid input.
    _formatResetRelative(isoString) {
        if (!isoString)
            return '';

        const dateTime = GLib.DateTime.new_from_iso8601(isoString, null);

        if (!dateTime)
            return '';

        const nowUnix = GLib.DateTime.new_now_local().to_unix();
        const diffSeconds = dateTime.to_unix() - nowUnix;

        if (diffSeconds <= 0)
            return 'jetzt';

        const minutes = Math.round(diffSeconds / 60);

        if (minutes < 60)
            return `in ${Math.max(1, minutes)} Min.`;

        const hours = Math.round(diffSeconds / 3600);

        if (hours < 24)
            return `in ${hours} Std.`;

        const days = Math.round(diffSeconds / 86400);

        return days === 1 ? 'in 1 Tag' : `in ${days} Tagen`;
    }

    // Builds the dim reset line shown under a window's bar, combining the
    // absolute reset time with the relative "in …" countdown, e.g.
    // "Reset 27.07. 15:00 · in 3 Tagen". Returns null when no reset is known.
    _buildResetLine(resetsAt) {
        const absolute = this._formatResetTime(resetsAt);

        if (!absolute)
            return null;

        const relative = this._formatResetRelative(resetsAt);
        const text = relative
            ? `Reset ${absolute} · ${relative}` : `Reset ${absolute}`;

        return new St.Label({
            text,
            style_class: 'ai-usage-reset',
        });
    }

    // Smooth, thin, pill-shaped progress bar drawn with St.DrawingArea +
    // Cairo. Chosen over CSS-styled actors because St's width/height CSS
    // handling on plain actors is unreliable for this kind of precise,
    // sub-pixel-accurate fill; Cairo gives full control instead. Height is
    // fixed via set_size(). A fixed width is intentional: x_expand gives
    // St.DrawingArea only ~1px in this GNOME Shell 46 popup layout.
    _buildBar(percent) {
        const safePercent = typeof percent === 'number' && Number.isFinite(percent)
            ? Math.max(0, Math.min(100, percent)) : 0;

        const colorHex = this._percentColorHex(percent);

        const area = new St.DrawingArea({
            style_class: 'ai-usage-bar',
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        area.set_size(BAR_WIDTH, BAR_HEIGHT);

        area.connect('repaint', () => {
            // The actor has an explicit size, so these values are stable and
            // every window uses exactly the same visual scale.
            const width = area.get_width();
            const height = area.get_height();

            if (width <= 0 || height <= 0)
                return;

            const cr = area.get_context();
            const radius = height / 2;

            this._drawPillRect(cr, 0, 0, width, height, radius,
                [1, 1, 1, 0.22]);

            const fillWidth = (safePercent / 100) * width;

            if (fillWidth > 0) {
                const fillRadius = Math.min(radius, fillWidth / 2);
                this._drawPillRect(cr, 0, 0, fillWidth, height, fillRadius,
                    this._hexToRgba(colorHex));
            }

            cr.$dispose();
        });

        return area;
    }

    // "#rrggbb" -> [r, g, b, 1] with each component in 0..1, for use with
    // Cairo's setSourceRGBA(). Falls back to opaque white on malformed input.
    _hexToRgba(hex) {
        const match = /^#([0-9a-fA-F]{6})$/.exec(hex);

        if (!match)
            return [1, 1, 1, 1];

        const int = parseInt(match[1], 16);

        return [
            ((int >> 16) & 0xff) / 255,
            ((int >> 8) & 0xff) / 255,
            (int & 0xff) / 255,
            1,
        ];
    }

    // Draws a filled rounded-rectangle ("pill") of the given colour into
    // the Cairo context cr, at (x, y) with the given width/height/corner
    // radius. rgba is [r, g, b, a] with components in 0..1.
    _drawPillRect(cr, x, y, width, height, radius, rgba) {
        const r = Math.max(0, Math.min(radius, height / 2, width / 2));

        cr.newSubPath();
        cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
        cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
        cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
        cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
        cr.closePath();

        const [red, green, blue, alpha] = rgba;
        cr.setSourceRGBA(red, green, blue, alpha);
        cr.fill();
    }

    // Returns a Gio.Icon for a provider: its bundled custom symbolic SVG from
    // icons/ when known, otherwise a themed fallback icon.
    _providerGicon(id) {
        const file = PROVIDER_ICON_FILES[id];

        if (file) {
            const iconFile = this.dir.get_child('icons').get_child(file);

            if (iconFile.query_exists(null))
                return new Gio.FileIcon({file: iconFile});
        }

        return new Gio.ThemedIcon({name: FALLBACK_ICON_NAME});
    }

    // Rebuilds the top-panel content: one [icon][percent] pair per connected
    // provider (up to 5), using the window whose reset is soonest. Falls back
    // to the generic icon alone when nothing is connected.
    _updatePanelIndicators() {
        if (!this._panelBox)
            return;

        this._panelBox.destroy_all_children();

        const providers = this._state?.providers ?? [];

        const connected = providers.filter(p => p && p.ok === true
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
            const win = this._shortestWindow(provider.windows);
            const percent = win && typeof win.percent === 'number' ? win.percent : null;

            const icon = new St.Icon({
                gicon: this._providerGicon(provider.provider),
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

            const cls = this._percentClass(percent);

            if (cls)
                percentLabel.add_style_class_name(cls);

            this._panelBox.add_child(icon);
            this._panelBox.add_child(percentLabel);
        }
    }

    // Duration of a window in seconds, parsed from its label ("5h" -> 18000,
    // "7d" -> 604800). Unknown labels sort last (Infinity).
    _windowDurationSeconds(label) {
        if (typeof label !== 'string')
            return Infinity;

        const m = /^(\d+)\s*([hd])$/.exec(label.trim());

        if (!m)
            return Infinity;

        const n = parseInt(m[1], 10);

        return m[2] === 'h' ? n * 3600 : n * 86400;
    }

    // Returns the shortest window (e.g. 5h before 7d before 30d) — the one
    // that frees up most often. Chosen over "earliest reset" because unused
    // short windows (Z.ai/opencode-go 5h) may carry no resetsAt at all.
    _shortestWindow(windows) {
        let best = null;
        let bestDur = Infinity;

        for (const win of windows) {
            if (!win)
                continue;

            const dur = this._windowDurationSeconds(win.label);

            if (dur < bestDur) {
                bestDur = dur;
                best = win;
            }
        }

        return best || windows[0] || null;
    }

    _rebuildMenu() {
        this._updatePanelIndicators();

        if (!this._indicator)
            return;

        this._indicator.menu.removeAll();

        if (this._collectorError) {
            const errorItem = new PopupMenu.PopupMenuItem(
                `collector: ${this._collectorError}`, {
                    reactive: false,
                    can_focus: false,
                });
            errorItem.label.add_style_class_name('ai-usage-dim');
            this._indicator.menu.addMenuItem(errorItem);
            this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        if (this._usingDemoData) {
            const hintItem = new PopupMenu.PopupMenuItem(
                'Demo data (no state.json found)', {
                    reactive: false,
                    can_focus: false,
                });
            hintItem.label.add_style_class_name('ai-usage-dim');
            this._indicator.menu.addMenuItem(hintItem);
            this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        const providers = this._state?.providers ?? [];

        // Fixed display order: PROVIDER_SETTINGS_KEYS' id order, then any
        // remaining providers (e.g. unknown ids) in state-file order.
        const orderIndex = new Map(
            PROVIDER_SETTINGS_KEYS.map(([, id], i) => [id, i]));

        const ordered = [...providers].sort((a, b) => {
            const ai = orderIndex.has(a.provider) ? orderIndex.get(a.provider) : Number.MAX_SAFE_INTEGER;
            const bi = orderIndex.has(b.provider) ? orderIndex.get(b.provider) : Number.MAX_SAFE_INTEGER;
            return ai - bi;
        });

        let authMissingCount = 0;
        let visibleCount = 0;

        for (const provider of ordered) {
            const cls = this._classifyProvider(provider);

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
            const emptyItem = new PopupMenu.PopupMenuItem('Keine Konten verbunden', {
                reactive: false,
                can_focus: false,
            });
            emptyItem.label.add_style_class_name('ai-usage-dim');
            this._indicator.menu.addMenuItem(emptyItem);
        }

        const updatedText = this._formatUpdatedTime(this._state?.generatedAt);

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
        //    insensitive — _runCollector() ignores re-entrant calls, so
        //    without this a second click would silently do nothing.
        const reloadItem = new PopupMenu.PopupMenuItem(
            this._collectorRunning ? 'Aktualisiere…' : 'Aktualisieren');

        if (this._collectorRunning) {
            reloadItem.setSensitive(false);
            reloadItem.label.add_style_class_name('ai-usage-dim');
        } else {
            reloadItem.activate = () => {
                this._runCollector();
            };
        }

        this._indicator.menu.addMenuItem(reloadItem);

        if (authMissingCount > 0) {
            const label = authMissingCount === 1
                ? '1 Konto verbinden…' : `${authMissingCount} Konten verbinden…`;
            const connectItem = new PopupMenu.PopupMenuItem(label);
            connectItem.connect('activate', () => {
                this.openPreferences();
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

        const name = this._displayName(provider.provider);
        const errorText = provider.error ?? 'unknown error';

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

        const name = this._displayName(provider.provider);
        const staleSuffix = provider.stale ? ' (stale)' : '';

        // Title row: provider brand icon + name.
        const titleRow = new St.BoxLayout({style_class: 'ai-usage-title-row'});

        const titleIcon = new St.Icon({
            gicon: this._providerGicon(provider.provider),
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

    // Expands a compact window label into spelled-out German, e.g.
    // "5h" -> "5 Stunden", "1h" -> "1 Stunde", "7d" -> "7 Tage",
    // "1d" -> "1 Tag", "24h" -> "24 Stunden". Unknown formats pass through.
    _windowLabel(raw) {
        if (typeof raw !== 'string')
            return '';

        const match = /^(\d+)\s*([hd])$/.exec(raw.trim());

        if (!match)
            return raw;

        const n = parseInt(match[1], 10);

        if (match[2] === 'h')
            return n === 1 ? '1 Stunde' : `${n} Stunden`;

        return n === 1 ? '1 Tag' : `${n} Tage`;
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
            text: this._windowLabel(win.label ?? ''),
            style_class: 'ai-usage-window-label',
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        row.add_child(this._buildBar(win.percent));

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
        const resetLine = this._buildResetLine(win.resetsAt);

        if (resetLine)
            container.add_child(resetLine);

        return container;
    }
}
