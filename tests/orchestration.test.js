import test from 'node:test';
import assert from 'node:assert/strict';

import { runTask } from '../src/orchestrator.js';
import { parseSpecialistResponse, buildSystemPrompt } from '../src/agents/specialist.js';
import { offlineRoster, recordingProviderFactory, IN_SCOPE_FOR_BOTH } from './helpers/lab.js';

/** Orchestration shape: ask, independent answers, synthesis. Nothing else. */

test('the thread is coordinator asks, then specialist turns, then one synthesis', async () => {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory();
  const { thread } = await runTask({
    task: IN_SCOPE_FOR_BOTH,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });

  assert.deepEqual(
    thread.turns.map((t) => t.type),
    ['coordinator_ask', 'coordinator_ask', 'specialist_answer', 'specialist_answer', 'coordinator_synthesis'],
  );
  assert.equal(thread.turnsOfType('coordinator_synthesis').length, 1);
  assert.equal(thread.status, 'working');
});

test('specialists cannot see each other: neither prompt contains the other role or its output', async () => {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory({
    byRole: {
      'research-analyst': { claims: [{ text: 'MARKER-ANALYST-OUTPUT', certainty: 'low' }] },
      'risk-reviewer': { claims: [{ text: 'MARKER-RISK-OUTPUT', certainty: 'low' }] },
    },
  });

  await runTask({ task: IN_SCOPE_FOR_BOTH, specialists, coordinator, createProvider: recorder.createProvider });

  for (const call of recorder.calls) {
    const other = specialists.find((s) => s.roleId !== call.roleId);
    assert.ok(!call.user.includes(other.roleLabel), 'the ask payload does not name the other role');
    assert.ok(!call.system.includes(other.instructions), 'the system prompt does not carry the other role profile');
    assert.ok(!call.user.includes('MARKER-ANALYST-OUTPUT'));
    assert.ok(!call.user.includes('MARKER-RISK-OUTPUT'));
  }
});

test('specialists run concurrently but append in roster order', async () => {
  const { coordinator, specialists } = offlineRoster();
  let inFlight = 0;
  let maxInFlight = 0;

  const slowFactory = (binding) => ({
    providerId: binding.providerId,
    model: binding.model,
    async complete(request) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // The first specialist in roster order finishes last.
      const delay = request.context.roleId === 'research-analyst' ? 40 : 1;
      await new Promise((resolve) => setTimeout(resolve, delay));
      inFlight -= 1;
      return { text: JSON.stringify({ claims: [{ text: `answer from ${request.context.roleId}`, certainty: 'low' }] }) };
    },
  });

  const { thread } = await runTask({
    task: IN_SCOPE_FOR_BOTH,
    specialists,
    coordinator,
    createProvider: slowFactory,
  });

  assert.equal(maxInFlight, 2, 'both specialists were in flight at the same time');
  assert.deepEqual(
    thread.turnsOfType('specialist_answer').map((t) => t.speaker.roleId),
    specialists.map((s) => s.roleId),
    'appended in roster order regardless of who answered first',
  );
});

test('a provider failure surfaces as an error, never as a decline', async () => {
  const { coordinator, specialists } = offlineRoster();
  const failingFactory = (binding) => ({
    providerId: binding.providerId,
    model: binding.model,
    async complete() {
      throw new Error('upstream 500');
    },
  });

  await assert.rejects(
    () => runTask({ task: IN_SCOPE_FOR_BOTH, specialists, coordinator, createProvider: failingFactory }),
    (error) => {
      assert.match(error.message, /Specialist run failed/);
      return true;
    },
  );
});

test('the run refuses to start without two specialists', async () => {
  const { coordinator, specialists } = offlineRoster();
  await assert.rejects(
    () => runTask({ task: IN_SCOPE_FOR_BOTH, specialists: [specialists[0]], coordinator }),
    /two specialist agents/,
  );
});

test('an unparseable specialist response is preserved whole rather than dropped', () => {
  const parsed = parseSpecialistResponse('I am afraid I cannot answer in JSON.');
  assert.equal(parsed.parseFallback, true);
  assert.equal(parsed.claims.length, 1);
  assert.equal(parsed.claims[0].certainty, 'low');
  assert.match(parsed.claims[0].text, /cannot answer in JSON/);

  const good = parseSpecialistResponse('noise {"claims":[{"text":"a","certainty":"HIGH"}]} trailing');
  assert.equal(good.parseFallback, false);
  assert.equal(good.claims[0].certainty, 'high');

  const unknownCertainty = parseSpecialistResponse('{"claims":[{"text":"a","certainty":"absolutely sure"}]}');
  assert.equal(unknownCertainty.claims[0].certainty, 'low', 'unrecognised certainty degrades downwards');
});

test('the specialist system prompt states the role and its scope', () => {
  const { specialists } = offlineRoster();
  const prompt = buildSystemPrompt(specialists[0]);
  assert.match(prompt, /Research Analyst/);
  assert.match(prompt, /research-analyst/);
  assert.match(prompt, /Declared scope/);
  assert.match(prompt, /"claims"/);
});
