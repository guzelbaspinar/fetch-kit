import { computeExponentialDelay, sleep } from './backoff.js';
import { buildUrl, isNetworkError } from './url.js';
import {
  FetchKitError,
  type FetchKitOptions,
  type FetchKitResponse,
  type HttpMethod,
  type Logger,
  type RequestConfig,
  type RetryDecisionContext,
  type RetryOptions
} from './types.js';

export * from './types.js';
export { buildUrl, buildQueryString } from './url.js';
export { computeExponentialDelay } from './backoff.js';

/** Largest delay setTimeout accepts; larger values silently become 1ms in Node. */
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
/** How much of an HTTP error body is kept in FetchKitError.cause. */
const MAX_ERROR_BODY_BYTES = 4096;

type ResolvedRetry = Required<
  Pick<RetryOptions, 'retries' | 'baseDelayMs' | 'maxDelayMs' | 'factor' | 'jitter' | 'retryOnStatusCodes' | 'retryMethods'>
> &
  RetryOptions;

const DEFAULT_RETRY: Omit<ResolvedRetry, 'shouldRetry' | 'computeDelay' | 'onRetry'> = {
  retries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  factor: 2,
  jitter: true,
  retryOnStatusCodes: [408, 429, 500, 502, 503, 504],
  // Non-idempotent methods (POST, PATCH) are not retried unless the caller opts in.
  retryMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']
};

const noopLogger: Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {}
};

function assertMs(name: string, value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_TIMER_MS) {
    throw new RangeError(`fetch-kit: ${name} must be a finite number between 0 and ${MAX_TIMER_MS}, got ${String(value)}`);
  }
}

function mergeRetryOptions(defaults: RetryOptions | undefined, perRequest: RetryOptions | undefined): ResolvedRetry {
  const merged = {
    ...DEFAULT_RETRY,
    ...stripUndefined(defaults),
    ...stripUndefined(perRequest)
  } as ResolvedRetry;
  // Guard against NaN / negative / fractional values: fall back to default or clamp to >= 0.
  const retries = merged.retries as unknown;
  merged.retries =
    typeof retries === 'number' && Number.isFinite(retries)
      ? Math.max(0, Math.floor(retries))
      : DEFAULT_RETRY.retries;
  // Invalid delays would otherwise be coerced by setTimeout to 1ms (hot retry loop) or unbounded waits.
  assertMs('retry.baseDelayMs', merged.baseDelayMs);
  assertMs('retry.maxDelayMs', merged.maxDelayMs);
  if (typeof merged.factor !== 'number' || !Number.isFinite(merged.factor) || merged.factor <= 0) {
    throw new RangeError(`fetch-kit: retry.factor must be a positive finite number, got ${String(merged.factor)}`);
  }
  return merged;
}

function stripUndefined<T extends object>(obj: T | undefined): Partial<T> {
  if (!obj) return {};
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Drops userinfo and masks every query value so a URL can go into messages and logs. */
function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    for (const key of new Set(url.searchParams.keys())) url.searchParams.set(key, '***');
    return url.href.replaceAll('=%2A%2A%2A', '=***');
  } catch {
    return raw.replace(/[?#].*$/, '');
  }
}

/**
 * Reads at most `limit` bytes. `throw` rejects with a RangeError when the body is larger;
 * `truncate` returns the first `limit` bytes.
 */
async function readLimited(response: Response, limit: number, onOverflow: 'throw' | 'truncate'): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (onOverflow === 'throw' && Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw new RangeError(`response body exceeds maxResponseBytes (${limit})`);
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      // Not awaited: on a tee()'d branch (response.clone()) cancel() only settles once the
      // other branch is cancelled too, which would hang the error path.
      void reader.cancel().catch(() => {});
      if (onOverflow === 'throw') throw new RangeError(`response body exceeds maxResponseBytes (${limit})`);
      chunks.push(value.subarray(0, value.byteLength - (size - limit)));
      size = limit;
      break;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Internal marker for errors thrown by user callbacks; unwrapped before reaching the caller. */
class CallbackError {
  constructor(readonly original: unknown) {}
}

function callUser<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw new CallbackError(error);
  }
}

