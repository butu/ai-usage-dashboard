// The only accepted runtime state cache is State V2: a parsed object with
// schemaVersion === 2 and a providers array. Anything else (V1 with no
// schemaVersion, V3+/unknown versions, invalid JSON, or a missing file) is
// treated as a neutral "no data yet" state — never as an error to parse or
// a trigger for demo-data fallback.
//
// Pure module: no GI/UI imports, safe to import from both GJS (extension
// runtime, via StateSource) and Node (tests).
export function isCompatibleState(parsed) {
    return !!parsed && parsed.schemaVersion === 2 && Array.isArray(parsed.providers);
}
