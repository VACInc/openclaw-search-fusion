import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../index.js';

async function runFusionTool(pluginConfig: Record<string, unknown>) {
  const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }> = [];
  plugin.register({
    config: {},
    pluginConfig: { defaultProviders: ['brave'], ...pluginConfig },
    runtime: {
      webSearch: {
        listProviders: () => [
          { id: 'brave', label: 'Brave', getConfiguredCredentialValue: () => 'brave-key' },
        ],
        search: async () => ({
          provider: 'brave',
          result: {
            results: [{ title: 'Docs', url: 'https://docs.openclaw.ai/x', description: 'text' }],
          },
        }),
      },
    },
    registerTool(tool: (typeof tools)[number]) {
      tools.push(tool);
    },
    registerWebSearchProvider() {},
  } as never);
  const fusionTool = tools.find((tool) => tool.name === 'search_fusion');
  assert.ok(fusionTool);
  return (await fusionTool.execute('1', { query: 'docs' })) as {
    content: Array<{ text: string }>;
    details: { summary?: string; payload?: unknown };
  };
}

test('compactOutput sends the model only the slim payload and keeps full details', async () => {
  const compact = await runFusionTool({ compactOutput: true });
  const text = compact.content[0]!.text;
  assert.match(text, /"snippet": "text"/);
  assert.doesNotMatch(text, /providerRuns|evidenceTable|Search broker ran/);
  assert.ok(compact.details.summary, 'full summary stays in tool details');
  assert.ok(compact.details.payload, 'full payload stays in tool details');

  const full = await runFusionTool({});
  assert.match(full.content[0]!.text, /Search broker ran/);
});
