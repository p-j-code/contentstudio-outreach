/**
 * Kill the double account selection: touch-runner used to
 * call selectAccount() once at step-execution time (to stamp the draft's
 * account_id) and AGAIN inside dispatchDraft at send time — two independent
 * picks that could resolve to two different accounts, so capacity got
 * validated against one account while the send happened from another.
 *
 * Section A — static proof: dispatchDraft's compiled source contains no
 *   selectAccount() call at all; the whole module contains exactly TWO call
 *   sites — one per draft-creation code path (executeStep's text-opener path,
 *   executeVoiceNoteStep's voice-note path added) — and
 *   NEITHER of them lives inside dispatchDraft.
 * Section B — behavioural proof (manual/review path): after a draft is
 *   created with a specific account, make EVERY account for that channel
 *   unusable to a fresh selectAccount() call, then run dispatchDraft directly
 *   and via approveTouch(). Both reach the guard (reason 'dry_run') using the
 *   ORIGINALLY selected account_id instead of failing with
 *   'no_account_available' — proving neither call re-selects.
 * Section C — behavioural proof (auto-send bounded-retry path): the SAME
 *   technique applied to touch-runner's retry re-entry branch, which also
 *   goes through dispatchDraft without any account selection of its own.
 *
 * Run: npx tsc && npm run build && node tests/unit/touch-runner-single-account-selection.test.mjs
 * Requires: mongodb-memory-server (via tests/integration/_setup.mjs).
 */

import '../helpers/env-preamble.mjs';
import { readFileSync } from 'node:fs';
import { Types } from 'mongoose';

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (JSON.stringify(value) === JSON.stringify(expected)) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}

// ══════════════════════════════════════════════════════════════
// Section A — static proof on the compiled source
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section A: exactly two selectAccount() call sites in touch-runner.js (one per draft-creation path) ===\n');

const source = readFileSync('./dist/outreach/touch-runner.js', 'utf8');
// Strip comments before counting — tsc preserves them in the emitted .js, and
// this module's own comments talk ABOUT selectAccount() (that's the point of
// this test), which would otherwise inflate the count without a real call.
const codeOnly = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((line) => line.replace(/\/\/.*$/, ''))
  .join('\n');