/**
 * Internal engine. One shared instance backs the global `configure()`/`request()`;
 * `createClient()` creates isolated ones.
 */
class FetchKitEngine {
  baseUrl?: string;
  defaultHeaders: Record<string, string | undefined> = {};
  logger: Logger = noopLogger;
  defaultRetry?: RetryOptions;
  defaultTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  allowAbsoluteUrls = false;
  trustedOrigins: string[] = [];
  redirect: RequestRedirect = 'manual';
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES;

  configure(options: FetchKitOptions): void {
    if (options.baseUrl !== undefined) this.baseUrl = options.baseUrl;
    if (options.headers !== undefined) this.defaultHeaders = { ...this.defaultHeaders, ...options.headers };
    if (options.logger !== undefined) this.logger = options.logger;
    if (options.retry !== undefined) this.defaultRetry = { ...this.defaultRetry, ...options.retry };
    if (options.timeoutMs !== undefined) {
      assertMs('timeoutMs', options.timeoutMs);
      this.defaultTimeoutMs = options.timeoutMs;
    }
    if (options.fetchImpl !== undefined) this.fetchImpl = options.fetchImpl;
    if (options.allowAbsoluteUrls !== undefined) this.allowAbsoluteUrls = options.allowAbsoluteUrls;
    if (options.trustedOrigins !== undefined) {
      this.trustedOrigins = options.trustedOrigins.map((origin) => new URL(origin).origin);
    }
    if (options.redirect !== undefined) this.redirect = options.redirect;
    if (options.maxResponseBytes !== undefined) {
      const max = options.maxResponseBytes;
      if (typeof max !== 'number' || Number.isNaN(max) || max < 0) {
        throw new RangeError(`fetch-kit: maxResponseBytes must be a non-negative number or Infinity, got ${String(max)}`);
      }
      this.maxResponseBytes = max;
    }
  }

  reset(): void {
    Object.assign(this, new FetchKitEngine());
  }

  async request<TResponse = unknown, TBody = unknown>(
    config: RequestConfig<TBody>
  ): Promise<FetchKitResponse<TResponse>> {
    try {
      return await this.execute<TResponse, TBody>(config);
    } catch (error) {
      // Errors from user callbacks (shouldRetry/computeDelay/onRetry) propagate unwrapped.
      if (error instanceof CallbackError) throw error.original;
      throw error;
    }
  }

