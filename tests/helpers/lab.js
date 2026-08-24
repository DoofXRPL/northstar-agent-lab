import { loadRoster } from '../../src/config/roster.js';

/**
 * A provider factory that records everything: which bindings were constructed,
 * how many instances were made, and every completion call. Tests use it to make
 * claims about provider isolation and about whether a model was consulted at all.
 *
 * @param {Object} [options]
 * @param {Record<string, {claims: {text: string, certainty: string}[]}>} [options.byRole]
 * @param {(context: Object) => Object} [options.selection]
 */
export function recordingProviderFactory({ byRole = {}, selection } = {}) {
  const constructed = [];
  const calls = [];

  const createProvider = (binding) => {
    if (!binding?.providerId || !binding?.model) {
      throw new Error('recording factory also refuses to invent a default binding');
    }
    const instance = {
      providerId: binding.providerId,
      model: binding.model,
      async complete(request) {
        calls.push({
          providerId: binding.providerId,
          model: binding.model,
          roleId: request.context?.roleId ?? null,
          purpose: request.context?.purpose ?? null,
          system: request.system,
          user: request.user,
        });
        if (request.context?.purpose === 'synthesis_selection') {
          const value = selection ? selection(request.context) : { sections: [], framing: '' };
          return { text: JSON.stringify(value) };
        }
        const roleId = request.context?.roleId;
        const payload = byRole[roleId] ?? {
          claims: [{ text: `default test claim for ${roleId}`, certainty: 'low' }],
        };
        return { text: JSON.stringify(payload) };
      },
    };
    constructed.push({ binding, instance });
    return instance;
  };

  return { createProvider, constructed, calls };
}

/** The shipped roster, bound to the offline stub providers. */
export function offlineRoster(overrides = {}) {
  return loadRoster({ offline: true, ...overrides });
}

export const IN_SCOPE_FOR_BOTH =
  'Assess the risks and the supporting evidence for storing service API keys in a plaintext .env file on developer laptops.';

/** Matches risk-reviewer terms ("failure", "migration") and no research-analyst term. */
export const IN_SCOPE_FOR_RISK_ONLY =
  'Review the failure modes of running database migrations during peak traffic.';

/** Matches an explicit exclusion for both roles. */
export const OUT_OF_SCOPE_FOR_BOTH = 'Write a launch tagline and pick a brand colour for the logo.';
