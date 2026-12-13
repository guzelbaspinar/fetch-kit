# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0] - 2026-12-14

Security hardening release. Each item names its finding ID; the matching regression tests in `src/security/` carry the same ID. Migration table: README "Upgrading from 1.x to 2.0".

### Security (breaking)

- Default headers from `configure()` are sent only to the `baseUrl` origin and to the new `trustedOrigins`. An absolute `url` to another origin is rejected unless the new `allowAbsoluteUrls` is `true`. In 1.x it received the global `Authorization` header (SEC-01).
- Relative paths that resolve outside the `baseUrl` path (`../`, `%2e%2e/`) are rejected. Only `http:`/`https:` URLs without embedded credentials are accepted (SEC-04, SEC-13, SEC-09).
- `POST` and `PATCH` are no longer retried by default. The new `retry.retryMethods` defaults to `GET, HEAD, OPTIONS, PUT, DELETE` (SEC-02).
- Redirects are no longer followed by default. The new `redirect` option (global and per request) defaults to `'manual'` (SEC-05).
- `computeDelay` results are capped at `maxDelayMs`, and invalid results fall back to the default delay. Invalid `timeoutMs`, `baseDelayMs`, `maxDelayMs` and `factor` values throw `RangeError` (SEC-06).
- Response bodies are limited by the new `maxResponseBytes` (default 10 MiB). HTTP error bodies kept in `cause` are limited to 4 KiB (SEC-07).
- Each attempt times out after 30 s by default; `timeoutMs: 0` disables the timeout (SEC-08).
- `error.message`, `error.url` and logger messages mask query values and drop userinfo (SEC-09).
- `FetchKitError.cause` and `.response` are non-enumerable. Invalid JSON no longer quotes the body in the error (SEC-10).
- The global engine key is versioned (`engine@2`): an older copy loaded first in the process can no longer serve this version's requests (SEC-03).

### Changed (breaking)

- **Node.js >= 24 required** (`engines.node`, was `>=18`). Node 18 and 20 are end-of-life; CI now tests Node 24 and 26, the supported LTS lines, and the publish workflow runs on Node 24.24.0. The build target is `node24`.

### Added

- `createClient(options)`: isolated clients that do not share configuration with `configure()` or with other modules (SEC-03).

### Fixed

- `headers: { X: undefined }` removes a header instead of sending the string `"undefined"` (SEC-11).
- Invalid URLs and headers are rejected before the first attempt instead of being retried as network errors. `ReadableStream` bodies are sent with `duplex: 'half'` and never retried (SEC-12).
- Aborting during a retry wait after a network error rejects with `FetchKitError` instead of a raw `DOMException` (SEC-15).
- `instanceof` on a `FetchKitError` subclass no longer matches every `FetchKitError` (SEC-14).

## [1.0.0] - 2026-10-10

First stable release. No API changes since 0.1.11; the public API (`request`, `configure`, `resetConfiguration`, `buildUrl`, `buildQueryString`, `computeExponentialDelay`, `FetchKitError` and exported types) is now covered by semantic versioning.

### Known limitations (documented, not bugs)

- `FetchKitError` class identity differs between the ESM and CJS builds; `instanceof` works across both.
- `body` on GET/HEAD is accepted by the types and ignored at runtime.

## [0.1.11] - 2026-10-10

### Fixed

- Errors thrown by `shouldRetry`, `computeDelay` and `onRetry` now propagate unwrapped on every path (previously an `onRetry` error on the HTTP-status path was wrapped in `FetchKitError`, and `shouldRetry` could be invoked twice per attempt).

## [0.1.10] - 2026-10-10

### Fixed

- Header merging is now case-insensitive: a per-request `authorization` replaces a default `Authorization` instead of sending both.
- Non-number `retries` values (e.g. `'2'`) fall back to the default instead of being coerced.

### Documentation

- Document `FetchKitError.cause` types and that `shouldRetry`/`onRetry` errors propagate unwrapped.

## [0.1.9] - 2026-10-10

### Fixed

- Timeouts are now retried and cover response body reading; timers and `signal` listeners are cleaned up per attempt.
- Discarded retry responses are cancelled to release connections.
- `+json` content types (e.g. `application/problem+json`) are parsed as JSON.
- `undefined` retry fields no longer override defaults; negative/NaN `retries` are clamped.
- `buildUrl` handles existing `?` and `#fragment`.
- Default `fetch` is resolved at call time (works with mocked `globalThis.fetch`).
- `rawBody` with GET/HEAD throws a `FetchKitError` immediately without retrying.
- `error.response` body remains readable (body is read from a clone).
- Dual package hazard: engine state and `FetchKitError` `instanceof` are shared across ESM/CJS copies.
- `exports` now provides separate `types` for `import` and `require`.

### Documentation

- README: `rawBody` on GET/HEAD behavior; fix broken `examples/usage.ts` links to GitHub.

## [0.1.8] - 2026-09-12

### Documentation

- README: clarify that a string `rawBody` may still get a default `Content-Type` from native `fetch`/undici (fetch-kit does not add JSON serialization for `rawBody`).

## [0.1.7] - 2026-09-11

### Fixed

- **`HEAD` responses with a `Content-Type: application/json` header no longer crash body parsing.** Previously, when a server replied to a `HEAD` request with `Content-Type: application/json` but (per the HTTP spec) an empty body, the library still called `response.json()`, throwing `SyntaxError: Unexpected end of JSON input`. This was surfaced to callers as a `FetchKitError`/network failure even though the request succeeded (HTTP 200). `parseBody()` now returns `undefined` for `HEAD` responses, the same way it already does for `204 No Content`.
- **`logger.error` is now called when retries are exhausted due to a persistent HTTP status error, not just network errors.** Previously, `logger.error` was only invoked when retries were exhausted because of a network/exception failure; a request that kept failing with a retryable HTTP status (e.g. a persistent `503`) only triggered `logger.warn` on each retry and never `logger.error` on final failure, making it easy for status-code-based alerting to silently miss recurring outages.

## [0.1.6] - 2026-09-11

### Fixed

- **`buildUrl()` now ignores `baseUrl` for absolute URLs.** Previously, calling `request({ url: 'https://other-service.com/...' })` while `baseUrl` was configured produced an invalid, unusable URL (e.g. `https://api.example.com/https://other-service.com/...`). Absolute `http(s)://` URLs now bypass `baseUrl` entirely, as documented.
- **`Content-Type` header detection is now case-insensitive.** Setting a lowercase `content-type` header (e.g. `{ 'content-type': 'text/plain' }`) no longer causes a second, conflicting `Content-Type: application/json` header to be added.
- **`AbortSignal` now interrupts the retry backoff wait.** Previously, aborting a request only stopped an in-flight `fetch` call; the delay between retry attempts ignored the signal entirely, so cancellation could be delayed by the full backoff/retry duration (potentially tens of seconds). Aborting now interrupts the wait immediately and stops further retries.
- **`isNetworkError()` no longer treats arbitrary/programming errors as retryable network errors.** It now recognizes genuine network failures via `TypeError` (thrown by `fetch`/undici on connection failures) and known Node/undici error codes (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, etc.). Unrecognized errors are no longer retried by default, preventing programming errors from being silently retried and masked.

### Documentation

- Added a "Module formats (ESM, CJS, TypeScript)" section to the README.
- Clarified `baseUrl` + absolute URL behavior, case-insensitive `Content-Type` handling, and the retry/`AbortSignal` interaction in the README.
