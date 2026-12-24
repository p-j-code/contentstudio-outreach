/**
 * Integration: relinkBusiness — the operator-confirmed soft-match merge.
 * Re-parents contacts/conversations/messages from a provisional lead onto a
 * known business and retires the source. Requires Mongo (see _setup.mjs).
 */
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: relinkBusiness ===\n');
await startTestMongo();
await clearTestDb();

const { relinkBusiness } = await import('../../dist/conversation/soft-match.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Contact } = await import('../../dist/db/models/contact.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { Message } = await import('../../dist/db/models/message.js');

async function seedBusiness(name, primaryName) {
  const lead = await Lead.create({ source: 'manual', business_name: name });
  const contact = await Contact.create({
    business_id: lead._id,
    is_primary: true,
    name: primaryName,
    first_seen_via: 'migration',
  });
  return { lead, contact };
}

// ============================================================
// 1. Happy path: full re-parent + source retired
// ============================================================
{
  await clearTestDb();
  const { lead: src, contact: srcContact } = await seedBusiness('Unknown (igsid:123)', 'Ramesh');
  const { lead: tgt } = await seedBusiness('Anu Bakery', 'Rakesh');

  const conv = await Conversation.create({
    lead_id: src._id,
    contact_id: srcContact._id,
    channel: 'instagram',
    started_at: new Date(),
  });
  await Message.create({
    conversation_id: conv._id,
    lead_id: src._id,
    account_id: new Types.ObjectId(),
    channel: 'instagram',
    direction: 'inbound',
    body: 'Hi this is Ramesh from Anu',
  });

  const res = await relinkBusiness(src._id, tgt._id, 'tg:alex');
  assert.ok(res.ok, `expected ok, got ${res.reason}`);
  assert.equal(res.contacts_moved, 1);
  assert.equal(res.conversations_moved, 1);
  assert.equal(res.messages_moved, 1);

  // Contact re-parented + demoted.
  const movedContact = await Contact.findById(srcContact._id).lean();
  assert.equal(String(movedContact.business_id), String(tgt._id), 'contact re-parented');
  assert.equal(movedContact.is_primary, false, 'moved contact demoted to non-primary');

  // Conversation + message re-parented.
  assert.equal(String((await Conversation.findById(conv._id).lean()).lead_id), String(tgt._id));
  assert.equal(await Message.countDocuments({ lead_id: tgt._id }), 1);
  assert.equal(await Message.countDocuments({ lead_id: src._id }), 0);

  // Target keeps exactly one primary; source retired.
  assert.equal(await Contact.countDocuments({ business_id: tgt._id, is_primary: true }), 1, 'target still has one primary');
  assert.equal(await Contact.countDocuments({ business_id: tgt._id }), 2, 'target now has two contacts');
  const retired = await Lead.findById(src._id).lean();
  assert.ok(retired.deleted_at, 'source soft-deleted');
  assert.equal(retired.deleted_by, 'tg:alex');
  assert.equal(retired.pipeline_stage, 'do_not_contact');
  console.log('  ✓ happy path: contacts/conversations/messages re-parented, source retired');
}

// ============================================================
// 2. Idempotent-ish: re-running on an already-moved source is a no-op move
// ============================================================
{
  await clearTestDb();
  const { lead: src } = await seedBusiness('Unknown (x)', 'A');
  const { lead: tgt } = await seedBusiness('Real Co', 'B');
  const first = await relinkBusiness(src._id, tgt._id, 'op');
  assert.ok(first.ok);
  const second = await relinkBusiness(src._id, tgt._id, 'op');
  // Nothing left under source → zero moves, still ok.
  assert.ok(second.ok);
  assert.equal(second.contacts_moved, 0);
  assert.equal(second.conversations_moved, 0);
  console.log('  ✓ re-run moves nothing (safe to repeat)');
}

// ============================================================
// 3. Guard rails
// ============================================================
{
  await clearTestDb();
  const { lead } = await seedBusiness('Solo', 'A');
  const same = await relinkBusiness(lead._id, lead._id, 'op');
  assert.equal(same.ok, false);
  assert.equal(same.reason, 'source_and_target_identical');

  const missing = await relinkBusiness(new Types.ObjectId(), lead._id, 'op');
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'source_not_found');

  const noTarget = await relinkBusiness(lead._id, new Types.ObjectId(), 'op');
  assert.equal(noTarget.ok, false);
  assert.equal(noTarget.reason, 'target_not_found');
console.log('  ✓ guard rails: identical / missing source / missing target');
}

// ============================================================
// 4. Brand boundary: foreign target is invisible and nothing moves
// ============================================================
{
  await clearTestDb();
  const src = await Lead.create({ brand: 'acme', source: 'manual', business_name: 'Ash Source' });
  const srcContact = await Contact.create({
    brand: 'acme',
    business_id: src._id,
    is_primary: true,
    first_seen_via: 'manual',
  });
  const target = await Lead.create({ brand: 'globex', source: 'manual', business_name: 'Globex Target' });
  const res = await relinkBusiness(src._id, target._id, 'op', 'acme');
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'target_not_found');
  assert.equal(String((await Contact.findById(srcContact._id).lean()).business_id), String(src._id));
  assert.equal((await Lead.findById(src._id).lean()).deleted_at, undefined);
  console.log('  ✓ cross-brand target is hidden and source remains untouched');
}

// ============================================================
// 5. Mid-merge failure aborts every earlier write
// ============================================================
{
  await clearTestDb();
  const { lead: src, contact } = await seedBusiness('Rollback Source', 'A');
  const { lead: target } = await seedBusiness('Rollback Target', 'B');
  const originalUpdateMany = Conversation.updateMany;
  Conversation.updateMany = async () => { throw new Error('injected merge failure'); };
  let res;
  try {
    res = await relinkBusiness(src._id, target._id, 'op');
  } finally {
    Conversation.updateMany = originalUpdateMany;
  }
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'transaction_failed');
  assert.equal(String((await Contact.findById(contact._id).lean()).business_id), String(src._id));
  assert.equal((await Lead.findById(src._id).lean()).deleted_at, undefined);
  console.log('  ✓ transaction rollback prevents a partial contact merge');
}

console.log('\n✓ relink integration passed');
