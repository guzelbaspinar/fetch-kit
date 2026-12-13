// SEC-03b: the engine is stored under an unversioned global key, so whichever copy of the package
// is evaluated first in the process (e.g. a 1.0.0 pulled in by a dependency) serves request() for
// every later copy, including one that contains security fixes.
//
// This file must NOT import ../index.js statically: the foreign engine has to exist before the
// library module is evaluated. node --test runs each test file in its own process.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recorder } from './helpers.js';

describe('SEC-03 engine shared across package versions', () => {
  it('SEC-03b an engine installed under the 1.x global key by another copy is not reused', async () => {
    const LEGACY_KEY = Symbol.for('@guzelbaspinar/fetch-kit/engine');
    let foreignCalls = 0;
    (globalThis as unknown as Record<symbol, unknown>)[LEGACY_KEY] = {
      configure() { foreignCalls++; },
      async request() { foreignCalls++; return { data: 'served-by-foreign-engine' }; }
    };

    const lib = await import('../index.js');
    const { calls, fetchImpl } = recorder();
    lib.configure({ fetchImpl });
    await lib.request({ url: 'https://api.internal/x' });

    assert.equal(foreignCalls, 0, 'configure()/request() were routed to an engine created by another copy');
    assert.equal(calls.length, 1);
  });
});
