/**
 * Integration: inbound → Contact resolution, dedup-by-contact, and per-contact
 * conversation uniqueness (the index flip). Requires Mongo (see _setup.mjs).
 */
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: contact resolution ===\n');
await startTestMongo();
await clearTestDb();

const { resolveContactAndLead, getPrimaryContactId, ensurePrimaryContactId } = await import(
  '../../dist/conversation/contact-resolver.js'
);
const { findDuplicateLeadId } = await import('../../dist/discovery/dedup.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Contact } = await import('../../dist/db/models/contact.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
await Contact.syncIndexes();

function inbound(channel, from) {
  return { from, body: 'hi', channel, account_id: '', raw: {}, received_at: new Date() };
}

// ============================================================
// 1. New WhatsApp inbound → minimal Lead + primary Contact
// ============================================================
{
  await clearTestDb();
  const { lead, contact, created_lead, created_contact } = await resolveContactAndLead(
    inbound('whatsapp', '+910000010223'),
    defaultBrand(),
  );
  assert.ok(created_lead && created_contact, 'should create both');
  assert.ok(lead.business_name.startsWith('Unknown ('), 'provisional name');
  assert.equal(contact.is_primary, true, 'first contact is primary');
  assert.equal(contact.channels.whatsapp.number, '+910000010223');
  assert.equal(await Lead.countDocuments({}), 1);
  assert.equal(await Contact.countDocuments({}), 1);
  // the inbound auto-create path (resolveContactAndLead) stamps brand.
  const freshLead = await Lead.findById(lead._id).lean();
  const freshContact = await Contact.findById(contact._id).lean();
  assert.equal(freshLead.brand, defaultBrand(), 'inbound auto-created Lead carries default brand');
  assert.equal(freshContact.brand, defaultBrand(), 'inbound auto-created Contact carries the same brand');
  console.log('  ✓ new WhatsApp inbound → Lead + primary Contact + brand');
}

// ============================================================
// 8. Concurrent first-contact resolution → exactly one primary
// ============================================================
{
  await clearTestDb();
  const lead = await Lead.create({ source: 'manual', business_name: 'Primary Race Co' });
  const ids = await Promise.all([
    ensurePrimaryContactId(lead),
    ensurePrimaryContactId(lead),
    ensurePrimaryContactId(lead),
  ]);
  assert.equal(new Set(ids.map(String)).size, 1, 'all racing callers resolve the same primary');
  assert.equal(await Contact.countDocuments({ brand: defaultBrand(), business_id: lead._id }), 1);
  assert.equal(
    await Contact.countDocuments({ brand: defaultBrand(), business_id: lead._id, is_primary: true }),
    1,
    'exactly one primary survives the race',
  );
  console.log('  ✓ concurrent first-contact resolution has exactly one primary');
}

// ============================================================
// 2. Repeat inbound from same number → same Contact + Lead (no dup)
// ============================================================
{
  await clearTestDb();
  const first = await resolveContactAndLead(inbound('whatsapp', '+910000012147'), defaultBrand());
  const second = await resolveContactAndLead(inbound('whatsapp', '+910000012147'), defaultBrand());
  assert.equal(String(first.contact._id), String(second.contact._id), 'same contact');
  assert.equal(String(first.lead._id), String(second.lead._id), 'same lead');
  assert.equal(second.created_contact, false, 'no new contact');
  assert.equal(await Contact.countDocuments({}), 1);
  console.log('  ✓ repeat number → resolves same Contact, no duplicate');
}

// ============================================================
// 3. IG inbound (igsid) → igsid on Contact AND dual-written to Lead
// ============================================================
{
  await clearTestDb();
  const igsid = '17841400000099999';
  const { lead, contact } = await resolveContactAndLead(inbound('instagram', `igsid:${igsid}`), defaultBrand());
  const freshLead = await Lead.findById(lead._id).lean();
  const freshContact = await Contact.findById(contact._id).lean();
  assert.equal(freshContact.channels.instagram.igsid, igsid, 'igsid on contact');
  assert.equal(freshLead.channels.instagram.igsid, igsid, 'igsid dual-written to lead');
  console.log('  ✓ IG igsid persisted on Contact + dual-written to Lead');
}

// ============================================================
// 4. Inbound identifier on an existing Lead but no Contact → 2nd contact
// ============================================================
{
  await clearTestDb();
  const lead = await Lead.create({
    source: 'manual',
    business_name: 'Anu Bakery',
    channels: { whatsapp: { number: '+910000014626' }, email: { address: 'info@anu.example' } },
    tier: 'B',
  });
  await Contact.create({
    business_id: lead._id,
    is_primary: true,
    name: 'Rakesh',
    channels: { email: { address: 'info@anu.example' } }, // primary lacks the WA number
    first_seen_via: 'migration',
  });

  const { lead: rLead, contact, created_contact } = await resolveContactAndLead(
    inbound('whatsapp', '+910000014626'),
    defaultBrand(),
  );
  assert.equal(String(rLead._id), String(lead._id), 'resolved to existing business');
  assert.ok(created_contact, 'a new contact was created');
  assert.equal(contact.is_primary, false, 'new contact is non-primary');
  assert.equal(contact.channels.whatsapp.number, '+910000014626');
  assert.equal(await Lead.countDocuments({}), 1, 'no duplicate lead');
  assert.equal(await Contact.countDocuments({ business_id: lead._id }), 2, 'two contacts now');
  console.log('  ✓ identifier on existing Lead → 2nd Contact attached, no dup Lead');
}

// ============================================================
// 5. Dedup resolves via a CONTACT's identifier (not just the Lead's)
// ============================================================
{
  await clearTestDb();
  const lead = await Lead.create({
    source: 'referral',
    business_name: 'Ridge Bakes',
    channels: { instagram: { handle: 'kiran_main' } },
  });
  await Contact.create({
    business_id: lead._id,
    is_primary: false,
    channels: { instagram: { handle: 'ramesh_personal' } }, // personal handle on the person
    first_seen_via: 'instagram',
  });

  // A discovery candidate scraped with that personal handle must NOT mint a new Lead.
  const candidate = { source: 'referral', business_name: 'whatever', channels: { instagram: { handle: '@Ramesh_Personal' } } };
  const dupId = await findDuplicateLeadId(candidate);
  assert.ok(dupId, 'should find a duplicate via the contact handle');
  assert.equal(String(dupId), String(lead._id));
  console.log('  ✓ dedup resolves via a Contact identifier → no duplicate Lead');
}

// ============================================================
// 6. Two people, SAME channel, one business → TWO conversations (index flip)
// ============================================================
{
  await clearTestDb();
  await Conversation.syncIndexes(); // ensure (contact_id, channel) unique-partial is live
  const lead = await Lead.create({ source: 'manual', business_name: 'Shared Co' });
  const a = await Contact.create({ business_id: lead._id, is_primary: true, first_seen_via: 'instagram' });
  const b = await Contact.create({ business_id: lead._id, is_primary: false, first_seen_via: 'instagram' });

  await Conversation.create({ lead_id: lead._id, contact_id: a._id, channel: 'instagram', started_at: new Date() });
  await Conversation.create({ lead_id: lead._id, contact_id: b._id, channel: 'instagram', started_at: new Date() });
  assert.equal(
    await Conversation.countDocuments({ lead_id: lead._id, channel: 'instagram' }),
    2,
    'two contacts → two IG conversations (would fail under old lead+channel unique)',
  );

  // But the SAME contact+channel twice must still violate uniqueness.
  let threw = false;
  try {
    await Conversation.create({ lead_id: lead._id, contact_id: a._id, channel: 'instagram', started_at: new Date() });
  } catch {
    threw = true;
  }
  assert.ok(threw, 'duplicate (contact_id, channel) must be rejected');
  console.log('  ✓ same-channel two-person separation works; per-contact uniqueness holds');
}

// ============================================================
// 7. getPrimaryContactId / ensurePrimaryContactId
// ============================================================
{
  await clearTestDb();
  const lead = await Lead.create({ source: 'manual', business_name: 'Owner Co', owner_name: 'Mr Shah', channels: { whatsapp: { number: '+910000014663' } } });
  // No contact yet → ensurePrimaryContactId creates one from the lead.
  const id = await ensurePrimaryContactId(lead);
  const created = await Contact.findById(id).lean();
  assert.equal(created.is_primary, true);
  assert.equal(created.name, 'Mr Shah', 'name from owner_name');
  assert.equal(created.channels.whatsapp.number, '+910000014663');
  // getPrimaryContactId now returns it; ensure is idempotent (no 2nd contact).
  const again = await ensurePrimaryContactId(lead);
  assert.equal(String(again), String(id), 'idempotent');
  assert.equal(await Contact.countDocuments({ business_id: lead._id }), 1);
  const got = await getPrimaryContactId(lead._id);
  assert.equal(String(got), String(id));
  console.log('  ✓ ensurePrimaryContactId creates-from-lead + idempotent');
}

console.log('\n✓ contact-resolution integration passed');
