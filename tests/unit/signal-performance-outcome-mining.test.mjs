/**
 * signal-performance.ts's outcome-mining integration.
 *
 * Proves `signalPerformance()` surfaces the aggregate outcome data by
 * actually CALLING `mineOutcomes()` — not by re-deriving the theme-frequency
 * aggregation logic itself. The test seeds won/lost post-mortems, then asserts
 * `signalPerformance().outcome_mining` is byte-identical (deep-equal, modulo the
 * Date fields' millisecond jitter) to calling `mineOutcomes()` directly with the
 * same window — if the report were hand-rolled from scratch it would need to
 * duplicate the exact same grouping/sort logic to match by coincidence.
 *
 * Run: tsc && node tests/unit/signal-performance-outcome-mining.test.mjs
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

const { signalPerformance } = await import('../../dist/enrichment/signal-performance.js');
const { mineOutcomes } = await import('../../dist/learning/outcome-mining.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationScore } = await import('../../dist/db/models/conversation-score.js');

await startTestMongo();
await clearTestDb();

async function seedClosedConversation({ brand = 'acme', verdict, winning_signals_if_won, hypothesis_if_lost, generated_at = new Date() }) {
  const lead = await Lead.create({
    brand,
    source: 'mock',
    business_name: `${brand}-${verdict}-${Math.random().toString(36).slice(2, 8)}`,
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

console.log('\n=== signalPerformance() surfaces outcome_mining via mineOutcomes() ===');

await clearTestDb();
{
  await seedClosedConversation({ verdict: 'won', winning_signals_if_won: ['Fast reply times', 'Unprompted pricing question'] });
  await seedClosedConversation({ verdict: 'won', winning_signals_if_won: ['Fast reply times'] });
  await seedClosedConversation({ verdict: 'lost', hypothesis_if_lost: 'Lead stalled on price.' });

  const report = await signalPerformance();

  await test('SignalReport carries an outcome_mining field', async () => {
    assert.ok(report.outcome_mining, 'outcome_mining must be present');
  });
  await test('outcome_mining.won_count/lost_count reflect the seeded post-mortems (not zeroed/stubbed)', async () => {
    assert.equal(report.outcome_mining.won_count, 2);
    assert.equal(report.outcome_mining.lost_count, 1);
  });
  await test('outcome_mining.winning_themes ranks the recurring theme first, matching mineOutcomes()\' own frequency logic', async () => {
    assert.equal(report.outcome_mining.winning_themes[0].theme, 'fast reply times');
    assert.equal(report.outcome_mining.winning_themes[0].count, 2);
  });

  // The crux of the "delegates, doesn't re-derive" requirement: call mineOutcomes()
  // directly with the same effective options and diff the two reports field-by-field.
  // `conversation_ids` come from Mongo's `$addToSet`, whose element order isn't
  // guaranteed across separate aggregation runs — sort before comparing so the
  // assertion is about theme/count fidelity, not incidental set ordering.
  const normalizeThemes = (themes) =>
    themes.map((t) => ({ ...t, conversation_ids: [...t.conversation_ids].sort() }));
  const direct = await mineOutcomes();
  await test('outcome_mining matches a direct mineOutcomes() call — proves delegation, not re-derivation', async () => {
    assert.equal(report.outcome_mining.won_count, direct.won_count);
    assert.equal(report.outcome_mining.lost_count, direct.lost_count);
    assert.deepEqual(normalizeThemes(report.outcome_mining.winning_themes), normalizeThemes(direct.winning_themes));
    assert.deepEqual(normalizeThemes(report.outcome_mining.losing_themes), normalizeThemes(direct.losing_themes));
    assert.equal(report.outcome_mining.window_days, direct.window_days);
  });
}

console.log('\n=== signalPerformance({ since }) derives outcome_mining\'s window from the same `since` ===');

await clearTestDb();
{
  const days = 10;
  const since = new Date(Date.now() - days * 24 * 3600_000);

  // Inside the caller's window.
  await seedClosedConversation({ verdict: 'won', winning_signals_if_won: ['In-window signal'], generated_at: new Date(Date.now() - 1 * 24 * 3600_000) });
  // Outside a 10-day window (20 days ago) but inside outcome-mining's own 30-day default —
  // proves the windowDays passed through is actually derived from `since`, not hardcoded to 30.
  await seedClosedConversation({ verdict: 'won', winning_signals_if_won: ['Out-of-window signal'], generated_at: new Date(Date.now() - 20 * 24 * 3600_000) });

  const report = await signalPerformance({ since });

  await test('outcome_mining.window_days is derived from the caller\'s `since`, not the 30-day default', async () => {
    assert.equal(report.outcome_mining.window_days, days);
  });
  await test('outcome_mining excludes the post-mortem outside the derived window', async () => {
    assert.equal(report.outcome_mining.won_count, 1);
    assert.equal(report.outcome_mining.winning_themes.length, 1);
    assert.equal(report.outcome_mining.winning_themes[0].theme, 'in-window signal');
  });
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
await stopTestMongo();
if (failed > 0) process.exit(1);
process.exit(0);
