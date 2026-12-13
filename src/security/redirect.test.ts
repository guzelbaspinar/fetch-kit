// SEC-05: redirects are followed automatically and the behavior cannot be configured.
// Verified separately against a 127.0.0.1 server on Node 24: on a cross-origin redirect undici
// drops Authorization/Cookie/Proxy-Authorization but forwards custom headers such as X-API-Key,
// and 307/308 re-send the POST body. These tests only check what fetch-kit asks fetch to do.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { configure, request, resetConfiguration, type FetchKitOptions, type RequestConfig } from '../index.js';
import { recorder } from './helpers.js';

beforeEach(() => resetConfiguration());

describe('SEC-05 redirects', () => {
  it('SEC-05a does not ask fetch to follow redirects by default', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ baseUrl: 'https://api.internal', headers: { 'X-API-Key': 'APP-KEY' }, fetchImpl });
    await request({ url: '/x' });
    const mode = calls[0].init.redirect;
    assert.ok(mode === 'manual' || mode === 'error', `expected redirect 'manual' or 'error', got ${String(mode)} (undefined = fetch default 'follow')`);
  });

  it('SEC-05b redirect mode is configurable globally and per request', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ baseUrl: 'https://api.internal', fetchImpl, redirect: 'error' } as FetchKitOptions);
    await request({ url: '/a' });
    await request({ url: '/b', redirect: 'follow' } as RequestConfig);
    assert.equal(calls[0].init.redirect, 'error');
    assert.equal(calls[1].init.redirect, 'follow');
  });
});