  /**
   * Builds the final URL and enforces the scheme, credential, origin and path-prefix rules.
   * Also decides whether the configured default headers may be sent to that URL.
   */
  private resolveTarget(config: RequestConfig<unknown>, method: HttpMethod): { url: string; sendDefaultHeaders: boolean } {
    const raw = buildUrl(this.baseUrl, config.url, config.params);
    const reject = (reason: string): never => {
      const safeUrl = redactUrl(raw);
      throw new FetchKitError(`${reason} for ${method} ${safeUrl}`, { url: safeUrl, method });
    };

    let target: URL;
    try {
      target = new URL(raw);
    } catch {
      return reject('Invalid URL');
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') reject(`Unsupported URL scheme "${target.protocol}"`);
    if (target.username || target.password) reject('URLs must not contain credentials');

    if (!this.baseUrl) {
      const sendDefaultHeaders = this.trustedOrigins.length === 0 || this.trustedOrigins.includes(target.origin);
      return { url: raw, sendDefaultHeaders };
    }

    const base = new URL(this.baseUrl);
    const sameOrigin = target.origin === base.origin;
    if (/^https?:\/\//i.test(config.url)) {
      if (!sameOrigin && !this.allowAbsoluteUrls) {
        reject('Absolute URL points to a different origin than baseUrl (set allowAbsoluteUrls to permit it)');
      }
    } else {
      // Dot segments (including %2e%2e) are resolved by the URL parser; the result must stay under baseUrl's path.
      const prefix = base.pathname.replace(/\/+$/, '') + '/';
      if (!sameOrigin || !(target.pathname + '/').startsWith(prefix)) reject('Path escapes baseUrl');
    }
    return { url: raw, sendDefaultHeaders: sameOrigin || this.trustedOrigins.includes(target.origin) };
  }

  private async execute<TResponse = unknown, TBody = unknown>(
    config: RequestConfig<TBody>
  ): Promise<FetchKitResponse<TResponse>> {
    const method: HttpMethod = config.method ?? 'GET';
    const { url, sendDefaultHeaders } = this.resolveTarget(config, method);
    const safeUrl = redactUrl(url);
    const retryConfig = mergeRetryOptions(this.defaultRetry, config.retry);
    if (config.timeoutMs !== undefined) assertMs('timeoutMs', config.timeoutMs);
    const timeoutMs = config.timeoutMs ?? this.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

    // Header names are case-insensitive: a later source replaces an earlier header of any casing,
    // while the original casing of the winning key is preserved. An undefined value removes the header.
    const headers: Record<string, string> = {};
    for (const source of [sendDefaultHeaders ? this.defaultHeaders : undefined, config.headers]) {
      for (const [key, value] of Object.entries(source ?? {})) {
        const lower = key.toLowerCase();
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === lower) delete headers[existing];
        }
        if (value !== undefined) headers[key] = value;
      }
    }

    let body: BodyInit | undefined;
    if (config.rawBody !== undefined) {
      body = config.rawBody;
    } else if (config.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      body = JSON.stringify(config.body);
      const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
      if (!hasContentType) headers['Content-Type'] = 'application/json';
    }

    if (config.rawBody !== undefined && (method === 'GET' || method === 'HEAD')) {
      throw new FetchKitError(`${method} requests cannot have a body (rawBody) for ${safeUrl}`, {
        url: safeUrl,
        method,
        cause: new TypeError(`Request with ${method} method cannot have body`)
      });
    }

    // Validate headers up front: fetch would throw a TypeError that looks like a network error and gets retried.
    try {
      new Headers(headers);
    } catch (error) {
      throw new FetchKitError(`Invalid request header for ${method} ${safeUrl}`, { url: safeUrl, method, cause: error });
    }