const totalCalls = (codeOnly.match(/selectAccount\(/g) ?? []).length;
ok('touch-runner.js calls selectAccount() exactly twice — once per draft-creation path, never at dispatch time', totalCalls, 2);

const dispatchDraftStart = source.indexOf('async function dispatchDraft');
const dispatchDraftBody = dispatchDraftStart >= 0 ? source.slice(dispatchDraftStart, dispatchDraftStart + 2000) : '';
ok('dispatchDraft() body exists in the compiled output', dispatchDraftBody.length > 0, true);
ok('dispatchDraft() itself contains NO selectAccount() call', dispatchDraftBody.includes('selectAccount('), false);

// ══════════════════════════════════════════════════════════════
// Mongo-backed behavioural proof
// ══════════════════════════════════════════════════════════════
const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
await startTestMongo();
await clearTestDb();

const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');
__setHaltConnectionForTest({ get: async () => null, set: async () => {}, del: async () => {} });

const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Message } = await import('../../dist/db/models/message.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { executeStep, dispatchDraft, approveTouch } = await import('../../dist/outreach/touch-runner.js');
const { getSequenceStrategy } = await import('../../dist/outreach/sequences.js');
const { selectAccount } = await import('../../dist/engagement/account-selector.js');
const { config } = await import('../../dist/config/loader.js');

async function seedEmailAccount(key) {
  return Account.create({
    account_key: key,
    channel: 'email',
    persona: 'brand_team',
    identifier: 'outreach@acme.example',
    display_name: 'Test Account Test',
    roles: [],
    daily_cap: 50,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
}

async function makeAllAccountsUnusable(brand) {
  await Account.updateMany({ channel: 'email' }, { $set: { status: 'paused' } });
  // Confirm a FRESH selectAccount() call now genuinely fails — the premise
  // the rest of this test depends on to detect a hidden re-selection.
  const fresh = await selectAccount({ lead_id: new Types.ObjectId(), channel: 'email', brand });
  return fresh;
}

// ══════════════════════════════════════════════════════════════
// Section B — manual/review path: dispatchDraft() + approveTouch()
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section B: manual review path reuses the originally-selected account ===\n');

const acct1 = await seedEmailAccount('p3a-select-b1');
await seedEmailAccount('p3a-select-b2');

const strategy = getSequenceStrategy('email_first_direct');
const lead = await Lead.create({
  source: 'mock',
  business_name: 'Single Selection Bakes',
  channels: { email: { address: 'owner@single-selection.example.com', verified: true, unsubscribed: false } },
});

const seq = await OutreachSequence.create({
  lead_id: lead._id,
  strategy_name: 'email_first_direct',
  status: 'active',
  current_step: 0,
  total_steps: strategy.steps.length,
  started_at: new Date(),
});

// Review mode — executeStep does the ONE selectAccount() call and stops at
// "notify for approval". Pinned explicitly: config/agent.yaml ships
// `auto_send: true` for autonomous outreach, and this section must test the
// review path regardless (the auto-send path is exercised further down).
config().agent.outreach.auto_send = false;
const stepResult = await executeStep(seq, lead, 1);
ok('executeStep (review mode) ok', stepResult.ok, true);

const draftBefore = await Message.findById(stepResult.message_id).lean();
ok('draft was created with an account_id', draftBefore.account_id != null, true);
const originalAccountId = String(draftBefore.account_id);

const freshSelectResult = await makeAllAccountsUnusable(lead.brand);
ok('a FRESH selectAccount() call now returns null (every account made unusable)', freshSelectResult, null);

// dispatchDraft() directly — if it re-selected, it would get null → 'no_account_available'.
const directDispatch = await dispatchDraft(stepResult.message_id, lead, 'email');
ok("dispatchDraft() does NOT fail with 'no_account_available'", directDispatch.reason !== 'no_account_available', true);
ok("dispatchDraft() reaches the real guard instead ('dry_run')", directDispatch.reason, 'dry_run');

const draftAfterDirect = await Message.findById(stepResult.message_id).lean();
ok('Message.account_id is UNCHANGED after dispatchDraft()', String(draftAfterDirect.account_id), originalAccountId);

// approveTouch() wraps dispatchDraft() — prove the wrapper doesn't reintroduce a second call either.
const approveResult = await approveTouch(seq._id);
ok("approveTouch() does NOT fail with 'no_account_available'", approveResult.reason !== 'no_account_available', true);
ok("approveTouch() surfaces the same guard reason ('dry_run')", approveResult.reason, 'dry_run');

const draftAfterApprove = await Message.findById(stepResult.message_id).lean();
ok('Message.account_id is STILL unchanged after approveTouch()', String(draftAfterApprove.account_id), originalAccountId);

// ══════════════════════════════════════════════════════════════
// Section C — auto-send bounded-retry re-entry path
// ══════════════════════════════════════════════════════════════
console.log('\n=== Section C: auto-send retry re-entry path reuses the originally-selected account ===\n');

await clearTestDb();
await seedEmailAccount('p3a-select-c1');

config().agent.outreach.auto_send = true;

const lead2 = await Lead.create({
  source: 'mock',
  business_name: 'Single Selection Retry Bakes',
  channels: { email: { address: 'owner@single-selection-retry.example.com', verified: true, unsubscribed: false } },
});

let seq2 = await OutreachSequence.create({
  lead_id: lead2._id,
  strategy_name: 'email_first_direct',
  status: 'active',
  current_step: 0,
  total_steps: strategy.steps.length,
  started_at: new Date(),
});

// First attempt: fresh path, ONE selectAccount() call, dry_run blocks it,
// dispatch_attempts becomes 1 (touch stays pending — see the companion
// touch-stamping-truth test for the full retry/alert assertions).
const first = await executeStep(seq2, lead2, 1);
ok('first auto-send attempt is blocked (dry_run) but ok:true (retry queued)', first.ok, true);
seq2 = await OutreachSequence.findById(seq2._id);
const originalAccountId2 = String((await Message.findById(seq2.touches[0].message_id).lean()).account_id);

const freshSelectResult2 = await makeAllAccountsUnusable(lead2.brand);
ok('Section C: a FRESH selectAccount() call now returns null too', freshSelectResult2, null);

// Second attempt re-enters via the retry branch — dispatchDraft() must reuse
// the SAME account_id already on the draft, not fail with no_account_available.
const second = await executeStep(seq2, lead2, 1);
ok('retry re-entry attempt still reaches the guard (dry_run), not no_account_available', second.reason, 'dry_run');

seq2 = await OutreachSequence.findById(seq2._id);
const messageAfterRetry = await Message.findById(seq2.touches[0].message_id).lean();
ok('Message.account_id after the retry attempt is unchanged', String(messageAfterRetry.account_id), originalAccountId2);
ok('touch dispatch_attempts advanced to 2 (both attempts used the same draft/account)', seq2.touches[0].dispatch_attempts, 2);
ok('sequence still has exactly ONE touch for step 1 (retry reused the draft, no duplicate)', seq2.touches.length, 1);

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
} else {
  console.log(
    '\n✅ touch-runner selects an account exactly once per touch — the manual-' +
      'review, direct-dispatch, and auto-send-retry paths all reuse the draft\'s original account_id.',
  );
}
