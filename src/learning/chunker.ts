/**
 * Text chunker for documentation embedding.
 *
 * Strategy:
 *   1. Strip front-matter (YAML between --- markers at file start)
 *   2. Split by paragraphs (\n\n)
 *   3. Greedy-pack paragraphs up to chunk_size_chars
 *   4. Overlap last N chars of previous chunk into next
 *   5. Preserve heading context: if a chunk starts mid-section, prepend
 *      the most recent heading line so retrieval context isn't orphaned
 */

export interface Chunk {
  text: string;
  char_offset_start: number;
  char_offset_end: number;
  index: number;
}

export interface ChunkerOptions {
  chunk_size_chars?: number;
  chunk_overlap_chars?: number;
  include_heading_context?: boolean;
}

const DEFAULT_CHUNK_SIZE = 1500;
const DEFAULT_OVERLAP = 200;

export function chunkText(raw: string, opts: ChunkerOptions = {}): Chunk[] {
  const chunkSize = opts.chunk_size_chars ?? DEFAULT_CHUNK_SIZE;
  const overlap = opts.chunk_overlap_chars ?? DEFAULT_OVERLAP;
  const includeHeadings = opts.include_heading_context !== false;

  const cleaned = stripFrontmatter(raw);
  if (cleaned.trim().length === 0) return [];

  const paragraphs = cleaned.split(/\n{2,}/);

  // Pre-compute exact source byte positions for each paragraph by scanning cleaned.
  // cleaned.split(/\n{2,}/) strips separators so we cannot derive positions purely
  // from cumulative lengths — separators may be >2 chars (\n\n\n, etc.).
  const paraStart: number[] = [];
  let scanFrom = 0;
  for (const p of paragraphs) {
    const idx = cleaned.indexOf(p, scanFrom);
    paraStart.push(idx >= 0 ? idx : scanFrom);
    scanFrom = (idx >= 0 ? idx : scanFrom) + p.length;
  }

  const chunks: Chunk[] = [];
  let currentText = '';
  let srcStart = 0;  // char_offset_start of the chunk being built (source coords)
  let srcEnd = 0;    // char_offset_end of the chunk being built (source coords; end of last para added)
  let lastHeading = '';

  for (let paraIdx = 0; paraIdx < paragraphs.length; paraIdx++) {
    const para = paragraphs[paraIdx]!;
    const pSrcStart = paraStart[paraIdx]!;
    const pSrcEnd = pSrcStart + para.length;

    if (includeHeadings && /^#{1,6}\s/.test(para.trim())) {
      lastHeading = para.trim().split('\n')[0]!;
    }

    const paraWithSeparator = (currentText ? '\n\n' : '') + para;

    // If adding this paragraph exceeds chunk size and we already have content, emit current chunk
    if (currentText && currentText.length + paraWithSeparator.length > chunkSize) {
      chunks.push({
        text: currentText,
        char_offset_start: srcStart,
        char_offset_end: srcEnd,
        index: chunks.length,
      });

      // Start next chunk with overlap from end of previous + heading context
      const overlapText = currentText.slice(-overlap);
      const headingPrefix = includeHeadings && lastHeading && !overlapText.includes(lastHeading)
        ? lastHeading + '\n\n'
        : '';
      currentText = headingPrefix + overlapText + '\n\n' + para;

      // Source start of the new chunk: step back `overlap` chars from the end of
      // the previous chunk. This is approximate (overlap is measured in reconstructed
      // text, which includes injected headings) but keeps srcStart <= srcEnd always.
      srcStart = Math.max(0, srcEnd - overlap);
      srcEnd = pSrcEnd;
    } else {
      if (!currentText) srcStart = pSrcStart;
      currentText += paraWithSeparator;
      srcEnd = pSrcEnd;
    }

    // Handle case: single paragraph larger than chunk size — split hard
    while (currentText.length > chunkSize * 1.5) {
      const splitAt = chunkSize;

      // Distribute the source span proportionally to the text split so that
      // char_offset_end stays within [srcStart, srcEnd] (no start > end).
      // currentText is inflated by heading prefix + overlap relative to the source
      // span, so a direct character-count mapping would overshoot. Proportional
      // apportionment is an approximation that guarantees start <= end.
      const fraction = splitAt / currentText.length;
      const splitSrcEnd = Math.min(
        srcStart + Math.round(fraction * (srcEnd - srcStart)),
        srcEnd,
      );

      chunks.push({
        text: currentText.slice(0, splitAt),
        char_offset_start: srcStart,
        char_offset_end: splitSrcEnd,
        index: chunks.length,
      });

      // Build tail: overlap for retrieval continuity + heading re-prepended so
      // the tail chunk retains its section heading context.
      const tailContent = currentText.slice(splitAt - overlap);
      const tailHeadingPrefix =
        includeHeadings && lastHeading && !tailContent.startsWith(lastHeading)
          ? lastHeading + '\n\n'
          : '';
      currentText = tailHeadingPrefix + tailContent;

      // Source start of tail: step back `overlap` from the split source point.
      srcStart = Math.max(0, splitSrcEnd - overlap);
      // srcEnd is unchanged: the tail is still within the same source paragraph.
    }
  }

  if (currentText.trim()) {
    chunks.push({
      text: currentText,
      char_offset_start: srcStart,
      char_offset_end: srcEnd,
      index: chunks.length,
    });
  }

  return chunks;
}

function stripFrontmatter(raw: string): string {
  if (!raw.startsWith('---\n')) return raw;
  const end = raw.indexOf('\n---\n', 4);
  if (end === -1) return raw;
  return raw.slice(end + 5);
}
