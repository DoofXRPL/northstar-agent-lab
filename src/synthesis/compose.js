import { minCertainty } from '../domain/types.js';
import { validateSynthesis } from './validate.js';

/**
 * Synthesis composer.
 *
 * The composer is the structural half of "synthesis is bound to its sources".
 * It never writes prose about the subject matter. Every substantive line it
 * emits is a verbatim span of a specialist claim, carried together with the
 * claim id, the turn id, the speaking role, and the model metadata of that turn.
 * The only free text allowed anywhere near it is a heading and a framing line,
 * and those are passed through the validator before they can reach the thread.
 */

/**
 * @typedef {Object} SourceClaim
 * @property {import('../domain/types.js').Claim} claim
 * @property {import('../domain/types.js').Turn} turn
 *
 * @typedef {Object} Selection
 * @property {{heading: string, claimIds: string[]}[]} sections
 * @property {string} [framing]
 */

/**
 * Gather everything a synthesis is allowed to draw on: specialist answer claims
 * and decline turns. Nothing else in the thread is a source.
 *
 * @param {import('../domain/thread.js').TaskThread} thread
 */
export function collectSources(thread) {
  const answerTurns = thread.turnsOfType('specialist_answer');
  const declineTurns = thread.turnsOfType('decline');
  /** @type {SourceClaim[]} */
  const sources = [];
  for (const turn of answerTurns) {
    for (const claim of turn.claims) sources.push({ claim, turn });
  }
  return { sources, answerTurns, declineTurns };
}

/**
 * Deterministic selection: every claim, grouped by the role that produced it,
 * in thread order. This is the default and the fallback.
 *
 * @param {SourceClaim[]} sources
 * @returns {Selection}
 */
export function deterministicSelection(sources) {
  /** @type {Map<string, {heading: string, claimIds: string[]}>} */
  const byRole = new Map();
  for (const { claim, turn } of sources) {
    const key = turn.speaker.roleId;
    if (!byRole.has(key)) {
      byRole.set(key, { heading: `${turn.speaker.roleLabel} contribution`, claimIds: [] });
    }
    byRole.get(key).claimIds.push(claim.id);
  }
  return { sections: [...byRole.values()], framing: '' };
}

const DEFAULT_FRAMING =
  'Composed from the cited specialist turns; no findings added beyond the cited claims.';

/**
 * Render a selection into validated lines.
 *
 * @param {Object} input
 * @param {Selection} input.selection
 * @param {SourceClaim[]} input.sources
 * @param {import('../domain/types.js').Turn[]} input.declineTurns
 * @param {string} input.taskText
 * @param {string[]} input.roleLabels
 * @returns {{lines: import('./validate.js').SynthesisLine[], ceiling: string}}
 */
function renderLines({ selection, sources, declineTurns, taskText, roleLabels }) {
  const byClaimId = new Map(sources.map((s) => [s.claim.id, s]));
  /** @type {import('./validate.js').SynthesisLine[]} */
  const lines = [];

  const citedClaimIds = selection.sections.flatMap((s) => s.claimIds).filter((id) => byClaimId.has(id));
  const ceiling = citedClaimIds.length
    ? citedClaimIds.map((id) => byClaimId.get(id).claim.certainty).reduce((a, b) => minCertainty(a, b))
    : 'none';

  lines.push({ text: 'Coordinator synthesis', kind: 'structural' });

  const framing = (selection.framing ?? '').trim() || DEFAULT_FRAMING;
  lines.push({
    text: framing,
    kind: 'framing',
    claimIds: citedClaimIds,
    turnIds: [
      ...new Set([
        ...citedClaimIds.map((id) => byClaimId.get(id).turn.id),
        ...declineTurns.map((t) => t.id),
      ]),
    ],
  });
  lines.push({ text: '', kind: 'structural' });

  if (citedClaimIds.length === 0) {
    lines.push({
      text: 'No in-scope specialist claims were produced for this task; see the decline turns cited below.',
      kind: 'structural',
    });
    lines.push({ text: '', kind: 'structural' });
  }

  for (const section of selection.sections) {
    const known = section.claimIds.filter((id) => byClaimId.has(id));
    if (known.length === 0) continue;
    const turnIds = [...new Set(known.map((id) => byClaimId.get(id).turn.id))];
    lines.push({
      text: `${section.heading} (turn ${turnIds.join(', turn ')})`,
      kind: 'heading',
      claimIds: known,
      turnIds,
    });
    for (const claimId of known) {
      const { claim, turn } = byClaimId.get(claimId);
      const modelMeta = turn.model ? `${turn.model.providerId}/${turn.model.model}` : 'no model binding recorded';
      lines.push({
        text:
          `  - "${claim.text}"\n` +
          `    [role: ${turn.speaker.roleLabel} (${turn.speaker.roleId}) | turn: ${turn.id} | claim: ${claim.id} | ` +
          `model metadata: ${modelMeta} | certainty as reported: ${claim.certainty}]`,
        kind: 'quote',
        quotedSpan: claim.text,
        claimIds: [claim.id],
        turnIds: [turn.id],
        assertedCertainty: claim.certainty,
      });
    }
    lines.push({ text: '', kind: 'structural' });
  }

  if (declineTurns.length) {
    lines.push({ text: 'Declined asks (recorded as their own turns)', kind: 'structural' });
    for (const turn of declineTurns) {
      const firstLine = turn.text.split('\n')[0];
      lines.push({
        text: `  - turn ${turn.id}: "${firstLine}"`,
        kind: 'quote',
        quotedSpan: firstLine,
        turnIds: [turn.id],
      });
    }
    lines.push({ text: '', kind: 'structural' });
  }

  const uncited = sources.map((s) => s.claim.id).filter((id) => !citedClaimIds.includes(id));
  if (uncited.length) {
    lines.push({
      text: `Claims present in the thread but not cited in this synthesis: ${uncited.join(', ')}.`,
      kind: 'structural',
    });
  }

  lines.push({
    text:
      ceiling === 'none'
        ? 'Certainty ceiling: none. No specialist claims were cited, so this synthesis reports no findings.'
        : `Certainty ceiling across cited claims: ${ceiling} (minimum certainty across the cited claims).`,
    kind: 'structural',
  });

  void taskText;
  void roleLabels;
  return { lines, ceiling };
}

