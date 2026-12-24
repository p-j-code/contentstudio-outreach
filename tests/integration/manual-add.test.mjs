/**
 * Integration: addManualLead + softDeleteLead.
 *
 * Exercises the Lead model's dedup logic, soft-delete semantics, and the
 * channel-normalization happy path. Requires a Mongo connection (see _setup.mjs).
 */
import assert from 'node:assert/strict';
import { randomMobile } from '../helpers/phone.mjs';
import { startTestMongo, clearTestDb } from './_setup.mjs';

console.log('=== Integration: manual-add + soft-delete ===\n');
await startTestMongo();
await clearTestDb();

const { addManualLead, softDeleteLead } = await import('../../dist/lead-management/manual-add.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { defaultBrand } = await import('../../dist/config/brand.js');

// ============================================================
// Test 1: minimal valid add creates a lead
// ============================================================
{
  const r = await addManualLead({ business_name: 'Test Shop 1' });
  assert.equal(r.outcome, 'created', `expected created, got ${r.outcome} (${r.error})`);
  assert.ok(r.lead_id);
  const lead = await Lead.findById(r.lead_id).lean();
  assert.equal(lead.business_name, 'Test Shop 1');
  assert.equal(lead.source, 'manual');
  assert.deepEqual(lead.discovery_sources, ['manual']);
  assert.equal(lead.first_discovered_via, 'manual');
  // Auto-approved at creation (manual is in auto_approve_sources)
  assert.equal(lead.engagement.review_status, 'approved');
  // Lead.create stamps brand via the schema's default thunk.
  assert.equal(lead.brand, defaultBrand(), 'manual-add Lead carries default brand');
  console.log('  ✓ minimal valid add → created + auto-approved + branded');
}

// ============================================================
// Test 2: invalid phone → invalid outcome, no lead created
// ============================================================
{
  await clearTestDb();
  const r = await addManualLead({ business_name: 'X', phone: 'not-a-phone' });
  assert.equal(r.outcome, 'invalid');
  assert.match(r.error, /invalid phone/);
  assert.equal(await Lead.countDocuments({}), 0, 'no lead persisted on invalid input');
  console.log('  ✓ invalid phone → rejected, no DB write');
}

// ============================================================
// Test 3: dedup by phone
// ============================================================
{
  await clearTestDb();
  const a = await addManualLead({ business_name: 'Hearthside Kothrud', phone: '+910000010223' });
  assert.equal(a.outcome, 'created');

  const dup = await addManualLead({
    business_name: 'Different Name',
    phone: '+910000010223',
  });
  assert.equal(dup.outcome, 'duplicate', `expected duplicate, got ${dup.outcome}`);
  assert.equal(dup.existing_lead_id, a.lead_id);
  assert.equal(await Lead.countDocuments({}), 1, 'still only one lead in DB');
  console.log('  ✓ dedup by phone (different business_name, same +91 number)');
}

// ============================================================
// Test 4: dedup by IG handle (normalization aware)
// ============================================================
{
  await clearTestDb();
  await addManualLead({ business_name: 'A', ig_handle: '@hearthside_kothrud' });
  // Same handle, different casing + URL form
  const r1 = await addManualLead({
    business_name: 'B',
    ig_handle: 'https://www.instagram.com/Hearthside_Kothrud/',
  });
  assert.equal(r1.outcome, 'duplicate', 'URL form should normalize and match');
  // Plain bare form
  const r2 = await addManualLead({ business_name: 'C', ig_handle: 'hearthside_kothrud' });
  assert.equal(r2.outcome, 'duplicate', 'bare form should match');
  console.log('  ✓ IG dedup is normalization-aware (@-stripped, URL-stripped, case-insensitive)');
}

// ============================================================
// Test 5: 10-digit Indian mobile auto-prefixed and deduped
// ============================================================
{
  await clearTestDb();
  const mobile = randomMobile();
  await addManualLead({ business_name: 'A', phone: mobile });
  const dup = await addManualLead({ business_name: 'B', phone: `+91${mobile}` });
  assert.equal(dup.outcome, 'duplicate', '10-digit and +91-prefixed should dedup');
  console.log('  ✓ 10-digit IN mobile auto-prefixed; deduplicates against +91 form');
}

// ============================================================
// Test 6: no contact info → never dedup, always creates new
// ============================================================
{
  await clearTestDb();
  const a = await addManualLead({ business_name: 'Cash Only Shop' });
  const b = await addManualLead({ business_name: 'Cash Only Shop' });
  assert.equal(a.outcome, 'created');
  assert.equal(b.outcome, 'created');
  assert.notEqual(a.lead_id, b.lead_id);
  assert.equal(await Lead.countDocuments({}), 2);
  console.log('  ✓ no-contact rows always create (operator handles by-hand dedup)');
}

// ============================================================
// Test 7: soft delete sets deleted_at + excludes from active queries
// ============================================================
{
  await clearTestDb();
  const r = await addManualLead({ business_name: 'To Be Deleted', phone: '+910000010149' });
  const deleted = await softDeleteLead(r.lead_id, 'tg:test-user');
  assert.ok(deleted);
  assert.ok(deleted.deleted_at, 'deleted_at timestamp set');
  assert.equal(deleted.deleted_by, 'tg:test-user');

  // The lead still exists in DB
  assert.equal(await Lead.countDocuments({}), 1);

  // Re-adding with same phone now CREATES (deduper filters out deleted)
  const reAdd = await addManualLead({
    business_name: 'Different Name Same Number',
    phone: '+910000010149',
  });
  assert.equal(reAdd.outcome, 'created', 'soft-deleted lead doesn\'t block re-add');
  assert.equal(await Lead.countDocuments({}), 2);
  console.log('  ✓ soft delete: marker set, dedup excludes deleted, re-add creates fresh lead');
}

// ============================================================
// Test 8: soft-deleting a cold/touched lead also marks pipeline as 'lost'
// ============================================================
{
  await clearTestDb();
  const r = await addManualLead({ business_name: 'Lost Lead Test' });
  const lead = await Lead.findById(r.lead_id);
  assert.equal(lead.pipeline_stage, 'cold');

  await softDeleteLead(r.lead_id, 'tg:test');
  const after = await Lead.findById(r.lead_id);
  assert.equal(after.pipeline_stage, 'lost', 'pipeline flipped to lost on soft delete');
  console.log('  ✓ soft delete flips cold/touched pipeline → lost');
}

console.log('\n✅ manual-add + soft-delete: 8/8 passed\n');
