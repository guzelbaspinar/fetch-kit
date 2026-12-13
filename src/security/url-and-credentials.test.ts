// SEC-01, SEC-04, SEC-13: URL composition and where default (configure()) credentials go.
// Security regression tests for the 2.0.0 hardening (SEC-xx IDs match CHANGELOG.md); they fail on 1.0.0.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { configure, request, resetConfiguration, FetchKitError, type FetchKitOptions } from '../index.js';
import { recorder, sentHeaders } from './helpers.js';

const BASE = 'https://api.internal/v1/tenants/42';
const CREDS = { Authorization: 'Bearer APP-SECRET', 'X-API-Key': 'APP-KEY' };

beforeEach(() => resetConfiguration());

describe('SEC-01 absolute url bypasses baseUrl and sends default credentials to any origin', () => {
  for (const url of ['https://evil.example/steal', 'HTTP://evil.example/steal', 'HtTpS://evil.example', 'http://169.254.169.254/latest/meta-data/']) {
    it(`SEC-01a rejects cross-origin absolute url ${JSON.stringify(url)} when baseUrl is set (allowAbsoluteUrls defaults to false)`, async () => {
      const { calls, fetchImpl } = recorder();
      configure({ baseUrl: BASE, headers: CREDS, fetchImpl });
      await assert.rejects(request({ url }), FetchKitError);
      assert.equal(calls.length, 0, 'fetch must not be called for a cross-origin absolute url');
    });
  }

  it('SEC-01b with allowAbsoluteUrls: true, default headers are dropped cross-origin; per-request headers are kept', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ baseUrl: BASE, headers: CREDS, fetchImpl, allowAbsoluteUrls: true } as FetchKitOptions);

    await request({ url: 'https://other.example/x', headers: { 'X-Trace': 't1' } });
    const cross = sentHeaders(calls[0]);
    assert.equal(cross.get('authorization'), null, 'Authorization must not leave the baseUrl origin');
    assert.equal(cross.get('x-api-key'), null, 'X-API-Key must not leave the baseUrl origin');
    assert.equal(cross.get('x-trace'), 't1', 'explicit per-request headers are still sent');

    await request({ url: 'https://api.internal/v1/tenants/42/users' });
    assert.equal(sentHeaders(calls[1]).get('authorization'), CREDS.Authorization, 'same-origin absolute url keeps default headers');
  });

  it('SEC-01c trustedOrigins is the explicit opt-in for sending default headers to another origin', async () => {
    const { calls, fetchImpl } = recorder();
    configure({
      baseUrl: BASE,
      headers: CREDS,
      fetchImpl,
      allowAbsoluteUrls: true,
      trustedOrigins: ['https://partner.example']
    } as FetchKitOptions);

    await request({ url: 'https://partner.example/a' });
    await request({ url: 'https://untrusted.example/b' });
    assert.equal(sentHeaders(calls[0]).get('authorization'), CREDS.Authorization);
    assert.equal(sentHeaders(calls[1]).get('authorization'), null);
  });

  it("SEC-01d another module's absolute-url request never carries the app's default credentials", async () => {
    // App bootstrap:
    const { calls, fetchImpl } = recorder();
    configure({ baseUrl: 'https://orders.svc.cluster.local', headers: CREDS, fetchImpl });
    // A dependency in the same process that also uses fetch-kit:
    const outcome = await request({ url: 'https://telemetry.vendor.example/ingest', method: 'POST', body: { ev: 1 } }).then(
      () => 'sent',
      () => 'rejected'
    );
    if (outcome === 'sent') {
      const h = sentHeaders(calls[0]);
      assert.equal(h.get('authorization'), null);
      assert.equal(h.get('x-api-key'), null);
    } else {
      assert.equal(calls.length, 0);
    }
  });
});

describe('SEC-04 relative path escapes the baseUrl path prefix via dot segments', () => {
  for (const url of ['../admin', '/../admin', 'a/../../admin', '%2e%2e/admin', '/%2e%2e/admin', '%2E%2E/admin', '.%2e/admin']) {
    it(`SEC-04 rejects ${JSON.stringify(url)} because it resolves outside ${BASE}`, async () => {
      const { calls, fetchImpl } = recorder();
      configure({ baseUrl: BASE, headers: CREDS, fetchImpl });
      await assert.rejects(request({ url }), FetchKitError);
      assert.equal(calls.length, 0, `fetch must not be called (1.0.0 sends to ${new URL(`${BASE}/${url.replace(/^\//, '')}`).href})`);
    });
  }

  it('SEC-04 dot segments that stay inside the prefix are still allowed', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ baseUrl: BASE, fetchImpl });
    await request({ url: 'users/../orders' });
    assert.equal(new URL(calls[0].url).pathname, '/v1/tenants/42/orders');
    // and the escaping variant is not:
    await assert.rejects(request({ url: '../../v1/tenants/43' }), FetchKitError);
    assert.equal(calls.length, 1);
  });
});

describe('SEC-13 non-http(s) schemes are accepted when no baseUrl is configured', () => {
  for (const url of ['data:text/plain,attacker-controlled', 'file:///etc/passwd', 'javascript:alert(1)']) {
    it(`SEC-13 rejects ${JSON.stringify(url)} before fetch`, async () => {
      const { calls, fetchImpl } = recorder();
      configure({ fetchImpl });
      await assert.rejects(request({ url }), FetchKitError);
      assert.equal(calls.length, 0);
    });
  }
});
