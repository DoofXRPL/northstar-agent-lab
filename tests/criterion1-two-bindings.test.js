import test from 'node:test';
import assert from 'node:assert/strict';

import { runTask } from '../src/orchestrator.js';
import { createProvider } from '../src/providers/registry.js';
import { createOpenAIProvider } from '../src/providers/openai.js';
import { createAnthropicProvider } from '../src/providers/anthropic.js';
import { assertDistinctBindings } from '../src/config/roster.js';
import { offlineRoster, recordingProviderFactory, IN_SCOPE_FOR_BOTH } from './helpers/lab.js';

/**
 * Criterion 1: one task run invokes two specialists on two different
 * model/provider bindings, not one process-wide provider.
 */

test('a single task run constructs one provider per specialist binding', async () => {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory();

  const { thread } = await runTask({
    task: IN_SCOPE_FOR_BOTH,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });

  assert.equal(recorder.constructed.length, 2, 'exactly one provider per specialist');

  const bindings = recorder.constructed.map((c) => `${c.binding.providerId}/${c.binding.model}`);
  assert.equal(new Set(bindings).size, 2, `bindings must differ, got ${bindings.join(' and ')}`);

  const [a, b] = recorder.constructed;
  assert.notEqual(a.binding.providerId, b.binding.providerId, 'providers differ, not just model names');
  assert.notStrictEqual(a.instance, b.instance, 'the two specialists must not share a provider instance');

  const answerTurns = thread.turnsOfType('specialist_answer');
  assert.equal(answerTurns.length, 2);
  const turnBindings = answerTurns.map((t) => `${t.model.providerId}/${t.model.model}`);
  assert.equal(new Set(turnBindings).size, 2, 'each answer turn records its own binding');

  // Each call was made by the provider that belongs to that role.
  for (const call of recorder.calls) {
    const agent = specialists.find((s) => s.roleId === call.roleId);
    assert.equal(call.providerId, agent.binding.providerId);
    assert.equal(call.model, agent.binding.model);
  }
});

test('the roster refuses two specialists that share a binding', () => {
  const { specialists } = offlineRoster({ rebind: { 'risk-reviewer': { providerId: 'stub-alpha', model: 'stub-analyst-v0' } } });
  assert.throws(() => assertDistinctBindings(specialists), /must use different model\/provider bindings/);
});

test('the registry has no ambient or default provider', () => {
  assert.throws(() => createProvider(undefined), /explicit model binding/);
  assert.throws(() => createProvider({}), /missing providerId/);
  assert.throws(() => createProvider({ providerId: 'openai' }), /missing a model id/);
  assert.throws(() => createProvider({ providerId: 'nope', model: 'x' }), /Unknown providerId/);
});

test('createProvider is not memoised: same binding twice yields two instances', () => {
  const binding = { providerId: 'stub-alpha', model: 'stub-x' };
  const first = createProvider(binding);
  const second = createProvider(binding);
  assert.notStrictEqual(first, second);
});

test('live adapters talk to their own vendor endpoint with their own credential', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    const body = url.includes('anthropic')
      ? { content: [{ type: 'text', text: '{"claims":[{"text":"anthropic said this","certainty":"low"}]}' }] }
      : { choices: [{ message: { content: '{"claims":[{"text":"openai said this","certainty":"low"}]}' } }] };
    return { ok: true, status: 200, json: async () => body };
  };

  const openai = createOpenAIProvider(
    { providerId: 'openai', model: 'gpt-4o-mini', apiKeyEnv: 'TEST_OPENAI_KEY' },
    { fetchImpl: fakeFetch, env: { TEST_OPENAI_KEY: 'sk-test-openai' } },
  );
  const anthropic = createAnthropicProvider(
    { providerId: 'anthropic', model: 'claude-3-5-sonnet-latest', apiKeyEnv: 'TEST_ANTHROPIC_KEY' },
    { fetchImpl: fakeFetch, env: { TEST_ANTHROPIC_KEY: 'sk-test-anthropic' } },
  );

  const openaiResult = await openai.complete({ system: 's', user: 'u' });
  const anthropicResult = await anthropic.complete({ system: 's', user: 'u' });

  assert.match(openaiResult.text, /openai said this/);
  assert.match(anthropicResult.text, /anthropic said this/);

  assert.match(seen[0].url, /api\.openai\.com/);
  assert.equal(seen[0].init.headers.authorization, 'Bearer sk-test-openai');
  assert.equal(JSON.parse(seen[0].init.body).model, 'gpt-4o-mini');

  assert.match(seen[1].url, /api\.anthropic\.com/);
  assert.equal(seen[1].init.headers['x-api-key'], 'sk-test-anthropic');
  assert.equal(JSON.parse(seen[1].init.body).model, 'claude-3-5-sonnet-latest');
});

test('a live adapter fails loudly rather than falling back to another provider', async () => {
  const provider = createOpenAIProvider(
    { providerId: 'openai', model: 'gpt-4o-mini', apiKeyEnv: 'DEFINITELY_UNSET_KEY' },
    { fetchImpl: async () => assert.fail('must not reach the network without a key'), env: {} },
  );
  await assert.rejects(() => provider.complete({ system: 's', user: 'u' }), /Missing DEFINITELY_UNSET_KEY/);
});
