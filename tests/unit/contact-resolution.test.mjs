// tests/unit/contact-resolution.test.mjs
// Usage: tsc && node tests/unit/contact-resolution.test.mjs
// No API keys, no MongoDB, no Redis required.
//
// Covers step 2 PURE logic:
//   - contactIdentifierFromInbound(): channel-aware identifier parsing, incl. the
//     IG igsid / 'igsid:' prefix / handle disambiguation that fixes the latent
//     "look up IG lead by handle using an IGSID" mismatch.
//   - identifierFieldPath(): Mongo path mapping.
//   - contactDedupOr(): Contact-identifier $or builder (website excluded).
//
// The DB-orchestration parts (resolveContactAndLead, findDuplicateLeadId) need a
// live Mongo and are exercised by integration tests on the server.

import assert from 'node:assert/strict';

process.env.MONGODB_URI        = process.env.MONGODB_URI        ?? 'mongodb://localhost:27017/test';
process.env.REDIS_URL          = process.env.REDIS_URL          ?? 'redis://localhost:6379';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? 'test-token';
process.env.AI_PROVIDER_MODE   = process.env.AI_PROVIDER_MODE   ?? 'mock';
process.env.AGENT_ENV          = process.env.AGENT_ENV          ?? 'local';

const { contactIdentifierFromInbound, identifierFieldPath } =
  await import('../../dist/conversation/contact-resolver.js');
const { contactDedupOr, leadDedupOr } = await import('../../dist/discovery/dedup.js');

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

console.log('\n— contactIdentifierFromInbound —');

await test('whatsapp → number (trimmed, as-is E.164)', () => {
  const id = contactIdentifierFromInbound('whatsapp', ' +910000010223 ');
  assert.deepEqual(id, { channel: 'whatsapp', kind: 'number', value: '+910000010223' });
});

await test('email → address, lowercased', () => {
  const id = contactIdentifierFromInbound('email', 'Rakesh@Anu.EXAMPLE');
  assert.deepEqual(id, { channel: 'email', kind: 'address', value: 'rakesh@anu.example' });
});

await test('instagram bare numeric → igsid', () => {
  const id = contactIdentifierFromInbound('instagram', '17841400000000000');
  assert.deepEqual(id, { channel: 'instagram', kind: 'igsid', value: '17841400000000000' });
});

await test("instagram 'igsid:' prefix → igsid (prefix stripped)", () => {
  const id = contactIdentifierFromInbound('instagram', 'igsid:17841499999999999');
  assert.deepEqual(id, { channel: 'instagram', kind: 'igsid', value: '17841499999999999' });
});

await test('instagram @handle → handle (@ stripped, lowercased)', () => {
  const id = contactIdentifierFromInbound('instagram', '@Rakesh_92');
  assert.deepEqual(id, { channel: 'instagram', kind: 'handle', value: 'rakesh_92' });
});

await test('identifierFieldPath maps to channels.<ch>.<kind>', () => {
  assert.equal(identifierFieldPath({ channel: 'instagram', kind: 'igsid', value: 'x' }), 'channels.instagram.igsid');
  assert.equal(identifierFieldPath({ channel: 'whatsapp', kind: 'number', value: 'x' }), 'channels.whatsapp.number');
  assert.equal(identifierFieldPath({ channel: 'email', kind: 'address', value: 'x' }), 'channels.email.address');
  assert.equal(identifierFieldPath({ channel: 'instagram', kind: 'handle', value: 'x' }), 'channels.instagram.handle');
});

console.log('\n— contactDedupOr (Contact-identifier $or) —');

function candidate(channels) {
  return { source: 'referral', business_name: 'Anu Bakery', channels };
}

await test('builds Contact $or for handle/number/email', () => {
  const or = contactDedupOr(candidate({
    instagram: { handle: '@Ramesh_92' },
    whatsapp: { number: '+910000010075' },
    email: { address: 'X@Y.com' },
  }));
  // handle/email normalized like leadDedupOr does.
  assert.ok(or.some((o) => o['channels.instagram.handle'] === 'ramesh_92'), 'handle clause missing/denormalized');
  assert.ok(or.some((o) => o['channels.whatsapp.number'] === '+910000010075'), 'number clause missing');
  assert.ok(or.some((o) => o['channels.email.address'] === 'x@y.com'), 'email clause missing/denormalized');
});

await test('contactDedupOr EXCLUDES website (business-level, not on Contact)', () => {
  const or = contactDedupOr(candidate({ website: 'https://anu.example' }));
  assert.equal(or.length, 0, 'website should not produce a Contact clause');
  // but leadDedupOr DOES include website (business identifier)
  const leadOr = leadDedupOr(candidate({ website: 'https://anu.example' }));
  assert.ok(leadOr.some((o) => o['channels.website'] === 'anu.example'), 'leadDedupOr should keep website (canonicalized)');
});

await test('empty channels → empty $or (no false dedup)', () => {
  assert.equal(contactDedupOr(candidate({})).length, 0);
});

console.log(`\nPassed: ${passed}  Failed: ${failed}`);
if (failed > 0) process.exit(1);
