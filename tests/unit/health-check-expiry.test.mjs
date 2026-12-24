/**
 * tests/unit/health-check-expiry.test.mjs — `monitoring.health_checks[].expires_on` must be
 * honoured.
 *
 * THE BUG: the field was parsed by config/schemas.ts and typed in
 * config/types.ts, but read by nothing. An entry that had aged out kept being
 * pinged, so the moment its token/URL stopped resolving the monitor paged the
 * operator that a product URL was "down" — a self-inflicted false alarm that this
 * field exists precisely to prevent. Live example in the shipped config: the
 * guided-demo entry carries a token with `expires_on: 2026-08-24`.
 *
 * Sections:
 *   1 — isExpired() semantics, including the deliberate fail-OPEN on a bad value.
 *   2 — the shipped config's expiring entry is wired correctly.
 *
 * Run: node tests/unit/health-check-expiry.test.mjs
 */

import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err.message}`);
    failed++;
  }
}

const { isExpired, redactHealthCheckUrl } = await import('../../dist/monitoring/health-checks.js');
const { evaluateRuntimeReadiness } = await import('../../dist/monitoring/runtime-health.js');
const { config } = await import('../../dist/config/loader.js');

const NOW = new Date('2026-09-01T00:00:00Z');

console.log('Section 1 — isExpired semantics');

test('a date in the past is expired', () => {
  assert.equal(isExpired('2026-08-24', NOW), true);
});

test('a date in the future is not expired', () => {
  assert.equal(isExpired('2027-01-01', NOW), false);
});

test('an absent expires_on is never expired (the common case)', () => {
  assert.equal(isExpired(undefined, NOW), false);
});

test('an empty string is never expired', () => {
  assert.equal(isExpired('', NOW), false);
});

test('an unparseable value FAILS OPEN — keeps monitoring', () => {
  // Deliberate: dropping a check because someone typo'd a date would silently
  // stop monitoring a live product URL, which is the worse of the two failures.
  assert.equal(isExpired('not-a-date', NOW), false);
  assert.equal(isExpired('2026-13-45', NOW), false);
});

test('the boundary is strict — expiring exactly now is not yet expired', () => {
  const exact = new Date('2026-09-01T00:00:00Z');
  assert.equal(isExpired(exact.toISOString(), exact), false);
});

console.log('Section 2 — the shipped config is wired correctly');

// Read the BASE config file, not config().agent — the local overlay deliberately
// sets `monitoring.health_checks: []` to skip URL pings in dev, so the resolved
// view is empty here and would make these assertions vacuous.
const { parse: parseYaml } = await import('yaml');
const { readFile } = await import('node:fs/promises');
const baseAgent = parseYaml(await readFile(new URL('../../config/agent.yaml', import.meta.url), 'utf8'));
const checks = baseAgent.monitoring?.health_checks ?? [];

test('the resolved local view really is empty (overlay works as documented)', () => {
  assert.deepEqual(config().agent.monitoring.health_checks, []);
});

test('every configured check has a url and interval', () => {
  assert.ok(checks.length > 0, 'no health checks configured in base agent.yaml');
  for (const c of checks) {
    assert.ok(typeof c.url === 'string' && c.url.length > 0);
    assert.ok(typeof c.interval_min === 'number' && c.interval_min > 0);
  }
});

test('any expires_on present in config parses as a real date', () => {
  const dated = checks.filter((c) => c.expires_on);
  for (const c of dated) {
    assert.ok(
      !Number.isNaN(new Date(c.expires_on).getTime()),
      `health check ${c.url} has an unparseable expires_on: ${c.expires_on}`,
    );
  }
});

test('an already-expired shipped entry would be skipped, not pinged', () => {
  // Guards the real scenario: after 2026-08-24 the guided-demo token dies. The
  // monitor must drop that entry rather than alert on its 4xx.
  const dated = checks.filter((c) => c.expires_on);
  if (dated.length === 0) return; // nothing dated in config — nothing to assert
  const farFuture = new Date('2099-01-01T00:00:00Z');
  for (const c of dated) {
    assert.equal(isExpired(c.expires_on, farFuture), true);
  }
});

console.log('Section 3 — monitor URL redaction');

test('userinfo and every query value are redacted while the target remains identifiable', () => {
  const safe = redactHealthCheckUrl('https://alice:super-secret@example.com/demo?token=abc123&view=private#frag');
  assert.ok(safe.startsWith('https://example.com/demo?'));
  assert.ok(safe.includes('token='));
  assert.ok(safe.includes('view='));
  for (const secret of ['alice', 'super-secret', 'abc123', 'private', 'frag']) {
    assert.ok(!safe.includes(secret), `redacted URL leaked ${secret}`);
  }
});

test('a URL without secrets remains useful in logs', () => {
  assert.equal(redactHealthCheckUrl('https://example.com/health'), 'https://example.com/health');
});

console.log('Section 4 — truthful runtime readiness');

const baseReadinessDeps = {
  now: () => new Date('2026-09-01T00:00:00.000Z'),
  runtimeState: () => ({ ready: true, shuttingDown: false }),
  mongoState: () => 1,
  mongoPing: async () => {},
  queueRequired: () => true,
  redisState: () => 'ready',
  redisPing: async () => {},
  workers: () => ({ required: true, startup_completed: true, active: 13, expected: 13, running: 13, ok: true }),
  timeoutMs: 50,
};

await testAsync('all required dependencies healthy → ready', async () => {
  const report = await evaluateRuntimeReadiness(baseReadinessDeps);
  assert.equal(report.ok, true);
  assert.equal(report.status, 'ready');
  assert.equal(report.ts, '2026-09-01T00:00:00.000Z');
});

await testAsync('Mongo ping failure is a truthful not_ready without error/connection detail leakage', async () => {
  const report = await evaluateRuntimeReadiness({
    ...baseReadinessDeps,
    mongoPing: async () => { throw new Error('mongodb://user:password@secret-host/db'); },
  });
  assert.equal(report.ok, false);
  assert.equal(report.status, 'not_ready');
  assert.equal(report.checks.mongo.ok, false);
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes('password'));
  assert.ok(!serialized.includes('secret-host'));
});

await testAsync('Redis/worker failure and shutdown both make readiness false', async () => {
  const redisDown = await evaluateRuntimeReadiness({
    ...baseReadinessDeps,
    redisState: () => 'reconnecting',
    workers: () => ({ required: true, startup_completed: true, active: 12, expected: 13, running: 12, ok: false }),
  });
  assert.equal(redisDown.ok, false);
  assert.equal(redisDown.checks.redis.ok, false);
  assert.equal(redisDown.checks.workers.ok, false);

  const shuttingDown = await evaluateRuntimeReadiness({
    ...baseReadinessDeps,
    runtimeState: () => ({ ready: false, shuttingDown: true }),
  });
  assert.equal(shuttingDown.ok, false);
  assert.equal(shuttingDown.status, 'shutting_down');
});

await testAsync('intentionally disabled local queue infrastructure is not required', async () => {
  const report = await evaluateRuntimeReadiness({
    ...baseReadinessDeps,
    queueRequired: () => false,
    redisState: () => { throw new Error('must not be called'); },
    redisPing: async () => { throw new Error('must not be called'); },
    workers: () => ({ required: false, startup_completed: true, active: 0, expected: 0, running: 0, ok: true }),
  });
  assert.equal(report.ok, true);
  assert.equal(report.checks.redis.status, 'disabled');
  assert.equal(report.checks.redis.required, false);
});

console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
