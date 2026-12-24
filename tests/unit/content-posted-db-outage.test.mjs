// tests/unit/content-posted-db-outage.test.mjs
//
// The social poster is answered 200 as soon as Redis accepts a content-posted delivery, so a Mongo
// outage must PARK the job (moveToDelayed + DelayedError), not fail it. On
// 2026-08-19/20 four deliveries (5 posts) burned 3 attempts in ~45s and were dropped
// into the failed set with no alert, because dlq_depth_check is skipped in local.
//
// Drives the exported processor with a fake job. Hermetic: no Redis, no Mongo.
//
// Run: node tests/unit/content-posted-db-outage.test.mjs

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';

const { DelayedError } = await import('bullmq');
const {
  makeContentPostedProcessor,
  alertContentPostedDlqOnFinalAttempt,
  isDatabaseUnreachable,
  ContentPostDataError,
} = await import('../../dist/jobs/workers/content-posted.js');
const { __setCriticalSendFnForTest } = await import('../../dist/telegram/bot.js');

const alerts = [];
let deliver = true;
__setCriticalSendFnForTest(async (brand, message) => {
  alerts.push({ brand, message });
  return deliver;
});
const settle = () => new Promise((r) => setTimeout(r, 20));

const named = (name, message = 'connect ECONNREFUSED 127.0.0.1:27017') =>
  Object.assign(new Error(message), { name });
const makeJob = (moves = []) => ({
  id: 'job-1',
  attemptsMade: 0,
  opts: { attempts: 3 },
  data: { delivery_id: 'd1', posts: [{ brand: 'globex', content_id: 'c1', platform: 'facebook_album' }] },
  moveToDelayed: async (ts, token) => moves.push({ ts, token }),
});
const OK = { upserted: 1, skipped: 0, failed: 0 };
const down = async () => { throw named('MongoServerSelectionError'); };

// T1: only "could not reach the database" counts as an outage.
for (const n of ['MongoServerSelectionError', 'MongooseServerSelectionError', 'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoPoolClearedError', 'MongoNotConnectedError', 'MongoTopologyClosedError']) {
  assert.equal(isDatabaseUnreachable(named(n)), true, n);
}
assert.equal(isDatabaseUnreachable(named('MongooseError', 'Operation `contentposts.findOneAndUpdate()` buffering timed out after 10000ms')), true);
assert.equal(isDatabaseUnreachable(named('MongooseError', 'something else')), false);
assert.equal(isDatabaseUnreachable(named('MongoServerError', 'E11000 duplicate key')), false);
assert.equal(isDatabaseUnreachable(new ContentPostDataError('bad entry')), false);
assert.equal(isDatabaseUnreachable('not an error'), false);
console.log('T1: outage errors recognised; data and server errors are not');

// T2: database down → parked with the worker token, and one alert for the whole outage.
{
  const moves = [];
  const before = Date.now();
  for (let i = 0; i < 5; i++) {
    await assert.rejects(() => makeContentPostedProcessor(down)(makeJob(moves), 'tok'), (e) => e instanceof DelayedError);
    await settle();
  }
  assert.equal(moves.length, 5);
  assert.ok(moves.every((m) => m.token === 'tok' && m.ts > before && m.ts < before + 5 * 60_000));
  assert.equal(alerts.length, 1, 'one alert per outage, not one per re-check');
  assert.equal(alerts[0].brand, 'globex');
  console.log('T2: 5 re-checks during one outage → parked 5 times, 1 alert');
}

// T3: recovery completes the job; a NEW outage alerts again.
{
  assert.deepEqual(await makeContentPostedProcessor(async () => OK)(makeJob(), 'tok'), OK);
  await assert.rejects(() => makeContentPostedProcessor(down)(makeJob(), 'tok'), DelayedError);
  await settle();
  assert.equal(alerts.length, 2);
  console.log('T3: recovery completes the delivery; the next outage alerts again');
}

// T4: bad data still fails normally (never parked forever).
{
  const moves = [];
  const bad = async () => { throw new ContentPostDataError('missing content_id'); };
  await assert.rejects(() => makeContentPostedProcessor(bad)(makeJob(moves), 'tok'), ContentPostDataError);
  assert.equal(moves.length, 0);
  console.log('T4: invalid data is not parked');
}

// T5: final failure alerts in local mode; earlier attempts stay quiet.
{
  alerts.length = 0;
  await alertContentPostedDlqOnFinalAttempt({ ...makeJob(), attemptsMade: 2 }, new Error('x'));
  assert.equal(alerts.length, 0);
  await alertContentPostedDlqOnFinalAttempt({ ...makeJob(), attemptsMade: 3 }, new Error('bad `value`'));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /c1/);
  assert.equal((alerts[0].message.match(/`/g) ?? []).length % 2, 0, 'backticks stay paired for Telegram Markdown');
  await alertContentPostedDlqOnFinalAttempt(undefined, new Error('x'));
  assert.equal(alerts.length, 1);
  console.log('T5: final failure alerts once; non-final attempts and a missing job do not');
}

console.log('\nAll content-posted DB-outage tests passed');
process.exit(0);
