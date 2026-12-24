/**
 * Smoke test: Telegram Markdown escape helpers + approval-card integration.
 * Run: node tests/unit/telegram-escape.test.mjs
 *
 * No MongoDB or Redis required — all tested functions are pure.
 */

import assert from 'node:assert/strict';

// Must be set before any module import that triggers config validation.
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

// ─── Dynamic import of compiled ESM ──────────────────────────────────────────
// We import from dist/ (tsc output). Run `npx tsc --noEmit` first to verify
// types, then `npx tsc` (outDir = dist) to compile if dist/ doesn't exist.
// For a quick source-level test we import via tsx / ts-node if available,
// but the canonical path is dist/.

let escapeMarkdownLegacy, sanitizeFenceBody, buildApprovalCard, _formatLeadDetailForTest;

try {
  const escMod = await import('../../dist/telegram/escape.js');
  escapeMarkdownLegacy = escMod.escapeMarkdownLegacy;
  sanitizeFenceBody = escMod.sanitizeFenceBody;
} catch {
  // Fallback: import directly from markdown.ts compiled path
  const md = await import('../../dist/telegram/markdown.js');
  escapeMarkdownLegacy = md.escapeMarkdownLegacy;
  sanitizeFenceBody = md.sanitizeFenceBody;
}

const cardMod = await import('../../dist/telegram/cards/approval-card.js');
buildApprovalCard = cardMod.buildApprovalCard;

const rbMod = await import('../../dist/telegram/handlers/review-button-handler.js');
_formatLeadDetailForTest = rbMod._formatLeadDetailForTest;

const orchMod = await import('../../dist/conversation/orchestrator.js');
const _buildEscalationTextForTest = orchMod._buildEscalationTextForTest;
const _buildSoftMatchTextForTest = orchMod._buildSoftMatchTextForTest;

// ─── Test runner ─────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err.message}`);
    failed++;
  }
}

// ─── Test 1: escapeMarkdownLegacy pure-function contract ─────────────────────
console.log('\nTest 1 — escapeMarkdownLegacy');

test('escapes * in business name', () => {
  assert.equal(escapeMarkdownLegacy('Shah*Bakers'), 'Shah\\*Bakers');
});

test('escapes _ wrapping a word', () => {
  assert.equal(escapeMarkdownLegacy('_lead_'), '\\_lead\\_');
});

test('escapes backtick', () => {
  const result = escapeMarkdownLegacy('has`backtick');
  assert.ok(result.includes('\\`'), 'expected escaped backtick in: ' + result);
});

test('escapes [ bracket (] is not a V1 special char)', () => {
  assert.equal(escapeMarkdownLegacy('[Buns]'), '\\[Buns]');
});

test('leaves safe text unchanged', () => {
  assert.equal(escapeMarkdownLegacy('Normal Name'), 'Normal Name');
});

test('handles number coerced to string', () => {
  assert.equal(escapeMarkdownLegacy(String(123)), '123');
});

// ─── Test 2: sanitizeFenceBody ────────────────────────────────────────────────
console.log('\nTest 2 — sanitizeFenceBody');

test('collapses triple backtick to double', () => {
  assert.equal(sanitizeFenceBody('before ``` after'), 'before `` after');
});

test('collapses 4-backtick run to double', () => {
  assert.equal(sanitizeFenceBody('```` four'), '`` four');
});

test('leaves double backtick unchanged', () => {
  assert.equal(sanitizeFenceBody('has `` two'), 'has `` two');
});

test('leaves single backtick unchanged', () => {
  assert.equal(sanitizeFenceBody('has ` one'), 'has ` one');
});

test('leaves text without backticks unchanged', () => {
  assert.equal(sanitizeFenceBody('no backticks here'), 'no backticks here');
});

// ─── Test 3: buildApprovalCard with adversarial lead_summary ─────────────────
console.log('\nTest 3 — buildApprovalCard adversarial lead_summary');

const adversarialCard = buildApprovalCard({
  brand: 'acme',
  draft_id: 'abc123def456abc123def456',
  stage: 'cold_outbound',
  lead_summary: 'Shah*_Bakers [Ltd]',
  deal_weight: 75,
  channel_label: 'whatsapp:the server',
  variant_label: 'KB:greeting/A',
  body: 'Hello ```code``` there',
});

