/**
 * Injection-proof markdown escaping sweep.
 *
 * Proves the brief's poison business_name/owner_name/theme string ('*][`x`_y_'
 * — every Telegram legacy-Markdown special char: * ] [ ` _) renders safely
 * (i.e. comes out through escapeMarkdownLegacy) across every surface flagged
 * by the phase:
 *   Section 1 — /contact list (no-contacts + header) + /contact link (both sides)
 *   Section 2 — /outreach status
 *   Section 3 — weekly digest outcome-mining theme lines
 *   Section 4 — /discovery_rank signals outcome-mining theme lines
 *   Section 5 — review-button-handler.ts formatLeadDetail's Owner line
 *   Section 6 — lead.ts formatLeadDetail's Owner line + /lead note clear reply
 *   Section 7 — lead-csv-upload-handler.ts formatSummary invalid/duplicate rows
 *   Section 8 — static regression guard: grep every src/telegram file for
 *     parse_mode:'Markdown' near business_name|owner_name|summary|theme with
 *     no escapeMarkdownLegacy/sanitizeFenceBody call on the interpolated value.
 *
 * Run: npx tsc && node tests/unit/telegram-markdown-injection-sweep.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const mongoose = (await import('mongoose')).default;
const { Lead } = await import('../../dist/db/models/lead.js');
const { Contact } = await import('../../dist/db/models/contact.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { escapeMarkdownLegacy } = await import('../../dist/telegram/escape.js');
const { registerContactCommand } = await import('../../dist/telegram/commands/contact.js');
const { registerOutreachCommand } = await import('../../dist/telegram/commands/outreach.js');
const { registerDiscoveryRankCommand } = await import('../../dist/telegram/commands/discovery-rank.js');
const { registerLeadCommand } = await import('../../dist/telegram/commands/lead.js');
const { _formatLeadDetailForTest: formatLeadDetailReviewButton } = await import(
  '../../dist/telegram/handlers/review-button-handler.js'
);
const { _formatLeadDetailForTest: formatLeadDetailLead } = await import('../../dist/telegram/commands/lead.js');
const { _formatSummaryForTest: formatCsvSummary } = await import(
  '../../dist/telegram/handlers/lead-csv-upload-handler.js'
);
const { renderWeeklyDigest } = await import('../../dist/telegram/digest.js');

// The brief's literal poison string — every Telegram legacy-Markdown special
// char (* ] [ ` _) present, unbalanced, in one short token.
const POISON = '*][`x`_y_';
const POISON_THEME = 'poison *][`x`_y_ theme';

function oid() {
  return new mongoose.Types.ObjectId();
}

function fakeTelegraf() {
  const handlers = {};
  return {
    command(name, handler) {
      const names = Array.isArray(name) ? name : [name];
      for (const n of names) handlers[n] = handler;
    },
    hears() {},
    catch() {},
    _handlers: handlers,
  };
}

async function invoke(handler, text) {
  const ctx = { message: { text }, from: { username: 'operator' } };
  ctx.reply = async (msg, opts) => {
    ctx.replied = { msg, opts };
    return ctx.replied;
  };
  await handler(ctx);
  return ctx.replied;
}

function daysAgo(n) {
  return new Date(Date.now() - n * 24 * 3600_000);
}

async function seedClosedConversation({ brand = 'acme', verdict, winning_signals_if_won, hypothesis_if_lost }) {
  const lead = await Lead.create({
    brand,
    source: 'mock',
    business_name: `${brand}-${verdict}-${oid().toString().slice(-6)}`,
    pipeline_stage: verdict,
    tier: 'B',
    deal_weight: 0,
  });
  const conv = await Conversation.create({
    brand,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: daysAgo(1),
    last_activity_at: daysAgo(1),
    total_turns: 2,
    total_outbound: 1,
    total_inbound: 1,
  });
  await ConversationScore.create({
    brand,
    lead_id: lead._id,
    conversation_id: conv._id,
    quality_score: verdict === 'won' ? 85 : 15,
    post_mortem: {
      generated_at: daysAgo(1),
      verdict,
      ...(winning_signals_if_won && { winning_signals_if_won }),
      ...(hypothesis_if_lost && { hypothesis_if_lost }),
    },
  });
}

// ============================================================
// Section 1 — /contact list + /contact link
// ============================================================
console.log('\n=== Section 1 — /contact ===');

{
  const tg = fakeTelegraf();
  registerContactCommand(tg);
  const handler = tg._handlers.contact;

  const lead = await Lead.create({ source: 'mock', business_name: POISON });

  await test('/contact list (no contacts): business_name escaped in reply', async () => {
    const reply = await invoke(handler, `/contact list ${String(lead._id)}`);
    assert.ok(
      reply.msg.includes(escapeMarkdownLegacy(POISON)),
      `expected escaped business_name in: ${reply.msg}`,
    );
    assert.ok(!reply.msg.includes(POISON), `raw poison string leaked: ${reply.msg}`);
  });

  await Contact.create({ business_id: lead._id, name: 'Ramesh', is_primary: true });

  await test('/contact list (with contacts): header business_name escaped', async () => {
    const reply = await invoke(handler, `/contact list ${String(lead._id)}`);
    assert.ok(
      reply.msg.includes(escapeMarkdownLegacy(POISON)),
      `expected escaped business_name in header: ${reply.msg}`,
    );
  });

  const target = await Lead.create({ source: 'mock', business_name: 'Target Bakers' });

  await test('/contact link: both source and target business_name escaped', async () => {
    const reply = await invoke(handler, `/contact link ${String(lead._id)} ${String(target._id)}`);
    assert.ok(
      reply.msg.includes(escapeMarkdownLegacy(POISON)),
      `expected escaped source business_name in: ${reply.msg}`,
    );
    assert.ok(!reply.msg.includes(POISON), `raw poison string leaked: ${reply.msg}`);
  });

  const contactWithNote = await Contact.create({
    business_id: lead._id,
    name: 'Suresh',
    persona_notes: POISON,
  });

  await test('/contact show: persona_notes escaped', async () => {
    const reply = await invoke(handler, `/contact show ${String(contactWithNote._id)}`);
    assert.ok(
      reply.msg.includes(escapeMarkdownLegacy(POISON)),
      `expected escaped persona_notes in: ${reply.msg}`,
    );
    assert.ok(!reply.msg.includes(POISON), `raw poison string leaked: ${reply.msg}`);
  });
}

// ============================================================
// Section 2 — /outreach status
// ============================================================
console.log('\n=== Section 2 — /outreach status ===');

{
  const tg = fakeTelegraf();
  registerOutreachCommand(tg);
  const handler = tg._handlers.outreach;

  const lead = await Lead.create({ source: 'mock', business_name: POISON, tier: 'A' });
  await OutreachSequence.create({
    lead_id: lead._id,
    strategy_name: 'whatsapp_first',
    status: 'active',
    total_steps: 3,
  });

  await test('/outreach status: business_name escaped in reply', async () => {
    const reply = await invoke(handler, '/outreach status');
    assert.ok(
      reply.msg.includes(escapeMarkdownLegacy(POISON)),
      `expected escaped business_name in: ${reply.msg}`,
    );
    assert.ok(!reply.msg.includes(POISON), `raw poison string leaked: ${reply.msg}`);
  });
}

// ============================================================
// Section 3 — weekly digest outcome-mining themes
// ============================================================
console.log('\n=== Section 3 — weekly digest theme escaping ===');

const DIGEST_BRAND = `digest-sweep-${oid().toString().slice(-6)}`;
await seedClosedConversation({ brand: DIGEST_BRAND, verdict: 'won', winning_signals_if_won: [POISON_THEME] });
await seedClosedConversation({ brand: DIGEST_BRAND, verdict: 'lost', hypothesis_if_lost: POISON_THEME });

await test('renderWeeklyDigest: winning/losing theme escaped', async () => {
  const text = await renderWeeklyDigest(new Date(), DIGEST_BRAND);
  assert.ok(
    text.includes(escapeMarkdownLegacy(POISON_THEME)),
    `expected escaped theme in digest: ${text}`,
  );
  assert.ok(!text.includes(POISON_THEME), `raw poison theme leaked in digest: ${text}`);
});

// ============================================================
// Section 4 — /discovery_rank signals
// ============================================================
console.log('\n=== Section 4 — /discovery_rank signals theme escaping ===');

// signalPerformance() (called by /discovery_rank signals) forwards no brand
// to mineOutcomes() when the caller doesn't pass one, so mineOutcomes()
// resolves defaultBrand() rather than pooling cross-brand — seed under
// defaultBrand() (brand omitted) to land in that window, mirroring
// discovery-rank.ts's own unbranded call site.
await seedClosedConversation({ verdict: 'won', winning_signals_if_won: [POISON_THEME] });
await seedClosedConversation({ verdict: 'lost', hypothesis_if_lost: POISON_THEME });

{
  const tg = fakeTelegraf();
  registerDiscoveryRankCommand(tg);
  const handler = tg._handlers.discovery_rank;

  await test('/discovery_rank signals: winning/losing theme escaped', async () => {
    const reply = await invoke(handler, '/discovery_rank signals 90');
    assert.ok(
      reply.msg.includes(escapeMarkdownLegacy(POISON_THEME)),
      `expected escaped theme in: ${reply.msg}`,
    );
    assert.ok(!reply.msg.includes(POISON_THEME), `raw poison theme leaked: ${reply.msg}`);
  });
}

// ============================================================
// Section 5 — review-button-handler.ts formatLeadDetail Owner line
// ============================================================
console.log('\n=== Section 5 — review-button-handler.ts owner_name ===');

await test('formatLeadDetail (review-button-handler): owner_name escaped', () => {
  const text = formatLeadDetailReviewButton({
    business_name: 'Safe Co',
    owner_name: POISON,
    _id: 'abc123def456abc123def456',
    source: 'manual',
    pipeline_stage: 'cold',
    tier: 'A',
    icp_score: 50,
    engagement: {},
    channels: {},
    geo: {},
  });
  assert.ok(text.includes(escapeMarkdownLegacy(POISON)), `expected escaped owner_name in: ${text}`);
  assert.ok(!text.includes(`\`${POISON}\``), `raw poison owner_name leaked in: ${text}`);
});

// ============================================================
// Section 6 — lead.ts formatLeadDetail Owner line + /lead note clear
// ============================================================
console.log('\n=== Section 6 — lead.ts owner_name + persona-note-cleared reply ===');

await test('formatLeadDetail (lead.ts): owner_name escaped', () => {
  const text = formatLeadDetailLead(
    {
      business_name: 'Safe Co',
      owner_name: POISON,
      _id: 'abc123def456abc123def456',
      source: 'manual',
      pipeline_stage: 'cold',
      tier: 'A',
      icp_score: 50,
      engagement: {},
      channels: {},
      geo: {},
      signals: {},
    },
    { recentScores: [] },
  );
  assert.ok(text.includes(escapeMarkdownLegacy(POISON)), `expected escaped owner_name in: ${text}`);
  assert.ok(!text.includes(`\`${POISON}\``), `raw poison owner_name leaked in: ${text}`);
});

{
  const tg = fakeTelegraf();
  registerLeadCommand(tg);
  const handler = tg._handlers.lead;

  const lead = await Lead.create({
    source: 'mock',
    business_name: POISON,
    persona_notes: 'some note',
  });

  await test('/lead note <id> clear: business_name escaped in confirmation', async () => {
    const reply = await invoke(handler, `/lead note ${String(lead._id)} clear`);
    assert.ok(
      reply.msg.includes(escapeMarkdownLegacy(POISON)),
      `expected escaped business_name in: ${reply.msg}`,
    );
    assert.ok(!reply.msg.includes(POISON), `raw poison string leaked: ${reply.msg}`);
  });
}

// ============================================================
// Section 7 — lead-csv-upload-handler.ts formatSummary
// ============================================================
console.log('\n=== Section 7 — CSV import summary business_name escaping ===');

await test('formatSummary: invalid-row business_name escaped', () => {
  const summary = {
    total_rows: 2,
    created: 0,
    duplicates: 0,
    invalid: 1,
    fatal_errors: [],
    rows: [{ row_number: 2, outcome: 'invalid', business_name: POISON, error: 'missing phone/email/ig' }],
  };
  const text = formatCsvSummary(summary, 'leads.csv');
  assert.ok(text.includes(escapeMarkdownLegacy(POISON)), `expected escaped business_name in: ${text}`);
  assert.ok(!text.includes(`(${POISON})`), `raw poison business_name leaked in: ${text}`);
});

await test('formatSummary: duplicate-row business_name escaped', () => {
  const summary = {
    total_rows: 2,
    created: 0,
    duplicates: 1,
    invalid: 0,
    fatal_errors: [],
    rows: [
      { row_number: 2, outcome: 'duplicate', business_name: POISON, existing_lead_id: 'abc123def456abc123def456' },
    ],
  };
  const text = formatCsvSummary(summary, 'leads.csv');
  assert.ok(text.includes(escapeMarkdownLegacy(POISON)), `expected escaped business_name in: ${text}`);
  assert.ok(!text.includes(`: ${POISON} `), `raw poison business_name leaked in: ${text}`);
});

// ============================================================
// Section 8 — static regression guard
// ============================================================
console.log('\n=== Section 8 — static grep sweep ===');

// Files whose `${...business_name}` / `${...owner_name}` / `${...summary}` /
// `${...theme}` interpolations feed an AI prompt (aiClient().call's
// system/user text), a Google Calendar invite, or a CLI console.log — never a
// Telegram parse_mode:'Markdown' reply. Manually verified (not just grepped)
// during the sweep; listed explicitly (with why) rather than
// silently skipped, per the brief's "explicit allowlist" requirement.
const NON_TELEGRAM_ALLOWLIST = [
  'src/conversation/opener-generator.ts', // AI opener-review prompt (userPrompt to aiClient().call)
  'src/conversation/voice-agent-prompt.ts', // AI call-outcome-extraction prompt
  'src/conversation/voice-note-generator.ts', // AI voice-note-script generation prompt
  'src/conversation/planner.ts', // AI planner system-prompt context block
  'src/conversation/booking-flow.ts', // Google Calendar invite title/description, not Telegram
  'src/enrichment/web-research-provider.ts', // AI enrichment-summary prompt
  'src/enrichment/llm-signal-extractor.ts', // AI signal-extraction prompt
  'src/learning/post-mortem-writer.ts', // AI post-mortem-generation prompt
  'src/close/proposal-generator.ts', // AI proposal-generation prompt
  'src/onboarding/workflow-runner.ts', // AI onboarding-milestone-draft prompt
  'src/onboarding/expansion-nudge.ts', // AI expansion-nudge-draft prompt
  'src/scripts/import-leads.ts', // CLI console.log, not Telegram
];

await test('grep: every parse_mode Markdown site interpolating business_name|owner_name|summary|theme calls an escape helper', () => {
  // Whole-src grep for the raw field-name interpolation pattern
  // (`${...business_name}`, `${...owner_name}`, `${...summary}`,
  // `${...theme}`) that is NOT wrapped in
  // escapeMarkdownLegacy(...)/sanitizeFenceBody(...) AND has no `// allowlist:`
  // comment on the same line documenting why the raw value is safe (e.g.
  // escaped downstream by buildApprovalCard()). Anything caught here means a
  // real, un-escaped interpolation reached (or feeds) a Markdown-parsed reply.
  const out = execSync(
    `grep -rnE '\\$\\{[^}]*\\.(business_name|owner_name|summary|theme)[^}]*\\}' src || true`,
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  const offenders = out
    .split('\n')
    .filter(Boolean)
    .filter((line) => !/escapeMarkdownLegacy|sanitizeFenceBody|allowlist:/.test(line))
    // approval-card.ts's OWN definition: `data.lead_summary` is escaped
    // INSIDE buildApprovalCard() via escapeMarkdownLegacy(data.lead_summary)
    // at its one render call site — the type declaration/JSDoc lines above
    // it (interface field docs) are not render sites.
    .filter((line) => !/^src\/telegram\/cards\/approval-card\.ts:(9|15):/.test(line))
    .filter((line) => !NON_TELEGRAM_ALLOWLIST.some((f) => line.startsWith(`${f}:`)));
  assert.equal(
    offenders.length,
    0,
    `found unescaped business_name/owner_name/summary/theme interpolation(s):\n${offenders.join('\n')}`,
  );
});

// ============================================================
// Section 9 — fenced-body regression guard (backtick-fence break-out)
// ============================================================
console.log('\n=== Section 9 — sanitizeFenceBody on triple-backtick previews ===');

// Every ``` ... ``` fenced draft/message preview sent under parse_mode:'Markdown'
// must run its interpolated body through sanitizeFenceBody() — an unescaped
// stray ``` inside a lead/AI-controlled body breaks out of the fence and lets
// the rest of the string (Approve/Reject command lines, etc.) be parsed as
// live Markdown. Source-level check (not behavioral) because notify()/
// sendToOperatorCritical() both short-circuit under the test bootstrap's
// DISABLE_TELEGRAM_SEND=1 before ever building the message text.
const FENCED_BODY_SITES = [
  {
    file: 'src/outreach/touch-runner.ts',
    needle: "sanitizeFenceBody(body.length > 800 ? body.slice(0, 800) + '…' : body)",
    why: 'notifyForApproval() fences the AI-drafted touch body for operator approval',
  },
  {
    file: 'src/engagement/whitelist-guard.ts',
    needle: 'sanitizeFenceBody(previewBody)',
    why: 'shadow-mode guard fences the outbound draft body for manual copy-send',
  },
];

for (const site of FENCED_BODY_SITES) {
  await test(`${site.file}: fenced body routes through sanitizeFenceBody (${site.why})`, () => {
    const src = readFileSync(site.file, 'utf8');
    assert.ok(src.includes(site.needle), `expected "${site.needle}" in ${site.file}`);
  });
}

// ============================================================
console.log(`\nPassed: ${passed}  Failed: ${failed}`);
await stopTestMongo();
if (failed > 0) process.exit(1);
process.exit(0);
