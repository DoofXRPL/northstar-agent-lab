import test from 'node:test';
import assert from 'node:assert/strict';

import { runTask } from '../src/orchestrator.js';
import { TaskThread, createTask } from '../src/domain/thread.js';
import { TURN_TYPES } from '../src/domain/types.js';
import { offlineRoster, recordingProviderFactory, IN_SCOPE_FOR_BOTH, IN_SCOPE_FOR_RISK_ONLY } from './helpers/lab.js';

/**
 * Criterion 6: the thread keys identity by role; model is attached metadata.
 */

async function run(rebind = {}) {
  const { coordinator, specialists } = offlineRoster({ rebind });
  const recorder = recordingProviderFactory();
  const result = await runTask({
    task: IN_SCOPE_FOR_BOTH,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });
  return { ...result, specialists, recorder };
}

test('every turn is spoken by a role', async () => {
  const { thread } = await run();
  for (const turn of thread.turns) {
    assert.ok(turn.speaker.roleId, `${turn.id} has a role id`);
    assert.ok(turn.speaker.roleLabel, `${turn.id} has a role label`);
    assert.ok(TURN_TYPES.includes(turn.type), `${turn.id} uses one of the four turn types`);
  }
  const roles = new Set(thread.turns.map((t) => t.speaker.roleId));
  assert.deepEqual([...roles].sort(), ['coordinator', 'research-analyst', 'risk-reviewer']);
});

test('the model is metadata hanging off the turn, not the speaker', async () => {
  const { thread } = await run();
  for (const turn of thread.turns) {
    assert.ok(!('model' in turn.speaker), 'the speaker record contains no model field');
    if (turn.model) {
      assert.ok(turn.model.providerId && turn.model.model);
      assert.notEqual(turn.model.providerId, turn.speaker.roleId);
    }
  }
  // Coordinator asks and deterministic synthesis carry no model at all, which
  // would be impossible if the thread were keyed by model.
  const asks = thread.turnsOfType('coordinator_ask');
  assert.ok(asks.length > 0);
  for (const ask of asks) assert.equal(ask.model, null);
  assert.equal(thread.turnsOfType('coordinator_synthesis')[0].model, null);
});

test('grouping the thread by role is stable across a rebinding', async () => {
  const baseline = await run();
  const rebound = await run({ 'risk-reviewer': { providerId: 'stub-alpha', model: 'moved-model-v2' } });

  const groupOf = (thread) =>
    ['coordinator', 'research-analyst', 'risk-reviewer'].map((roleId) => [
      roleId,
      thread.turnsByRole(roleId).map((t) => t.type),
    ]);

  assert.deepEqual(groupOf(rebound.thread), groupOf(baseline.thread));
  assert.equal(
    rebound.thread.turnsByRole('risk-reviewer')[0].model.model,
    'moved-model-v2',
    'only the metadata changed',
  );
});

test('a decline is keyed by role too, and still records its unused binding', async () => {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory();
  const { thread } = await runTask({
    task: IN_SCOPE_FOR_RISK_ONLY,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });
  const decline = thread.turnsOfType('decline')[0];
  assert.equal(decline.speaker.roleId, 'research-analyst');
  assert.equal(decline.model.providerId, 'stub-alpha');
  assert.equal(decline.meta.providerInvoked, false);
});

test('the thread rejects turn types and statuses outside the V0 vocabulary', () => {
  const thread = new TaskThread(createTask('a task'));
  assert.throws(
    () => thread.appendTurn({ type: 'plan', speaker: { roleId: 'r', roleLabel: 'R' }, text: 'x' }),
    /Unknown turn type/,
  );
  assert.throws(
    () => thread.appendTurn({ type: 'specialist_answer', speaker: { roleLabel: 'R' }, text: 'x' }),
    /spoken by a role/,
  );
  assert.throws(() => thread.setStatus('thinking'), /Unknown task status/);
  thread.setStatus('waiting');
  assert.equal(thread.status, 'waiting');
});
