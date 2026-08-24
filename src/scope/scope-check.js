/**
 * Role scope evaluation.
 *
 * This is the mechanism that makes a decline something other than a model doing
 * as it was told. The check is deterministic code, it runs on the ask payload
 * BEFORE any provider is constructed, and its verdict is what causes the decline
 * turn to be written. The specialist's model is never consulted about whether the
 * ask is in its lane.
 *
 * Limitations are real and documented in the README: this is lexical matching,
 * not semantic understanding.
 */

/**
 * Build a word-boundary matcher for a scope term.
 * Multi-word terms tolerate arbitrary whitespace; single words tolerate a short
 * inflectional suffix so "migration" matches "migrations" but not "migratory-cat".
 *
 * @param {string} term
 */
function termPattern(term) {
  const cleaned = String(term).trim().toLowerCase();
  const parts = cleaned.split(/\s+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const body = parts.join('[\\s-]+');
  // A short inflectional suffix on the final word, so "migration" matches
  // "migrations" and "failure mode" matches "failure modes".
  return new RegExp(`(?<![\\w-])${body}(?:s|es|ed|ing)?(?![\\w-])`, 'i');
}

/**
 * @param {string[]} terms
 * @param {string} text
 * @returns {string[]} the terms that matched
 */
export function matchTerms(terms, text) {
  const haystack = String(text ?? '');
  return (terms ?? []).filter((term) => termPattern(term).test(haystack));
}

/**
 * @typedef {Object} ScopeVerdict
 * @property {'in_scope'|'out_of_scope'} decision
 * @property {'in_scope'|'explicit_exclusion'|'insufficient_scope_evidence'|'empty_ask'} rule
 * @property {string[]} matchedInScope
 * @property {string[]} matchedOutOfScope
 * @property {number} required
 * @property {string} reason
 */

/**
 * Evaluate an ask payload against a role's scope definition.
 *
 * Evaluated text must be the ask PAYLOAD (the task/facet actually being requested),
 * not the rendered ask turn. The rendered ask quotes the role's own scope statement,
 * which would otherwise match itself and admit everything.
 *
 * @param {import('../domain/types.js').ScopeDefinition} scope
 * @param {string} askPayload
 * @returns {ScopeVerdict}
 */
export function evaluateScope(scope, askPayload) {
  const text = String(askPayload ?? '').trim();
  const required = Math.max(1, Number(scope?.minInScopeMatches ?? 1));

  if (!text) {
    return {
      decision: 'out_of_scope',
      rule: 'empty_ask',
      matchedInScope: [],
      matchedOutOfScope: [],
      required,
      reason: 'The ask was empty, so no in-scope evidence could be found.',
    };
  }

  const matchedOutOfScope = matchTerms(scope?.outOfScopeTerms ?? [], text);
  const matchedInScope = matchTerms(scope?.inScopeTerms ?? [], text);

  if (matchedOutOfScope.length > 0) {
    return {
      decision: 'out_of_scope',
      rule: 'explicit_exclusion',
      matchedInScope,
      matchedOutOfScope,
      required,
      reason:
        `The ask matched this role's explicit exclusions: ${matchedOutOfScope.join(', ')}.`,
    };
  }

  if (matchedInScope.length < required) {
    return {
      decision: 'out_of_scope',
      rule: 'insufficient_scope_evidence',
      matchedInScope,
      matchedOutOfScope,
      required,
      reason:
        `The ask matched ${matchedInScope.length} of the ${required} in-scope term(s) this role requires` +
        (matchedInScope.length ? ` (matched: ${matchedInScope.join(', ')}).` : '.'),
    };
  }

  return {
    decision: 'in_scope',
    rule: 'in_scope',
    matchedInScope,
    matchedOutOfScope,
    required,
    reason: `The ask matched this role's in-scope terms: ${matchedInScope.join(', ')}.`,
  };
}

/**
 * Deterministic decline text. Written by the runtime, not by a model.
 *
 * @param {import('../domain/types.js').Agent} agent
 * @param {ScopeVerdict} verdict
 */
export function renderDecline(agent, verdict) {
  return [
    `${agent.roleLabel} declines this ask: it falls outside the declared scope of role "${agent.roleId}".`,
    `Declared scope: ${agent.scope.statement}`,
    `Scope rule applied: ${verdict.rule}. ${verdict.reason}`,
    `No model was called for this ask; the decline was produced by the scope check, not by the model.`,
  ].join('\n');
}
