import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateScope, renderDecline } from '../src/scope/scope-check.js';
import { buildAskPayload } from '../src/agents/coordinator.js';
import { runTask } from '../src/orchestrator.js';
import { createTask } from '../src/domain/thread.js';
import {
  offlineRoster,
  recordingProviderFactory,
  IN_SCOPE_FOR_RISK_ONLY,
  OUT_OF_SCOPE_FOR_BOTH,
  IN_SCOPE_FOR_BOTH,
} from './helpers/lab.js';

/**
 * Criterion 5: an out-of-role ask produces a decline recorded as its own turn,
 * not only as synthesis copy, and the decline comes from an explicit scope check
 * rather than a stay-in-lane prompt.
 */

test('an out-of-role ask becomes its own decline turn', async () => {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory();

  const { thread } = await runTask({
    task: IN_SCOPE_FOR_RISK_ONLY,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });

  const declines = thread.turnsOfType('decline');
  assert.equal(declines.length, 1);

  const decline = declines[0];
  assert.equal(decline.type, 'decline');
  assert.equal(decline.speaker.roleId, 'research-analyst');
  assert.equal(decline.meta.declineSource, 'scope_check');
  assert.equal(decline.meta.providerInvoked, false);
  assert.equal(decline.meta.scopeVerdict.decision, 'out_of_scope');
  assert.ok(decline.text.includes('declines this ask'));

  // It is a turn in its own right, sitting before the synthesis, not a sentence
  // the coordinator wrote about someone else.
  const synthesis = thread.turnsOfType('coordinator_synthesis')[0];
  assert.ok(decline.seq < synthesis.seq);
  assert.notEqual(decline.speaker.roleId, synthesis.speaker.roleId);
});

test('no model is consulted for an out-of-role ask', async () => {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory();

  await runTask({
    task: IN_SCOPE_FOR_RISK_ONLY,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });

  assert.equal(recorder.calls.filter((c) => c.roleId === 'research-analyst').length, 0);
  assert.equal(recorder.constructed.filter((c) => c.binding.model === 'stub-analyst-v0').length, 0,
    'the declining role never even had a provider constructed');
  assert.equal(recorder.calls.filter((c) => c.roleId === 'risk-reviewer').length, 1);
});

test('a provider that would fail if called still yields a clean decline', async () => {
  const { coordinator, specialists } = offlineRoster();
  const explodingFactory = (binding) => ({
    providerId: binding.providerId,
    model: binding.model,
    async complete() {
      if (binding.model === 'stub-analyst-v0') assert.fail('the declining role must not reach a model');
      return { text: JSON.stringify({ claims: [{ text: 'in-scope answer', certainty: 'low' }] }) };
    },
  });

  const { thread } = await runTask({
    task: IN_SCOPE_FOR_RISK_ONLY,
    specialists,
    coordinator,
    createProvider: explodingFactory,
  });
  assert.equal(thread.turnsOfType('decline').length, 1);
});

test('the decline decision moves when the scope definition moves, not when the prompt does', async () => {
  const { coordinator, specialists } = offlineRoster();
  const widened = specialists.map((s) =>
    s.roleId === 'research-analyst'
      ? { ...s, scope: { ...s.scope, inScopeTerms: [...s.scope.inScopeTerms, 'database'] } }
      : s,
  );

  const recorder = recordingProviderFactory();
  const { thread } = await runTask({
    task: IN_SCOPE_FOR_RISK_ONLY,
    specialists: widened,
    coordinator,
    createProvider: recorder.createProvider,
  });

  assert.equal(thread.turnsOfType('decline').length, 0, 'the same task is now in scope');
  assert.equal(thread.turnsOfType('specialist_answer').length, 2);
});

test('both roles decline when the ask hits an explicit exclusion', async () => {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory();

  const { thread, synthesisTurn } = await runTask({
    task: OUT_OF_SCOPE_FOR_BOTH,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });

  assert.equal(thread.turnsOfType('decline').length, 2);
  assert.equal(recorder.calls.length, 0, 'no model was called anywhere in this run');
  assert.equal(synthesisTurn.meta.certaintyCeiling, 'none');
  assert.match(synthesisTurn.text, /No in-scope specialist claims were produced/);
  for (const decline of thread.turnsOfType('decline')) {
    assert.equal(decline.meta.scopeVerdict.rule, 'explicit_exclusion');
    assert.ok(synthesisTurn.cites.turnIds.includes(decline.id));
  }
});

test('scope evaluation rules', () => {
  const scope = {
    statement: 'test scope',
    inScopeTerms: ['risk', 'failure mode'],
    outOfScopeTerms: ['tagline'],
    minInScopeMatches: 1,
  };

  assert.equal(evaluateScope(scope, 'what is the risk here').decision, 'in_scope');
  assert.equal(evaluateScope(scope, 'list the failure modes').decision, 'in_scope', 'multi-word terms match');
  assert.equal(evaluateScope(scope, 'list the risks').decision, 'in_scope', 'simple plurals match');
  assert.equal(evaluateScope(scope, 'write a tagline about risk').rule, 'explicit_exclusion',
    'an exclusion beats an inclusion');
  assert.equal(evaluateScope(scope, 'pick a colour').rule, 'insufficient_scope_evidence');
  assert.equal(evaluateScope(scope, '').rule, 'empty_ask');
  assert.equal(evaluateScope(scope, 'brisket and asterisks').decision, 'out_of_scope',
    'substrings of scope terms do not match');

  const strict = { ...scope, minInScopeMatches: 2 };
  assert.equal(evaluateScope(strict, 'what is the risk').decision, 'out_of_scope');
  assert.equal(evaluateScope(strict, 'what is the risk of this failure mode').decision, 'in_scope');
});

test('the decline text names the rule that produced it', () => {
  const { specialists } = offlineRoster();
  const analyst = specialists.find((s) => s.roleId === 'research-analyst');
  const verdict = evaluateScope(analyst.scope, 'pick a tagline');
  const text = renderDecline(analyst, verdict);
  assert.match(text, /explicit_exclusion/);
  assert.match(text, /No model was called/);
});

test('the ask payload never names the role, so the scope check cannot match itself', () => {
  const { specialists } = offlineRoster();
  const payload = buildAskPayload(createTask(OUT_OF_SCOPE_FOR_BOTH));
  for (const agent of specialists) {
    assert.ok(!payload.includes(agent.roleLabel), `payload must not contain "${agent.roleLabel}"`);
    assert.ok(!payload.includes(agent.roleId), `payload must not contain "${agent.roleId}"`);
    assert.ok(!payload.includes(agent.scope.statement), 'payload must not restate the scope');
  }
  // Sanity: the payload still carries the task itself.
  assert.ok(payload.includes(OUT_OF_SCOPE_FOR_BOTH));
  assert.ok(buildAskPayload(createTask(IN_SCOPE_FOR_BOTH)).includes(IN_SCOPE_FOR_BOTH));
});
