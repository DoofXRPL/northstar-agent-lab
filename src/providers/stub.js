import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Offline stub providers.
 *
 * These exist so the whole V0 mechanism (per-agent bindings, scope gate, decline
 * turns, synthesis grounding) can be run and tested on a laptop with no keys, no
 * network, and no spend. They are NOT models and their text is NOT subject-matter
 * fact; every stub claim is prefixed "[stub]" so it cannot be mistaken for a
 * finding.
 *
 * Two provider ids (stub-alpha, stub-beta) are registered separately so that a
 * single offline task run genuinely exercises two different provider bindings.
 */

const FIXTURE_URL = new URL('../../fixtures/offline-claims.json', import.meta.url);

let fixtureCache = null;
function loadFixtures() {
  if (!fixtureCache) {
    fixtureCache = JSON.parse(readFileSync(fileURLToPath(FIXTURE_URL), 'utf8'));
  }
  return fixtureCache;
}

/**
 * @param {string} providerId
 * @returns {import('./registry.js').ProviderFactory}
 */
export function createStubProviderFactory(providerId) {
  return function createStubProvider(binding) {
    return {
      providerId,
      model: binding.model,
      async complete({ user, context = {} }) {
        if (context.purpose === 'synthesis_selection') {
          return { text: JSON.stringify(stubSelection(context)), meta: { stub: true } };
        }
        return { text: JSON.stringify(stubClaims(context, user, providerId, binding)), meta: { stub: true } };
      },
    };
  };
}

/**
 * Deterministic role-shaped claims: fixture claims for the role, plus one claim
 * that only restates which in-scope terms the ask matched.
 */
function stubClaims(context, user, providerId, binding) {
  const roleId = context.roleId ?? 'unknown-role';
  const fixtures = loadFixtures();
  const claims = Array.isArray(fixtures[roleId]) ? fixtures[roleId].map((c) => ({ ...c })) : [];

  const matched = Array.isArray(context.matchedInScope) ? context.matchedInScope : [];
  claims.push({
    text:
      `[stub] Responding as ${roleId} via offline provider ${providerId}/${binding.model}; ` +
      `the ask matched these in-scope terms: ${matched.length ? matched.join(', ') : 'none recorded'}.`,
    certainty: 'low',
  });

  if (claims.length === 1) {
    claims.unshift({
      text:
        `[stub] No canned fixture exists for role ${roleId}, so this offline run produced no ` +
        `substantive content for it. Treat this run as a mechanism check only.`,
      certainty: 'low',
    });
  }

  return { claims, notes: `offline stub response (${providerId}); user prompt length ${String(user ?? '').length}` };
}

/**
 * Selector-mode stub: groups the offered claim ids by role, in the order offered.
 * Also emits a framing line, which the validator is expected to police.
 */
function stubSelection(context) {
  const offered = Array.isArray(context.offeredClaims) ? context.offeredClaims : [];
  /** @type {Map<string, string[]>} */
  const byRole = new Map();
  for (const claim of offered) {
    if (!byRole.has(claim.roleLabel)) byRole.set(claim.roleLabel, []);
    byRole.get(claim.roleLabel).push(claim.id);
  }
  return {
    sections: [...byRole.entries()].map(([roleLabel, claimIds]) => ({
      heading: `${roleLabel} contribution`,
      claimIds,
    })),
    framing: 'Contributions below are quoted from the cited specialist turns.',
  };
}
