'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const {requestJson} = require('../collector/src/http/jsonClient.js');
const {
    HttpTimeoutError,
    HttpTransportError,
    HttpStatusError,
    HttpAuthError,
    HttpMalformedResponseError,
} = require('../collector/src/http/errors.js');

// Starts a throwaway local HTTP server bound to 127.0.0.1 whose response is
// fully controlled by `handler(req, res)`. Never talks to the network.
function startServer(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);

        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function serverUrl(server, path = '/') {
    return `http://127.0.0.1:${server.address().port}${path}`;
}

function closeServer(server) {
    return new Promise((resolve) => server.close(resolve));
}

test('requestJson: parses a 2xx JSON body', async () => {
    const server = await startServer((req, res) => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({hello: 'world'}));
    });

    try {
        const result = await requestJson(serverUrl(server));

        assert.equal(result.ok, true);
        assert.equal(result.status, 200);
        assert.deepEqual(result.json, {hello: 'world'});
    } finally {
        await closeServer(server);
    }
});

test('requestJson: throws HttpTimeoutError when the server never responds within timeoutMs', async () => {
    const server = await startServer((req, res) => {
        // Deliberately never respond within the test's timeout budget.
        setTimeout(() => res.end('{}'), 2000);
    });

    try {
        await assert.rejects(
            () => requestJson(serverUrl(server), {timeoutMs: 50}),
            (err) => {
                assert.ok(err instanceof HttpTimeoutError);
                assert.equal(err.type, 'timeout');
                assert.equal(err.timeoutMs, 50);
                // Must never leak request details into the error message.
                assert.equal(err.message.includes('127.0.0.1'), false);
                return true;
            },
        );
    } finally {
        await closeServer(server);
    }
});

test('requestJson: throws HttpTransportError when the connection is refused', async () => {
    // A server we start and immediately close: the port is very likely
    // free again by the time we connect, giving a deterministic
    // ECONNREFUSED without depending on any real external host.
    const server = await startServer((req, res) => res.end('{}'));
    const url = serverUrl(server);

    await closeServer(server);

    await assert.rejects(
        () => requestJson(url, {timeoutMs: 2000}),
        (err) => {
            assert.ok(err instanceof HttpTransportError);
            assert.equal(err.type, 'transport');
            return true;
        },
    );
});

test('requestJson: throws HttpMalformedResponseError for a non-JSON 2xx body', async () => {
    const server = await startServer((req, res) => {
        res.writeHead(200, {'Content-Type': 'text/plain'});
        res.end('not json{{{');
    });

    try {
        await assert.rejects(
            () => requestJson(serverUrl(server)),
            (err) => {
                assert.ok(err instanceof HttpMalformedResponseError);
                assert.equal(err.type, 'malformed-response');
                // The raw upstream body must never be attached to the error.
                assert.equal(JSON.stringify(err).includes('not json'), false);
                assert.equal(err.message.includes('not json'), false);
                return true;
            },
        );
    } finally {
        await closeServer(server);
    }
});

test('requestJson: default throwOnHttpError classifies 401/403 as HttpAuthError', async () => {
    const server = await startServer((req, res) => {
        res.writeHead(401, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({msg: 'super secret upstream detail'}));
    });

    try {
        await assert.rejects(
            () => requestJson(serverUrl(server)),
            (err) => {
                assert.ok(err instanceof HttpAuthError);
                assert.equal(err.type, 'auth');
                assert.equal(err.status, 401);
                // The raw upstream body must never leak into the error.
                assert.equal(err.message.includes('secret'), false);
                return true;
            },
        );
    } finally {
        await closeServer(server);
    }
});

test('requestJson: default throwOnHttpError classifies other non-2xx as HttpStatusError', async () => {
    const server = await startServer((req, res) => {
        res.writeHead(500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({msg: 'boom'}));
    });

    try {
        await assert.rejects(
            () => requestJson(serverUrl(server)),
            (err) => {
                assert.ok(err instanceof HttpStatusError);
                assert.equal(err.type, 'http-status');
                assert.equal(err.status, 500);
                return true;
            },
        );
    } finally {
        await closeServer(server);
    }
});

test('requestJson: throwOnHttpError=false returns {status, ok:false, json} for a non-2xx JSON body', async () => {
    const server = await startServer((req, res) => {
        res.writeHead(403, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({msg: 'forbidden reason'}));
    });

    try {
        const result = await requestJson(serverUrl(server), {throwOnHttpError: false});

        assert.equal(result.ok, false);
        assert.equal(result.status, 403);
        assert.deepEqual(result.json, {msg: 'forbidden reason'});
    } finally {
        await closeServer(server);
    }
});

test('requestJson: throwOnHttpError=false returns json:null for a non-2xx non-JSON body, never throws', async () => {
    const server = await startServer((req, res) => {
        res.writeHead(502, {'Content-Type': 'text/plain'});
        res.end('bad gateway');
    });

    try {
        const result = await requestJson(serverUrl(server), {throwOnHttpError: false});

        assert.equal(result.ok, false);
        assert.equal(result.status, 502);
        assert.equal(result.json, null);
    } finally {
        await closeServer(server);
    }
});

test('requestJson: sends the request method, headers, and body as given', async () => {
    let seen = null;
    const server = await startServer((req, res) => {
        let raw = '';

        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            seen = {
                method: req.method,
                authorization: req.headers.authorization,
                body: raw,
            };
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({ok: true}));
        });
    });

    try {
        await requestJson(serverUrl(server), {
            method: 'POST',
            headers: {'Authorization': 'Bearer test-token', 'Content-Type': 'application/json'},
            body: JSON.stringify({a: 1}),
        });

        assert.equal(seen.method, 'POST');
        assert.equal(seen.authorization, 'Bearer test-token');
        assert.equal(seen.body, JSON.stringify({a: 1}));
    } finally {
        await closeServer(server);
    }
});
