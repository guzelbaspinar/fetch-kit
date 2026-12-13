// SEC-07, SEC-08: resource consumption (response size, missing default timeout).
// Security regression tests for the 2.0.0 hardening (SEC-xx IDs match CHANGELOG.md); they fail on 1.0.0.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { configure, request, resetConfiguration, FetchKitError, type FetchKitOptions } from '../index.js';
import { lazyBody } from './helpers.js';

const MiB = 1024 * 1024;

beforeEach(() => resetConfiguration());

describe('SEC-07 response bodies are read into memory without a size limit', () => {
  it('SEC-07a a successful body above the default limit is rejected without reading all of it', async () => {
    const counter = { pulled: 0 };
    configure({ fetchImpl: (async () => new Response(lazyBody(64 * MiB, counter), { headers: { 'content-type': 'text/plain' } })) as typeof fetch, retry: { retries: 0 } });
    await assert.rejects(request({ url: 'https://api.internal/x' }), FetchKitError);
    assert.ok(counter.pulled < 64 * MiB, `read ${counter.pulled / MiB} MiB of a 64 MiB body`);
  });

  it('SEC-07b maxResponseBytes is configurable', async () => {
    const counter = { pulled: 0 };
    configure({
      fetchImpl: (async () => new Response(lazyBody(64 * 1024, counter, 1024), { headers: { 'content-type': 'application/json' } })) as typeof fetch,
      retry: { retries: 0 },
      maxResponseBytes: 4096
    } as FetchKitOptions);
    await assert.rejects(request({ url: 'https://api.internal/x' }), FetchKitError);
    assert.ok(counter.pulled <= 8 * 1024, `read ${counter.pulled} bytes with a 4096-byte limit`);
  });

  it('SEC-07c the error body captured in FetchKitError.cause is bounded', async () => {
    const counter = { pulled: 0 };
    configure({ fetchImpl: (async () => new Response(lazyBody(1 * MiB, counter, 64 * 1024), { status: 500 })) as typeof fetch, retry: { retries: 0 } });
    const err = (await request({ url: 'https://api.internal/x' }).catch((e) => e)) as FetchKitError;
    assert.ok(err instanceof FetchKitError);
    const captured = typeof err.cause === 'string' ? err.cause.length : 0;
    assert.ok(captured <= 64 * 1024, `cause holds ${captured} chars of the error body`);
  });
});

describe('SEC-08 no default timeout', () => {
  it('SEC-08 a request with no timeoutMs is still aborted after a bounded default', async (t) => {
    // Assumes the per-attempt timer is implemented with setTimeout (as in 1.0.0), so it can be mocked.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ac = new AbortController();
    let signal: AbortSignal | undefined;
    configure({
      fetchImpl: ((_u: unknown, init?: RequestInit) => {
        signal = init!.signal!;
        return new Promise<Response>((_res, rej) => signal!.addEventListener('abort', () => rej(signal!.reason)));
      }) as typeof fetch,
      retry: { retries: 0 }
    });
    const p = request({ url: 'https://api.internal/slowloris', signal: ac.signal }).catch((e) => e);
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(5 * 60_000);
    await new Promise((r) => setImmediate(r));
    const abortedByDefaultTimeout = signal?.aborted === true;
    ac.abort(); // clean up the hanging request either way
    await p;
    assert.ok(abortedByDefaultTimeout, 'request was still pending after 5 minutes with no timeoutMs configured');
  });
});
