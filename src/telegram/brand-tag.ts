/**
 * The ONE uniform brand tag for every
 * operator-facing surface.
 *
 * `brandTag(brand)` is the single source of truth for how a brand is shown to the
 * operator: approval cards, drafts, alerts, and the `/status`/`/cost`/`/draft`/
 * `/score`/`/bandit` command outputs all render this exact string, so the operator
 * sees an identical label everywhere and "which brand is this?" is never ambiguous.
 *
 * Lives in its own tiny module (not in `bot.ts`) to stay free of the
 * `bot.ts ⇄ commands/cards` import cycle: `bot.ts` imports the command/card modules,
 * and those modules import this tag — a leaf module avoids the back-edge.
 *
 * Display only — this never resolves or changes brand (that is already done in
 * 41); it just formats an already-resolved slug. The slug rule is
 * `^[a-z0-9-]+$` (see `src/config/brand.ts`), so it carries no Markdown-special
 * characters and is safe to wrap in backticks without escaping.
 */
export function brandTag(brand: string): string {
  return `🏷️ \`${brand}\``;
}
