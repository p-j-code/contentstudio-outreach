/**
 * The repository must be safe to clone and run. These checks read the committed
 * configuration and .env.example, so loosening a default fails the build.
 *
 * Run: npm run build && node tests/unit/safe-defaults.test.mjs
 */
import '../helpers/env-preamble.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { parse } from 'yaml';

const yaml = (path) => parse(readFileSync(path, 'utf8')) ?? {};
const agent = yaml('config/agent.yaml');
const { EnvSchema } = await import('../../dist/utils/env.js');

const envExample = Object.fromEntries(
  readFileSync('.env.example', 'utf8')
    .split('\n')
    .filter((line) => /^[A-Z0-9_]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
);

test('.env.example runs locally in mock mode with dry run on and Telegram off', () => {
  assert.equal(envExample.AGENT_ENV, 'local');
  assert.equal(envExample.AI_PROVIDER_MODE, 'mock');
  assert.equal(envExample.DRY_RUN, 'true');
  assert.equal(envExample.DISABLE_TELEGRAM_SEND, '1');
  const parsed = EnvSchema.parse(envExample);
  assert.equal(parsed.AI_PROVIDER_MODE, 'mock');
  assert.equal(parsed.DRY_RUN, true);
});

test('.env.example holds no credentials', () => {
  const secretNames = /(_KEY|_TOKEN|_SECRET|_PASSWORD|_SID)$/;
  for (const [name, value] of Object.entries(envExample)) {
    if (secretNames.test(name)) assert.ok(value === '' || value === 'replace-me', `${name} must be empty`);
  }
});

test('mock mode and dry run also apply when the variables are missing', () => {
  const parsed = EnvSchema.parse({
    AGENT_ENV: 'local',
    MONGODB_URI: 'mongodb://localhost:27017/x',
    REDIS_URL: 'redis://localhost:6379',
    TELEGRAM_BOT_TOKEN: 'x',
  });
  assert.equal(parsed.AI_PROVIDER_MODE, 'mock');
  assert.equal(parsed.DRY_RUN, true);
});

test('email is the only channel wired for sending', () => {
  assert.deepEqual(agent.outreach.live_adapters, ['email']);
  for (const channel of ['whatsapp', 'instagram', 'voice']) {
    assert.equal(agent.outreach[channel].enabled, false, `${channel} must ship off`);
  }
});

test('nothing is sent without a person approving it', () => {
  assert.equal(agent.outreach.auto_send, false);
  assert.deepEqual([...agent.engagement_review.review_tiers].sort(), ['A', 'B', 'C']);
  assert.equal(agent.manual_outreach.escalation.enabled, false);

  const matrix = yaml('config/approval_matrix.yaml');
  for (const [stage, rule] of Object.entries(matrix.approval_matrix)) {
    assert.equal(rule.mode, 'review', `stage "${stage}" must wait for review`);
  }
  assert.equal(matrix.learning_promotions.auto_flip_to_auto_after.enabled, false);
});

test('an approval that times out is escalated, never sent', () => {
  const collect = (node, out = []) => {
    if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (key === 'on_timeout') out.push(value);
        else collect(value, out);
      }
    }
    return out;
  };
  const actions = collect(yaml('config/approval_matrix.yaml'));
  assert.ok(actions.length > 0);
  assert.deepEqual([...new Set(actions)], ['escalate']);
});

test('onboarding messages wait for review', () => {
  const { default_milestones, tier_overrides } = yaml('config/onboarding/workflow.yaml').onboarding_workflow;
  const added = Object.values(tier_overrides ?? {}).flatMap((tier) => tier.add_milestones ?? []);
  for (const milestone of [...default_milestones, ...added]) {
    assert.equal(milestone.approval, 'review', milestone.id);
  }
});

test('no overlay turns on another channel or automatic sending', () => {
  for (const file of readdirSync('config/overlays').filter((f) => f.endsWith('.yaml'))) {
    const outreach = yaml(`config/overlays/${file}`).outreach ?? {};
    assert.notEqual(outreach.auto_send, true, file);
    assert.deepEqual((outreach.live_adapters ?? ['email']).filter((c) => c !== 'email'), [], file);
    for (const channel of ['whatsapp', 'instagram', 'voice']) assert.notEqual(outreach[channel]?.enabled, true, file);
  }
});

test('no whitelist allows every contact, and the canary list is empty', () => {
  for (const file of readdirSync('config/whitelist').filter((f) => f.endsWith('.yaml'))) {
    const lists = Object.entries(yaml(`config/whitelist/${file}`)).filter(([, value]) => Array.isArray(value));
    for (const [name, entries] of lists) {
      assert.ok(!entries.includes('*'), `${file}: ${name} must not contain "*"`);
      if (file.includes('canary')) assert.deepEqual(entries, [], `${file}: ${name}`);
    }
  }
});

test('every environment that can send has a daily limit', () => {
  for (const name of ['staging', 'beta', 'canary', 'prod']) {
    assert.ok(yaml(`config/overlays/agent.${name}.overlay.yaml`).daily_send_cap > 0, name);
  }
  assert.ok(agent.outreach.channel_caps, 'per-channel limits must be set');
});

test('local work requests no lead websites, and nightly discovery is off', () => {
  const local = yaml('config/overlays/agent.local.overlay.yaml');
  assert.equal(local.enrichment.website_profile.enabled, false);
  assert.equal(local.enrichment.channel_validation.check_website, false);
  assert.equal(agent.discovery.nightly.enabled, false);
});

test('no .env file is committed', () => {
  if (existsSync('.gitignore')) assert.match(readFileSync('.gitignore', 'utf8'), /^\.env$/m);
});
