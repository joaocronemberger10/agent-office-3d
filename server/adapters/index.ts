/**
 * Provider adapter registry.
 *   getAdapter(id)    -> implemented adapter for POST /api/events/:provider, or undefined
 *   listProviders()   -> ids of implemented adapters (sent in the WebSocket "hello")
 *   listAdapters()    -> every registered descriptor, including planned stubs
 *   registerAdapter() -> add/replace an adapter (extension point, used by tests)
 */
import type { ProviderAdapter } from './types.ts';
import type { ProviderId } from '../../shared/protocol.ts';
import { claudeCodeAdapter } from './claude-code/index.ts';
import { openBotAdapter } from './openbot/index.ts';
import { plannedAdapters } from './stubs.ts';

const adapters = new Map<string, ProviderAdapter>();

export function registerAdapter(adapter: ProviderAdapter): void {
  adapters.set(adapter.id, adapter);
}

/** Remove an adapter (tests only). Built-in adapters are re-registered by resetAdapters(). */
export function unregisterAdapter(id: string): void {
  adapters.delete(id);
}

export function resetAdapters(): void {
  adapters.clear();
  registerAdapter(claudeCodeAdapter);
  registerAdapter(openBotAdapter);
  for (const stub of plannedAdapters) registerAdapter(stub);
}

export function getAdapter(id: string): ProviderAdapter | undefined {
  if (typeof id !== 'string') return undefined;
  const a = adapters.get(id);
  return a && a.implemented ? a : undefined;
}

export function listProviders(): ProviderId[] {
  return [...adapters.values()].filter((a) => a.implemented).map((a) => a.id);
}

export function listAdapters(): ProviderAdapter[] {
  return [...adapters.values()];
}

resetAdapters();

export { claudeCodeAdapter, openBotAdapter };
export type { ProviderAdapter };
