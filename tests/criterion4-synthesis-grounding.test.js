import test from 'node:test';
import assert from 'node:assert/strict';

import { validateSynthesis, impliedCertainty, contentTokens } from '../src/synthesis/validate.js';
import { runTask } from '../src/orchestrator.js';
import { offlineRoster, recordingProviderFactory, IN_SCOPE_FOR_BOTH } from './helpers/lab.js';

/**
 * Criterion 4: synthesis output does not add findings or raise certainty beyond
 * the cited specialist turns.
 *
 * Two halves are tested here. First, that the validator actually catches the
 * failures it claims to catch (an adversarial synthesis is rejected). Second,
 * that the pipeline cannot get an ungrounded line into the thread even when the
 * model driving selector-mode synthesis tries to insert one.
 */

const CLAIMS = [
  { id: 't3.c1', turnId: 't3', roleId: 'research-analyst', text: 'Two of the four vendors document a rotation window.', certainty: 'moderate' },
  { id: 't3.c2', turnId: 't3', roleId: 'research-analyst', text: 'We did not verify the reported breach count.', certainty: 'low' },
];

const baseArgs = (lines) => ({
  lines,
  sourceClaims: CLAIMS,
  sourceTurns: [{ id: 't3', text: CLAIMS.map((c) => c.text).join('\n') }],
  taskText: 'Assess vendor key rotation guidance.',
  extraVocabulary: ['Research Analyst', 'research-analyst'],
});

test('a grounded, correctly hedged line passes', () => {
  const report = validateSynthesis(
    baseArgs([
      { text: 'Two of the four vendors document a rotation window.', kind: 'quote', quotedSpan: CLAIMS[0].text, claimIds: ['t3.c1'], turnIds: ['t3'] },
      { text: 'Research Analyst contribution (turn t3)', kind: 'heading', claimIds: ['t3.c1'], turnIds: ['t3'] },
    ]),
  );
  assert.equal(report.ok, true, JSON.stringify(report.violations));
});

test('a line that introduces a fact absent from the cited claims is rejected', () => {
  const report = validateSynthesis(
    baseArgs([
      {
        text: 'Across the industry, 63 percent of teams rotate keys quarterly.',
        kind: 'framing',
        claimIds: ['t3.c1'],
        turnIds: ['t3'],
      },
    ]),
  );
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.code === 'unsupported_token'));
  assert.match(report.violations[0].detail, /63/);
});

test('a line that raises certainty above its cited source is rejected', () => {
  const report = validateSynthesis(
    baseArgs([
      {
        text: 'The cited turns conclusively prove the rotation window claim.',
        kind: 'framing',
        claimIds: ['t3.c2'],
        turnIds: ['t3'],
      },
    ]),
  );
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.code === 'certainty_escalation'));
});

test('an annotation cannot label a claim as firmer than the specialist reported', () => {
  const report = validateSynthesis(
    baseArgs([
      {
        text: 'We did not verify the reported breach count.',
        kind: 'quote',
        quotedSpan: CLAIMS[1].text,
        claimIds: ['t3.c2'],
        turnIds: ['t3'],
        assertedCertainty: 'high',
      },
    ]),
  );
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.code === 'certainty_escalation'));
});

test('a fabricated quote is rejected even when it cites a real claim', () => {
  const report = validateSynthesis(
    baseArgs([
      {
        text: '"All four vendors document a rotation window."',
        kind: 'quote',
        quotedSpan: 'All four vendors document a rotation window.',
        claimIds: ['t3.c1'],
        turnIds: ['t3'],
      },
    ]),
  );
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.code === 'unverified_quote'));
});

test('an uncited line is rejected, and an unknown citation is rejected', () => {
  const uncited = validateSynthesis(baseArgs([{ text: 'Vendors document rotation windows.', kind: 'framing' }]));
  assert.ok(uncited.violations.some((v) => v.code === 'uncited_line'));

  const unknown = validateSynthesis(
    baseArgs([{ text: 'Research Analyst contribution', kind: 'heading', claimIds: ['t9.c9'] }]),
  );
  assert.ok(unknown.violations.some((v) => v.code === 'unknown_citation'));
});

test('restating low-certainty source content without a hedge is rejected', () => {
  const report = validateSynthesis(
    baseArgs([
      { text: 'The reported breach count is verified.', kind: 'framing', claimIds: ['t3.c2'], turnIds: ['t3'] },
    ]),
  );
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.code === 'missing_hedge' || v.code === 'unsupported_token'));
});

test('the certainty ceiling is the minimum across cited claims, never the maximum', () => {
  const report = validateSynthesis(baseArgs([{ text: 'Coordinator synthesis', kind: 'structural' }]));
  assert.equal(report.ceiling, 'low');
  assert.equal(impliedCertainty('this definitely happened').level, 'high');
  assert.equal(impliedCertainty('this likely happened').level, 'moderate');
  assert.equal(impliedCertainty('this may have happened').level, 'low');
  assert.ok(contentTokens('the vendor rotated keys').includes('vendor'));
});

