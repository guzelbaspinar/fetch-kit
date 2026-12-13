// SEC-14: FetchKitError's static Symbol.hasInstance is inherited by subclasses.
// Security regression test for the 2.0.0 hardening (SEC-xx IDs match CHANGELOG.md); it fails on 1.0.0.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FetchKitError } from '../index.js';

describe('SEC-14 instanceof with FetchKitError subclasses', () => {
  it('SEC-14 a plain FetchKitError is not an instance of an application subclass', () => {
    class NotFoundError extends FetchKitError {}
    const base = new FetchKitError('HTTP 500', { url: 'https://api.internal/x', method: 'GET', status: 500 });
    const sub = new NotFoundError('HTTP 404', { url: 'https://api.internal/y', method: 'GET', status: 404 });

    assert.equal(base instanceof NotFoundError, false, 'every FetchKitError currently matches every subclass');
    assert.equal(sub instanceof NotFoundError, true);
    assert.equal(sub instanceof FetchKitError, true);
  });
});
