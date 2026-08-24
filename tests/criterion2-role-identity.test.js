import test from 'node:test';
import assert from 'node:assert/strict';

import { withBinding } from '../src/domain/types.js';
import { runTask } from '../src/orchestrator.js';
import { offlineRoster, recordingProviderFactory, IN_SCOPE_FOR_BOTH } from './helpers/lab.js';

/**
 * Criterion 2: changing an agent's model field does not change its role id or label.
 */

test('rebinding an agent preserves every identity field', () => {
  const { specialists } = offlineRoster();
  const before = specialists[0];
  const after = withBinding(before, { providerId: 'stub-beta', model: 'something-else-entirely' });

  assert.equal(after.roleId, before.roleId);
  assert.equal(after.roleLabel, before.roleLabel);
  assert.equal(after.instructions, before.instructions);
  assert.deepEqual(after.scope, before.scope);
  assert.deepEqual(after.authorityNotes, before.authorityNotes);
  assert.notDeepEqual(after.binding, before.binding);
});

test('loading the roster with a rebind changes only the binding', () => {
  const base = offlineRoster().specialists;
  const rebound = offlineRoster({
    rebind: { 'research-analyst': { providerId: 'stub-beta', model: 'rebound-model-v9' } },
  }).specialists;

  assert.deepEqual(
    rebound.map((s) => [s.roleId, s.roleLabel]),
    base.map((s) => [s.roleId, s.roleLabel]),
  );
  assert.equal(rebound[0].binding.providerId, 'stub-beta');
  assert.equal(rebound[0].binding.model, 'rebound-model-v9');
  assert.equal(rebound[0].roleId, 'research-analyst');
  assert.equal(rebound[0].roleLabel, 'Research Analyst');
});

test('two runs on different bindings produce the same role identities in the thread', async () => {
  const runOnce = async (rebind) => {
    const { coordinator, specialists } = offlineRoster({ rebind });
    const recorder = recordingProviderFactory();
    const { thread } = await runTask({
      task: IN_SCOPE_FOR_BOTH,
      specialists,
      coordinator,
      createProvider: recorder.createProvider,
    });
    return thread;
  };

  const baseline = await runOnce({});
  const rebound = await runOnce({ 'research-analyst': { providerId: 'stub-beta', model: 'rebound-model-v9' } });

  const identityOf = (thread) =>
    thread.turns.map((t) => [t.id, t.type, t.speaker.roleId, t.speaker.roleLabel, t.targetRoleId]);

  assert.deepEqual(identityOf(rebound), identityOf(baseline), 'the identity spine of the thread is unchanged');

  const modelOf = (thread) =>
    thread.turnsByRole('research-analyst').map((t) => (t.model ? `${t.model.providerId}/${t.model.model}` : null));
  assert.notDeepEqual(modelOf(rebound), modelOf(baseline), 'only the model metadata moved');
  assert.deepEqual(modelOf(rebound), ['stub-beta/rebound-model-v9']);
});

test('scope behaviour follows the role, not the model', () => {
  const { specialists } = offlineRoster();
  const analyst = specialists.find((s) => s.roleId === 'research-analyst');
  const rebound = withBinding(analyst, { providerId: 'stub-beta', model: 'anything' });
  assert.deepEqual(rebound.scope, analyst.scope);
});
