/**
 * Blanks in ready-made copy, such as {{first_name}}, must be filled in before a
 * draft reaches a person, and a draft with a blank left over must never skip one.
 *
 * Replies to an incoming message used the template as it was written, so a draft
 * could start with "Hi {first_name},".
 *
 * Run: npm run build && node tests/run.mjs unit template-blanks
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.MONGODB_URI ??= 'mongodb://localhost:27017/test-template-blanks';
process.env.REDIS_URL ??= 'redis://stub/';
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DISABLE_TELEGRAM_SEND = '1';

import { startTestMongo, clearTestDb, stopTestMongo } from '../integration/_setup.mjs';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err.message}`);
    failed++;
  }
}

await startTestMongo();
await clearTestDb();

const { leadFirstName, leadTemplateVars, renderTemplate, unfilledBlanks } = await import(
  '../../dist/conversation/template-vars.js'
);
const { evaluateDraftSafety, forcedReviewMode, buildHallucinationAlert } = await import(
  '../../dist/conversation/grounding-check.js'
);
const { regenerateForRedraft } = await import('../../dist/conversation/draft-regenerator.js');
const { loadKb } = await import('../../dist/conversation/kb-matcher.js');
const { handleInbound } = await import('../../dist/conversation/orchestrator.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Message } = await import('../../dist/db/models/message.js');
const { Account } = await import('../../dist/db/models/account.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRAND = defaultBrand();

console.log('\n1. Which name is used');

await test('the first word of the owner name', () => {
  assert.equal(leadFirstName({ owner_name: 'Asha Verma', business_name: 'Verma Breads' }), 'Asha');
});
await test('a title keeps its surname', () => {
  assert.equal(leadFirstName({ owner_name: 'Mr Sharma' }), 'Mr Sharma');
  assert.equal(leadFirstName({ owner_name: 'Dr. Rao Patil' }), 'Dr. Rao');
});
await test('the business when there is no owner', () => {
  assert.equal(leadFirstName({ business_name: 'Verma Breads' }), 'Verma Breads');
  assert.equal(leadFirstName({ owner_name: '  ', business_name: 'Verma Breads' }), 'Verma Breads');
});
await test('"there" for a lead that only has an address so far', () => {
  assert.equal(leadFirstName({ business_name: 'Unknown (asha@sample-bakery.example)' }), 'there');
  assert.equal(leadTemplateVars({ business_name: 'Unknown (+910000000000)' }).business_name, 'your business');
  assert.equal(leadFirstName({}), 'there');
});

console.log('\n2. Filling in, and finding what is left');

await test('a known blank is filled in, an unknown one stays', () => {
  assert.equal(renderTemplate('Hi {{first_name}}, call {{phone}}', { first_name: 'Asha' }), 'Hi Asha, call {{phone}}');
});
await test('leftover blanks are found once each, with one brace or two', () => {
  assert.deepEqual(unfilledBlanks('Hi {first_name}, {{phone}} or {{phone}}'), ['{first_name}', '{{phone}}']);
  assert.deepEqual(unfilledBlanks('Plans start at ₹1,999/mo. {} { }'), []);
});
await test('a leftover blank sends an automatic draft to a person, and says why', async () => {
  const safety = await evaluateDraftSafety({ body: 'Reach us at {{founder_whatsapp}}.', brand: BRAND, source: 'kb' });
  assert.deepEqual(safety.unfilled_blanks, ['{{founder_whatsapp}}']);
  assert.equal(forcedReviewMode('auto', safety), 'review');
  assert.match(buildHallucinationAlert('Verma Breads', 'KB:x/A', safety), /Blanks to fill in by hand/);
});

console.log('\n3. The shipped files');

await test('every template writes its blanks as {{name}}', () => {
  const wrong = [];
  for (const dir of ['intents', 'openers']) {
    for (const file of readdirSync(path.join(ROOT, 'config', 'kb', dir))) {
      const text = readFileSync(path.join(ROOT, 'config', 'kb', dir, file), 'utf8');
      for (const blank of unfilledBlanks(text)) if (!blank.startsWith('{{')) wrong.push(`${file}: ${blank}`);
    }
  }
  assert.deepEqual(wrong, []);
});
await test('no template has a "Subject:" line, which would be sent as part of the message', () => {
  const dir = path.join(ROOT, 'config', 'kb', 'intents');
  const wrong = readdirSync(dir).filter((f) => /^\s*(copy_template:\s*["']?)?subject\s*:/im.test(readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(wrong, []);
});
await test('no code uses a template as a message without filling it in', () => {
  const files = readdirSync(path.join(ROOT, 'src'), { recursive: true }).filter((f) => f.endsWith('.ts'));
  const raw = files.filter((f) => /\bbody:\s*[\w.!?]*copy_template/.test(readFileSync(path.join(ROOT, 'src', f), 'utf8')));
  assert.deepEqual(raw, []);
});

console.log('\n4. A real message, from the inbox to the draft');

// One variant per question, so the choice of variant is not left to chance.
const kb = mkdtempSync(path.join(tmpdir(), 'template-blanks-'));
mkdirSync(path.join(kb, 'kb', 'intents'), { recursive: true });
const intent = (key, trigger, variants) =>
  writeFileSync(
    path.join(kb, 'kb', 'intents', `${key}.yaml`),
    `intent_key: ${key}\ndescription: test\ntriggers:\n  - ${trigger}\nvariants:\n` +
      variants.map((copy, i) => `  - variant_letter: ${'AB'[i]}\n    copy_template: "${copy}"\n    language: en\n`).join(''),
  );
intent('opening_hours', 'opening hours', ['Hi {{first_name}}, we are open from nine.']);
intent('talk_to_person', 'talk to a person', ['Hi {{first_name}}, reach us at {{founder_whatsapp}}.']);
intent('two_answers', 'two answers', ['First, {{first_name}}.', 'Second, {{first_name}}.']);
loadKb(BRAND, kb);

const INBOX = 'hello@acme.example';
await Account.create({
  account_key: 'email-blanks',
  channel: 'email',
  persona: 'brand_team',
  identifier: INBOX,
  display_name: 'Test inbox',
  daily_cap: 50,
  status: 'active',
  current_daily_count: 0,
  current_daily_reset_at: new Date(),
  total_sent_lifetime: 0,
});

let n = 0;
async function draftFor(from, body) {
  await handleInbound({
    provider: 'test',
    provider_message_id: `template-blanks-${++n}`,
    channel: 'email',
    from,
    to: INBOX,
    body,
    received_at: new Date(),
    raw: {},
  });
  const lead = await Lead.findOne({ 'channels.email.address': from });
  return Message.findOne({ lead_id: lead._id, direction: 'outbound' }).sort({ createdAt: -1 }).lean();
}

await test('a known customer is greeted by first name', async () => {
  await Lead.create({
    brand: BRAND,
    source: 'manual',
    business_name: 'Verma Breads',
    owner_name: 'Asha Verma',
    channels: { email: { address: 'asha@sample-bakery.example' } },
    pipeline_stage: 'engaged',
    deal_weight: 20,
    tier: 'C',
  });
  const draft = await draftFor('asha@sample-bakery.example', 'opening hours');
  assert.equal(draft.body, 'Hi Asha, we are open from nine.');
  assert.equal(draft.hallucination_flags, 0);
});
await test('a new customer is greeted without a made-up name', async () => {
  const draft = await draftFor('new@sample-cafe.example', 'opening hours');
  assert.equal(draft.body, 'Hi there, we are open from nine.');
});
await test('a blank nobody can fill in is flagged on the draft, which waits', async () => {
  const draft = await draftFor('asha@sample-bakery.example', 'talk to a person');
  assert.equal(draft.body, 'Hi Asha, reach us at {{founder_whatsapp}}.');
  assert.equal(draft.hallucination_flags, 1);
  assert.deepEqual(draft.hallucination_check.unfilled_blanks, ['{{founder_whatsapp}}']);
  assert.equal(draft.approval.mode, 'review');
});
await test('"different angle" fills in the other answer too', async () => {
  const draft = { body: 'First, Asha.', variant_label: 'KB:two_answers/A', channel: 'email', brand: BRAND };
  const next = await regenerateForRedraft(draft, { owner_name: 'Asha Verma' });
  assert.equal(next.body, 'Second, Asha.');
  assert.equal(next.variant_label, 'KB:two_answers/B');
});

rmSync(kb, { recursive: true, force: true });
await stopTestMongo();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
