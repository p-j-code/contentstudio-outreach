// Platform monitor — alerts hardening: Markdown escaping + auto-resubmit budget gate.
// No Mongo or live Redis needed — uses test seams (__setAlertsNotify, __setAlertsRedis).
import assert from 'node:assert/strict';
process.env.MONGODB_URI               ??= 'mongodb://localhost:27017/test';
process.env.REDIS_URL                 ??= 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN        ??= 'test-token';
process.env.TELEGRAM_DEFAULT_CHAT_ID  ??= 'test-chat-id';
process.env.AI_PROVIDER_MODE          ??= 'mock';
process.env.AGENT_ENV                 ??= 'local';

const {
  alertTemplateChange,
  sendPlatformAlert,
  __setAlertsNotify,
  __setAlertsRedis,
} = await import('../../dist/platform-monitor/alerts.js');

console.log('=== platform-monitor: alerts hardening ===\n');

// ----------------------------------------------------------------
// Section 1 — Markdown escaping does not corrupt the message body
// ----------------------------------------------------------------
{
  let captured = [];
  __setAlertsNotify(async (_chatId, body) => { captured.push(body); return true; });

  await alertTemplateChange(null, {
    name: 'tmpl_v2',
    language: 'en',
    status: 'REJECTED',
    reason: '`low_quality` rating — see *this*',
    entity_type: 'template',
    entity_key: 'tmpl_v2',
    state_updated_at: new Date(),
    source: 'webhook',
  });

  assert.equal(captured.length, 1, 'notify called exactly once — no retry needed on successful send');
  // The raw backtick-delimited span must not appear verbatim in the message
  assert.ok(!captured[0].includes('`low_quality`'), 'raw backtick span not in message');
  // The raw bold span must not appear verbatim
  assert.ok(!captured[0].includes('*this*'), 'raw bold asterisk span not in message');
  // Content is preserved (just escaped)
  assert.ok(captured[0].includes('low') && captured[0].includes('quality'), 'content preserved after escaping');

  console.log('  ✓ Section 1: Markdown escaping correct, notify called once');
}

// ----------------------------------------------------------------
// Section 2 — Plain-text fallback fires when Markdown send fails
// ----------------------------------------------------------------
{
  let captured = [];
  let callCount = 0;
  __setAlertsNotify(async (_chatId, body) => {
    callCount++;
    captured.push(body);
    return callCount > 1; // first call fails (simulates 400), second succeeds
  });

  await sendPlatformAlert('warn', 'Hello *world* and `code`');

  assert.equal(callCount, 2, 'notify called twice: Markdown attempt + plain-text retry');
  assert.ok(!captured[1].includes('*world*'), 'bold stripped on plain-text retry');
  assert.ok(!captured[1].includes('`code`'), 'code span stripped on plain-text retry');
  assert.ok(captured[1].includes('world'), 'content "world" preserved on retry');
  assert.ok(captured[1].includes('code'), 'content "code" preserved on retry');

  console.log('  ✓ Section 2: Plain-text fallback fires; content preserved, Markdown stripped');
}

// ----------------------------------------------------------------
// Section 3 — Budget gate fires on excess (cap = 2, 3rd call blocked)
// ----------------------------------------------------------------
{
  class MemRedis {
    map = new Map();
    async incr(key) { const v = (this.map.get(key) ?? 0) + 1; this.map.set(key, v); return v; }
    async expire() { /* no-op */ }
  }

  const redis = new MemRedis();
  __setAlertsRedis(redis);

  // Mutate config for auto mode + low budget
  const { config } = await import('../../dist/config/loader.js');
  const cfg = config();
  cfg.agent.platform_monitor ??= {};
  cfg.agent.platform_monitor.template_resubmit_auto_budget = 2;
  cfg.agent.platform_monitor.template_resubmit_mode = 'auto';

  let captured = [];
  __setAlertsNotify(async (_chatId, body) => { captured.push(body); return true; });

  const makeDoc = (name) => ({
    name,
    language: 'en',
    status: 'REJECTED',
    reason: 'quality_issue',
    entity_type: 'template',
    entity_key: name,
    state_updated_at: new Date(),
    source: 'webhook',
  });

  // Call 1 — within budget (incr → 1 ≤ 2) → auto-resubmit fires (may fail on Mongo, caught)
  await alertTemplateChange(null, makeDoc('t1'));
  await new Promise((r) => setTimeout(r, 150));

  // Call 2 — within budget (incr → 2 ≤ 2) → auto-resubmit fires
  await alertTemplateChange(null, makeDoc('t2'));
  await new Promise((r) => setTimeout(r, 150));

  // Call 3 — over budget (incr → 3 > 2) → budget-exhausted alert fires via notify
  await alertTemplateChange(null, makeDoc('t3'));
  await new Promise((r) => setTimeout(r, 150));

  const budgetAlert = captured.find(
    (b) => b.includes('budget exhausted') || b.includes('Auto-resubmit budget'),
  );
  assert.ok(budgetAlert, 'budget-exhausted alert captured for 3rd call');
  assert.ok(
    !budgetAlert.includes('t1') && !budgetAlert.includes('t2'),
    'budget alert refers to t3, not earlier templates',
  );
  assert.ok(budgetAlert.includes('t3'), 'budget alert body names the blocked template');

  // Verify Redis was incremented 3 times total across the 3 calls
  const hour = new Date().toISOString().slice(0, 13);
  const budgetKey = [...redis.map.keys()].find((k) => k.includes(`auto_resubmit_budget:${hour}`));
  assert.ok(budgetKey, 'Redis key created with expected hour-scoped pattern');
  assert.equal(redis.map.get(budgetKey), 3, 'Redis key incremented 3 times');

  console.log('  ✓ Section 3: Budget gate enforced — 3rd call blocked, budget alert sent');
}

// ----------------------------------------------------------------
// Section 4 — Budget key is hour-scoped
// ----------------------------------------------------------------
{
  class MemRedis {
    map = new Map();
    async incr(key) { const v = (this.map.get(key) ?? 0) + 1; this.map.set(key, v); return v; }
    async expire() {}
  }

  const redis4 = new MemRedis();
  __setAlertsRedis(redis4);

  // Set a generous budget so the gate stays open
  const { config } = await import('../../dist/config/loader.js');
  const cfg = config();
  cfg.agent.platform_monitor.template_resubmit_auto_budget = 10;
  cfg.agent.platform_monitor.template_resubmit_mode = 'auto';

  __setAlertsNotify(async () => true);

  await alertTemplateChange(null, {
    name: 't_hour_check',
    language: 'en',
    status: 'REJECTED',
    reason: '',
    entity_type: 'template',
    entity_key: 't_hour_check',
    state_updated_at: new Date(),
    source: 'webhook',
  });
  await new Promise((r) => setTimeout(r, 150));

  const hour = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const keyPattern = `auto_resubmit_budget:${hour}`;
  const matchingKey = [...redis4.map.keys()].find((k) => k.includes(keyPattern));
  assert.ok(matchingKey, `Redis key matches pattern *auto_resubmit_budget:YYYY-MM-DDTHH (got: ${[...redis4.map.keys()].join(', ')})`);

  // Key should be incremented at least once (fire-and-forget may have run)
  assert.ok((redis4.map.get(matchingKey) ?? 0) >= 1, 'Key incremented at least once');

  console.log(`  ✓ Section 4: Budget key is hour-scoped (key: ${matchingKey})`);
}

// Cleanup test seams
__setAlertsNotify(null);
__setAlertsRedis(null);

console.log('\n✅ platform-alerts-hardening passed\n');
