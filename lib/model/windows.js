// Pure window-model helpers: no GI/UI imports, safe to import from both
// GJS (extension runtime) and Node (tests).

// Duration of a window in seconds, parsed from its label ("5h" -> 18000,
// "7d" -> 604800). Unknown labels sort last (Infinity).
export function windowDurationSeconds(label) {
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
export function shortestWindow(windows) {
    let best = null;
    let bestDur = Infinity;

    for (const win of windows) {
        if (!win)
            continue;

        const dur = windowDurationSeconds(win.label);

        if (dur < bestDur) {
            bestDur = dur;
            best = win;
        }
    }

    return best || windows[0] || null;
}

// Expands a compact window label into spelled-out German, e.g.
// "5h" -> "5 Stunden", "1h" -> "1 Stunde", "7d" -> "7 Tage",
// "1d" -> "1 Tag", "24h" -> "24 Stunden". Unknown formats pass through.
export function windowLabel(raw) {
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
