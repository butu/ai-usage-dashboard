import GLib from 'gi://GLib';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {PROVIDERS} from './lib/generated/providerCatalog.js';
import {CollectorRunner} from './lib/runtime/collectorRunner.js';
import {StateSource} from './lib/runtime/stateSource.js';
import {PanelMenuView} from './lib/ui/panelMenu.js';

const STATE_DIR_PATH = GLib.build_filenamev(
    [GLib.get_user_cache_dir(), 'ai-usage-panel']);
const STATE_FILE_PATH = GLib.build_filenamev([STATE_DIR_PATH, 'state.json']);

// Runtime/data coordinator: owns settings, the collector runner, the state
// cache source and the refresh timeout, and feeds the UI via a plain-data
// snapshot. All rendering, indicator/menu ownership, Cairo bar drawing and
// provider icon resolution live in lib/ui/*. This module never touches St,
// Clutter, Cairo or the panel/popup UI directly.
export default class AiUsagePanelExtension extends Extension {
    enable() {
        this._state = null;
        // Tracks whether the last _loadState() found a compatible V2 cache.
        // Starts false (nothing read yet) so the initial render — and any
        // missing/invalid/incompatible cache read afterwards — shows the
        // neutral "still refreshing" status rather than the misleading
        // "no accounts connected" footer that an empty providers array
        // would otherwise produce.
        this._stateReady = false;

        this._collectorError = null;
        this._collectorRunner = new CollectorRunner();
        this._stateSource = new StateSource(STATE_DIR_PATH, STATE_FILE_PATH);

        this._refreshTimeoutId = 0;

        this._settings = this.getSettings();
        this._settingsChangedId = this._settings.connect(
            'changed::refresh-interval', () => {
                this._restartRefreshTimeout();
            });

        this._view = new PanelMenuView({
            role: this.uuid,
            name: this.metadata.name,
            extensionDir: this.dir,
            onReload: () => this._runCollector(),
            onOpenPreferences: () => this.openPreferences(),
            getRunning: () => this._collectorRunner.running,
        });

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

        this._stateSource.destroy();
        this._collectorRunner.destroy();
        this._collectorError = null;

        if (this._view) {
            this._view.destroy();
            this._view = null;
        }

        this._state = null;
        this._stateReady = false;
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
        return PROVIDERS
            .filter(provider => this._settings.get_boolean(provider.settingsKey))
            .map(provider => provider.id);
    }

    _runCollector() {
        const collectorPath = this.dir
            .get_child('collector')
            .get_child('bin')
            .get_child('collector.js')
            .get_path();

        const enabledProviders = this._enabledProviderIds();
        const goLimits = [
            this._settings.get_int('go-limit-5h'),
            this._settings.get_int('go-limit-7d'),
            this._settings.get_int('go-limit-30d'),
        ];

        this._collectorRunner.run({
            collectorPath,
            providerIds: enabledProviders,
            goLimits,
        }, {
            onError: message => {
                this._collectorError = message;
                this._viewRender();
            },
            onSpawned: () => {
                this._collectorError = null;
                this._viewScheduleRender();
            },
            onFinish: errorMessage => {
                this._collectorError = errorMessage;
                this._ensureMonitor();
                this._loadState();
            },
        });
    }

    _ensureMonitor() {
        this._stateSource.ensureMonitor(() => this._loadState());
    }

    _loadState() {
        this._stateSource.load((parsed, ready) => {
            this._stateReady = ready;
            this._state = parsed;

            this._viewRender();
        });
    }

    // Plain-data snapshot handed to the UI layer. Running/busy status is
    // not included here: it is queried live by the view (getRunning) so the
    // reload item's label/sensitivity tracks the collector exactly, as
    // before. Late async callbacks after disable() find this._view null and
    // no-op (see _viewRender/_viewScheduleRender).
    _buildSnapshot() {
        return {
            state: this._state,
            stateReady: this._stateReady,
            collectorError: this._collectorError,
        };
    }

    _viewRender() {
        this._view?.render(this._buildSnapshot());
    }

    // Defers the re-render to idle. Reached synchronously from the
    // collector's onSpawned callback, which can fire from the reload menu
    // item's own activate handler — rebuilding synchronously would destroy
    // that actor while its event is still unwinding. The idle and its
    // cleanup are owned by the view.
    _viewScheduleRender() {
        this._view?.scheduleRender(this._buildSnapshot());
    }
}
