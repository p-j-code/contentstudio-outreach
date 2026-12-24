/**
 * Telegram legacy Markdown escape helper.
 *
 * Zero imports — intentionally a pure leaf module so it can be loaded
 * with a bare `node dist/telegram/markdown.js` call, no env vars required.
 * Do not add any imports here.
 */

export function escapeMarkdownLegacy(text: string): string {
  // Escape backslash first to avoid double-escaping subsequent replacements.
  // Telegram legacy Markdown delimiters: _ (italic), * (bold), ` (code), [ (inline URL).
  return text.replace(/[\\*`[_]/g, '\\$&');
}

/**
 * Prevent triple-backtick sequences from closing a ``` code fence prematurely.
 * Collapses any run of 3+ backticks to 2 backticks so the fence marker is never
 * reproduced inside the body.
 */
export function sanitizeFenceBody(text: string): string {
  return text.replace(/`{3,}/g, '``');
}
