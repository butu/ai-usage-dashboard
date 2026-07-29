'use strict';

// Small, reusable OAuth token-refresh orchestration seam (Increment 4,
// Slice 2). This captures only the genuinely shared control flow used by
// every OAuth provider adapter (claude/gemini/openai):
//
//   read cached credential -> decide whether refresh is needed
//   -> persist only after a successful refresh -> return a usable token
//
// Provider-specific concerns stay in the provider adapters and are passed
// in as callbacks:
// - `isMissing(entry)` / `isValid(entry)`: what "no credential" and "still
//   fresh" mean for that provider's stored entry shape.
// - `getRefreshToken(entry)`: how to pull a usable refresh token out of the
//   entry (or null when there isn't one).
// - `refresh(refreshToken, entry)`: the provider's own token endpoint
//   call/payload; returning a falsy value (or throwing) means "refresh
//   failed" and never touches the credential store.
// - `buildEntry(refreshed, entry, refreshToken)`: how to shape the new
//   store entry to persist (provider-specific extra fields like OpenAI's
//   accountId/plan).
//
// A failed refresh (no refresh token, or `refresh()` returning falsy/
// throwing) never calls credentialStore.write() — the existing store entry
// is left untouched.
async function resolveOAuthToken({
    credentialStore,
    entryKey,
    isMissing,
    isValid,
    getRefreshToken,
    refresh,
    buildEntry,
}) {
    const store = credentialStore.read();
    const raw = store && typeof store[entryKey] === 'object' && store[entryKey] !== null
        ? store[entryKey] : null;

    if (!raw || isMissing(raw))
        return {status: 'missing', store, entry: raw};

    if (isValid(raw))
        return {status: 'valid', token: raw.access_token, entry: raw, store};

    const refreshToken = getRefreshToken(raw);

    if (!refreshToken)
        return {status: 'no-refresh-token', entry: raw, store};

    let refreshed;

    try {
        refreshed = await refresh(refreshToken, raw);
    } catch (e) {
        refreshed = null;
    }

    if (!refreshed)
        return {status: 'refresh-failed', entry: raw, store};

    const newEntry = buildEntry(refreshed, raw, refreshToken);

    credentialStore.write({...store, [entryKey]: newEntry});

    return {status: 'refreshed', token: refreshed.access_token, entry: newEntry, store};
}

module.exports = {resolveOAuthToken};
