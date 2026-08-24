import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withBinding } from '../domain/types.js';

const DEFAULT_CONFIG_URL = new URL('../../agents.config.json', import.meta.url);

/**
 * Load the roster.
 *
 * Role identity (roleId, roleLabel, instructions, scope, authority) and the model
 * binding are separate fields in the config on purpose: `--offline` and `--rebind`
 * only ever replace `binding`, and the loader has no path by which a binding can
 * influence a roleId.
 *
 * @param {Object} [options]
 * @param {string} [options.configPath]
 * @param {boolean} [options.offline]
 * @param {Record<string, {providerId: string, model: string}>} [options.rebind]  roleId -> binding override
 */
export function loadRoster({ configPath, offline = false, rebind = {} } = {}) {
  const path = configPath ?? fileURLToPath(DEFAULT_CONFIG_URL);
  const raw = JSON.parse(readFileSync(path, 'utf8'));

  const specialists = (raw.specialists ?? []).map((spec) => {
    requireFields(spec, ['roleId', 'roleLabel', 'instructions', 'scope', 'binding'], 'specialist');
    requireFields(spec.scope, ['statement', 'inScopeTerms'], `scope for ${spec.roleId}`);

    let binding = spec.binding;
    if (offline) {
      if (!spec.offlineBinding) {
        throw new Error(`Specialist ${spec.roleId} has no offlineBinding; cannot run --offline.`);
      }
      binding = spec.offlineBinding;
    }
    if (rebind[spec.roleId]) binding = { ...binding, ...rebind[spec.roleId] };

    return withBinding(
      Object.freeze({
        roleId: spec.roleId,
        roleLabel: spec.roleLabel,
        instructions: spec.instructions,
        authorityNotes: Object.freeze([...(spec.authorityNotes ?? [])]),
        scope: Object.freeze({
          statement: spec.scope.statement,
          inScopeTerms: Object.freeze([...spec.scope.inScopeTerms]),
          outOfScopeTerms: Object.freeze([...(spec.scope.outOfScopeTerms ?? [])]),
          minInScopeMatches: spec.scope.minInScopeMatches ?? 1,
        }),
        binding,
      }),
      binding,
    );
  });

  const roleIds = specialists.map((s) => s.roleId);
  if (new Set(roleIds).size !== roleIds.length) {
    throw new Error(`Duplicate specialist roleId in roster: ${roleIds.join(', ')}`);
  }

  const coordinator = {
    roleId: raw.coordinator?.roleId ?? 'coordinator',
    roleLabel: raw.coordinator?.roleLabel ?? 'Coordinator',
    synthesisMode: raw.coordinator?.synthesisMode ?? 'deterministic',
    selectorBinding: raw.coordinator?.selectorBinding ?? null,
  };

  return { coordinator, specialists };
}

/**
 * Distinct provider bindings are a V0 requirement, not a nicety: the point of the
 * experiment is two specialists on two bindings in the same task.
 *
 * @param {import('../domain/types.js').Agent[]} specialists
 */
export function assertDistinctBindings(specialists) {
  const keys = specialists.map((s) => `${s.binding.providerId}/${s.binding.model}`);
  if (new Set(keys).size !== keys.length) {
    throw new Error(
      `The two specialists must use different model/provider bindings. Got: ${keys.join(' and ')}.`,
    );
  }
  return true;
}

function requireFields(obj, fields, what) {
  for (const f of fields) {
    if (obj?.[f] === undefined || obj?.[f] === null) {
      throw new Error(`Roster config is missing "${f}" on ${what}.`);
    }
  }
}
