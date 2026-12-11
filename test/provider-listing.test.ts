import test from 'node:test';
import assert from 'node:assert/strict';
import { listRuntimeWebSearchProviders } from '../src/search-fusion.js';

test('provider listing prefers the async runtime call when the host has it', async () => {
  const entry = { id: 'exa', label: 'Exa' };
  const runtime = {
    webSearch: {
      listProviders: () => {
        throw new Error('sync listing must not be used');
      },
      listProvidersAsync: async () => [entry],
      search: async () => ({ provider: 'exa', result: {} }),
    },
  };
  assert.deepEqual(await listRuntimeWebSearchProviders(runtime as never, {}), [entry]);
  const legacy = { webSearch: { listProviders: () => [entry], search: runtime.webSearch.search } };
  assert.deepEqual(await listRuntimeWebSearchProviders(legacy as never, {}), [entry]);
});
