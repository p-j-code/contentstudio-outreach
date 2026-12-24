// Platform monitor config — tierCapBufferPct clamp unit test (6 bug 11).
// Verifies raw values outside [1,100] are clamped at config load time.
import assert from 'node:assert/strict';

process.env.MONGODB_URI        ??= 'mongodb://localhost:27017/test';
process.env.REDIS_URL          ??= 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.AI_PROVIDER_MODE   ??= 'mock';
process.env.AGENT_ENV          ??= 'local';

console.log('=== platform-monitor: tierCapBufferPct clamp ===\n');

// Import config loader and the resolver under test.
const { config } = await import('../../dist/config/loader.js');
const { platformMonitorConfig } = await import('../../dist/platform-monitor/config.js');

// Helper: patch config().agent.platform_monitor and read back the resolved value.
function resolvedPct(rawPct) {
  const cfg = config();
  const orig = cfg.agent.platform_monitor;
  cfg.agent.platform_monitor = { ...(orig ?? {}), tier_cap_buffer_pct: rawPct };
  try {
    return platformMonitorConfig().tierCapBufferPct;
  } finally {
    cfg.agent.platform_monitor = orig;
  }
}

assert.equal(resolvedPct(120), 100, 'tierCapBufferPct 120 must clamp to 100');
assert.equal(resolvedPct(-5),  1,   'tierCapBufferPct -5 must clamp to 1');
assert.equal(resolvedPct(50),  50,  'tierCapBufferPct 50 must pass through unchanged');
assert.equal(resolvedPct(1),   1,   'tierCapBufferPct 1 (lower bound) must pass through');
assert.equal(resolvedPct(100), 100, 'tierCapBufferPct 100 (upper bound) must pass through');
assert.equal(resolvedPct(0),   1,   'tierCapBufferPct 0 must clamp to 1');

console.log('all tierCapBufferPct clamp assertions passed\n');
