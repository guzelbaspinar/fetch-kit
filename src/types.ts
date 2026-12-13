export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS';

/** Minimal interface for injecting a custom logger. */
export interface Logger {
  error(message: string, ...meta: unknown[]): void;
  warn?(message: string, ...meta: unknown[]): void;
  info?(message: string, ...meta: unknown[]): void;
  debug?(message: string, ...meta: unknown[]): void;
}

/** Query parameter values: primitives, arrays of primitives, or undefined/null (skipped). */
export type QueryParamValue =
  | string
  | number
  | boolean
  | undefined
  | null
  | Array<string | number | boolean>;

export type QueryParams = Record<string, QueryParamValue>;

export interface RetryDecisionContext {
  attempt: number;
  maxRetries: number;
  method: HttpMethod;
  url: string;
  response?: Response;
  error?: unknown;
}

export interface RetryInfo extends RetryDecisionContext {
  delayMs: number;
}

export interface RetryOptions {
  /** Number of retries after the first attempt. Default: 3 */
  retries?: number;
  /** Delay before the first retry (ms). Default: 1000 */
  baseDelayMs?: number;
  /** Upper bound on delay (ms). Default: 30000 */
  maxDelayMs?: number;
  /** Exponential backoff multiplier. Default: 2 */
  factor?: number;
  /** Whether to apply full jitter to the delay. Default: true */
  jitter?: boolean;
  /** HTTP status codes that trigger a retry. Default: [408, 429, 500, 502, 503, 504] */
  retryOnStatusCodes?: number[];
  /**
   * Custom predicate for retry decisions. Its answer wins over retryOnStatusCodes and
   * retryMethods (so it can opt a POST into retries); return undefined to fall back to them.
   */
  shouldRetry?: (ctx: RetryDecisionContext) => boolean;
  /**
   * Fully custom delay computation (e.g. from a Retry-After header).
   * The result is capped at maxDelayMs; NaN, negative or non-number results fall back to defaultDelayMs.
   */
  computeDelay?: (ctx: RetryDecisionContext, defaultDelayMs: number) => number;
  /** Called before each retry attempt (logging, metrics, etc.). */
  onRetry?: (info: RetryInfo) => void;
  /**
   * Methods that may be retried automatically. Default: GET, HEAD, OPTIONS, PUT, DELETE.
   * Add POST/PATCH only when the server deduplicates them (e.g. idempotency keys).
   */
  retryMethods?: HttpMethod[];
}

export interface FetchKitOptions {
  /** Base URL prepended to all request paths. */
  baseUrl?: string;
  /**
   * Default headers. Sent only to the baseUrl origin and to trustedOrigins
   * (to every origin when neither baseUrl nor trustedOrigins is set). Set a key to undefined to remove it.
   */
  headers?: Record<string, string | undefined>;
  /** Custom logger. If omitted, nothing is logged. */
  logger?: Logger;
  /** Default retry settings; overridable per request. */
  retry?: RetryOptions;
  /** Per-attempt timeout (ms), including reading the body. Default: 30000. 0 disables it. */
  timeoutMs?: number;
  /** Override fetch for tests or environment-specific behavior. */
  fetchImpl?: typeof fetch;
  /** Allow absolute URLs to an origin other than baseUrl's. Default: false (rejected). */
  allowAbsoluteUrls?: boolean;
  /** Extra origins that receive the default headers. Default: only the baseUrl origin. */
  trustedOrigins?: string[];
  /** Redirect mode passed to fetch. Default: 'manual' (a 3xx is returned as a FetchKitError). */
  redirect?: RequestRedirect;
  /** Maximum response body size in bytes. Default: 10 MiB. Infinity disables the limit. */
  maxResponseBytes?: number;
}

export interface RequestOptions<TBody = unknown> {
  method?: HttpMethod;
  params?: QueryParams;
  /** Merged with the default headers; per-request keys win. Set a key to undefined to drop a default header. */
  headers?: Record<string, string | undefined>;
  body?: TBody;
  /** Send body as-is without JSON.stringify. */
  rawBody?: BodyInit;
  timeoutMs?: number;
  retry?: RetryOptions;
  signal?: AbortSignal;
  /** Overrides the configured redirect mode for this request. */
  redirect?: RequestRedirect;
}

/**
 * Single config object for a request, including URL.
 * Usage: `request({ url: '/users', method: 'POST', body: {...} })`.
 */
export interface RequestConfig<TBody = unknown> extends RequestOptions<TBody> {
  /** Request URL. Joined with baseUrl when set; otherwise used as the full URL. */
  url: string;
}

export interface FetchKitResponse<T> {
  data: T;
  status: number;
  headers: Headers;
  response: Response;
}

const FETCH_KIT_ERROR_BRAND = Symbol.for('@guzelbaspinar/fetch-kit/error');

export class FetchKitError extends Error {
  /** Brand-based check so `instanceof` works across ESM/CJS copies of the package. */
  static [Symbol.hasInstance](this: Function, value: unknown): boolean {
    if (this !== FetchKitError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return (
      value instanceof Error && (value as unknown as Record<symbol, unknown>)[FETCH_KIT_ERROR_BRAND] === true
    );
  }

  readonly url: string;
  readonly method: HttpMethod;
  readonly status?: number;
  declare readonly response?: Response;
  /**
   * For HTTP status errors this is the response body as a string; for network/timeout
   * errors it is the original `Error`. Callback errors (`shouldRetry`, `onRetry`) are not wrapped.
   */
  declare readonly cause?: unknown;

  constructor(message: string, info: {
    url: string;
    method: HttpMethod;
    status?: number;
    response?: Response;
    cause?: unknown;
  }) {
    super(message);
    this.name = 'FetchKitError';
    this.url = info.url;
    this.method = info.method;
    this.status = info.status;
    // Non-enumerable: keeps response bodies out of JSON.stringify / error-tracker extra data.
    Object.defineProperty(this, 'response', { value: info.response, enumerable: false, configurable: true });
    Object.defineProperty(this, 'cause', { value: info.cause, enumerable: false, configurable: true });
    Object.defineProperty(this, FETCH_KIT_ERROR_BRAND, { value: true });
  }
}
