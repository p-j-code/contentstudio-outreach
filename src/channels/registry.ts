import type { ChannelAdapter, ChannelKind } from '../engagement/types.js';
import { EmailAdapter } from './email-adapter.js';
import { getWhatsAppAdapter } from './whatsapp-adapter.js';
import { getInstagramAdapter } from './instagram-adapter.js';
import { getVoiceAdapter } from './voice-adapter.js';
import { getSmsAdapter } from './sms-adapter.js';

let emailAdapter: EmailAdapter | null = null;

/** Test-only adapter overrides. Lets a unit test exercise executeDispatch
 *  end-to-end — through guardSend + the daily counter — with a fake adapter and
 *  no real network. Empty in production. */
const _testAdapters = new Map<ChannelKind, ChannelAdapter>();

/**
 * Test seam: inject/replace a channel adapter for one kind. Pass `null` to
 * clear. Mirrors the halt-flag / config test seams. Never call from production.
 */
export function __setChannelAdapterForTest(kind: ChannelKind, adapter: ChannelAdapter | null): void {
  if (adapter) _testAdapters.set(kind, adapter);
  else _testAdapters.delete(kind);
}

/**
 * Returns the singleton channel adapter for the given kind.
 * Adapters are lazy-initialized on first call for test isolation.
 * Throws for unimplemented channels so callers know to handle the fallback.
 */
export function getChannelAdapter(kind: ChannelKind): ChannelAdapter {
  const injected = _testAdapters.get(kind);
  if (injected) return injected;
  switch (kind) {
    case 'email': {
      if (!emailAdapter) emailAdapter = new EmailAdapter();
      return emailAdapter;
    }
    case 'whatsapp':
      return getWhatsAppAdapter();
    case 'instagram':
      return getInstagramAdapter();
    case 'voice':
      return getVoiceAdapter();
    case 'sms':
      return getSmsAdapter();
    default:
      // ChannelKind widened to `string` — `kind` no longer narrows to
      // `never` here, so we throw directly. Runtime behavior is unchanged: an
      // unimplemented/unknown channel has no adapter and still throws.
      throw new Error(`unknown channel kind: ${String(kind)}`);
  }
}