test('an end-to-end synthesis passes its own validator and adds nothing', async () => {
  const { coordinator, specialists } = offlineRoster();
  const recorder = recordingProviderFactory({
    byRole: {
      'research-analyst': { claims: [{ text: 'Vendor guidance is inconsistent.', certainty: 'moderate' }] },
      'risk-reviewer': { claims: [{ text: 'A stolen laptop exposes every key at once.', certainty: 'low' }] },
    },
  });

  const { thread, synthesisTurn } = await runTask({
    task: IN_SCOPE_FOR_BOTH,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });

  assert.equal(synthesisTurn.meta.validation.ok, true, JSON.stringify(synthesisTurn.meta.validation.violations));
  assert.equal(synthesisTurn.meta.certaintyCeiling, 'low', 'the moderate claim does not lift the ceiling');

  // Independent check on the appended text itself: remove every verbatim claim
  // span and confirm that what the coordinator wrote around them contains no
  // content of its own beyond structure, attribution, and the task.
  const sourceClaims = thread.claims();
  let residue = synthesisTurn.text;
  for (const claim of sourceClaims) residue = residue.split(claim.text).join(' ');
  for (const claim of sourceClaims) {
    assert.ok(!residue.includes(claim.text), 'each claim appears exactly once and was removed');
  }

  const rerun = validateSynthesis({
    lines: [{ text: residue, kind: 'structural' }],
    sourceClaims,
    sourceTurns: thread.turns.map((t) => ({ id: t.id, text: t.text })),
    taskText: IN_SCOPE_FOR_BOTH,
    extraVocabulary: specialists.flatMap((s) => [s.roleLabel, s.roleId, s.binding.providerId, s.binding.model]),
  });
  assert.equal(rerun.ok, true, `coordinator prose added content: ${JSON.stringify(rerun.violations)}`);
});

test('selector-mode synthesis discards free text the model tries to smuggle in', async () => {
  const { coordinator, specialists } = offlineRoster();
  coordinator.synthesisMode = 'selector';
  coordinator.selectorBinding = { providerId: 'stub-alpha', model: 'selector-under-test' };

  const recorder = recordingProviderFactory({
    byRole: {
      'research-analyst': { claims: [{ text: 'Vendor guidance is inconsistent.', certainty: 'low' }] },
      'risk-reviewer': { claims: [{ text: 'A stolen laptop exposes every key at once.', certainty: 'low' }] },
    },
    selection: (context) => ({
      sections: [
        {
          heading: 'Confirmed exposure of 41,000 customer records',
          claimIds: context.offeredClaims.map((c) => c.id),
        },
      ],
      framing: 'Both specialists definitively confirm that every laptop in the fleet is already compromised.',
    }),
  });

  const { synthesisTurn } = await runTask({
    task: IN_SCOPE_FOR_BOTH,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });

  assert.equal(synthesisTurn.meta.synthesisMode, 'selector');
  assert.ok(recorder.calls.some((c) => c.purpose === 'synthesis_selection'), 'the selector model really was asked');

  assert.ok(!synthesisTurn.text.includes('41,000'), 'the invented figure never reaches the thread');
  assert.ok(!synthesisTurn.text.toLowerCase().includes('definitively'), 'the certainty escalation is dropped');
  assert.ok(!synthesisTurn.text.toLowerCase().includes('already compromised'));
  assert.ok(synthesisTurn.meta.validation.repairs.length > 0, 'the repair is recorded rather than hidden');
  assert.equal(synthesisTurn.meta.validation.ok, true);

  // The claims the selector legitimately chose are still present and verbatim.
  assert.ok(synthesisTurn.text.includes('Vendor guidance is inconsistent.'));
  assert.ok(synthesisTurn.text.includes('A stolen laptop exposes every key at once.'));
});

test('claims the coordinator leaves out are disclosed rather than dropped silently', async () => {
  const { coordinator, specialists } = offlineRoster();
  coordinator.synthesisMode = 'selector';
  coordinator.selectorBinding = { providerId: 'stub-alpha', model: 'selector-under-test' };

  const recorder = recordingProviderFactory({
    byRole: {
      'research-analyst': {
        claims: [
          { text: 'Vendor guidance is inconsistent.', certainty: 'low' },
          { text: 'The rotation interval was not stated anywhere we looked.', certainty: 'low' },
        ],
      },
      'risk-reviewer': { claims: [{ text: 'A stolen laptop exposes every key at once.', certainty: 'low' }] },
    },
    selection: (context) => ({
      sections: [{ heading: 'Specialist contribution', claimIds: [context.offeredClaims[0].id] }],
      framing: '',
    }),
  });

  const { synthesisTurn } = await runTask({
    task: IN_SCOPE_FOR_BOTH,
    specialists,
    coordinator,
    createProvider: recorder.createProvider,
  });

  assert.match(synthesisTurn.text, /not cited in this synthesis: t3\.c2, t4\.c1/);
  assert.ok(synthesisTurn.meta.sourceClaimIds.includes('t3.c2'), 'the uncited claim is still a recorded source');
});
