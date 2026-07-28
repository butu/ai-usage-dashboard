'use strict';

const STATE_VERSION = 2;
const STATUSES = new Set(['ok', 'auth-missing', 'error', 'disabled']);
const ERROR_CODES = new Set([
    'auth-missing',
    'auth-expired',
    'timeout',
    'http',
    'unavailable',
    'not-configured',
    'internal',
    'unknown-provider',
]);

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIsoString(value) {
    return typeof value === 'string'
        && /^\d{4}-\d{2}-\d{2}T/.test(value)
        && !Number.isNaN(Date.parse(value));
}

function isNullableIsoString(value) {
    return value === null || isIsoString(value);
}

function isNullableString(value) {
    return value === null || typeof value === 'string';
}

function isNullableNumber(value) {
    return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isNumericAmount(value) {
    return isObject(value)
        && typeof value.value === 'number'
        && Number.isFinite(value.value)
        && typeof value.unit === 'string';
}

function validateWindow(value, path, errors) {
    if (!isObject(value)) {
        errors.push(`${path} must be an object`);
        return;
    }
    if (typeof value.label !== 'string') errors.push(`${path}.label must be a string`);
    if (typeof value.percent !== 'number' || !Number.isFinite(value.percent)) errors.push(`${path}.percent must be a finite number`);
    if ('resetsAt' in value && !isIsoString(value.resetsAt)) errors.push(`${path}.resetsAt must be an ISO string`);
    if ('used' in value && !isNumericAmount(value.used)) errors.push(`${path}.used must be a numeric amount`);
    if ('limit' in value && !isNumericAmount(value.limit)) errors.push(`${path}.limit must be a numeric amount`);
}

function validateProvider(value, path, errors) {
    if (!isObject(value)) {
        errors.push(`${path} must be an object`);
        return;
    }
    if (typeof value.id !== 'string') errors.push(`${path}.id must be a string`);
    if (!STATUSES.has(value.status)) errors.push(`${path}.status is invalid`);
    if (typeof value.stale !== 'boolean') errors.push(`${path}.stale must be a boolean`);
    if (!isNullableIsoString(value.fetchedAt)) errors.push(`${path}.fetchedAt must be an ISO string or null`);
    if (!isNullableNumber(value.usedPercent)) errors.push(`${path}.usedPercent must be a finite number or null`);
    if (!isNullableString(value.detail)) errors.push(`${path}.detail must be a string or null`);
    if (!isNullableString(value.note)) errors.push(`${path}.note must be a string or null`);
    if (!isNullableIsoString(value.resetsAt)) errors.push(`${path}.resetsAt must be an ISO string or null`);
    if (!Array.isArray(value.windows)) {
        errors.push(`${path}.windows must be an array`);
    } else {
        value.windows.forEach((window, index) => validateWindow(window, `${path}.windows[${index}]`, errors));
    }

    const hasError = isObject(value.error)
        && ERROR_CODES.has(value.error.code)
        && typeof value.error.message === 'string';
    if (value.status === 'ok' && value.error !== null) errors.push(`${path}.error must be null when status is ok`);
    if (value.status !== 'ok' && !hasError) errors.push(`${path}.error must be an error object when status is not ok`);
}

function validateState(value) {
    const errors = [];
    if (!isObject(value)) return {ok: false, errors: ['state must be an object']};
    if (value.schemaVersion !== STATE_VERSION) errors.push(`schemaVersion must be ${STATE_VERSION}`);
    if (!isIsoString(value.generatedAt)) errors.push('generatedAt must be an ISO string');
    if (!isObject(value.collector)) {
        errors.push('collector must be an object');
    } else {
        if (typeof value.collector.version !== 'string') errors.push('collector.version must be a string');
        if (typeof value.collector.durationMs !== 'number' || !Number.isFinite(value.collector.durationMs)) errors.push('collector.durationMs must be a finite number');
    }
    if (!Array.isArray(value.providers)) {
        errors.push('providers must be an array');
    } else {
        value.providers.forEach((provider, index) => validateProvider(provider, `providers[${index}]`, errors));
    }
    return {ok: errors.length === 0, errors};
}

module.exports = {STATE_VERSION, validateState};
