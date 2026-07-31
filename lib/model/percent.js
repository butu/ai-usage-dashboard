// Percent thresholds shared by the per-window bars and percent labels:
// <70 normal, 70..89 warn, >=90 critical.
//
// Pure module: no GI/UI imports, safe to import from both GJS (extension
// runtime) and Node (tests).
export const WARN_THRESHOLD = 70;
export const CRITICAL_THRESHOLD = 90;

// null/undefined/non-number -> no class (treated as "normal").
export function percentClass(percent) {
    if (typeof percent !== 'number' || !Number.isFinite(percent))
        return null;

    if (percent >= CRITICAL_THRESHOLD)
        return 'ai-usage-critical';

    if (percent >= WARN_THRESHOLD)
        return 'ai-usage-warn';

    return null;
}

// Hex colour used for the bar fill for a given percent, matching
// percentClass()'s thresholds. Independent of CSS since the bar is drawn
// with Cairo (see extension.js's _buildBar()).
export function percentColorHex(percent) {
    const cls = percentClass(percent);

    if (cls === 'ai-usage-critical')
        return '#e01b24';

    if (cls === 'ai-usage-warn')
        return '#e5a50a';

    return '#3584e4';
}
