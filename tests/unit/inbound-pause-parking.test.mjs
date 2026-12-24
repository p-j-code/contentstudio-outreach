// tests/unit/inbound-pause-parking.test.mjs
//
// C2 fix: while the /pause kill switch is on, the
// inbound worker must PARK jobs (moveToDelayed + DelayedError), not consume
// them. Pre-fix it returned {skipped:true} — the job COMPLETED and the
// customer's message was gone forever: the webhook's Redis SETNX dedup even
// blocks the provider's redelivery, so nothing ever reprocessed it.
//
// Drives the exported processor with a fake job + the halt-flag test seam —
// hermetic, no Redis, no Mongo.
//
// Run: node tests/unit/inbound-pause-parking.test.mjs

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';

const { DelayedError } = await import('bullmq');
const { makeInboundProcessor } = await import('../../dist/jobs/workers/inbound-message.js');
const { __setHaltConnectionForTest } = await import('../../dist/engagement/halt-flag.js');

// Kill switch ON: an in-memory halt store where the global 'paused' key is set.
__setHaltConnectionForTest({
  get: async (key) => (key.endsWith('halt:paused') ? '1' : null),
  set: async () => {},
  del: async () => {},
});

const processor = makeInboundProcessor();

// ── T1: paused → job is moved to delayed, not completed ──────────────────────
{
  const moveCalls = [];
  const fakeJob = {
    id: 'job-1',
    data: { channel: 'whatsapp', from: '+910000010001', body: 'hello' },
    moveToDelayed: async (ts, token) => {
      moveCalls.push({ ts, token });
    },
  };

  const before = Date.now();
  await assert.rejects(
    () => processor(fakeJob, 'tok-abc'),
    (err) => err instanceof DelayedError,
    'processor must throw DelayedError so BullMQ treats the job as moved, not failed',
  );
  assert.equal(moveCalls.length, 1, 'job.moveToDelayed called exactly once');
  assert.ok(moveCalls[0].ts > before, 'delayed into the future');
  assert.ok(moveCalls[0].ts <= before + 5 * 60_000, 'recheck delay is short (constant re-poll, not hours)');
  assert.equal(moveCalls[0].token, 'tok-abc', 'the worker token is forwarded (required by BullMQ)');
  console.log('T1: paused inbound job parked via moveToDelayed + DelayedError — never completed');
}

// ── T2: the parked job carried NO completion value ───────────────────────────
// (Belt-and-suspenders: DelayedError propagating IS the proof — a returned
// value would have completed the job and destroyed the message.)
{
  let returned = 'not-called';
  const fakeJob = {
    id: 'job-2',
    data: { channel: 'whatsapp', from: '+910000010001', body: 'hello again' },
    moveToDelayed: async () => {},
  };
  try {
    returned = await processor(fakeJob, 'tok-2');
  } catch (err) {
    returned = err instanceof DelayedError ? 'delayed' : 'other-error';
  }
  assert.equal(returned, 'delayed', 'no completion value while paused');
  console.log('T2: paused path returns no completion value — message stays on the queue');
}

__setHaltConnectionForTest(null);

console.log('\ninbound-pause-parking: all checks passed');
process.exit(0);
