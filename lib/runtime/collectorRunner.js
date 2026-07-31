import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {findNode} from '../../nodeResolver.js';

const COLLECTOR_TIMEOUT_SECONDS = 120;

// Runs the Node collector as a subprocess, one at a time. Resolves the
// node executable path once (via nodeResolver.findNode()) and caches the
// result across runs, enforces a safety kill timeout, and hands lifecycle
// events back to the caller via callbacks so UI/state updates stay owned
// by the extension coordinator.
//
// callbacks passed to run(), exactly one of which is invoked per run():
//   onError(message)  - pre-spawn failure only: node could not be resolved,
//                        or Gio.Subprocess launch itself threw. The
//                        subprocess never started, so neither onSpawned nor
//                        onFinish follows.
//   onSpawned()        - the subprocess was launched successfully. Always
//                        followed later by exactly one onFinish() call
//                        (never another onError()).
//   onFinish(message)  - the previously-spawned subprocess has exited;
//                        message is null on success or an error string
//                        (e.g. non-zero exit, killed by timeout) on
//                        failure. Only fires after onSpawned().
export class CollectorRunner {
    constructor() {
        this._nodePath = undefined;
        this._running = false;
        this._proc = null;
        this._killTimeoutId = 0;
    }

    get running() {
        return this._running;
    }

    // Starts the collector unless one is already running, in which case
    // this is a no-op (no callbacks are invoked).
    run({collectorPath, providerIds, goLimits}, {onError, onSpawned, onFinish}) {
        if (this._running)
            return;

        if (this._nodePath === undefined)
            this._nodePath = findNode();

        if (!this._nodePath) {
            onError('node not found');
            return;
        }

        this._running = true;

        let proc = null;

        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.NONE,
            });
            proc = launcher.spawnv([
                this._nodePath, collectorPath, '--once',
                '--providers', providerIds.join(','),
                '--go-limits', goLimits.join(','),
            ]);
        } catch (e) {
            this._running = false;
            onError(`spawn failed: ${e.message}`);
            return;
        }

        this._proc = proc;

        onSpawned();

        this._killTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, COLLECTOR_TIMEOUT_SECONDS, () => {
                if (this._proc) {
                    try {
                        this._proc.force_exit();
                    } catch (e) {
                        // ignore
                    }
                }

                this._killTimeoutId = 0;
                return GLib.SOURCE_REMOVE;
            });

        proc.wait_async(null, (source, result) => {
            this._running = false;

            if (this._killTimeoutId) {
                GLib.source_remove(this._killTimeoutId);
                this._killTimeoutId = 0;
            }

            let errorMessage = null;

            try {
                source.wait_finish(result);
            } catch (e) {
                errorMessage = `collector failed: ${e.message}`;
            }

            this._proc = null;

            onFinish(errorMessage);
        });
    }

    // Cancels any in-flight run/kill-timeout and clears the cached node
    // path, for use from disable(). Safe to call even when idle.
    destroy() {
        if (this._killTimeoutId) {
            GLib.source_remove(this._killTimeoutId);
            this._killTimeoutId = 0;
        }

        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch (e) {
                // Process may already have exited; nothing to do.
            }

            this._proc = null;
        }

        this._running = false;
        this._nodePath = undefined;
    }
}
