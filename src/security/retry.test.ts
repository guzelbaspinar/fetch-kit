// SEC-02, SEC-06, SEC-12, SEC-15: retry semantics.
// Security regression tests for the 2.0.0 hardening (SEC-xx IDs match CHANGELOG.md); they fail on 1.0.0.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  configure,
  request,
  resetConfiguration,
  FetchKitError,
  type RetryOptions,
  type RetryDecisionContext
} from '../index.js';
import { recorder, assertRejectedBeforeFetch, FAST_RETRY } from './helpers.js';

beforeEach(() => resetConfiguration());

const hangUntilAbort = (_u: unknown, init?: RequestInit) =>
  new Promise<Response>((_res, rej) => init!.signal!.addEventListener('abort', () => rej(init!.signal!.reason)));

describe('SEC-02 non-idempotent requests are retried by default', () => {
  for (const method of ['POST', 'PATCH'] as const) {
    it(`SEC-02a ${method} is sent once on 503 by default`, async () => {
      const { calls, fetchImpl } = recorder(() => new Response('unavailable', { status: 503 }));
      configure({ fetchImpl, retry: FAST_RETRY });
      await assert.rejects(request({ url: 'https://api.internal/orders', method, body: { amount: 100 } }), FetchKitError);
      assert.equal(calls.length, 1, `${method} was sent ${calls.length} times`);
    });
  }

  it('SEC-02b POST is sent once when the attempt times out (server may already have processed it)', async () => {
    let n = 0;
    configure({ fetchImpl: ((u: unknown, i?: RequestInit) => { n++; return hangUntilAbort(u, i); }) as typeof fetch, retry: FAST_RETRY, timeoutMs: 5 });
    await assert.rejects(request({ url: 'https://api.internal/payments', method: 'POST', body: { amount: 100 } }), FetchKitError);
    assert.equal(n, 1);
  });

  it('SEC-02c POST is sent once on a network error by default', async () => {
    let n = 0;
    configure({ fetchImpl: (async () => { n++; throw new TypeError('fetch failed'); }) as typeof fetch, retry: FAST_RETRY });
    await assert.rejects(request({ url: 'https://api.internal/orders', method: 'POST', body: {} }), FetchKitError);
    assert.equal(n, 1);
  });

  it('SEC-02d retrying POST is an explicit opt-in via retry.retryMethods', async () => {
    const { calls, fetchImpl } = recorder(() => new Response('', { status: 503 }));
    configure({ fetchImpl });
    await assert.rejects(request({ url: 'https://api.internal/o', method: 'POST', body: {}, retry: { ...FAST_RETRY, retries: 2 } }));
    assert.equal(calls.length, 1, 'default: no retry');
    await assert.rejects(
      request({ url: 'https://api.internal/o', method: 'POST', body: {}, retry: { ...FAST_RETRY, retries: 2, retryMethods: ['POST'] } as RetryOptions })
    );
    assert.equal(calls.length, 1 + 3, 'opt-in: 1 + 2 retries');
  });
});

