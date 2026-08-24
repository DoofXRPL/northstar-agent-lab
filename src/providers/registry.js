/**
 * Provider registry.
 *
 * The thing V0 is explicitly NOT allowed to have is one process-wide
 * getProvider(). So: there is no default provider, no ambient current provider,
 * and no cache. `createProvider` takes a binding and returns a NEW adapter
 * instance bound to exactly that binding. Two agents with two bindings get two
 * independent clients in the same task run.
 *
 * @typedef {Object} ModelProvider
 * @property {string} providerId
 * @property {string} model
 * @property {(req: {system: string, user: string, maxTokens?: number}) => Promise<{text: string, meta?: Object}>} complete
 *
 * @typedef {(binding: import('../domain/types.js').ModelBinding, options: Object) => ModelProvider} ProviderFactory
 */

import { createOpenAIProvider } from './openai.js';
import { createAnthropicProvider } from './anthropic.js';
import { createStubProviderFactory } from './stub.js';

/** @type {Map<string, ProviderFactory>} */
const factories = new Map();

/**
 * @param {string} providerId
 * @param {ProviderFactory} factory
 */
export function registerProviderFactory(providerId, factory) {
  if (typeof factory !== 'function') throw new Error('Provider factory must be a function');
  factories.set(providerId, factory);
}

export function registeredProviderIds() {
  return [...factories.keys()].sort();
}

/**
 * Construct a provider for one binding. Never memoised.
 *
 * @param {import('../domain/types.js').ModelBinding} binding
 * @param {Object} [options]
 * @returns {ModelProvider}
 */
export function createProvider(binding, options = {}) {
  if (!binding || typeof binding !== 'object') {
    throw new Error('createProvider requires an explicit model binding; V0 has no default provider.');
  }
  if (!binding.providerId) {
    throw new Error('Model binding is missing providerId; V0 has no default provider.');
  }
  if (!binding.model) {
    throw new Error(`Model binding for provider "${binding.providerId}" is missing a model id.`);
  }
  const factory = factories.get(binding.providerId);
  if (!factory) {
    throw new Error(
      `Unknown providerId "${binding.providerId}". Registered: ${registeredProviderIds().join(', ') || '(none)'}.`,
    );
  }
  return factory(Object.freeze({ ...binding }), options);
}

// Live vendor adapters. Direct vendor HTTP APIs only.
// OpenRouter and other aggregators are deliberately absent: not pre-approved for V0.
registerProviderFactory('openai', createOpenAIProvider);
registerProviderFactory('anthropic', createAnthropicProvider);

// Offline stubs. Two distinct provider ids so the two-binding property can be
// exercised end to end with no keys and no network.
registerProviderFactory('stub-alpha', createStubProviderFactory('stub-alpha'));
registerProviderFactory('stub-beta', createStubProviderFactory('stub-beta'));
