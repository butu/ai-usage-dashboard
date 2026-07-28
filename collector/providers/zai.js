'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const BaseProvider = require('../src/providers/provider.js');

// Our own, provider-agnostic credential store (ADR 0002, Slice 10d/10e).
// This is the *only* place this adapter ever reads a key from. Unlike the
// OAuth providers, this is a single API key (no login/refresh flow),
// written by the "Z.ai" key field in extension preferences (prefs.js, GJS
// runtime — re-implemented there, not shared as a module).
const OWN_STORE_DIR = path.join(os.homedir(), '.config', 'ai-usage-panel');
const OWN_STORE_PATH = path.join(OWN_STORE_DIR, 'credentials.json');

const QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';

const NOT_CONNECTED_ERROR = 'not connected — open preferences to connect';

// Read our own credential store. Returns {} on any error/missing file so
// callers can treat "no zai entry" uniformly. Never throws.
function readOwnStore() {
    let raw;

    try {
        raw = fs.readFileSync(OWN_STORE_PATH, 'utf8');
    } catch (e) {
        return {};
    }

    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        return {};
    }
}

// Resolve the API key to use from our own credential store (ADR 0002,
// populated by the "Z.ai" key field in prefs.js). Returns null when the
// store has no "zai" entry or the entry's key is empty/missing.
function resolveApiKey() {
    const entry = readOwnStore().zai;

    if (!entry || typeof entry.key !== 'string' || entry.key.length === 0)
        return null;

    return entry.key;
}

async function callQuotaApi(key) {
    const response = await fetch(QUOTA_URL, {
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${key}`,
            'Content-Type': 'application/json',
        },
    });

    return response;
}

class ZaiProvider extends BaseProvider {
    constructor(opts = {}) {
        super('zai', opts);
    }

    async fetch() {
        const key = resolveApiKey();

        if (!key)
            return this.errorEntry(NOT_CONNECTED_ERROR);

        let response;

        try {
            response = await callQuotaApi(key);
        } catch (e) {
            return this.errorEntry(e && e.message ? e.message : String(e));
        }

        if (!response.ok)
            return this.errorEntry(`quota API HTTP ${response.status}`);

        let body;

        try {
            body = await response.json();
        } catch (e) {
            return this.errorEntry('unexpected quota payload');
        }

        if (!body || body.success !== true || body.code !== 200
                || !body.data || !Array.isArray(body.data.limits)) {
            if (body && typeof body.msg === 'string' && body.msg.length > 0
                    && body.msg.length <= 64)
                return this.errorEntry(`quota API: ${body.msg}`);

            return this.errorEntry('unexpected quota payload');
        }

        return this.mapPayload(body.data);
    }

    mapPayload(data) {
        const tokenLimits = data.limits.filter((entry) => entry
            && entry.type === 'TOKENS_LIMIT'
            && typeof entry.percentage === 'number');

        // Z.ai identifies quota windows via unit + number. The untouched 5h
        // window may omit nextResetTime entirely, so reset-time sorting would
        // drop it and mislabel the weekly window as 5h.
        const fiveHour = tokenLimits.find((entry) =>
            entry.unit === 3 && entry.number === 5);
        const sevenDay = tokenLimits.find((entry) =>
            entry.unit === 6 && entry.number === 1);

        if (!fiveHour || !sevenDay)
            return this.errorEntry('unexpected quota payload');

        const fivePercent = fiveHour.percentage;
        const sevenPercent = sevenDay.percentage;

        const usedPercent = Math.max(fivePercent, sevenPercent);

        const maxWindow = sevenPercent >= fivePercent
            ? sevenDay : fiveHour;

        let resetsAt = null;

        try {
            resetsAt = new Date(maxWindow.nextResetTime).toISOString();
        } catch (e) {
            resetsAt = null;
        }

        let detail = `5h ${Math.round(fivePercent)}% · `
            + `7d ${Math.round(sevenPercent)}%`;

        const timeLimit = data.limits.find((entry) => entry && entry.type === 'TIME_LIMIT'
            && typeof entry.usage === 'number' && typeof entry.currentValue === 'number');

        const note = timeLimit
            ? `tools ${timeLimit.currentValue}/${timeLimit.usage}` : null;

        if (note)
            detail += ` · ${note}`;

        const toIsoOrNull = (ms) => {
            if (typeof ms !== 'number')
                return null;

            try {
                return new Date(ms).toISOString();
            } catch (e) {
                return null;
            }
        };

        const windows = [
            {
                label: '5h',
                percent: Math.round(fivePercent),
                resetsAt: toIsoOrNull(fiveHour.nextResetTime),
            },
            {
                label: '7d',
                percent: Math.round(sevenPercent),
                resetsAt: toIsoOrNull(sevenDay.nextResetTime),
            },
        ];

        return this.okEntry({
            usedPercent: Math.round(usedPercent),
            detail,
            resetsAt,
            windows,
            note,
        });
    }
}

module.exports = ZaiProvider;