/**
 * Compose, validate, and if necessary repair a synthesis.
 *
 * Repair is deliberately blunt: free text that fails validation is discarded and
 * replaced by the deterministic equivalent. The synthesis that reaches the thread
 * is always one that passed the validator.
 *
 * @param {Object} input
 * @param {Selection} input.selection
 * @param {SourceClaim[]} input.sources
 * @param {import('../domain/types.js').Turn[]} input.declineTurns
 * @param {string} input.taskText
 * @param {string[]} input.roleLabels
 */
export function composeSynthesis({ selection, sources, declineTurns, taskText, roleLabels }) {
  const sourceClaims = sources.map((s) => s.claim);
  const sourceTurns = [
    ...new Map(sources.map((s) => [s.turn.id, { id: s.turn.id, text: s.turn.text }])).values(),
    ...declineTurns.map((t) => ({ id: t.id, text: t.text })),
  ];

  const validateArgs = (lines) => ({ lines, sourceClaims, sourceTurns, taskText, extraVocabulary: roleLabels });

  let repairs = [];
  let current = selection;
  let rendered = renderLines({ selection: current, sources, declineTurns, taskText, roleLabels });
  let report = validateSynthesis(validateArgs(rendered.lines));

  if (!report.ok) {
    // Strip model-authored free text (framing + headings) and retry.
    const offending = new Set(report.violations.map((v) => v.lineIndex));
    const droppedFraming = rendered.lines.some((l, i) => l.kind === 'framing' && offending.has(i));
    const droppedHeadings = rendered.lines.some((l, i) => l.kind === 'heading' && offending.has(i));
    if (droppedFraming) repairs.push({ kind: 'framing', dropped: (current.framing ?? '').trim() });
    if (droppedHeadings) repairs.push({ kind: 'heading', dropped: current.sections.map((s) => s.heading) });

    const safeByRole = deterministicSelection(sources);
    const headingForClaim = new Map();
    for (const section of safeByRole.sections) {
      for (const id of section.claimIds) headingForClaim.set(id, section.heading);
    }
    current = {
      framing: '',
      sections: current.sections.map((s) => ({
        heading: headingForClaim.get(s.claimIds.find((id) => headingForClaim.has(id))) ?? 'Specialist contribution',
        claimIds: s.claimIds,
      })),
    };
    rendered = renderLines({ selection: current, sources, declineTurns, taskText, roleLabels });
    report = validateSynthesis(validateArgs(rendered.lines));
  }

  if (!report.ok) {
    // Last resort: the deterministic, quote-only composition of every claim.
    repairs.push({ kind: 'selection', dropped: 'model selection discarded; fell back to deterministic composition' });
    current = deterministicSelection(sources);
    rendered = renderLines({ selection: current, sources, declineTurns, taskText, roleLabels });
    report = validateSynthesis(validateArgs(rendered.lines));
  }

  if (!report.ok) {
    throw new Error(
      `Deterministic synthesis failed its own grounding validator; refusing to append. Violations: ${JSON.stringify(
        report.violations,
      )}`,
    );
  }

  const text = rendered.lines.map((l) => l.text).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const citedClaimIds = [...new Set(rendered.lines.flatMap((l) => l.claimIds ?? []))];
  const citedTurnIds = [
    ...new Set([...rendered.lines.flatMap((l) => l.turnIds ?? []), ...declineTurns.map((t) => t.id)]),
  ];

  return {
    text,
    lines: rendered.lines,
    ceiling: rendered.ceiling,
    validation: {
      ok: report.ok,
      checkedLines: report.checkedLines,
      violations: report.violations,
      repairs,
    },
    cites: { claimIds: citedClaimIds, turnIds: citedTurnIds },
  };
}
