// tests/unit/contact-model.test.mjs
// Usage: tsc && node tests/unit/contact-model.test.mjs
// No API keys, no MongoDB, no Redis required.
//
// Covers step 1 (Contact foundation, additive):
//   - Contact schema shape + resolution indexes
//   - Conversation.contact_id added, but unique index STILL (lead_id, channel)
//   - buildPrimaryContactFromLead() pure extractor (name fallback, channel copy,
//     IG igsid carry-through)

import assert from 'node:assert/strict';

process.env.MONGODB_URI        = process.env.MONGODB_URI        ?? 'mongodb://localhost:27017/test';
process.env.REDIS_URL          = process.env.REDIS_URL          ?? 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? 'test-token';
process.env.AI_PROVIDER_MODE   = process.env.AI_PROVIDER_MODE   ?? 'mock';
process.env.AGENT_ENV          = process.env.AGENT_ENV          ?? 'local';

const { Contact } = await import('../../dist/db/models/contact.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { buildPrimaryContactFromLead } = await import('../../dist/scripts/migrate-contacts.js');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  \u2713 ${name}`);
    passed++;
  } catch (err) {
    console.log(`  \u2717 ${name}: ${err.message}`);
    failed++;
  }
}

console.log('\n— Contact schema —');

await test('business_id is a required, indexed ObjectId ref Lead', () => {
  const p = Contact.schema.path('business_id');
  assert.ok(p, 'business_id missing');
  assert.equal(p.instance, 'ObjectId');
  assert.equal(p.isRequired, true, 'business_id should be required');
  assert.equal(p.options.ref, 'Lead');
});

await test('per-channel identifier paths exist (wa, ig handle+igsid, email)', () => {
  assert.ok(Contact.schema.path('channels.whatsapp.number'), 'wa number missing');
  assert.ok(Contact.schema.path('channels.instagram.handle'), 'ig handle missing');
  assert.ok(Contact.schema.path('channels.instagram.igsid'), 'igsid missing');
  assert.ok(Contact.schema.path('channels.email.address'), 'email missing');
});

await test('is_primary is Boolean default false', () => {
  const p = Contact.schema.path('is_primary');
  assert.equal(p.instance, 'Boolean');
  assert.equal(p.options.default, false);
});

await test('first_seen_via enum includes migration + channels + manual', () => {
  const p = Contact.schema.path('first_seen_via');
  const en = p.enumValues;
  for (const v of ['whatsapp', 'instagram', 'email', 'migration', 'manual']) {
    assert.ok(en.includes(v), `enum missing ${v}`);
  }
});

await test('name, role, persona_notes, language_preference are String', () => {
  for (const f of ['name', 'role', 'persona_notes', 'language_preference']) {
    assert.equal(Contact.schema.path(f).instance, 'String', `${f} should be String`);
  }
});

await test('brand-fronted resolution indexes + one-primary constraint are present', () => {
  const keys = Contact.schema.indexes().map(([fields]) => Object.keys(fields).join(','));
  assert.ok(keys.includes('brand,channels.instagram.igsid'), 'brand+igsid index missing');
  assert.ok(keys.includes('brand,channels.whatsapp.number'), 'brand+wa index missing');
  assert.ok(keys.includes('brand,business_id,is_primary'), 'brand+business+primary read index missing');
  const primaryUnique = Contact.schema.indexes().find(([, opts]) => opts?.name === 'contact_primary_per_brand_business_unique');
  assert.ok(primaryUnique, 'one-primary partial unique missing');
  assert.equal(primaryUnique[1].unique, true);
  assert.equal(primaryUnique[1].partialFilterExpression?.is_primary, true);
});

console.log('\n— Conversation: contact_id + flipped unique index —');

await test('Conversation has contact_id (ObjectId ref Contact)', () => {
  const p = Conversation.schema.path('contact_id');
  assert.ok(p, 'contact_id missing');
  assert.equal(p.instance, 'ObjectId');
  assert.equal(p.options.ref, 'Contact');
});

await test('unique index is now (contact_id, channel), partial on contact_id', () => {
  const [fields, opts] = Conversation.schema
    .indexes()
    .find(([fields, opts]) => Object.keys(fields).join(',') === 'contact_id,channel' && opts?.unique) ?? [];
  assert.ok(fields, 'contact/channel unique missing');
  assert.deepEqual(Object.keys(fields), ['contact_id', 'channel'], 'unique index not flipped to (contact_id, channel)');
  assert.ok(opts.partialFilterExpression, 'unique index should be partial');
  assert.equal(opts.partialFilterExpression.contact_id.$type, 'objectId');
});

await test('(lead_id, channel) rollup index still NON-unique, now brand-fronted', () => {
  // fronted this business-rollup index with `brand` in place:
  // { lead_id, channel } → { brand, lead_id, channel } (non-unique).
  const leadChannel = Conversation.schema
    .indexes()
    .find(([fields]) => Object.keys(fields).join(',') === 'brand,lead_id,channel');
  assert.ok(leadChannel, 'brand+lead_id+channel rollup index missing');
  assert.ok(!leadChannel[1]?.unique, 'brand+lead_id+channel should be non-unique');
});

console.log('\n— buildPrimaryContactFromLead (pure) —');

const OID = '000000000000000000000abc';

await test('name comes from owner_name', () => {
  const c = buildPrimaryContactFromLead({ _id: OID, owner_name: 'Rakesh' });
  assert.equal(c.name, 'Rakesh');
  assert.equal(c.is_primary, true);
  assert.equal(c.first_seen_via, 'migration');
  assert.equal(c.business_id, OID);
});

await test('name falls back to enrichment decision-maker when owner_name blank', () => {
  const c = buildPrimaryContactFromLead({
    _id: OID,
    owner_name: '   ',
    enrichment_data: { web_research: { owner_or_decision_maker: 'Mr Sharma' } },
  });
  assert.equal(c.name, 'Mr Sharma');
});

await test('no name field when neither source present', () => {
  const c = buildPrimaryContactFromLead({ _id: OID });
  assert.ok(!('name' in c), 'name should be omitted');
});

await test('channel identifiers are copied, incl. IG igsid', () => {
  const c = buildPrimaryContactFromLead({
    _id: OID,
    channels: {
      whatsapp: { number: '+910000010223' },
      instagram: { handle: 'anu_bakes', igsid: '17841400000000000' },
      email: { address: 'info@anu.example' },
    },
  });
  assert.equal(c.channels.whatsapp.number, '+910000010223');
  assert.equal(c.channels.instagram.handle, 'anu_bakes');
  assert.equal(c.channels.instagram.igsid, '17841400000000000');
  assert.equal(c.channels.email.address, 'info@anu.example');
});

await test('igsid carried even when handle absent', () => {
  const c = buildPrimaryContactFromLead({
    _id: OID,
    channels: { instagram: { igsid: '17841499999999999' } },
  });
  assert.equal(c.channels.instagram.igsid, '17841499999999999');
  assert.ok(!('handle' in c.channels.instagram), 'handle should be omitted');
});

await test('empty channels object when lead has no channels', () => {
  const c = buildPrimaryContactFromLead({ _id: OID });
  assert.deepEqual(c.channels, {});
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
