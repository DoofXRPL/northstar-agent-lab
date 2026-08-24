import { collectSources, composeSynthesis, deterministicSelection } from '../synthesis/compose.js';
import { createProvider as defaultCreateProvider } from '../providers/registry.js';

/**
 * Coordinator.
 *
 * Deliberately the simplest thing that works: the default coordinator calls no
 * model at all. It templates one visible ask per specialist and then composes a
 * synthesis out of the claims the specialists produced. It is not part of the
 * Agent-is-not-Model experiment, and keeping it deterministic means a live run
 * needs exactly two credentials, one per specialist.
 *
 * An optional "selector" mode lets a model participate in synthesis, but only by
 * choosing which claim ids to include and in what order. The rendered text is
 * still assembled from verbatim claim spans by the composer and still has to pass
 * the validator, so selector mode cannot introduce a finding either.
 */

export const COORDINATOR_SPEAKER = Object.freeze({ roleId: 'coordinator', roleLabel: 'Coordinator' });

/**
 * The ask payload is both what the specialist's model receives and what the scope
 * check evaluates. Those are deliberately the same string.
 *
 * It must not contain the role's label, role id, or scope statement. A lexical
 * scope check run over text that names the role would match the role's own words
 * and admit every ask, which would quietly turn the scope gate into a no-op. The
 * specialist learns which role it is from its system prompt, not from the ask.
 *
 * @param {{taskId: string, text: string}} task
 */
export function buildAskPayload(task) {
  return `${task.text}\n\n(Contribute only the part of this that falls inside your own declared remit.)`;
}

/**
 * @param {import('../domain/thread.js').TaskThread} thread
 * @param {{taskId: string, text: string}} task
 * @param {import('../domain/types.js').Agent[]} specialists
 */
export function issueAsks(thread, task, specialists) {
  return specialists.map((agent) => {
    const payload = buildAskPayload(task);
    const turn = thread.appendTurn({
      type: 'coordinator_ask',
      speaker: COORDINATOR_SPEAKER,
      targetRoleId: agent.roleId,
      model: null,
      text:
        `Ask to ${agent.roleLabel} (role id: ${agent.roleId}).\n` +
        `Declared scope for this role: ${agent.scope.statement}\n` +
        `Task: ${task.text}`,
      meta: { askPayload: payload, targetRoleId: agent.roleId },
    });
    return { agent, turn, payload };
  });
}

/**
 * Ask a model to select and order claim ids. It is given ids and text only; it
 * cannot return prose that becomes a finding, because the composer ignores any
 * text it returns other than headings and one framing line.
 *
 * @param {Object} input
 * @param {import('../synthesis/compose.js').SourceClaim[]} input.sources
 * @param {import('../domain/types.js').ModelBinding} input.binding
 * @param {string} input.taskText
 * @param {Object} [input.providerOptions]
 * @param {typeof defaultCreateProvider} [input.createProvider]
 */
async function selectWithModel({ sources, binding, taskText, providerOptions = {}, createProvider = defaultCreateProvider }) {
  const offered = sources.map(({ claim, turn }) => ({
    id: claim.id,
    turnId: turn.id,
    roleId: turn.speaker.roleId,
    roleLabel: turn.speaker.roleLabel,
    certainty: claim.certainty,
    text: claim.text,
  }));

  const provider = createProvider(binding, providerOptions);
  const response = await provider.complete({
    system: [
      'You are the coordinator of a role-first task thread.',
      'You may ONLY select and order existing claim ids. You cannot write findings:',
      'the rendered synthesis is assembled from the verbatim claim text by code.',
      'Respond with a single JSON object:',
      '{"sections":[{"heading":"<short heading>","claimIds":["<claim id>"]}],"framing":"<one optional sentence>"}',
    ].join('\n'),
    user: JSON.stringify({ task: taskText, claims: offered }, null, 2),
    context: { purpose: 'synthesis_selection', offeredClaims: offered, taskText },
  });

  try {
    const text = String(response.text ?? '');
    const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    const sections = (Array.isArray(parsed?.sections) ? parsed.sections : [])
      .map((s) => ({
        heading: String(s?.heading ?? 'Specialist contribution').slice(0, 120),
        claimIds: (Array.isArray(s?.claimIds) ? s.claimIds : []).map(String),
      }))
      .filter((s) => s.claimIds.length);
    if (!sections.length) return { selection: deterministicSelection(sources), selectorFallback: 'empty_selection' };
    return {
      selection: { sections, framing: String(parsed?.framing ?? '').slice(0, 300) },
      selectorFallback: null,
    };
  } catch {
    return { selection: deterministicSelection(sources), selectorFallback: 'unparseable_selection' };
  }
}

/**
 * Compose the synthesis turn and append it.
 *
 * @param {Object} input
 * @param {import('../domain/thread.js').TaskThread} input.thread
 * @param {{taskId: string, text: string}} input.task
 * @param {import('../domain/types.js').Agent[]} input.specialists
 * @param {'deterministic'|'selector'} [input.mode]
 * @param {import('../domain/types.js').ModelBinding} [input.selectorBinding]
 * @param {Object} [input.providerOptions]
 * @param {typeof defaultCreateProvider} [input.createProvider]
 */
export async function synthesize({
  thread,
  task,
  specialists,
  mode = 'deterministic',
  selectorBinding = null,
  providerOptions = {},
  createProvider = defaultCreateProvider,
}) {
  const { sources, declineTurns } = collectSources(thread);
  const roleLabels = specialists.flatMap((a) => [a.roleLabel, a.roleId]);

  let selection = deterministicSelection(sources);
  let selectorFallback = null;
  if (mode === 'selector' && sources.length) {
    if (!selectorBinding) throw new Error('Selector synthesis mode requires a coordinator selectorBinding.');
    const result = await selectWithModel({
      sources,
      binding: selectorBinding,
      taskText: task.text,
      providerOptions,
      createProvider,
    });
    selection = result.selection;
    selectorFallback = result.selectorFallback;
  }

  const composed = composeSynthesis({
    selection,
    sources,
    declineTurns,
    taskText: task.text,
    roleLabels,
  });

  return thread.appendTurn({
    type: 'coordinator_synthesis',
    speaker: COORDINATOR_SPEAKER,
    model: mode === 'selector' ? selectorBinding : null,
    text: composed.text,
    cites: composed.cites,
    meta: {
      synthesisMode: mode,
      selectorFallback,
      certaintyCeiling: composed.ceiling,
      validation: composed.validation,
      sourceClaimIds: sources.map((s) => s.claim.id),
      sourceTurnIds: [...new Set(sources.map((s) => s.turn.id))],
      declineTurnIds: declineTurns.map((t) => t.id),
    },
  });
}
