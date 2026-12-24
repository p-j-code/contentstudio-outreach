// Smoke test for chunker char-offset correctness
// Run: AI_PROVIDER_MODE=mock AGENT_ENV=local DISABLE_QUEUE=1 node tests/unit/chunker-offsets.test.mjs

import { chunkText } from '../../dist/learning/chunker.js';

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (!condition) {
    console.error(`  FAIL: ${message}`);
    failed++;
  } else {
    console.log(`  PASS: ${message}`);
    passed++;
  }
}

function noStartGtEnd(chunks, label) {
  for (const c of chunks) {
    assert(
      c.char_offset_start <= c.char_offset_end,
      `${label} chunk[${c.index}]: start(${c.char_offset_start}) <= end(${c.char_offset_end})`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Test 1 — Single-section source: source-slice correctness
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nTest 1 — Single-section source: source-slice correctness');
{
  const heading = '# Intro\n\n';
  const paras = [
    'Paragraph one with some content here to fill space. '.repeat(15).trim(),
    'Paragraph two with different content here. '.repeat(15).trim(),
    'Paragraph three adds more text here. '.repeat(15).trim(),
    'Paragraph four continues with content. '.repeat(15).trim(),
    'Paragraph five concludes this section. '.repeat(15).trim(),
  ];
  const source = heading + paras.join('\n\n');
  assert(source.length > 2000, `source length ${source.length} > 2000`);

  const chunks = chunkText(source, { chunk_size_chars: 800, chunk_overlap_chars: 100 });
  assert(chunks.length > 0, `chunks.length > 0 (got ${chunks.length})`);

  for (const c of chunks) {
    const slice = source.slice(c.char_offset_start, c.char_offset_end);
    assert(slice.length > 0, `chunk[${c.index}] slice is non-empty`);
    assert(
      c.char_offset_end <= source.length,
      `chunk[${c.index}] end(${c.char_offset_end}) <= source.length(${source.length})`,
    );
    assert(
      c.char_offset_start >= 0,
      `chunk[${c.index}] start(${c.char_offset_start}) >= 0`,
    );
  }
  noStartGtEnd(chunks, 'Test1');
}

// ─────────────────────────────────────────────────────────────────────────────
// Test 2 — Multi-heading document: offsets span correct sections
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nTest 2 — Multi-heading document: offsets span correct sections');
{
  const source = '# Intro\n\nIntro para.\n\n# Section A\n\nSection A content.\n\n# Section B\n\nSection B content.';
  const chunks = chunkText(source, { chunk_size_chars: 60, chunk_overlap_chars: 20 });

  assert(chunks.length > 0, `chunks.length > 0 (got ${chunks.length})`);

  for (const c of chunks) {
    const slice = source.slice(c.char_offset_start, c.char_offset_end);
    assert(slice.length > 0, `chunk[${c.index}] slice is non-empty`);
    assert(
      c.char_offset_start >= 0 && c.char_offset_end <= source.length,
      `chunk[${c.index}] offsets within source bounds`,
    );
  }
  noStartGtEnd(chunks, 'Test2');
}

// ─────────────────────────────────────────────────────────────────────────────
// Test 3 — Over-long paragraph hard-splits produce valid source spans
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nTest 3 — Over-long paragraph hard-splits produce valid source spans');
{
  const source = 'A'.repeat(5000);
  const chunks = chunkText(source, { chunk_size_chars: 1500, chunk_overlap_chars: 200 });

  assert(chunks.length > 1, `multiple chunks returned: got ${chunks.length}`);

  for (const c of chunks) {
    assert(c.char_offset_start >= 0, `chunk[${c.index}] start >= 0`);
    assert(c.char_offset_end <= source.length, `chunk[${c.index}] end(${c.char_offset_end}) <= ${source.length}`);
    assert(c.char_offset_start <= c.char_offset_end, `chunk[${c.index}] start <= end`);
  }
  noStartGtEnd(chunks, 'Test3');
}

// ─────────────────────────────────────────────────────────────────────────────
// Test 4 — Heading context re-prepended to split tails
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nTest 4 — Heading context re-prepended to split tails');
{
  const source = '## My Section\n\n' + 'X'.repeat(4000);
  const chunks = chunkText(source, {
    chunk_size_chars: 1500,
    chunk_overlap_chars: 200,
    include_heading_context: true,
  });

  assert(chunks.length >= 2, `at least 2 chunks: got ${chunks.length}`);

  if (chunks.length >= 2) {
    assert(
      chunks[1].text.startsWith('## My Section'),
      `chunk[1] text starts with heading: "${chunks[1].text.slice(0, 30)}"`,
    );
    for (let i = 1; i < chunks.length; i++) {
      assert(
        chunks[i].text.includes('## My Section'),
        `tail chunk[${i}] contains heading`,
      );
    }
  }
  noStartGtEnd(chunks, 'Test4');
}

// ─────────────────────────────────────────────────────────────────────────────
// Test 5 — First chunk start offset equals 0 for frontmatter-free source
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nTest 5 — First chunk start offset equals 0 for frontmatter-free source');
{
  const source = '# Title\n\nParagraph one.\n\nParagraph two.';
  const chunks = chunkText(source, { chunk_size_chars: 500 });

  assert(chunks.length > 0, `chunks returned`);
  assert(chunks[0].char_offset_start === 0, `chunks[0].char_offset_start === 0`);

  const slice = source.slice(chunks[0].char_offset_start, chunks[0].char_offset_end);
  assert(slice.includes('# Title'), `first chunk source slice contains "# Title"`);
  noStartGtEnd(chunks, 'Test5');
}

// ─────────────────────────────────────────────────────────────────────────────
// Test 6 — Frontmatter stripped before offset computation
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nTest 6 — Frontmatter stripped before offset computation');
{
  const raw = '---\ntitle: doc\n---\n# Heading\n\nContent paragraph.';
  // cleaned = raw after frontmatter strip: "# Heading\n\nContent paragraph."
  const cleaned = raw.startsWith('---\n')
    ? (() => { const end = raw.indexOf('\n---\n', 4); return end === -1 ? raw : raw.slice(end + 5); })()
    : raw;

  const chunks = chunkText(raw, { chunk_size_chars: 500 });

  assert(chunks.length > 0, `chunks returned (content after frontmatter is non-empty)`);

  for (const c of chunks) {
    assert(c.char_offset_start >= 0, `chunk[${c.index}] start >= 0`);
    const slice = cleaned.slice(c.char_offset_start, c.char_offset_end);
    assert(slice.length > 0, `chunk[${c.index}] cleaned slice is non-empty`);
  }
  noStartGtEnd(chunks, 'Test6');
}

// ─────────────────────────────────────────────────────────────────────────────
// Summary
// ─────────────────────────────────────────────────────────────────────────────
console.log(`\n${'─'.repeat(60)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