    // A stream body can be sent only once, so it is never retried.
    const isStream = typeof ReadableStream !== 'undefined' && body instanceof ReadableStream;
    const mayRetry = retryConfig.retryMethods.includes(method) && !isStream;
    const maxAttempts = retryConfig.retries + 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onUserAbort = () => controller.abort(config.signal!.reason);

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        config.signal?.removeEventListener('abort', onUserAbort);
      };

      if (timeoutMs) {
        timer = setTimeout(
          () => controller.abort(new DOMException(`Timeout after ${timeoutMs}ms`, 'TimeoutError')),
          timeoutMs
        );
      }
      if (config.signal) {
        if (config.signal.aborted) controller.abort(config.signal.reason);
        else config.signal.addEventListener('abort', onUserAbort, { once: true });
      }

      try {
        const doFetch = this.fetchImpl ?? globalThis.fetch;
        const init: RequestInit & { duplex?: 'half' } = {
          method,
          headers,
          body,
          signal: controller.signal,
          redirect: config.redirect ?? this.redirect
        };
        if (isStream) init.duplex = 'half';
        const response = await doFetch(url, init);

        const isRetryableStatus = retryConfig.retryOnStatusCodes.includes(response.status);
        const decisionCtx: RetryDecisionContext = { attempt, maxRetries: retryConfig.retries, method, url, response };
        const shouldRetryStatus =
          !response.ok &&
          ((retryConfig.shouldRetry ? callUser(() => retryConfig.shouldRetry!(decisionCtx)) : undefined) ??
            (mayRetry && isRetryableStatus));

        if (!response.ok && shouldRetryStatus && attempt < maxAttempts && !isStream) {
          // Release the connection held by the discarded response.
          await response.body?.cancel().catch(() => {});
          cleanup();
          await this.waitBeforeRetry(attempt, retryConfig, decisionCtx, safeUrl, config.signal);
          continue;
        }

        if (!response.ok) {
          // Read a bounded prefix from a clone so `error.response` stays readable for the caller.
          const bytes = await readLimited(response.clone(), MAX_ERROR_BODY_BYTES, 'truncate').catch(() => new Uint8Array(0));
          const text = new TextDecoder().decode(bytes);
          this.logger.error?.(
            `fetch-kit: ${method} ${safeUrl} failed after ${attempt} attempt(s), giving up.`,
            { status: response.status }
          );
          throw new FetchKitError(`HTTP ${response.status} for ${method} ${safeUrl}`, {
            url: safeUrl,
            method,
            status: response.status,
            response,
            cause: text
          });
        }

        // Timeout stays active while the body is being read.
        const data = await this.parseBody<TResponse>(response, method, safeUrl);
        return { data, status: response.status, headers: response.headers, response };
      } catch (error) {
        cleanup();
        lastError = error;

        if (error instanceof CallbackError || error instanceof FetchKitError) throw error;

        const isLastAttempt = attempt >= maxAttempts;
        const decisionCtx: RetryDecisionContext = { attempt, maxRetries: retryConfig.retries, method, url, error };
        const userAborted = config.signal?.aborted === true;
        const shouldRetryError = userAborted
          ? false
          : ((retryConfig.shouldRetry ? callUser(() => retryConfig.shouldRetry!(decisionCtx)) : undefined) ??
            (mayRetry && isNetworkError(error)));

        if (isLastAttempt || !shouldRetryError || isStream) {
          this.logger.error?.(`fetch-kit: ${method} ${safeUrl} failed after ${attempt} attempt(s), giving up.`, error);
          throw new FetchKitError(`Request failed for ${method} ${safeUrl}`, { url: safeUrl, method, cause: error });
        }

        await this.waitBeforeRetry(attempt, retryConfig, decisionCtx, safeUrl, config.signal);
      } finally {
        cleanup();
      }
    }

    // Unreachable in normal flow.
    throw new FetchKitError(`Request failed for ${method} ${safeUrl}`, { url: safeUrl, method, cause: lastError });
  }

  private async waitBeforeRetry(
    attempt: number,
    retryConfig: ResolvedRetry,
    ctx: RetryDecisionContext,
    safeUrl: string,
    signal?: AbortSignal
  ): Promise<void> {
    const defaultDelay = computeExponentialDelay(attempt, retryConfig);
    let delayMs = retryConfig.computeDelay ? callUser(() => retryConfig.computeDelay!(ctx, defaultDelay)) : defaultDelay;
    // A server-controlled value (e.g. Retry-After) must neither stall the client nor cause a hot loop.
    if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) delayMs = defaultDelay;
    delayMs = Math.min(delayMs, retryConfig.maxDelayMs);

    if (retryConfig.onRetry) callUser(() => retryConfig.onRetry!({ ...ctx, delayMs }));
    this.logger.warn?.(
      `fetch-kit: ${ctx.method} ${safeUrl} failed on attempt ${attempt}, retrying in ${delayMs}ms.`,
      ctx.error ?? ctx.response?.status
    );

    try {
      await sleep(delayMs, signal);
    } catch (reason) {
      throw new FetchKitError(`Request aborted for ${ctx.method} ${safeUrl}`, { url: safeUrl, method: ctx.method, cause: reason });
    }
  }

  private async parseBody<T>(response: Response, method: HttpMethod, safeUrl: string): Promise<T> {
    if (response.status === 204 || method === 'HEAD') return undefined as T;
    let bytes: Uint8Array;
    try {
      bytes = await readLimited(response, this.maxResponseBytes, 'throw');
    } catch (error) {
      if (error instanceof RangeError) {
        throw new FetchKitError(`Response too large for ${method} ${safeUrl}`, {
          url: safeUrl,
          method,
          status: response.status,
          response,
          cause: error
        });
      }
      throw error;
    }
    const text = new TextDecoder().decode(bytes);
    const contentType = response.headers.get('content-type') ?? '';
    if (/application\/([^;\s]*\+)?json/i.test(contentType)) {
      try {
        return JSON.parse(text) as T;
      } catch {
        // V8's SyntaxError quotes the input; do not carry response content into the error.
        throw new FetchKitError(`Invalid JSON response for ${method} ${safeUrl}`, {
          url: safeUrl,
          method,
          status: response.status,
          response,
          cause: new SyntaxError('Response body is not valid JSON')
        });
      }
    }
    return text as unknown as T;
  }
}

