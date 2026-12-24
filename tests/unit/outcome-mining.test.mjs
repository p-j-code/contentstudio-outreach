/**
 * outcome-mining aggregation.
 *
 * Proves:
 *   Section 1 — frequency ranking: several won conversations seeded with
 *     overlapping winning_signals_if_won entries, several lost conversations
 *     seeded with overlapping hypothesis_if_lost text; mineOutcomes() ranks
 *     the recurring themes by descending count.
 *   Section 2 — brand isolation: a second-brand conversation with its own
 *     distinct signal never leaks into the first brand's ranking, proving
 *     the aggregation's hand-written $match: { brand } actually works (not
 *     covered by the brand-guard query middleware).
 *   Section 3 — trailing-window boundary: a conversation whose
 *     post_mortem.generated_at falls outside the window is excluded from
 *     both the counts and the theme ranking.
 *
 * Run: tsc && node tests/unit/outcome-mining.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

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

const { mineOutcomes, DEFAULT_OUTCOME_MINING_WINDOW_DAYS } = await import('../../dist/learning/outcome-mining.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');
const mongoose = (await import('mongoose')).default;

await startTestMongo();
await clearTestDb();

function daysAgo(n) {
  return new Date(Date.now() - n * 24 * 3600_000);
}

async function seedClosedConversation({
  brand = 'acme',
  verdict,
  winning_signals_if_won,
  hypothesis_if_lost,
  generated_at = daysAgo(1),
}) {
  const lead = await Lead.create({
    brand,
    source: 'mock',
    business_name: `${brand}-${verdict}-${new mongoose.Types.ObjectId().toString().slice(-6)}`,
    pipeline_stage: verdict,
    tier: 'B',
    deal_weight: 0,
  });
  const conv = await Conversation.create({
    brand,
    lead_id: lead._id,
    channel: 'whatsapp',
    started_at: generated_at,
    last_activity_at: generated_at,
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
      generated_at,
      verdict,
      ...(winning_signals_if_won !== undefined && { winning_signals_if_won }),
      ...(hypothesis_if_lost !== undefined && { hypothesis_if_lost }),
      key_turning_points: [],
    },
  });
  return { lead, conv };
}

// ============================================================
// Section 1 — frequency ranking of recurring themes
// ============================================================
console.log('\n=== Section 1 — frequency ranking ===');

await clearTestDb();
{
  // 3 won conversations: "Fast reply times" recurs 3x, "Unprompted pricing question" recurs 2x,
  // a third signal appears once.
  await seedClosedConversation({
    verdict: 'won',
    winning_signals_if_won: ['Fast reply times', 'Unprompted pricing question'],
  });
  await seedClosedConversation({
    verdict: 'won',
    winning_signals_if_won: ['Fast reply times', 'Unprompted pricing question'],
  });
  await seedClosedConversation({
    verdict: 'won',
    winning_signals_if_won: ['Fast reply times', 'Early demo confirmation'],
  });

  // 3 lost conversations: identical cost-sensitivity hypothesis recurs 2x, a distinct one once.
  await seedClosedConversation({
    verdict: 'lost',
    hypothesis_if_lost: 'Lead stalled once pricing was named — cost sensitivity.',
  });
  await seedClosedConversation({
    verdict: 'lost',
    hypothesis_if_lost: 'Lead stalled once pricing was named — cost sensitivity.',
  });
  await seedClosedConversation({
    verdict: 'lost',
    hypothesis_if_lost: 'Lead ghosted after the demo — unclear why, no stated objection.',
  });

  const report = await mineOutcomes({ brand: 'acme' });

  await test('won_count reflects the 3 seeded won conversations', async () => {
    assert.equal(report.won_count, 3);
  });
  await test('lost_count reflects the 3 seeded lost conversations', async () => {
    assert.equal(report.lost_count, 3);
  });
  await test('winning_themes ranks "fast reply times" first with count 3', async () => {
    assert.equal(report.winning_themes[0].theme, 'fast reply times');
    assert.equal(report.winning_themes[0].count, 3);
  });
  await test('winning_themes ranks "unprompted pricing question" second with count 2', async () => {
    assert.equal(report.winning_themes[1].theme, 'unprompted pricing question');
    assert.equal(report.winning_themes[1].count, 2);
  });
  await test('winning_themes includes the singleton "early demo confirmation" with count 1', async () => {
    const singleton = report.winning_themes.find((t) => t.theme === 'early demo confirmation');
    assert.ok(singleton);
    assert.equal(singleton.count, 1);
  });
  await test('losing_themes ranks the recurring cost-sensitivity hypothesis first with count 2', async () => {
    assert.equal(report.losing_themes[0].theme, 'lead stalled once pricing was named — cost sensitivity.');
    assert.equal(report.losing_themes[0].count, 2);
  });
  await test('losing_themes includes the singleton ghosted hypothesis with count 1', async () => {
    const singleton = report.losing_themes.find((t) => t.theme.startsWith('lead ghosted'));
    assert.ok(singleton);
    assert.equal(singleton.count, 1);
  });
  await test('winning theme rows carry traceable conversation_ids', async () => {
    assert.equal(report.winning_themes[0].conversation_ids.length, 3);
  });
}

// ============================================================
// Section 2 — brand isolation
// ============================================================
console.log('\n=== Section 2 — brand isolation ===');

await clearTestDb();
{
  await seedClosedConversation({
    brand: 'acme',
    verdict: 'won',
    winning_signals_if_won: ['Acme-only signal'],
  });
  await seedClosedConversation({
    brand: 'other-brand',
    verdict: 'won',
    winning_signals_if_won: ['Other-brand-only signal'],
  });
  await seedClosedConversation({
    brand: 'other-brand',
    verdict: 'lost',
    hypothesis_if_lost: 'Other-brand-only hypothesis',
  });

  const acmeReport = await mineOutcomes({ brand: 'acme' });
  const otherReport = await mineOutcomes({ brand: 'other-brand' });

  await test('acme report only sees its own won conversation', async () => {
    assert.equal(acmeReport.won_count, 1);
    assert.equal(acmeReport.lost_count, 0);
  });
  await test('acme winning_themes never contains the other brand\'s signal', async () => {
    assert.ok(!acmeReport.winning_themes.some((t) => t.theme.includes('other-brand-only')));
    assert.equal(acmeReport.winning_themes[0].theme, 'acme-only signal');
  });
  await test('other-brand report only sees its own conversations', async () => {
    assert.equal(otherReport.won_count, 1);
    assert.equal(otherReport.lost_count, 1);
  });
  await test('other-brand winning_themes never contains acme\'s signal', async () => {
    assert.ok(!otherReport.winning_themes.some((t) => t.theme.includes('acme-only')));
    assert.equal(otherReport.winning_themes[0].theme, 'other-brand-only signal');
  });
  await test('other-brand losing_themes carries its own hypothesis', async () => {
    assert.equal(otherReport.losing_themes[0].theme, 'other-brand-only hypothesis');
  });
}

// ============================================================
// Section 3 — trailing-window boundary
// ============================================================
console.log('\n=== Section 3 — trailing-window boundary ===');

await clearTestDb();
{
  const windowDays = 14;

  // Inside the window (2 days ago).
  await seedClosedConversation({
    verdict: 'won',
    winning_signals_if_won: ['In-window signal'],
    generated_at: daysAgo(2),
  });
  // Outside the window (30 days ago, window is 14 days).
  await seedClosedConversation({
    verdict: 'won',
    winning_signals_if_won: ['Out-of-window signal'],
    generated_at: daysAgo(30),
  });
  // Outside the window, lost verdict.
  await seedClosedConversation({
    verdict: 'lost',
    hypothesis_if_lost: 'Out-of-window hypothesis',
    generated_at: daysAgo(30),
  });

  const report = await mineOutcomes({ brand: 'acme', windowDays });

  await test('won_count excludes the conversation outside the trailing window', async () => {
    assert.equal(report.won_count, 1);
  });
  await test('lost_count excludes the conversation outside the trailing window', async () => {
    assert.equal(report.lost_count, 0);
  });
  await test('winning_themes only contains the in-window signal', async () => {
    assert.equal(report.winning_themes.length, 1);
    assert.equal(report.winning_themes[0].theme, 'in-window signal');
  });
  await test('losing_themes is empty (its only entry is outside the window)', async () => {
    assert.equal(report.losing_themes.length, 0);
  });
  await test('window_start / window_end bracket exactly the requested windowDays', async () => {
    const spanMs = report.window_end.getTime() - report.window_start.getTime();
    assert.equal(Math.round(spanMs / (24 * 3600_000)), windowDays);
  });
}

// ============================================================
// Section 4 — default window constant is exported and used when unspecified
// ============================================================
console.log('\n=== Section 4 — default window ===');

await clearTestDb();
{
  const report = await mineOutcomes({ brand: 'acme' });
  await test('mineOutcomes() defaults window_days to DEFAULT_OUTCOME_MINING_WINDOW_DAYS', async () => {
    assert.equal(report.window_days, DEFAULT_OUTCOME_MINING_WINDOW_DAYS);
  });
}

// ============================================================
console.log(`\nPassed: ${passed}  Failed: ${failed}`);
await stopTestMongo();
if (failed > 0) process.exit(1);
process.exit(0);
