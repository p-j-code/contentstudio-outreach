/** Focused topology-aware config watcher regression test. */

process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'config-hot-reload-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV = 'local';
process.env.DRY_RUN = 'true';

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { Config, ConfigValidationError } = await import('../../dist/config/loader.js');

const root = mkdtempSync(join(tmpdir(), 'outreach-config-watch-'));
const configDir = join(root, 'config');
cpSync(join(process.cwd(), 'config'), configDir, { recursive: true });

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.stack ?? err}`);
    process.exitCode = 1;
  }
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('timed out waiting for config reload');
}

const cfg = new Config(configDir);
const brand = 'watch-test';
const baseShadow = cfg.agent.shadow_mode === true;
const desiredShadow = !baseShadow;
const overlayPath = join(configDir, 'overlays', `agent.${brand}.brand.overlay.yaml`);
const initialView = cfg.forBrand(brand);
assert.equal(initialView.isShadowMode(), baseShadow);

const stop = cfg.watch();
try {
  await test('adding a new brand overlay invalidates the already-cached inherited view', async () => {
    writeFileSync(overlayPath, `agent:\n  shadow_mode: ${desiredShadow}\n`, 'utf8');
    await waitFor(() => cfg.forBrand(brand).isShadowMode() === desiredShadow);
  });

  await test('a malformed hot edit keeps the previous valid brand view', async () => {
    const validView = cfg.forBrand(brand);
    writeFileSync(overlayPath, 'agent:\n  shadow_mode: definitely-not-a-boolean\n', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(cfg.forBrand(brand), validView);
    assert.equal(cfg.forBrand(brand).isShadowMode(), desiredShadow);
  });

  await test('deleting a brand overlay returns the brand to inherited base config', async () => {
    rmSync(overlayPath);
    await waitFor(() => cfg.forBrand(brand).isShadowMode() === baseShadow);
  });

  await test('invalid brand values cannot escape the overlays directory', () => {
    assert.throws(() => cfg.forBrand('../escape'), ConfigValidationError);
  });
} finally {
  stop();
  cfg.closeWatchers();
  rmSync(root, { recursive: true, force: true });
}

if (!process.exitCode) console.log(`\n✅ Config hot reload: ${passed} focused assertions passed.`);
