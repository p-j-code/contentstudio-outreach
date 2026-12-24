/**
 * Escape helpers for Telegram Legacy Markdown (parse_mode: 'Markdown' / V1).
 *
 * Thin re-export shim over markdown.ts so callers use a single import path.
 * Add any new escape utilities here rather than directly in markdown.ts.
 */
export { escapeMarkdownLegacy, sanitizeFenceBody } from './markdown.js';
