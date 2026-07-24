import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const LOG_PREFIX = '[ai-usage-panel]';

function log(message) {
    print(`${LOG_PREFIX} ${message}`);
}

function isExecutable(path) {
    return GLib.file_test(path, GLib.FileTest.EXISTS) &&
        GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE);
}

function readConfigNodePath() {
    const configPath = GLib.build_filenamev(
        [GLib.get_user_config_dir(), 'ai-usage-panel', 'config.json']);

    try {
        const [ok, contents] = GLib.file_get_contents(configPath);

        if (!ok)
            return null;

        const text = new TextDecoder('utf-8').decode(contents);
        const parsed = JSON.parse(text);

        if (parsed && typeof parsed.nodePath === 'string' && parsed.nodePath.length > 0)
            return parsed.nodePath;
    } catch (e) {
        // Missing file or invalid JSON: tolerated, fall through to other strategies.
    }

    return null;
}

function parseVersion(name) {
    const parts = name.replace(/^v/, '').split('.').map(n => parseInt(n, 10));
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

// Descending order: highest semver first. Numeric comparison per segment so
// e.g. v20.18.1 correctly sorts above v20.9.0 (plain string sort would not).
function compareVersionsDescending(a, b) {
    const pa = parseVersion(a);
    const pb = parseVersion(b);

    for (let i = 0; i < 3; i++) {
        if (pa[i] !== pb[i])
            return pb[i] - pa[i];
    }

    return 0;
}

function findNvmNode() {
    const nvmDir = GLib.build_filenamev(
        [GLib.get_home_dir(), '.nvm', 'versions', 'node']);
    const dir = Gio.File.new_for_path(nvmDir);

    let names = [];

    try {
        const enumerator = dir.enumerate_children(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE, null);

        let info;

        while ((info = enumerator.next_file(null)) !== null) {
            if (info.get_file_type() === Gio.FileType.DIRECTORY)
                names.push(info.get_name());
        }

        enumerator.close(null);
    } catch (e) {
        return null;
    }

    names.sort(compareVersionsDescending);

    for (const name of names) {
        const candidate = GLib.build_filenamev([nvmDir, name, 'bin', 'node']);

        if (isExecutable(candidate))
            return candidate;
    }

    return null;
}

/**
 * Resolve a usable `node` executable path. gnome-shell's own process PATH
 * does not include nvm, so `node` is typically not found via PATH alone.
 *
 * Order: (1) config.json nodePath, (2) PATH, (3) nvm-installed versions
 * (highest semver first), (4) a handful of common fixed candidates.
 *
 * Returns the path string, or null if nothing usable was found.
 */
export function findNode() {
    const configured = readConfigNodePath();

    if (configured && isExecutable(configured)) {
        log(`using node from config: ${configured}`);
        return configured;
    }

    const inPath = GLib.find_program_in_path('node');

    if (inPath) {
        log(`using node from PATH: ${inPath}`);
        return inPath;
    }

    const nvmNode = findNvmNode();

    if (nvmNode) {
        log(`using node from nvm: ${nvmNode}`);
        return nvmNode;
    }

    const candidates = [
        '/usr/local/bin/node',
        '/usr/bin/node',
        GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'node']),
    ];

    for (const candidate of candidates) {
        if (isExecutable(candidate)) {
            log(`using node from candidate path: ${candidate}`);
            return candidate;
        }
    }

    log('node executable not found');
    return null;
}
