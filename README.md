# fetch-kit

A lightweight TypeScript HTTP client built on native `fetch`, supporting all HTTP methods, customizable **exponential backoff** retries, and an **injectable logger**.

You do not need to create a `client` instance — import and call `request` and `configure` directly:

```ts
import { request } from '@guzelbaspinar/fetch-kit';

const { data } = await request({ url: 'https://api.example.com/users' });
```

- Zero required dependencies — only native `fetch` and `AbortController`
- Requires Node.js 24+, ships both CJS (`require`) and ESM (`import`) builds
- Full TypeScript support (including `.d.ts`) with generic response/body types
- Automatically parses JSON **and** plain text / other content types correctly
- Fully customizable retry strategy (sensible defaults included)
- Single-line `import`; no instance or factory setup

---

## Table of contents

- [Installation](#installation)
- [Module formats (ESM, CJS, TypeScript)](#module-formats-esm-cjs-typescript)
- [Quick start](#quick-start)
- [`configure()` — global defaults](#configure--global-defaults)
- [`request()` — all config options](#request--all-config-options)
- [Security](#security)
- [Isolated clients (`createClient`)](#isolated-clients-createclient)
- [HTTP methods](#http-methods)
- [Query parameters](#query-parameters)
- [Request body](#request-body)
- [Response body: JSON or plain text?](#response-body-json-or-plain-text)
- [Retry](#retry)
- [Timeout](#timeout)
- [Logger injection](#logger-injection)
- [Error handling (`FetchKitError`)](#error-handling-fetchkiterror)
- [TypeScript type safety](#typescript-type-safety)
- [Request cancellation (AbortSignal)](#request-cancellation-abortsignal)
- [Using in tests (`resetConfiguration`)](#using-in-tests-resetconfiguration)
- [Example: fetching a `.ini` / text endpoint](#example-fetching-a-ini--text-endpoint)
- [More examples](#more-examples)
- [Upgrading from 1.x to 2.0](#upgrading-from-1x-to-20)
- [API reference](#api-reference)

---

## Installation

```bash
npm install @guzelbaspinar/fetch-kit
```

## Module formats (ESM, CJS, TypeScript)

The package ships both an ESM and a CJS build (via `tsup`), plus `.d.ts`/`.d.cts` type declarations, wired up through `exports` in `package.json`. Use whichever your project needs — no extra configuration required:

```ts
// ESM
import { request, configure } from '@guzelbaspinar/fetch-kit';
```

```js
// CommonJS
const { request, configure } = require('@guzelbaspinar/fetch-kit');
```

```ts
// TypeScript, with generics for typed responses
import { request } from '@guzelbaspinar/fetch-kit';

interface User {
  id: number;
  name: string;
}

const { data } = await request<User[]>({ url: 'https://api.example.com/users' });
// data: User[]
```

## Quick start

No setup or instance creation. Import and call `request()`; every option, including `url`, lives in a single config object:

```ts
import { request } from '@guzelbaspinar/fetch-kit';

const { data, status } = await request<{ id: number; name: string }[]>({
  url: 'https://api.example.com/users',
  headers: { Authorization: 'Bearer TOKEN' },
  params: { active: true },
  retry: { retries: 3 },
  timeoutMs: 8000
});

console.log(status, data);
```

If you share a base URL, headers, or retry policy across the app, set them once at startup with `configure()` instead of repeating them on every request (see below).

---

## `configure()` — global defaults

Call once at your app entry point (e.g. `bootstrap.ts` / `main.ts`). Subsequent `request()` calls use these defaults; fields you pass per request override them.

```ts
import { configure } from '@guzelbaspinar/fetch-kit';

configure({
  baseUrl: 'https://api.example.com',
  headers: { Authorization: 'Bearer TOKEN' },
  timeoutMs: 8000,
  retry: { retries: 3, baseDelayMs: 1000 },
  logger: myLogger
});
```

Every field passed to `configure()` is optional and only updates what you specify — other previously set fields are left unchanged (`headers` and `retry` are **merged** with existing values; other fields are replaced).

| Option | Type | Description |
|---|---|---|
| `baseUrl` | `string` | Prepended to all request paths. Trailing `/` is stripped. Relative paths must stay under the `baseUrl` path (`../` and `%2e%2e/` that escape it are rejected). An absolute `http(s)://` URL to **another origin** is rejected unless `allowAbsoluteUrls` is `true`. |
| `headers` | `Record<string, string \| undefined>` | Default headers. Sent **only** to the `baseUrl` origin and to `trustedOrigins` (to every origin if neither is set). Override per request with `request({ headers })`; set a key to `undefined` to remove it. |
| `allowAbsoluteUrls` | `boolean` | Allow absolute URLs to an origin other than `baseUrl`'s. Default `false`. Default headers are still not sent there unless the origin is in `trustedOrigins`. |
| `trustedOrigins` | `string[]` | Extra origins (e.g. `'https://partner.example'`) that receive the default headers. |
| `redirect` | `'manual' \| 'follow' \| 'error'` | Redirect mode passed to `fetch`. Default `'manual'`: a 3xx is returned as a `FetchKitError` with its `status` and `response` (read `Location` yourself). |
| `maxResponseBytes` | `number` | Maximum response body size. Default 10 MiB; larger bodies are rejected with `FetchKitError`. `Infinity` disables the limit. |
| `logger` | `Logger` | Your logger (see [Logger injection](#logger-injection)). If omitted, nothing is logged. |
| `timeoutMs` | `number` | Per-attempt timeout, including reading the body. Default `30000`; `0` disables it. Override per request. |
| `retry` | `RetryOptions` | Default retry settings (see [Retry](#retry)). |
| `fetchImpl` | `typeof fetch` | Defaults to global `fetch`; useful for mocks in tests. |

Invalid numbers (`NaN`, negative, `Infinity`, or above 2147483647 ms) for `timeoutMs`, `retry.baseDelayMs`, `retry.maxDelayMs` and `retry.factor` throw a `RangeError` instead of being silently coerced.

> `configure()` is optional. If you never call it, `request()` uses factory defaults (retry: 3 retries for idempotent methods + exponential backoff, 30 s timeout, 10 MiB response limit, no logger) and you only need a full `url`.

> `configure()` changes a configuration shared by **every module in the process**, including your dependencies. Libraries should use [`createClient()`](#isolated-clients-createclient) instead.

---

## `request()` — all config options

`request(config)` takes a single argument; `url` is required, everything else is optional:

```ts
interface RequestConfig<TBody = unknown> {
  url: string;                          // REQUIRED. Path if baseUrl is set, otherwise full URL.
  method?: HttpMethod;                  // 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'. Default: 'GET'
  params?: QueryParams;                 // serialized as query string (see Query parameters)
  headers?: Record<string, string | undefined>; // merged with configure() headers; per-request keys win (case-insensitive); undefined drops a default header
  body?: TBody;                         // JSON.stringify'd + Content-Type: application/json when appropriate
  rawBody?: BodyInit;                   // raw body; no transformation (see Request body)
  timeoutMs?: number;                   // per-attempt timeout; overrides configure()
  retry?: RetryOptions;                 // per-request retry; merged with configure()
  signal?: AbortSignal;                 // your AbortSignal (see Request cancellation)
  redirect?: RequestRedirect;           // overrides configure({ redirect }) for this request
}
```

Example with every field:

```ts
await request({
  url: '/orders',
  method: 'POST',
  headers: { 'Idempotency-Key': crypto.randomUUID() }, // the server deduplicates retried POSTs
  params: { source: 'web' },
  body: { productId: 42, quantity: 2 },
  timeoutMs: 5000,
  retry: {
    retries: 4,
    baseDelayMs: 500,
    retryOnStatusCodes: [429, 503],
    retryMethods: ['POST'],                            // POST is not retried unless you opt in
    onRetry: (info) => console.log(`retry #${info.attempt}`)
  },
  redirect: 'manual',
  signal: myAbortController.signal
});
```

---

## Security

fetch-kit is often used by a backend to call internal services with credentials set once in `configure()`. The defaults are chosen so that this does not leak those credentials or repeat side effects:

- **Default headers stay on the `baseUrl` origin.** Headers from `configure({ headers })` (e.g. `Authorization`) are sent only to the `baseUrl` origin and to `trustedOrigins`. An absolute URL to another origin is rejected unless `allowAbsoluteUrls: true`, and even then it does not receive the default headers. In 1.x an absolute `url` sent the global `Authorization` header to whatever host it named.
- **Do not build `url` from user input.** Encode path segments with `encodeURIComponent`. Relative paths that resolve outside the `baseUrl` path (`../admin`, `%2e%2e/admin`) are rejected. Only `http:` and `https:` URLs are accepted, and URLs with embedded credentials (`https://user:pass@host`) are rejected.
- **SSRF.** fetch-kit does not resolve DNS or filter IP addresses. Keeping `baseUrl` set with `allowAbsoluteUrls: false` limits requests to one origin; if you must call user-supplied URLs, validate them against your own allowlist and restrict egress at the network level (egress proxy, Kubernetes NetworkPolicy). Internal targets such as `169.254.169.254`, `localhost` or `*.svc.cluster.local` are not blocked by the library, and it does not protect against DNS rebinding.
- **Retries never repeat POST/PATCH by default.** Only `GET`, `HEAD`, `OPTIONS`, `PUT` and `DELETE` are retried. A timeout or a 502/504 can mean the server already processed the request, so retrying a payment or an order can apply it twice. Add `retryMethods: ['POST']` only when the server deduplicates requests (e.g. an `Idempotency-Key` header). `ReadableStream` bodies are never retried.
- **Redirects are not followed by default** (`redirect: 'manual'`). With `redirect: 'follow'`, Node's `fetch` strips `Authorization` and `Cookie` on a cross-origin redirect but **forwards custom headers such as `X-API-Key`**, and 307/308 redirects re-send the request body to the new location.
- **Bounded waits and sizes.** Each attempt times out after 30 s by default (`timeoutMs`), including reading the body. Response bodies are limited to 10 MiB (`maxResponseBytes`). Retry delays, including values returned by `computeDelay` from a server's `Retry-After`, are capped at `maxDelayMs` (30 s by default). Total time can still reach `(retries + 1) × timeoutMs` plus the delays.
- **Errors and logs mask URL secrets.** `error.message`, `error.url` and the logger messages show query values as `***` and drop userinfo. Request headers are never logged. `error.cause` (for HTTP errors, at most the first 4 KiB of the response body) and `error.response` are non-enumerable, so they are not included by `JSON.stringify` or by error trackers that copy enumerable fields; they are still readable. Scrub them before sending them anywhere. `RetryDecisionContext.url`, passed to your own callbacks, is the full URL.
- **Shared global configuration.** `configure()` affects every module in the process. Libraries should use `createClient()`. Copies of fetch-kit with a different major version no longer share configuration.

---

## Isolated clients (`createClient`)

`createClient()` returns a client with its own configuration. It does not read or change the global `configure()` state, so a library can use fetch-kit without seeing your headers and without changing your `baseUrl`:

```ts
import { createClient } from '@guzelbaspinar/fetch-kit';

const billing = createClient({
  baseUrl: 'https://billing.svc.cluster.local/v1',
  headers: { Authorization: `Bearer ${process.env.BILLING_TOKEN}` },
  timeoutMs: 5000
});

await billing.request({ url: '/invoices', params: { status: 'open' } });
billing.configure({ retry: { retries: 1 } }); // affects this client only
```

It accepts the same options as `configure()` and exposes `configure`, `request` and `resetConfiguration`.

---

## HTTP methods

All methods go through the same `request()` function via the `method` field — there are no separate `get`/`post`/`put` helpers:

```ts
await request({ url: '/users' });                                    // GET (default when method omitted)
await request({ url: '/users', method: 'POST', body: { name: 'Ada' } });
await request({ url: '/users/1', method: 'PUT', body: { name: 'Ada Lovelace' } });
await request({ url: '/users/1', method: 'PATCH', body: { active: false } });
await request({ url: '/users/1', method: 'DELETE' });
await request({ url: '/users/1', method: 'HEAD' });
await request({ url: '/users', method: 'OPTIONS' });
```

---

## Query parameters

The `params` object is URL-encoded into a query string. Arrays become repeated keys; `undefined`/`null` values are skipped:

```ts
await request({
  url: '/search',
  params: {
    q: 'laptop',
    inStock: true,
    tags: ['electronics', 'sale'],   // -> tags=electronics&tags=sale
    brand: undefined                 // -> omitted
  }
});
// GET /search?q=laptop&inStock=true&tags=electronics&tags=sale
```

---

## Request body

Objects passed to `body` are `JSON.stringify`'d and `Content-Type: application/json` is set unless you already provide your own `Content-Type` header (checked case-insensitively, so `content-type`, `Content-Type`, or `CONTENT-TYPE` are all recognized and none of them get overridden or duplicated):

```ts
await request({ url: '/users', method: 'POST', body: { name: 'Ada', email: 'ada@example.com' } });
```

For non-JSON payloads (form-data, plain text, binary, etc.) use `rawBody` — no automatic serialization; set `Content-Type` yourself when needed:

```ts
const formData = new FormData();
formData.append('file', myBlob, 'file.txt');

await request({
  url: '/upload',
  method: 'POST',
  rawBody: formData
  // FormData sets Content-Type (with boundary) automatically; do not set it manually.
});

await request({
  url: '/webhook',
  method: 'POST',
  rawBody: 'plain text payload',
  headers: { 'Content-Type': 'text/plain' }
});
```

> `body` is ignored on `GET` and `HEAD` requests (per the HTTP spec). `rawBody` on `GET`/`HEAD` is rejected with a `FetchKitError` (no retry).

> When you pass a **string** as `rawBody`, native `fetch` (Node/undici) may still add a default `Content-Type` (e.g. `text/plain;charset=UTF-8`). fetch-kit does not set or override that header for `rawBody`; it is the runtime’s default behavior. Set `headers` explicitly if you need a specific value.

---

## Response body: JSON or plain text?

The library inspects `Content-Type` and parses accordingly — you do not call `response.json()` or `response.text()` yourself:

- Contains `application/json` → `response.json()`
- Otherwise (`text/plain`, `text/csv`, `application/octet-stream`, missing header, `.ini`/`.txt`, etc.) → `response.text()`
- `204 No Content` → `data` is `undefined`; no parse is attempted

```ts
// JSON API
const { data: user } = await request<{ id: number; name: string }>({ url: '/users/1' });
console.log(user.name); // typed access

// Plain text / .ini file on another origin (needs allowAbsoluteUrls when baseUrl is set)
const { data: iniText } = await request<string>({ url: 'https://example.com/config.ini' });
console.log(iniText); // raw string
```

---

## Retry

Default behavior: **exponential backoff + full jitter**, retrying on these status codes:

```
408, 429, 500, 502, 503, 504
```

and on network errors (connection loss, DNS failure, timeouts, etc., detected via `TypeError`s and known Node/undici error codes like `ECONNRESET`/`ENOTFOUND`) — except `AbortError` (user-initiated cancellation) and other unrecognized errors, which are treated as programming errors and are not retried by default (override with `shouldRetry` if you need broader retry coverage). Invalid URLs and headers are rejected before the first attempt and are never retried.

Only **idempotent methods** are retried automatically: `GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE`. `POST` and `PATCH` are sent once unless you list them in `retryMethods` or return `true` from `shouldRetry` — see [Security](#security).

### Default options

| Option | Default | Description |
|---|---|---|
| `retries` | `3` | Retries after the first attempt (up to 4 requests total). |
| `baseDelayMs` | `1000` | Delay before the first retry. |
| `maxDelayMs` | `30000` | Upper bound on delay. |
| `factor` | `2` | Multiplier for exponential backoff. |
| `jitter` | `true` | When `true`, delay is random between `0` and the computed cap (full jitter) — reduces thundering herd on retries. |
| `retryOnStatusCodes` | `[408, 429, 500, 502, 503, 504]` | Status codes that trigger a retry. |
| `retryMethods` | `['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']` | Methods retried automatically. Add `'POST'`/`'PATCH'` only when the server deduplicates them (idempotency keys). |

Set globals with `configure()`, override per request via `retry`:

```ts
configure({ retry: { retries: 5, baseDelayMs: 500 } }); // all requests

await request({
  url: '/flaky-endpoint',
  retry: { retries: 1 } // only this request: 1 retry
});
```

### Custom retry logic: `shouldRetry`

When `retryOnStatusCodes` is not enough (e.g. you need the response body), use `shouldRetry`. Return `true` to retry:

```ts
await request({
  url: '/orders',
  retry: {
    retries: 4,
    shouldRetry: ({ response, error, attempt }) => {
      if (error) return true;                       // always retry network errors
      if (response?.status === 429) return true;
      if (response?.status === 400) return false;    // never retry 400
      return false;
    }
  }
});
```

### Custom delay: `computeDelay`

For example, honoring the `Retry-After` header (seconds or an HTTP date):

```ts
await request({
  url: '/rate-limited',
  retry: {
    retries: 5,
    maxDelayMs: 60_000, // the server cannot make the client wait longer than this
    computeDelay: (ctx, defaultDelayMs) => {
      const header = ctx.response?.headers.get('retry-after');
      if (!header) return defaultDelayMs;
      const seconds = Number(header);
      const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
      return Number.isFinite(ms) && ms >= 0 ? ms : defaultDelayMs;
    }
  }
});
```

The value returned by `computeDelay` is capped at `maxDelayMs`; `NaN`, negative and non-number results fall back to `defaultDelayMs`. A server-supplied `Retry-After` can therefore neither stall the client for days nor turn into an immediate retry loop.

### Observe each retry: `onRetry`

For logging, metrics, or UI (“retrying…”):

```ts
await request({
  url: '/flaky',
  retry: {
    onRetry: ({ attempt, maxRetries, delayMs, response, error }) => {
      console.log(`Attempt ${attempt}/${maxRetries} failed; retrying in ${delayMs}ms`);
    }
  }
});
```

### When all attempts are exhausted

The last failure throws `FetchKitError` (see [Error handling](#error-handling-fetchkiterror)).

---

## Timeout

Every attempt times out after **30 seconds** by default. Set a per-request timeout or a global default via `configure()`; `0` disables it. When time runs out, the request is aborted via `AbortController` and `FetchKitError` is thrown:

```ts
configure({ timeoutMs: 5000 }); // default for all requests

await request({ url: '/slow-endpoint', timeoutMs: 15_000 }); // override for this request
```

> The timeout applies to **each attempt** and also covers reading the response body. It does not include the waits between retries.

> Timeout works with retry: a timed-out request is treated as a network error and may be retried if retry rules allow it (idempotent methods only, unless you opt in with `retryMethods`).

---

## Logger injection

The library does not depend on any logging framework. Pass any object that satisfies this minimal interface (`winston`, `pino`, `console`, your own wrapper):

```ts
interface Logger {
  error(message: string, ...meta: unknown[]): void;
  warn?(message: string, ...meta: unknown[]): void;
  info?(message: string, ...meta: unknown[]): void;
  debug?(message: string, ...meta: unknown[]): void;
}
```

```ts
import { configure } from '@guzelbaspinar/fetch-kit';
import myLogger from './logger'; // e.g. your winston/pino instance

configure({ logger: myLogger });
```

The library logs:
- `warn` before each retry attempt
- `error` when all attempts are exhausted, before throwing

If `logger` is not set, nothing is written (silent mode).

---

## Error handling (`FetchKitError`)

Any request that fails after retries throws `FetchKitError`:

```ts
import { request, FetchKitError } from '@guzelbaspinar/fetch-kit';

try {
  await request({ url: '/users/999' });
} catch (err) {
  if (err instanceof FetchKitError) {
    console.error(err.message);   // "HTTP 404 for GET https://.../users/999"
    console.error(err.status);    // 404 for HTTP errors; undefined for network errors
    console.error(err.url);       // request URL with query values masked ("?api_key=***")
    console.error(err.method);    // "GET"
    console.error(err.response);  // original Response (if any)
    console.error(err.cause);     // underlying error / first 4 KiB of the response body
  }
}
```

| Field | Description |
|---|---|
| `message` | Human-readable error message |
| `url` | Request URL with userinfo removed and query values masked as `***` (also in `message` and logger output). |
| `method` | HTTP method |
| `status` | HTTP status when a response was received; `undefined` on network errors |
| `response` | Raw `Response` object (if any). Non-enumerable. |
| `cause` | Original `Error` for network/timeout failures; for HTTP status errors, the first 4 KiB of the response body as a `string`. Non-enumerable, so `JSON.stringify(err)` and error trackers that copy enumerable fields do not include it. For invalid JSON it is a generic `SyntaxError` that does not quote the body. Errors thrown by your own `shouldRetry`/`computeDelay`/`onRetry` callbacks are not wrapped and propagate as-is. |

Besides HTTP and network failures, `FetchKitError` is also thrown **before any request is sent** when the URL is rejected (other origin without `allowAbsoluteUrls`, a path escaping `baseUrl`, unsupported scheme, embedded credentials, unparsable URL) or a header is invalid; `status` is `undefined` in these cases. It is also thrown when a body exceeds `maxResponseBytes`, when a redirect is returned with `redirect: 'manual'` (`status` 3xx), and when the request is aborted during a retry wait.

---

## TypeScript type safety

`request` is generic; specify response and body types:

```ts
interface User {
  id: number;
  name: string;
  email: string;
}

interface CreateUserBody {
  name: string;
  email: string;
}

// Response type
const { data } = await request<User>({ url: '/users/1' });
data.name; // string, type-safe

// Response + body type
const { data: created } = await request<User, CreateUserBody>({
  url: '/users',
  method: 'POST',
  body: { name: 'Ada', email: 'ada@example.com' }
});
```

---

## Request cancellation (AbortSignal)

Pass your own `AbortSignal` (e.g. React `useEffect` cleanup, user cancel action):

```ts
const controller = new AbortController();

request({ url: '/long-running', signal: controller.signal })
  .catch(err => {
    // FetchKitError from timeoutMs or manual abort()
  });

// elsewhere:
controller.abort();
```

**Cancellation and retries.** Your `signal` is honored both while a request is in flight *and* while fetch-kit is waiting between retry attempts (the exponential-backoff delay). Calling `controller.abort()` interrupts an in-progress backoff wait immediately instead of waiting for it to elapse, and no further retry attempts are made — the request rejects right away with a `FetchKitError` wrapping the abort reason.

---

## Using in tests (`resetConfiguration`)

`configure()` is global (module-level singleton), so one test’s `configure()` can leak into others. Call `resetConfiguration()` before each test:

```ts
import { beforeEach } from 'node:test'; // or jest/vitest
import { resetConfiguration } from '@guzelbaspinar/fetch-kit';

beforeEach(() => {
  resetConfiguration();
});
```

This resets everything set via `configure()` (baseUrl, headers, logger, retry, timeoutMs, fetchImpl) to factory defaults.

---

## Example: fetching a `.ini` / text endpoint

No extra setup for plain-text endpoints — the library picks `.text()` from `Content-Type`. You can pass a full URL in `url` without `baseUrl`:

```ts
import { request } from '@guzelbaspinar/fetch-kit';

const { data } = await request<string>({
  url: 'https://example.com/config.ini',
  retry: { retries: 3, baseDelayMs: 1000 }
});

console.log(data); // raw .ini content as string
```

---

## More examples

[`examples/usage.ts`](https://github.com/guzelbaspinar/fetch-kit/blob/main/examples/usage.ts) is a numbered copy-paste catalog (50 snippets). Functions are not invoked when you run the file; use the index at the top of that file or the table below.

| # | Topic | README section |
|---|--------|----------------|
| 1 | Quick start (full URL, headers, params, retry, timeout) | [Quick start](#quick-start) |
| 2 | Absolute URL without `configure()` | [configure()](#configure--global-defaults) |
| 3 | `FetchKitResponse` (`data`, `status`, `headers`, `response`) | [request()](#request--all-config-options) |
| 4–9 | `configure()` (all options, header/retry merge, `baseUrl`, header override, `fetchImpl`) | [configure()](#configure--global-defaults) |
| 10–12 | HTTP methods, query params, full `RequestConfig` | [HTTP methods](#http-methods), [Query parameters](#query-parameters), [request()](#request--all-config-options) |
| 13–16 | JSON body, `rawBody`, custom `Content-Type`, GET/HEAD ignore `body` | [Request body](#request-body) |
| 17–19 | JSON response, text/`.ini`, `204` | [Response body](#response-body-json-or-plain-text) |
| 20–29 | `RetryOptions` — one field each (+ defaults, `onRetry`) | [Retry](#retry), [RetryOptions](#retryoptions) |
| 30–38 | `RetryOptions` — combinations 1–9 (README API reference) | [RetryOptions](#retryoptions) |
| 39 | Global `configure({ retry })` + per-request override | [Retry](#retry) |
| 40–41 | Timeout; timeout + retry | [Timeout](#timeout) |
| 42 | Logger injection | [Logger injection](#logger-injection) |
| 43–44 | `FetchKitError` (HTTP vs network) | [Error handling](#error-handling-fetchkiterror) |
| 45 | TypeScript generics | [TypeScript type safety](#typescript-type-safety) |
| 46–47 | `AbortSignal`; `resetConfiguration()` in tests | [Request cancellation](#request-cancellation-abortsignal), [Using in tests](#using-in-tests-resetconfiguration) |
| 48–50 | `buildQueryString`, `buildUrl`, `computeExponentialDelay` | [API reference](#api-reference) |

---

## Upgrading from 1.x to 2.0

2.0 changes defaults that leaked credentials or repeated side effects in 1.x (see [Security](#security)). What may need a change in your code:

| 1.x behavior | 2.0 behavior | To keep the 1.x behavior |
|---|---|---|
| Absolute `url` to another origin ignored `baseUrl` and received the default headers | Rejected with `FetchKitError`; when allowed, default headers are not sent there | `allowAbsoluteUrls: true`, plus `trustedOrigins: ['https://…']` for origins that should get the default headers |
| `../` / `%2e%2e/` could leave the `baseUrl` path | Rejected | — (pass a different `baseUrl` or an absolute same-origin URL) |
| `POST`/`PATCH` retried on 5xx, timeouts and network errors | Sent once | `retry: { retryMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'POST', 'PATCH'] }` |
| Redirects followed | Not followed; 3xx becomes a `FetchKitError` | `redirect: 'follow'` |
| No timeout | 30 s per attempt | `timeoutMs: 0` |
| Unlimited response size | 10 MiB | `maxResponseBytes: Infinity` |
| `computeDelay` result not capped | Capped at `maxDelayMs` | raise `maxDelayMs` |
| Invalid `timeoutMs` / delay numbers silently coerced | `RangeError` | pass valid numbers |
| `err.url` / `err.message` / logs contained the full URL | Query values masked, userinfo removed | use `RetryDecisionContext.url` in your callbacks if you need the full URL |
| `err.cause` held the full error body; `cause` and `response` were enumerable | First 4 KiB; non-enumerable | read `err.response` for the full body |
| `headers: { X: undefined }` sent `X: undefined` | Removes `X` | — |
| `ReadableStream` `rawBody` failed (missing `duplex`) | Sent with `duplex: 'half'`, never retried | — |
| Every copy of the package in a process shared one configuration | Only copies with the same major version share it | use one version, or `createClient()` |

---

## API reference

### `configure(options: FetchKitOptions): void`

Sets global defaults. See [`configure()` — global defaults](#configure--global-defaults).

### `request<TResponse, TBody>(config: RequestConfig<TBody>): Promise<FetchKitResponse<TResponse>>`

Issues a single request. See [`request()` — all config options](#request--all-config-options).

### `resetConfiguration(): void`

Resets global configuration to factory defaults. See [Using in tests](#using-in-tests-resetconfiguration).

### `createClient(options?: FetchKitOptions): FetchKitClient`

Creates a client with its own configuration (`configure`, `request`, `resetConfiguration`). See [Isolated clients](#isolated-clients-createclient).

### `FetchKitResponse<T>`

```ts
interface FetchKitResponse<T> {
  data: T;
  status: number;
  headers: Headers;
  response: Response; // original fetch Response
}
```

### `RetryOptions`

Pass on `configure({ retry })` or per request as `request({ retry })`. Per-request fields are **merged** with global `configure()` retry settings (same as `configure()` retry merge).

```ts
interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  jitter?: boolean;
  retryOnStatusCodes?: number[];
  retryMethods?: HttpMethod[];
  shouldRetry?: (ctx: RetryDecisionContext) => boolean;
  computeDelay?: (ctx: RetryDecisionContext, defaultDelayMs: number) => number;
  onRetry?: (info: RetryInfo) => void;
}

interface RetryDecisionContext {
  attempt: number;       // 1-based attempt index for the current request
  maxRetries: number;    // same as retries (not including the first attempt)
  method: HttpMethod;
  url: string;           // full URL (not masked): it is only passed to your own callbacks
  response?: Response;   // set when an HTTP response was received
  error?: unknown;       // set on network/timeout failures (not FetchKitError)
}

interface RetryInfo extends RetryDecisionContext {
  delayMs: number;       // wait time before the next attempt
}
```

**How options interact**

| Situation | What decides a retry |
|---|---|
| HTTP error (`!response.ok`) | If `shouldRetry` is set and returns a boolean → that value only. Otherwise → the method is in `retryMethods` **and** `response.status` is in `retryOnStatusCodes`. |
| Network / timeout error | If `shouldRetry` is set and returns a boolean → that value only. Otherwise → the method is in `retryMethods` **and** the error is a network/timeout error (not `AbortError`). |
| `ReadableStream` body | Never retried (the stream can only be sent once). |
| Delay before next attempt | `computeDelay(ctx, defaultDelayMs)` if set (capped at `maxDelayMs`; invalid values fall back to `defaultDelayMs`); else exponential backoff from `baseDelayMs`, `factor`, `maxDelayMs`, and `jitter`. |
| After delay is chosen | `onRetry(info)` runs, then the library sleeps `delayMs`. |

Defaults and narrative: [Retry](#retry). Runnable numbered snippets for examples **20–38** live in [`examples/usage.ts`](https://github.com/guzelbaspinar/fetch-kit/blob/main/examples/usage.ts). Below: one example per field, then common multi-field combinations.

#### Single options (defaults for everything else)

```ts
// retries — extra attempts after the first (default 3 → up to 4 HTTP calls)
await request({ url: '/x', retry: { retries: 0 } }); // no retries

// baseDelayMs — starting point for backoff before retry #1 (default 1000)
await request({ url: '/x', retry: { baseDelayMs: 250 } });

// maxDelayMs — cap on computed delay (default 30000)
await request({ url: '/x', retry: { maxDelayMs: 5_000 } });

// factor — multiply delay by this each attempt (default 2)
await request({ url: '/x', retry: { factor: 1.5 } });

// jitter — full jitter between 0 and cap when true (default true)
await request({ url: '/x', retry: { jitter: false } }); // predictable delays (e.g. tests)

// retryOnStatusCodes — only these HTTP statuses retry when shouldRetry is omitted
await request({
  url: '/x',
  retry: { retryOnStatusCodes: [429, 503] }
});

// retryMethods — methods retried automatically (default GET, HEAD, OPTIONS, PUT, DELETE)
await request({
  url: '/payments',
  method: 'POST',
  headers: { 'Idempotency-Key': paymentId },
  retry: { retryMethods: ['POST'] }
});

// shouldRetry — replaces default status / network rules when provided
await request({
  url: '/x',
  retry: {
    retries: 2,
    shouldRetry: ({ response, error }) => {
      if (error) return true;
      return response?.status === 503;
    }
  }
});

// computeDelay — return ms to wait; capped at maxDelayMs, invalid values fall back to defaultDelayMs
await request({
  url: '/x',
  retry: {
    computeDelay: (_ctx, defaultDelayMs) => defaultDelayMs // or any number
  }
});

// onRetry — hook after delay is computed, before sleep
await request({
  url: '/x',
  retry: {
    onRetry: ({ attempt, maxRetries, delayMs, method, url }) => {
      console.log(`${method} ${url}: retry ${attempt}/${maxRetries} in ${delayMs}ms`);
    }
  }
});
```

#### Common combinations

```ts
// 1) Disable retry entirely
await request({ url: '/idempotent-read', retry: { retries: 0 } });

// 2) More attempts, faster start, lower cap (rate-limited APIs)
await request({
  url: '/api',
  retry: {
    retries: 5,
    baseDelayMs: 500,
    maxDelayMs: 10_000,
    factor: 2,
    jitter: true
  }
});

// 3) Deterministic backoff (no jitter) — useful in tests or fixed schedules
await request({
  url: '/x',
  retry: {
    retries: 3,
    baseDelayMs: 100,
    factor: 2,
    jitter: false
    // attempt 1 fail → wait ~100ms, attempt 2 → ~200ms, attempt 3 → ~400ms (capped by maxDelayMs)
  }
});

// 4) Only retry 429, ignore default 5xx list
await request({
  url: '/quota',
  retry: {
    retries: 4,
    retryOnStatusCodes: [429]
  }
});

// 5) Custom status rules + observe retries (metrics / UI)
await request({
  url: '/orders',
  retry: {
    retries: 4,
    shouldRetry: ({ response, error }) => {
      if (error) return true;
      if (response?.status === 404) return false;
      return response?.status === 429 || response?.status === 503;
    },
    onRetry: (info) => metrics.increment('fetch_kit.retry', { url: info.url })
  }
});

// 6) Honor Retry-After when present, else library backoff
await request({
  url: '/rate-limited',
  retry: {
    retries: 5,
    computeDelay: (ctx, defaultDelayMs) => {
      const header = ctx.response?.headers.get('retry-after');
      const seconds = header ? Number(header) : NaN;
      return Number.isFinite(seconds) ? seconds * 1000 : defaultDelayMs;
    },
    onRetry: ({ delayMs }) => console.log(`backing off ${delayMs}ms`)
  }
});

// 7) Fixed custom delay every time (ignores factor/jitter for the returned value)
await request({
  url: '/x',
  retry: {
    retries: 3,
    computeDelay: () => 2_000
  }
});

// 8) Global defaults + per-request override (merge)
configure({
  retry: {
    retries: 5,
    baseDelayMs: 1000,
    retryOnStatusCodes: [503],
    onRetry: (info) => console.log('global', info.attempt)
  }
});

await request({
  url: '/critical',
  retry: {
    retries: 2,              // overrides global retries only
    shouldRetry: ({ error }) => !!error // replaces global retryOnStatusCodes for this request
  }
});

// 9) “Kitchen sink” — all knobs explicit (copy-paste template)
await request({
  url: '/flaky',
  retry: {
    retries: 3,
    baseDelayMs: 1000,
    maxDelayMs: 30_000,
    factor: 2,
    jitter: true,
    retryOnStatusCodes: [408, 429, 500, 502, 503, 504],
    shouldRetry: ({ response, error, attempt }) => {
      if (error) return attempt < 3;
      return (response?.status ?? 0) >= 500;
    },
    computeDelay: (ctx, defaultDelayMs) => Math.min(defaultDelayMs, 15_000),
    onRetry: (info) => {
      console.log(info.attempt, info.delayMs, info.response?.status ?? info.error);
    }
  }
});
```

> **Note:** When `shouldRetry` is defined, you must encode any status-code or network behavior you still want inside that function — it does not run in parallel with `retryOnStatusCodes`; it replaces the default predicate for that failure type.

### `FetchKitError`

```ts
class FetchKitError extends Error {
  readonly url: string;          // userinfo removed, query values masked
  readonly method: HttpMethod;
  readonly status?: number;
  readonly response?: Response;  // non-enumerable
  readonly cause?: unknown;      // non-enumerable
}
```

`instanceof FetchKitError` works across the ESM and CJS builds. `instanceof` on your own subclass matches only instances of that subclass.

---

## License

MIT
