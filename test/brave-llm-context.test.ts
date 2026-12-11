import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProviderPayload } from '../src/result-normalizer.js';

test('Brave llm-context passages become the result snippet', () => {
  const normalized = normalizeProviderPayload({
    providerId: 'brave',
    payload: {
      results: [
        {
          title: 'Pilot docs',
          url: 'https://ai.google.dev/pilot',
          snippets: ['fixed 30-day pilot (through January 9, 2027)', '', '  seven approved apps  '],
        },
      ],
    },
  });
  assert.equal(
    normalized.results[0]?.snippet,
    'fixed 30-day pilot (through January 9, 2027) … seven approved apps',
  );
});

test('a single text field still wins over a passage list', () => {
  const normalized = normalizeProviderPayload({
    providerId: 'brave',
    payload: {
      results: [
        {
          title: 'T',
          url: 'https://example.com/a',
          description: 'own text',
          snippets: ['passage'],
        },
      ],
    },
  });
  assert.equal(normalized.results[0]?.snippet, 'own text');
});
