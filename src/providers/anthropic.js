/**
 * Direct Anthropic Messages adapter.
 * One instance per binding; holds no module-level state.
 *
 * @param {import('../domain/types.js').ModelBinding} binding
 * @param {{fetchImpl?: typeof fetch, env?: Record<string, string|undefined>, baseUrl?: string}} [options]
 * @returns {import('./registry.js').ModelProvider}
 */
export function createAnthropicProvider(binding, options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1';
  const keyEnv = binding.apiKeyEnv ?? 'ANTHROPIC_API_KEY';

  return {
    providerId: binding.providerId,
    model: binding.model,
    async complete({ system, user, maxTokens = 700 }) {
      const apiKey = env[keyEnv];
      if (!apiKey) {
        throw new Error(
          `Missing ${keyEnv} for binding ${binding.providerId}/${binding.model}. ` +
            `Export it, or run with --offline to use the stub providers.`,
        );
      }
      const res = await fetchImpl(`${baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: binding.model,
          temperature: binding.temperature ?? 0.2,
          max_tokens: maxTokens,
          system,
          messages: [{ role: 'user', content: user }],
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Anthropic request failed (${res.status}) for ${binding.model}: ${body.slice(0, 400)}`);
      }
      const json = await res.json();
      const text = (json?.content ?? [])
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('\n');
      return { text, meta: { providerId: binding.providerId, model: binding.model } };
    },
  };
}
