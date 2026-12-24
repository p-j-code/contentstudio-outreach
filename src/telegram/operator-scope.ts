/**
 * Brand authorization for Telegram operator surfaces.
 *
 * `TELEGRAM_ALLOWED_CHAT_IDS` answers "may this chat talk to the bot at all?";
 * this module answers the narrower question "which brands may this chat mutate?".
 * A brand with an explicit overlay chat is isolated to that chat. Brands without
 * an override use the shared default/first-allowed chat.
 */

import { config } from '../config/loader.js';
import { defaultBrand, isValidBrandSlug } from '../config/brand.js';
import { enumerateBrands } from '../config/registry.js';
import { env } from '../utils/env.js';

function overlayChat(brand: string): string | undefined {
  try {
    const value = config().forBrand(brand).agent.telegram?.operator_chat_id?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function operatorChatIdForBrand(brand: string): string | undefined {
  if (!isValidBrandSlug(brand)) return undefined;
  const e = env();
  return overlayChat(brand) ?? e.TELEGRAM_DEFAULT_CHAT_ID ?? e.TELEGRAM_ALLOWED_CHAT_IDS[0];
}

/** Every configured brand this chat is allowed to inspect or mutate. */
export function authorizedBrandsForChat(chatId: string | number | undefined): string[] {
  const id = String(chatId ?? '');
  if (!id) return [];
  return enumerateBrands().filter((brand) => operatorChatIdForBrand(brand) === id);
}

export function isChatAuthorizedForBrand(
  chatId: string | number | undefined,
  brand: string | undefined,
): boolean {
  if (!brand || !isValidBrandSlug(brand)) return false;
  return operatorChatIdForBrand(brand) === String(chatId ?? '');
}

/** Bot-level allow decision. Explicit per-brand operator chats are trusted
 * configuration and therefore need not be duplicated in the env allowlist. */
export function isAllowedOperatorChat(chatId: string | number | undefined): boolean {
  const id = String(chatId ?? '');
  if (!id) return false;
  const e = env();
  return e.TELEGRAM_ALLOWED_CHAT_IDS.includes(id) || authorizedBrandsForChat(id).length > 0;
}

/** Test/local fallback for command harnesses without a Telegram chat object. */
export function commandBrandsForChat(chatId: string | number | undefined): string[] {
  const scoped = authorizedBrandsForChat(chatId);
  return scoped.length > 0 ? scoped : chatId === undefined ? [defaultBrand()] : [];
}
