// SEC-09, SEC-10: secrets and response data leaking through errors and logs.
// Security regression tests for the 2.0.0 hardening (SEC-xx IDs match CHANGELOG.md); they fail on 1.0.0.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { configure, request, resetConfiguration, FetchKitError } from '../index.js';
import { recorder, collectingLogger, FAST_RETRY } from './helpers.js';

beforeEach(() => resetConfiguration());

const dump = (v: unknown) => inspect(v, { depth: 6 });

describe('SEC-09 secrets in the URL are copied into errors and logs', () => {
  it('SEC-09a query-string values are redacted from error.message, error.url, JSON and logger output', async () => {
    const { logs, logger } = collectingLogger();
    const { calls, fetchImpl } = recorder(() => new Response('boom', { status: 500 }));
    configure({ fetchImpl, logger, retry: { ...FAST_RETRY, retries: 1 } });

    const err = (await request({ url: 'https://api.internal/x', params: { api_key: 'QUERY-SECRET' } }).catch((e) => e)) as FetchKitError;

    assert.ok(calls[0].url.includes('api_key=QUERY-SECRET'), 'the real request must still carry the value');
    assert.ok(err instanceof FetchKitError);
    assert.ok(!err.message.includes('QUERY-SECRET'), `message: ${err.message}`);
    assert.ok(!String(err.url).includes('QUERY-SECRET'), `url: ${err.url}`);
    assert.ok(!JSON.stringify(err).includes('QUERY-SECRET'), 'JSON.stringify(err) (what error trackers serialize)');
    assert.ok(!dump(logs).includes('QUERY-SECRET'), `logs: ${dump(logs)}`);
  });

  it('SEC-09b credentials embedded in baseUrl are rejected before fetch and never echoed', async () => {
    const { logs, logger } = collectingLogger();
    const { calls, fetchImpl } = recorder();
    configure({ baseUrl: 'https://svc:PASSWORD@api.internal', fetchImpl, logger, retry: FAST_RETRY });

    const err = await request({ url: '/x' }).catch((e) => e);
    assert.ok(err instanceof FetchKitError);
    assert.equal(calls.length, 0, 'Node fetch rejects userinfo URLs anyway; fail fast instead of retrying');
    assert.ok(!dump(err).includes('PASSWORD'), `error: ${dump(err)}`);
    assert.ok(!dump(logs).includes('PASSWORD'), `logs: ${dump(logs)}`);
  });
});

describe('SEC-10 response bodies end up in serializable error fields', () => {
  it('SEC-10a the HTTP error body is not an enumerable field (not picked up by JSON/Sentry extra data)', async () => {
    const body = '{"error":"bad","email":"victim@example.com"}';
    configure({ fetchImpl: (async () => new Response(body, { status: 500 })) as typeof fetch, retry: { retries: 0 } });
    const err = (await request({ url: 'https://api.internal/x' }).catch((e) => e)) as FetchKitError;
    assert.ok(err instanceof FetchKitError);
    assert.ok(!JSON.stringify(err).includes('victim@example.com'), JSON.stringify(err));
    assert.equal(err.cause, body, 'the body stays available to code that asks for it');
  });

  it('SEC-10b a JSON parse failure does not echo the response body', async () => {
    // V8's SyntaxError message quotes short inputs in full ("tok_9f8e7d6c" is not valid JSON)
    // and the first ~10 characters of longer ones.
    configure({
      fetchImpl: (async () => new Response('tok_9f8e7d6c', { headers: { 'content-type': 'application/json' } })) as typeof fetch,
      retry: { retries: 0 }
    });
    const err = await request({ url: 'https://api.internal/x' }).catch((e) => e);
    assert.ok(err instanceof FetchKitError);
    assert.ok(!dump(err).includes('tok_9f8e7d6c'), dump(err));
  });
});
