/**
 * Telegram caps a single sendMessage body at 4096 chars — anything longer 400s
 * the whole send (nothing reaches the operator, and the failure is easy to miss
 * since ctx.reply() rejections aren't otherwise surfaced by most command handlers).
 * replyChunked() is the one place that guards against this: below the limit it's
 * a plain ctx.reply(); above it, it splits on line boundaries (never mid-entity,
 * since every command in this repo builds its text as `lines.join('\n')`) and
 * sends each piece as its own message with a `(part X/Y)` marker, so the operator
 * always sees the full content instead of a silently dropped reply.
 */
import type { Context } from 'telegraf';

const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
// Headroom below the hard cap for the appended "(part X/Y)" marker plus any
// multi-byte marker chars — keeps every chunk safely under Telegram's limit.
const SAFE_CHUNK_LENGTH = 3800;

function chunkByLines(text: string, maxLen: number): string[] {
  const lines = text.split('\n');
  const chunks: string[] = [];
  let current = '';

  for (const line of lines) {
    // A single line longer than maxLen (should not happen with this repo's
    // 60-300 char field truncation conventions) is hard-split so it can never
    // by itself exceed the limit and 400 the send.
    if (line.length > maxLen) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < line.length; i += maxLen) {
        chunks.push(line.slice(i, i + maxLen));
      }
      continue;
    }
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > maxLen) {
      chunks.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Send `text` as one message when it fits, or as N sequential messages
 * (each tagged `(part X/Y)`) when it would exceed Telegram's 4096-char limit.
 */
export async function replyChunked(
  ctx: Context,
  text: string,
  extra?: Parameters<Context['reply']>[1],
): Promise<void> {
  if (text.length <= TELEGRAM_MAX_MESSAGE_LENGTH) {
    await ctx.reply(text, extra);
    return;
  }

  const chunks = chunkByLines(text, SAFE_CHUNK_LENGTH);
  for (let i = 0; i < chunks.length; i++) {
    const marker = chunks.length > 1 ? `\n\n_(part ${i + 1}/${chunks.length})_` : '';
    await ctx.reply(`${chunks[i]}${marker}`, extra);
  }
}

export { chunkByLines as _chunkByLinesForTest };
