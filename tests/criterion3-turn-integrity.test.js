import test from 'node:test';
import assert from 'node:assert/strict';

import { TaskThread, createTask, hashTurn } from '../src/domain/thread.js';
import { issueAsks, synthesize } from '../src/agents/coordinator.js';
import { runSpecialist } from '../src/agents/specialist.js';
import { offlineRoster, recordingProviderFactory, IN_SCOPE_FOR_BOTH, IN_SCOPE_FOR_RISK_ONLY } from './helpers/lab.js';

/**
 * Criterion 3: each specialist turn is stored as that role's text and is still
 * present, unchanged, after synthesis.
 */

async function runUpToSynthesis(taskText) {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory({
    byRole: {
      'research-analyst': {
        claims: [
          { text: 'The published guidance is inconsistent across vendors.', certainty: 'moderate' },
          { text: 'No primary source was retrieved for the incident figure.', certainty: 'low' },
        ],
      },
      'risk-reviewer': {
        claims: [{ text: 'Loss of the laptop exposes every key in the file at once.', certainty: 'moderate' }],
      },
    },
  });

  const task = createTask(taskText);
  const thread = new TaskThread(task);
  const asks = issueAsks(thread, task, specialists);
  for (const ask of asks) {
    await runSpecialist({ agent: ask.agent, ask, thread, createProvider: recorder.createProvider });
  }

  const before = thread.turns.map((t) => ({ id: t.id, text: t.text, hash: t.contentHash, claims: t.claims.map((c) => c.text) }));
  const synthesisTurn = await synthesize({ thread, task, specialists, createProvider: recorder.createProvider });
  return { thread, before, synthesisTurn, specialists, coordinator };
}

test('specialist turns survive synthesis byte for byte', async () => {
  const { thread, before } = await runUpToSynthesis(IN_SCOPE_FOR_BOTH);

  for (const snapshot of before) {
    const turn = thread.getTurn(snapshot.id);
    assert.ok(turn, `turn ${snapshot.id} is still in the thread`);
    assert.equal(turn.text, snapshot.text);
    assert.equal(turn.contentHash, snapshot.hash);
    assert.deepEqual(turn.claims.map((c) => c.text), snapshot.claims);
  }

  const integrity = thread.verifyIntegrity();
  assert.equal(integrity.ok, true, `hash mismatches: ${integrity.mismatches.join(', ')}`);
});

test('every specialist claim is quoted verbatim in the synthesis and attributed to its role', async () => {
  const { thread, synthesisTurn } = await runUpToSynthesis(IN_SCOPE_FOR_BOTH);

  for (const turn of thread.turnsOfType('specialist_answer')) {
    for (const claim of turn.claims) {
      assert.ok(synthesisTurn.text.includes(claim.text), `synthesis quotes ${claim.id} verbatim`);
      assert.ok(synthesisTurn.text.includes(claim.id), `synthesis cites the claim id ${claim.id}`);
      assert.ok(synthesisTurn.cites.claimIds.includes(claim.id), 'synthesis turn records the citation');
    }
    assert.ok(synthesisTurn.text.includes(turn.speaker.roleLabel), 'the contributing role is named');
    assert.ok(synthesisTurn.cites.turnIds.includes(turn.id), 'the contributing turn id is cited');
  }
});

test('a decline turn also survives synthesis and is cited by it', async () => {
  const { thread, synthesisTurn } = await runUpToSynthesis(IN_SCOPE_FOR_RISK_ONLY);
  const declines = thread.turnsOfType('decline');
  assert.equal(declines.length, 1);
  assert.equal(declines[0].speaker.roleId, 'research-analyst');
  assert.ok(synthesisTurn.cites.turnIds.includes(declines[0].id));
  assert.equal(thread.getTurn(declines[0].id).text, declines[0].text);
});

test('the thread is append-only: turns are frozen and cannot be replaced', () => {
  const task = createTask('a task');
  const thread = new TaskThread(task);
  const turn = thread.appendTurn({
    type: 'specialist_answer',
    speaker: { roleId: 'r', roleLabel: 'R' },
    text: 'original',
    claims: [{ text: 'claim one', certainty: 'low' }],
  });

  assert.throws(() => { turn.text = 'rewritten'; }, TypeError);
  assert.throws(() => { turn.claims[0].text = 'rewritten'; }, TypeError);
  assert.throws(() => { thread.turns[0] = null; }, TypeError);
  assert.equal(typeof thread.updateTurn, 'undefined', 'there is no update path');
  assert.equal(typeof thread.deleteTurn, 'undefined', 'there is no delete path');

  assert.equal(thread.getTurn('t1').text, 'original');
  assert.equal(hashTurn(thread.getTurn('t1')), turn.contentHash);
});

test('turn hashes detect tampering', () => {
  const thread = new TaskThread(createTask('a task'));
  thread.appendTurn({ type: 'specialist_answer', speaker: { roleId: 'r', roleLabel: 'R' }, text: 'original' });
  // Reach past the public API on purpose, to prove the check would catch a rewrite.
  const stored = thread._turns[0];
  thread._turns[0] = { ...stored, text: 'rewritten by something that should not exist' };
  const integrity = thread.verifyIntegrity();
  assert.equal(integrity.ok, false);
  assert.deepEqual(integrity.mismatches, ['t1']);
});
