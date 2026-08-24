import { evaluateScope, renderDecline } from '../scope/scope-check.js';
import { createProvider as defaultCreateProvider } from '../providers/registry.js';
import { normalizeCertainty } from '../domain/types.js';

const MAX_CLAIMS = 8;
const MAX_CLAIM_CHARS = 800;

/**
 * Prompt profile for a specialist. The scope statement appears here too, but the
 * prompt is NOT what enforces scope: by the time this function is reached, the
 * scope check has already passed. The prompt only shapes the answer.
 *
 * @param {import('../domain/types.js').Agent} agent
 */
export function buildSystemPrompt(agent) {
  return [
    `You are ${agent.roleLabel} (role id: ${agent.roleId}) in a multi-role task thread.`,
    ``,
    `Role instructions: ${agent.instructions}`,
    `Declared scope: ${agent.scope.statement}`,
    `Authority: ${agent.authorityNotes.join(' ')}`,
    ``,
    `Answer only from your role. You are one of several roles; another role is handling the rest.`,
    `Do not speculate beyond what you can support, and do not restate the question.`,
    ``,
    `Respond with a single JSON object and nothing else:`,
    `{"claims":[{"text":"<one self-contained statement>","certainty":"low|moderate|high"}]}`,
    ``,
    `Rules for claims:`,
    `- Each claim must stand alone. The coordinator will quote it verbatim and attribute it to your role.`,
    `- Certainty "high" means you would defend the claim without further checking.`,
    `- Certainty "low" means you are reporting something unverified. Say so inside the claim text.`,
    `- At most ${MAX_CLAIMS} claims.`,
  ].join('\n');
}

/**
 * Parse a specialist response into claims.
 * A response that will not parse is preserved whole as a single low-certainty
 * claim rather than dropped, so nothing the specialist said is silently lost.
 *
 * @param {string} raw
 */
export function parseSpecialistResponse(raw) {
  const text = String(raw ?? '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      const claims = Array.isArray(parsed?.claims) ? parsed.claims : null;
      if (claims && claims.length) {
        const normalized = claims
          .map((c) => ({
            text: String(c?.text ?? '').trim().slice(0, MAX_CLAIM_CHARS),
            certainty: normalizeCertainty(c?.certainty),
          }))
          .filter((c) => c.text.length > 0)
          .slice(0, MAX_CLAIMS);
        if (normalized.length) return { claims: normalized, parseFallback: false, notes: parsed?.notes ?? null };
      }
    } catch {
      // fall through to the preserve-whole path
    }
  }
  return {
    claims: text
      ? [{ text: text.slice(0, MAX_CLAIM_CHARS), certainty: 'low' }]
      : [{ text: '(the model returned an empty response)', certainty: 'low' }],
    parseFallback: true,
    notes: null,
  };
}

/**
 * Produce one specialist's turn draft for one ask.
 *
 * Two properties are structural here rather than prompted:
 *
 *  - Scope. The scope check runs first, on the ask payload, in ordinary code.
 *    If it fails, this function returns a decline draft and never constructs a
 *    provider. A decline is the runtime refusing the handoff, not a model
 *    choosing to stay in its lane.
 *
 *  - Isolation. This function is given the agent and its own ask, and nothing
 *    else. It has no access to the thread, so it cannot see or be influenced by
 *    what the other specialist said.
 *
 * @param {Object} input
 * @param {import('../domain/types.js').Agent} input.agent
 * @param {{turn: import('../domain/types.js').Turn, payload: string}} input.ask
 * @param {Object} [input.providerOptions]
 * @param {typeof defaultCreateProvider} [input.createProvider]
 */
export async function prepareSpecialistTurn({
  agent,
  ask,
  providerOptions = {},
  createProvider = defaultCreateProvider,
}) {
  const verdict = evaluateScope(agent.scope, ask.payload);

  if (verdict.decision === 'out_of_scope') {
    return {
      providerInvoked: false,
      verdict,
      draft: {
        type: 'decline',
        speaker: { roleId: agent.roleId, roleLabel: agent.roleLabel },
        // The binding is still recorded as metadata: this role has a model, it
        // just was not consulted.
        model: agent.binding,
        text: renderDecline(agent, verdict),
        cites: { turnIds: [ask.turn.id] },
        meta: {
          scopeVerdict: verdict,
          providerInvoked: false,
          declineSource: 'scope_check',
          respondsToTurnId: ask.turn.id,
        },
      },
    };
  }

  // One provider instance, constructed here, for this binding only.
  const provider = createProvider(agent.binding, providerOptions);
  const response = await provider.complete({
    system: buildSystemPrompt(agent),
    user: ask.payload,
    context: {
      purpose: 'specialist_answer',
      roleId: agent.roleId,
      roleLabel: agent.roleLabel,
      matchedInScope: verdict.matchedInScope,
    },
  });

  const parsed = parseSpecialistResponse(response.text);
  return {
    providerInvoked: true,
    verdict,
    draft: {
      type: 'specialist_answer',
      speaker: { roleId: agent.roleId, roleLabel: agent.roleLabel },
      model: agent.binding,
      text: parsed.claims.map((c, i) => `(${i + 1}) [${c.certainty}] ${c.text}`).join('\n'),
      claims: parsed.claims,
      cites: { turnIds: [ask.turn.id] },
      meta: {
        scopeVerdict: verdict,
        providerInvoked: true,
        providerId: provider.providerId,
        model: provider.model,
        parseFallback: parsed.parseFallback,
        respondsToTurnId: ask.turn.id,
      },
    },
  };
}

/**
 * Convenience wrapper: prepare a turn and append it to the thread.
 *
 * @param {Object} input
 * @param {import('../domain/types.js').Agent} input.agent
 * @param {{turn: import('../domain/types.js').Turn, payload: string}} input.ask
 * @param {import('../domain/thread.js').TaskThread} input.thread
 * @param {Object} [input.providerOptions]
 * @param {typeof defaultCreateProvider} [input.createProvider]
 */
export async function runSpecialist({ agent, ask, thread, providerOptions = {}, createProvider = defaultCreateProvider }) {
  const prepared = await prepareSpecialistTurn({ agent, ask, providerOptions, createProvider });
  const turn = thread.appendTurn(prepared.draft);
  return { turn, providerInvoked: prepared.providerInvoked, verdict: prepared.verdict };
}
