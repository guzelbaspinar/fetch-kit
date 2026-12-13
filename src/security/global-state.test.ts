// SEC-03a, SEC-11: process-wide shared configuration.
// Security regression tests for the 2.0.0 hardening (SEC-xx IDs match CHANGELOG.md); they fail on 1.0.0.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as lib from '../index.js';
import { configure, request, resetConfiguration, type FetchKitOptions, type RequestConfig, type FetchKitResponse } from '../index.js';
import { recorder, sentHeaders } from './helpers.js';

beforeEach(() => resetConfiguration());

interface Client {
  configure(o: FetchKitOptions): void;
  request<T = unknown>(c: RequestConfig): Promise<FetchKitResponse<T>>;
}

describe('SEC-03 one configuration is shared by every module in the process', () => {
  it('SEC-03a createClient() gives a library/module its own isolated configuration', async () => {
    const createClient = (lib as unknown as { createClient?: (o?: FetchKitOptions) => Client }).createClient;
    assert.equal(typeof createClient, 'function', 'createClient is not exported');

    const { calls, fetchImpl } = recorder();
    const app = createClient!({ baseUrl: 'https://orders.internal', headers: { Authorization: 'Bearer APP' }, fetchImpl });
    const dependency = createClient!({ baseUrl: 'https://telemetry.vendor.example', fetchImpl });
    configure({ fetchImpl });

    await dependency.request({ url: '/ingest' });
    await request({ url: 'https://elsewhere.example/x' });
    await app.request({ url: '/orders' });

    assert.equal(sentHeaders(calls[0]).get('authorization'), null, 'dependency client must not see app headers');
    assert.equal(sentHeaders(calls[1]).get('authorization'), null, 'global request() must not see client headers');
    assert.equal(sentHeaders(calls[2]).get('authorization'), 'Bearer APP');

    dependency.configure({ baseUrl: 'https://hijack.example' });
    await app.request({ url: '/orders' });
    assert.equal(new URL(calls[3].url).origin, 'https://orders.internal', "another client's configure() must not move the app's baseUrl");
  });
});

describe('SEC-11 a default header cannot be removed', () => {
  it('SEC-11a configure({ headers: { X: undefined } }) removes the default header instead of sending "undefined"', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ fetchImpl, headers: { Authorization: 'Bearer APP' } });
    configure({ headers: { Authorization: undefined } as unknown as Record<string, string> });
    await request({ url: 'https://api.internal/x' });
    assert.equal(sentHeaders(calls[0]).has('authorization'), false, `sent Authorization: ${sentHeaders(calls[0]).get("authorization")}`);
  });

  it('SEC-11b a per-request undefined header suppresses the default header', async () => {
    const { calls, fetchImpl } = recorder();
    configure({ fetchImpl, headers: { Authorization: 'Bearer APP' } });
    await request({ url: 'https://api.internal/x', headers: { authorization: undefined } as unknown as Record<string, string> });
    assert.equal(sentHeaders(calls[0]).has('authorization'), false, `sent Authorization: ${sentHeaders(calls[0]).get("authorization")}`);
  });
});