// Share one engine across ESM/CJS copies of this package (dual package hazard).
// The key is versioned by major so an older copy loaded first cannot serve this version's requests.
const ENGINE_KEY = Symbol.for('@guzelbaspinar/fetch-kit/engine@2');
const globalStore = globalThis as unknown as Record<symbol, FetchKitEngine | undefined>;
const engine: FetchKitEngine = (globalStore[ENGINE_KEY] ??= new FetchKitEngine());

/**
 * Sets global defaults: baseUrl, headers, logger, retry, timeoutMs, fetchImpl and the
 * security options (allowAbsoluteUrls, trustedOrigins, redirect, maxResponseBytes).
 * Call once at app startup; subsequent `request()` calls inherit these (overridable per request).
 * The global configuration is shared by every module in the process; libraries should use `createClient()`.
 *
 *   import { configure } from '@guzelbaspinar/fetch-kit';
 *   configure({ baseUrl: 'https://api.example.com', logger: myLogger });
 */
export function configure(options: FetchKitOptions): void {
  engine.configure(options);
}

/**
 * Resets global configuration to factory defaults. Primarily for tests to avoid config
 * leaking between cases; rarely needed in application code.
 *
 *   import { resetConfiguration } from '@guzelbaspinar/fetch-kit';
 *   beforeEach(() => resetConfiguration());
 */
export function resetConfiguration(): void {
  engine.reset();
}

/**
 * Issues a single HTTP request. All options, including `url`, are passed in one config object.
 *
 *   import { request } from '@guzelbaspinar/fetch-kit';
 *   const { data } = await request({ url: 'https://api.example.com/users' });
 */
export function request<TResponse = unknown, TBody = unknown>(
  config: RequestConfig<TBody>
): Promise<FetchKitResponse<TResponse>> {
  return engine.request<TResponse, TBody>(config);
}

/** A client with its own configuration, independent of the global `configure()`. */
export interface FetchKitClient {
  configure(options: FetchKitOptions): void;
  request<TResponse = unknown, TBody = unknown>(config: RequestConfig<TBody>): Promise<FetchKitResponse<TResponse>>;
  resetConfiguration(): void;
}

/**
 * Creates an isolated client. Recommended for libraries and for any module that should not
 * share headers, baseUrl or logger with the rest of the process.
 *
 *   import { createClient } from '@guzelbaspinar/fetch-kit';
 *   const api = createClient({ baseUrl: 'https://api.example.com', headers: { Authorization: token } });
 *   await api.request({ url: '/users' });
 */
export function createClient(options: FetchKitOptions = {}): FetchKitClient {
  const clientEngine = new FetchKitEngine();
  clientEngine.configure(options);
  return {
    configure: (o) => clientEngine.configure(o),
    request: (c) => clientEngine.request(c),
    resetConfiguration: () => clientEngine.reset()
  };
}