describe('SEC-06 retry delays and numeric options are not bounded/validated', () => {
  // README "Custom delay" example, verbatim logic:
  const readmeComputeDelay = (ctx: RetryDecisionContext, defaultDelayMs: number) => {
    const retryAfter = ctx.response?.headers.get('retry-after');
    return retryAfter ? Number(retryAfter) * 1000 : defaultDelayMs;
  };
  const STOP = new Error('stop-before-sleep');

  /** Returns the delay the library would sleep for, without actually sleeping (onRetry throws). */
  async function delayFor(retryAfter: string, retry: RetryOptions = {}): Promise<number> {
    const delays: number[] = [];
    configure({ fetchImpl: (async () => new Response('', { status: 429, headers: { 'retry-after': retryAfter } })) as typeof fetch });
    await assert.rejects(
      request({
        url: 'https://api.internal/x',
        retry: { retries: 1, computeDelay: readmeComputeDelay, ...retry, onRetry: (i) => { delays.push(i.delayMs); throw STOP; } }
      }),
      (e) => e === STOP
    );
    return delays[0];
  }

  it('SEC-06a a server-supplied Retry-After cannot push the wait beyond maxDelayMs', async () => {
    // 2_000_000 s ≈ 23 days: 1.0.0 really sleeps that long (below the 2^31-1 ms setTimeout limit).
    assert.ok((await delayFor('2000000')) <= 30_000, 'default maxDelayMs (30s) must cap computeDelay');
    assert.ok((await delayFor('2000000', { maxDelayMs: 5 })) <= 5);
  });

  for (const ra of ['99999999', 'Wed, 21 Oct 2026 07:28:00 GMT', '-5', 'abc']) {
    it(`SEC-06b Retry-After ${JSON.stringify(ra)} does not turn into an immediate (≈1ms) hot retry`, async () => {
      // 1.0.0: >2^31-1, NaN and negative delays are all coerced to 1ms by Node's setTimeout.
      const d = await delayFor(ra, { baseDelayMs: 200, jitter: false });
      assert.ok(Number.isFinite(d) && d >= 200 && d <= 30_000, `delay ${d} must be a finite value within [defaultDelay, maxDelayMs]`);
    });
  }

  const invalidRetry: Array<[string, RetryOptions]> = [
    ['baseDelayMs NaN', { baseDelayMs: NaN }],
    ['baseDelayMs negative', { baseDelayMs: -1000 }],
    ['factor NaN', { factor: NaN }],
    ['maxDelayMs Infinity', { maxDelayMs: Infinity }],
    ['maxDelayMs negative', { maxDelayMs: -1 }]
  ];
  for (const [name, retry] of invalidRetry) {
    it(`SEC-06c invalid retry option is rejected: ${name}`, async () => {
      const { calls, fetchImpl } = recorder(() => new Response('', { status: 503 }));
      await assertRejectedBeforeFetch(async () => {
        configure({ fetchImpl, retry });
        await request({ url: 'https://api.internal/x', retry: { retries: 0 } });
      }, calls, name);
    });
  }

  for (const timeoutMs of [-1, NaN, Infinity]) {
    it(`SEC-06d invalid timeoutMs ${timeoutMs} is rejected (1.0.0: -1/Infinity abort after 1ms, NaN disables the timeout)`, async () => {
      const { calls, fetchImpl } = recorder();
      await assertRejectedBeforeFetch(async () => {
        configure({ fetchImpl });
        await request({ url: 'https://api.internal/x', timeoutMs, retry: { retries: 0 } });
      }, calls, `timeoutMs ${timeoutMs}`);
    });
  }
});

describe('SEC-12 local validation errors (TypeError) are treated as network errors and retried', () => {
  it('SEC-12a a header value containing CRLF is rejected before fetch', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ fetchImpl, retry: FAST_RETRY });
    await assert.rejects(request({ url: 'https://api.internal/x', headers: { 'X-User': 'a\r\nX-Injected: 1' } }), FetchKitError);
    assert.equal(calls.length, 0);
  });

  it('SEC-12b an invalid header name is rejected before fetch', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ fetchImpl, retry: FAST_RETRY });
    await assert.rejects(request({ url: 'https://api.internal/x', headers: { 'X Bad:': 'v' } }), FetchKitError);
    assert.equal(calls.length, 0);
  });

  it('SEC-12c an unparsable URL is rejected before fetch', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ fetchImpl, retry: FAST_RETRY });
    await assert.rejects(request({ url: '//evil.example/x' }), FetchKitError);
    assert.equal(calls.length, 0);
  });

  it('SEC-12d a ReadableStream rawBody is sent with duplex "half" and never re-sent on retry', async () => {
    const { calls, fetchImpl } = recorder(() => new Response('', { status: 503 }));
    configure({ fetchImpl, retry: FAST_RETRY });
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('x')); c.close(); } });
    await assert.rejects(request({ url: 'https://api.internal/upload', method: 'PUT', rawBody: stream }), FetchKitError);
    assert.equal(calls[0].init.duplex, 'half', 'Node fetch throws "duplex option is required" without it');
    assert.equal(calls.length, 1, 'a single-use stream body cannot be retried');
  });
});

describe('SEC-15 abort during backoff after a network error', () => {
  it('SEC-15 rejects with FetchKitError (1.0.0 leaks a raw DOMException on this path only)', async () => {
    const ac = new AbortController();
    configure({ fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, retry: { baseDelayMs: 10_000, jitter: false } });
    const p = request({ url: 'https://api.internal/x', signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(p, FetchKitError);
  });
});
