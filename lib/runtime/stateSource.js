import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {isCompatibleState} from '../model/stateContract.js';

const DEBOUNCE_MS = 500;

// Re-exported for existing callers/tests: the actual V2-compatibility
// contract now lives in lib/model/stateContract.js (a pure module shared
// with Node tests), but StateSource keeps validating cache reads through
// this exact same shared function.
export {isCompatibleState};

// Async source for the V2 state cache: reads state.json off the main
// thread and watches its directory for changes, debouncing bursts of
// filesystem events into a single reload call. All I/O here is
// asynchronous — no blocking reads/stats happen on GNOME Shell's main loop.
export class StateSource {
    constructor(stateDirPath, stateFilePath) {
        this._dirPath = stateDirPath;
        this._filePath = stateFilePath;

        this._monitor = null;
        this._monitorChangedId = 0;
        this._debounceId = 0;
        this._disposed = false;
    }

    // Starts watching the state directory for changes to state.json,
    // debouncing bursts of events into a single onChange() call. No-op if
    // a monitor already exists, if the directory does not exist yet (e.g.
    // before the first collector run has created it — the caller is
    // expected to retry after a collector run completes), or if destroy()
    // has already run: a collector run started before disable() can still
    // be in flight when its completion callback reaches here, and must not
    // resurrect a monitor/debounce timer past the extension's lifecycle.
    ensureMonitor(onChange) {
        if (this._disposed || this._monitor)
            return;

        const dir = Gio.File.new_for_path(this._dirPath);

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
                        onChange();
                        return GLib.SOURCE_REMOVE;
                    });
            });
    }

    // Loads state.json asynchronously and calls onLoaded(parsed, ready),
    // where `ready` mirrors isCompatibleState(parsed) and `parsed` is null
    // whenever `ready` is false — callers use `ready` to distinguish "no
    // data yet" from a validated, possibly-empty V2 state. No-op after
    // destroy() (see ensureMonitor()'s note on late collector callbacks).
    load(onLoaded) {
        if (this._disposed)
            return;

        const file = Gio.File.new_for_path(this._filePath);

        file.load_contents_async(null, (source, result) => {
            let parsed = null;

            try {
                const [, bytes] = source.load_contents_finish(result);
                const contents = new TextDecoder('utf-8').decode(bytes);
                parsed = JSON.parse(contents);
            } catch (e) {
                parsed = null;
            }

            const ready = isCompatibleState(parsed);
            onLoaded(ready ? parsed : null, ready);
        });
    }

    // Cancels the file monitor and any pending debounce timeout, and marks
    // this source disposed so a collector run already in flight at
    // disable() time cannot resurrect a monitor/debounce timer when its
    // completion callback runs later. Safe to call even when idle. Each
    // enable() constructs a fresh StateSource, so this is a one-way flag
    // scoped to this instance only — it never affects a future re-enable.
    destroy() {
        this._disposed = true;

        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }

        if (this._monitor) {
            if (this._monitorChangedId) {
                this._monitor.disconnect(this._monitorChangedId);
                this._monitorChangedId = 0;
            }

            this._monitor.cancel();
            this._monitor = null;
        }
    }
}
