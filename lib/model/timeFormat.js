// Pure time/format helpers: no GI/UI imports, safe to import from both
// GJS (extension runtime) and Node (tests).
//
// The actual ISO-8601 parsing and locale/timezone-aware formatting stays
// GLib's job (GLib.DateTime) — this module never re-implements that with
// Date/Intl, which could silently change locale/timezone behaviour. Instead
// callers inject a `clock` adapter:
//
//   - clock.parseLocal(isoString): parses an ISO 8601 string and returns
//     the local calendar time as {year, dayOfYear, unixSeconds, format},
//     where format(pattern) mirrors GLib.DateTime.format()'s strftime-style
//     patterns (e.g. '%H:%M:%S'). Returns null for missing/invalid input.
//   - clock.nowLocal(): returns the current local time as
//     {year, dayOfYear, unixSeconds} (no `format` needed).
//
// lib/ui/panelMenu.js supplies a GLib-backed adapter (see glibClock there),
// preserving the exact prior runtime semantics. Tests supply a fixed-time
// fake adapter instead, so behaviour never depends on system time/locale.

function isSameDay(local, now) {
    return local.year === now.year && local.dayOfYear === now.dayOfYear;
}

// Like formatResetTime, but with seconds: this stamps the last collector
// run, and two manual refreshes within the same minute must be
// distinguishable — otherwise the button looks like it did nothing.
export function formatUpdatedTime(isoString, clock) {
    if (!isoString)
        return '';

    const local = clock.parseLocal(isoString);

    if (!local)
        return '';

    const now = clock.nowLocal();

    return isSameDay(local, now)
        ? local.format('%H:%M:%S')
        : local.format('%d.%m. %H:%M:%S');
}

// Formats a reset timestamp for display. When the reset happens later than
// today (e.g. the 7d/30d/monthly windows, whose reset day is otherwise
// unknowable from just "HH:MM"), the local date is prefixed, e.g.
// "27.07. 09:14". Resets still happening today show only "HH:MM".
export function formatResetTime(isoString, clock) {
    if (!isoString)
        return '';

    const local = clock.parseLocal(isoString);

    if (!local)
        return '';

    const now = clock.nowLocal();

    return isSameDay(local, now)
        ? local.format('%H:%M')
        : local.format('%d.%m. %H:%M');
}

// Human, German relative time from now until the reset, e.g. "in 45 Min.",
// "in 3 Std.", "in 2 Tagen". Returns '' for missing/past/invalid input.
export function formatResetRelative(isoString, clock) {
    if (!isoString)
        return '';

    const local = clock.parseLocal(isoString);

    if (!local)
        return '';

    const now = clock.nowLocal();
    const diffSeconds = local.unixSeconds - now.unixSeconds;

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

// Builds the dim reset line text shown under a window's bar, combining the
// absolute reset time with the relative "in …" countdown, e.g.
// "Reset 27.07. 15:00 · in 3 Tagen". Returns null when no reset is known.
export function buildResetLineText(resetsAt, clock) {
    const absolute = formatResetTime(resetsAt, clock);

    if (!absolute)
        return null;

    const relative = formatResetRelative(resetsAt, clock);

    return relative ? `Reset ${absolute} · ${relative}` : `Reset ${absolute}`;
}
