/**
 * Conceptual data model for Northstar Labs V0.
 *
 * The invariant this file exists to protect: a Turn is spoken by a ROLE.
 * The model binding travels as metadata hanging off the turn, never as the
 * speaker. Nothing in the system is allowed to key a turn by model.
 *
 * @typedef {Object} ModelBinding
 * @property {string} providerId  Adapter id, e.g. "openai", "anthropic", "stub-alpha".
 * @property {string} model       Vendor model id, e.g. "gpt-4o-mini".
 * @property {string} [apiKeyEnv] Env var holding the credential for this binding.
 * @property {number} [temperature]
 *
 * @typedef {Object} ScopeDefinition
 * @property {string} statement            Human-readable scope, shown in asks.
 * @property {string[]} inScopeTerms       Terms that admit an ask into the role.
 * @property {string[]} outOfScopeTerms    Terms that force a decline.
 * @property {number} minInScopeMatches    How many in-scope terms are required.
 *
 * @typedef {Object} Agent
 * @property {string} roleId          Stable identity. Never derived from the model.
 * @property {string} roleLabel       Display name. Never derived from the model.
 * @property {string} instructions    Role prompt profile.
 * @property {ScopeDefinition} scope  Machine-evaluable scope definition.
 * @property {string[]} authorityNotes What this role may and may not decide.
 * @property {ModelBinding} binding   Swappable. Changing it must not touch roleId.
 *
 * @typedef {'coordinator_ask'|'specialist_answer'|'decline'|'coordinator_synthesis'} TurnType
 *
 * @typedef {'low'|'moderate'|'high'} Certainty
 *
 * @typedef {Object} Claim
 * @property {string} id         "<turnId>.c<n>"
 * @property {string} turnId
 * @property {string} roleId
 * @property {string} text       Verbatim specialist text. Synthesis may only quote this.
 * @property {Certainty} certainty
 *
 * @typedef {Object} Speaker
 * @property {string} roleId
 * @property {string} roleLabel
 *
 * @typedef {Object} Turn
 * @property {string} id
 * @property {string} taskId
 * @property {number} seq
 * @property {TurnType} type
 * @property {Speaker} speaker            The role. This is the author of record.
 * @property {string|null} targetRoleId   Set on coordinator asks.
 * @property {ModelBinding|null} model    Metadata only.
 * @property {string} text
 * @property {Claim[]} claims
 * @property {{turnIds: string[], claimIds: string[]}} cites
 * @property {Object} meta
 * @property {string} contentHash
 */

/** The only turn types V0 recognises. */
export const TURN_TYPES = Object.freeze([
  'coordinator_ask',
  'specialist_answer',
  'decline',
  'coordinator_synthesis',
]);

/** The only task statuses V0 recognises. */
export const TASK_STATUSES = Object.freeze(['working', 'waiting']);

/** Ordered certainty lattice. Synthesis may move down it, never up. */
export const CERTAINTY_ORDER = Object.freeze(['low', 'moderate', 'high']);

/**
 * @param {unknown} value
 * @returns {import('./types.js').Certainty}
 */
export function normalizeCertainty(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'high') return 'high';
  if (v === 'moderate' || v === 'medium' || v === 'med') return 'moderate';
  return 'low';
}

/**
 * @param {import('./types.js').Certainty} a
 * @param {import('./types.js').Certainty} b
 */
export function minCertainty(a, b) {
  return CERTAINTY_ORDER.indexOf(a) <= CERTAINTY_ORDER.indexOf(b) ? a : b;
}

/**
 * @param {import('./types.js').Certainty} a
 * @param {import('./types.js').Certainty} b
 */
export function certaintyExceeds(a, b) {
  return CERTAINTY_ORDER.indexOf(a) > CERTAINTY_ORDER.indexOf(b);
}

/**
 * Rebind an agent to a different model/provider without touching its identity.
 * Returned agent is a new frozen object: roleId, roleLabel, instructions, scope
 * and authority notes are carried through unchanged.
 *
 * @param {Agent} agent
 * @param {ModelBinding} binding
 * @returns {Agent}
 */
export function withBinding(agent, binding) {
  return Object.freeze({
    ...agent,
    binding: Object.freeze({ ...binding }),
  });
}
