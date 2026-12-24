/**
 * Smoke test: followup-cache stage key behaviour.
 *
 * Tests run in-memory — no MongoDB, Redis, or AI keys needed.
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local DISABLE_QUEUE=1 node tests/unit/followup-cache-stage.test.mjs
 */

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Stub env vars required by the config loader before any workspace import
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

// ── helpers ────────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;

function assert(cond, label) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}

function assertNull(val, label) { assert(val === null, label); }
function assertNotNull(val, label) { assert(val !== null, label); }

// ── import module under test ───────────────────────────────────────────────
const { storeFollowups, findFollowupMatch } = await import('../../dist/conversation/followup-cache.js');

// Use a question whose text closely matches the lookup query so trigram/token strategies fire.
// The cache uses lexical similarity (trigrams, token overlap, substring) — NOT semantic.
const sampleQ = [
  {
    q: 'what is the pricing plan for acme software',
    intent: 'pricing_question',
    prepared_answer: 'Acme costs ₹2999/month',
    confidence: 0.9,
  },
];
// Inbound body that shares enough tokens/trigrams with the predicted Q above.
const matchingInbound = 'what is the pricing plan for acme';

// ── Test 1: Post-fix order — stage-advancing turn stores with new stage → HIT ─
console.log('\nTest 1 — Stage-advancing turn caches with new stage (post-fix order)');
// Simulate post-fix: storeFollowups is called AFTER applyLeadStateUpdate,
// so the stage passed is the NEW stage ('engaged').
storeFollowups('lead1', 'whatsapp', 'engaged', sampleQ);
const r1 = findFollowupMatch('lead1', 'whatsapp', 'engaged', matchingInbound);
assertNotNull(r1, 'cache HIT when stored stage matches lookup stage');

// ── Test 2: Pre-fix order — storing with old stage produces MISS ────────────
console.log('\nTest 2 — Pre-fix order produces cache miss (regression baseline)');
storeFollowups('lead2', 'whatsapp', 'touched', sampleQ);  // stored with PRE-update stage
const r2 = findFollowupMatch('lead2', 'whatsapp', 'engaged', matchingInbound);
assertNull(r2, 'cache MISS when stored stage ("touched") ≠ lookup stage ("engaged")');

// ── Test 3: Stage-stable turn still hits ────────────────────────────────────
console.log('\nTest 3 — Stage-stable turn still hits cache');
storeFollowups('lead3', 'email', 'engaged', sampleQ);
const r3 = findFollowupMatch('lead3', 'email', 'engaged', matchingInbound);
assertNotNull(r3, 'cache HIT for stable-stage turn (no regression)');

// ── Test 4: Manual stage change after write still invalidates ───────────────
console.log('\nTest 4 — Manual stage change after write still invalidates cache');
storeFollowups('lead4', 'whatsapp', 'engaged', sampleQ);
const r4 = findFollowupMatch('lead4', 'whatsapp', 'demo_booked', matchingInbound);
assertNull(r4, 'cache MISS when stage diverged to "demo_booked" (correct invalidation)');

// ── Test 5: Static ordering assertion ──────────────────────────────────────
console.log('\nTest 5 — Orchestrator: storeFollowups appears AFTER applyLeadStateUpdate');
const orchestratorSrc = readFileSync(
  path.join(__dirname, '../../src/conversation/orchestrator.ts'),
  'utf-8',
);
const lines = orchestratorSrc.split('\n');
let applyLine = -1;
let storeLine = -1;
lines.forEach((line, i) => {
  if (applyLine === -1 && line.includes('applyLeadStateUpdate(lead, plan)')) applyLine = i + 1;
  if (storeLine === -1 && line.includes('storeFollowups(')) storeLine = i + 1;
});
assert(applyLine > 0 && storeLine > 0, `both calls found (applyLeadStateUpdate:${applyLine}, storeFollowups:${storeLine})`);
assert(storeLine > applyLine, `storeFollowups (line ${storeLine}) is after applyLeadStateUpdate (line ${applyLine})`);

// ── Summary ─────────────────────────────────────────────────────────────────
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
