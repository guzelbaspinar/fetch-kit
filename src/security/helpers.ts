// Shared helpers for the security regression tests in this folder.
// Deliberately does NOT import ../index.js: engine-version.test.ts must be able to
// install a foreign engine on globalThis before the library is first evaluated.
import assert from 'node:assert/strict';

export type SentInit = RequestInit & { duplex?: string; redirect?: RequestRedirect };
export interface Call {
  url: string;
  init: SentInit;
}

/** A fake fetch that records exactly what the library hands to fetch. No network access. */
export function recorder(
  respond: (call: Call, n: number) => Response | Promise<Response> = () => new Response('ok')
): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { url: String(url), init: (init ?? {}) as SentInit };
    calls.push(call);
    return respond(call, calls.length);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

/** Headers as undici would send them (undefined values become the string "undefined"). */
export function sentHeaders(call: Call): Headers {
  return new Headers(call.init.headers as HeadersInit);
}

/** Collects every logger call so tests can search the serialized output. */
export function collectingLogger(): { logs: unknown[][]; logger: { error: (...a: unknown[]) => void; warn: (...a: unknown[]) => void; info: (...a: unknown[]) => void; debug: (...a: unknown[]) => void } } {
  const logs: unknown[][] = [];
  const push = (level: string) => (...a: unknown[]) => { logs.push([level, ...a]); };
  return { logs, logger: { error: push('error'), warn: push('warn'), info: push('info'), debug: push('debug') } };
}

/** Fast, deterministic retry settings so retry tests finish in milliseconds. */
export const FAST_RETRY = { baseDelayMs: 1, maxDelayMs: 5, jitter: false } as const;

/**
 * The fix may reject an invalid option either synchronously in configure() or when
 * request() is called; both are fine as long as fetch is never reached.
 */
export async function assertRejectedBeforeFetch(run: () => Promise<unknown>, calls: Call[], what: string): Promise<void> {
  let rejected = false;
  try {
    await run();
  } catch {
    rejected = true;
  }
  assert.ok(rejected, `${what}: expected configure()/request() to reject`);
  assert.equal(calls.length, 0, `${what}: fetch must not be called`);
}

/** A lazily generated body of `total` bytes; `counter.pulled` shows how much was actually read. */
export function lazyBody(total: number, counter: { pulled: number }, chunkSize = 1024 * 1024): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(chunkSize).fill(0x61);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (counter.pulled >= total) {
        controller.close();
        return;
      }
      counter.pulled += chunk.byteLength;
      controller.enqueue(chunk);
    }
  });
}