test('lead_summary: * escaped in card text', () => {
  assert.ok(
    adversarialCard.text.includes('Shah\\*'),
    `expected Shah\\* in: ${adversarialCard.text.slice(0, 200)}`,
  );
});

test('lead_summary: _ escaped in card text', () => {
  assert.ok(
    adversarialCard.text.includes('\\_Bakers'),
    `expected \\_Bakers in: ${adversarialCard.text.slice(0, 200)}`,
  );
});

test('lead_summary: [ escaped in card text (] is not a V1 special char)', () => {
  assert.ok(
    adversarialCard.text.includes('\\[Ltd]'),
    `expected \\[Ltd] in: ${adversarialCard.text.slice(0, 200)}`,
  );
});

test('draft body: triple backtick collapsed (no ``` in body portion)', () => {
  // The card text has a ``` fence wrapping the body. After sanitizeFenceBody,
  // the inner ``` should be collapsed to ``.
  // Count occurrences of ``` — should be exactly 2 (the fence markers), not 3+.
  const matches = adversarialCard.text.match(/```/g) ?? [];
  assert.equal(
    matches.length,
    2,
    `expected exactly 2 triple-backtick occurrences (fence open/close), got ${matches.length}.\nFull text:\n${adversarialCard.text}`,
  );
});

test('static *Draft:* label preserved unchanged', () => {
  assert.ok(
    adversarialCard.text.includes('*Draft:*'),
    `expected *Draft:* static label in: ${adversarialCard.text.slice(0, 300)}`,
  );
});

// ─── Test 4: buildApprovalCard inline keyboard unaffected ─────────────────────
console.log('\nTest 4 — buildApprovalCard inline keyboard unaffected');

test('callback data contains raw draft_id', () => {
  const buttons = adversarialCard.keyboard.inline_keyboard.flat();
  const sendBtn = buttons.find((b) => b.text === '✅ Send');
  assert.ok(sendBtn, 'Send button not found');
  assert.ok(
    'callback_data' in sendBtn && sendBtn.callback_data?.includes('abc123def456abc123def456'),
    `expected draft_id in callback_data, got: ${JSON.stringify(sendBtn)}`,
  );
});

test('callback data has no escape sequences', () => {
  const buttons = adversarialCard.keyboard.inline_keyboard.flat();
  for (const b of buttons) {
    if ('callback_data' in b) {
      assert.ok(
        !b.callback_data?.includes('\\'),
        `unexpected backslash in callback_data: ${b.callback_data}`,
      );
    }
  }
});

// ─── Test 5: _formatLeadDetailForTest with adversarial data ───────────────────
console.log('\nTest 5 — formatLeadDetail from review-button-handler');

const dangerousLead = {
  business_name: '*Dangerous* Name',
  _id: 'abc123def456abc123def456',
  source: 'manual',
  pipeline_stage: 'cold',
  tier: 'A',
  icp_score: 72,
  engagement: { review_status: 'pending_review' },
  notes_manual: 'Contains _underscores_ here',
  channels: {},
  geo: {},
};

const detailText = _formatLeadDetailForTest(dangerousLead);

test('heading: * in business name is escaped', () => {
  assert.ok(
    detailText.includes('\\*Dangerous\\*'),
    `expected \\*Dangerous\\* in: ${detailText.slice(0, 300)}`,
  );
});

test('notes: _ in notes_manual is escaped', () => {
  assert.ok(
    detailText.includes('\\_underscores\\_'),
    `expected \\_underscores\\_ in: ${detailText.slice(0, 300)}`,
  );
});

test('static 🪪 emoji still present in heading', () => {
  assert.ok(detailText.includes('🪪'), `expected 🪪 in: ${detailText.slice(0, 300)}`);
});

// ─── Test 6: buildEscalationText — unbalanced Markdown from inbound body ──
console.log('\nTest 6 — buildEscalationText adversarial inbound (BUG-6)');

const adversarialBusinessName = 'Shah*_Bakers`[Ltd]\\co';
const adversarialFrom = '+91_00000*1000`[from]\\x';
const adversarialError = 'planner threw: unexpected `*_[\\ token';
// The exact adversarial shape called out in the fix's acceptance criteria: an
// unbalanced bold marker never closed + a mismatched italic marker, plus a
// backtick-run long enough to prematurely close a ``` fence if not sanitized.
const adversarialBody = '*bold never closed and _italic mismatched` and [link( and ```breakout```';

const escalationText = _buildEscalationTextForTest(
  adversarialBusinessName,
  'whatsapp',
  adversarialFrom,
  adversarialBody,
  adversarialError,
);

test('businessName: every special char backslash-escaped per escapeMarkdownLegacy', () => {
  assert.ok(
    escalationText.includes(escapeMarkdownLegacy(adversarialBusinessName)),
    `expected escaped businessName in: ${escalationText}`,
  );
});

test('from: every special char backslash-escaped per escapeMarkdownLegacy', () => {
  assert.ok(
    escalationText.includes(escapeMarkdownLegacy(adversarialFrom)),
    `expected escaped from in: ${escalationText}`,
  );
});

test('error: every special char backslash-escaped per escapeMarkdownLegacy', () => {
  assert.ok(
    escalationText.includes(escapeMarkdownLegacy(adversarialError.slice(0, 200))),
    `expected escaped error in: ${escalationText}`,
  );
});

test('inbound body: fence markers stay balanced (exactly one open + one close ```)', () => {
  // The body is protected by wrapping in a ``` fence + sanitizeFenceBody (not
  // escapeMarkdownLegacy) — content inside a Telegram legacy-Markdown code
  // fence is rendered literally, so */_/`/[ inside it are inert; the only
  // fence-breaking risk is an embedded backtick run, which sanitizeFenceBody
  // collapses. This mirrors approval-card.ts's identical treatment of
  // free-form lead text (draft body).
  const fenceMatches = escalationText.match(/```/g) ?? [];
  assert.equal(
    fenceMatches.length,
    2,
    `expected exactly 2 triple-backtick fence markers (open/close), got ${fenceMatches.length}.\nFull text:\n${escalationText}`,
  );
});

test('inbound body: content preserved verbatim inside fence (only backtick-run collapsed)', () => {
  assert.ok(
    escalationText.includes(sanitizeFenceBody(adversarialBody)),
    `expected sanitized body inside fence in: ${escalationText}`,
  );
});

// ─── Test 7: buildSoftMatchText — unbalanced Markdown from AI-extracted claimed identity ──
console.log('\nTest 7 — buildSoftMatchText adversarial claimed identity (BUG-6)');

const claimedPerson = 'Ravi*_Patel`[VP]\\x';
const claimedBusiness = 'Shah*_Bakers`[Pvt]\\Ltd';
const matchBusinessName = 'Shah Bakers Pvt* Ltd_';

const softMatchText = _buildSoftMatchTextForTest(
  claimedPerson,
  claimedBusiness,
  matchBusinessName,
  0.87,
  '507f1f77bcf86cd799439011',
  '507f191e810c19729de860ea',
);

test('claimedPerson (AI-extracted from lead text): every special char backslash-escaped', () => {
  assert.ok(
    softMatchText.includes(escapeMarkdownLegacy(claimedPerson)),
    `expected escaped claimedPerson in: ${softMatchText}`,
  );
});

test('claimedBusiness (AI-extracted from lead text): every special char backslash-escaped', () => {
  assert.ok(
    softMatchText.includes(escapeMarkdownLegacy(claimedBusiness)),
    `expected escaped claimedBusiness in: ${softMatchText}`,
  );
});

test('matched lead business_name also escaped (defense in depth)', () => {
  assert.ok(
    softMatchText.includes(escapeMarkdownLegacy(matchBusinessName)),
    `expected escaped matchBusinessName in: ${softMatchText}`,
  );
});

test('undefined claimedPerson renders the "A new contact" fallback without throwing', () => {
  const text = _buildSoftMatchTextForTest(
    undefined,
    claimedBusiness,
    matchBusinessName,
    0.5,
    '507f1f77bcf86cd799439011',
    '507f191e810c19729de860ea',
  );
  assert.ok(text.includes('A new contact '), `expected fallback text in: ${text}`);
});

// ─── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
