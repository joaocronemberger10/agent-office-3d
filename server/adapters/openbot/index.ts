import type { ProviderAdapter } from '../types.ts';
import { normalizeOpenBot } from './normalize.ts';

export const openBotAdapter: ProviderAdapter = {
  id: 'openbot',
  displayName: 'OpenBot',
  implemented: true,
  normalize: normalizeOpenBot,
};

export { normalizeOpenBot, OPENBOT_EVENT_MAP } from './normalize.ts';
