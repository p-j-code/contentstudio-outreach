// Platform monitor — webhook field → upsert routing (pure parser).
// Verifies parsePlatformEvent maps each monitored Meta field to the right
// normalized upsert, that `messages` is NOT a monitored field (inbound path
// stays untouched), and that dedupe keys are stable.
import assert from 'node:assert/strict';
import { parsePlatformEvent, MONITORED_FIELDS } from '../../dist/platform-monitor/event-router.js';

console.log('=== platform-monitor: webhook routing ===\n');

// messages is deliberately NOT monitored — the monitor never touches inbound.
assert.equal(MONITORED_FIELDS.has('messages'), false, 'messages must not be a monitored field');
assert.equal(parsePlatformEvent('messages', { messages: [] }).kind, 'ignored', 'messages field → ignored');
console.log('  ✓ inbound `messages` field is ignored by the monitor');

// template status
const tpl = parsePlatformEvent('message_template_status_update', {
  message_template_name: 'demo_demo_ask_v1',
  message_template_language: 'en',
  event: 'approved',
  reason: null,
  timestamp: 1700000000,
});
assert.equal(tpl.kind, 'template');
assert.equal(tpl.upsert.name, 'demo_demo_ask_v1');
assert.equal(tpl.upsert.language, 'en');
assert.equal(tpl.upsert.status, 'APPROVED', 'status uppercased');
assert.ok(tpl.stateUpdatedAt instanceof Date && tpl.stateUpdatedAt.getTime() === 1700000000 * 1000, 'epoch-seconds → Date');
console.log('  ✓ message_template_status_update → template upsert (status uppercased, ts parsed)');

// template paused carries reason
const paused = parsePlatformEvent('message_template_status_update', {
  message_template_name: 't', message_template_language: 'en', event: 'PAUSED', reason: 'low quality',
});
assert.equal(paused.upsert.status, 'PAUSED');
assert.equal(paused.upsert.reason, 'low quality');

// phone number quality (RED + tier + flagged)
const pnq = parsePlatformEvent(
  'phone_number_quality_update',
  { event: 'RED', current_limit: 'TIER_1K', status: 'CONNECTED' },
  { phoneNumberIdHint: '111222333' },
);
assert.equal(pnq.kind, 'phone_number');
assert.equal(pnq.upsert.phone_number_id, '111222333', 'falls back to hint when value omits id');
assert.equal(pnq.upsert.quality_rating, 'RED');
assert.equal(pnq.upsert.messaging_limit_tier, 'TIER_1K');
const flagged = parsePlatformEvent('phone_number_quality_update', { event: 'FLAGGED' }, { phoneNumberIdHint: 'x' });
assert.equal(flagged.upsert.flagged, true, 'FLAGGED → flagged:true');
const unflagged = parsePlatformEvent('phone_number_quality_update', { event: 'UNFLAGGED' }, { phoneNumberIdHint: 'x' });
assert.equal(unflagged.upsert.flagged, false, 'UNFLAGGED → flagged:false');
console.log('  ✓ phone_number_quality_update → quality/tier/flagged (hint fallback works)');

// account restriction → waba upsert with restrictions[]
const acct = parsePlatformEvent(
  'account_update',
  { event: 'ACCOUNT_RESTRICTION', restriction_info: [{ restriction_type: 'RESTRICTED_ADD_PHONE_NUMBER', expiration: 1800000000 }] },
  { wabaIdHint: 'WABA1' },
);
assert.equal(acct.kind, 'waba');
assert.equal(acct.upsert.waba_id, 'WABA1');
assert.equal(acct.upsert.restrictions.length, 1);
assert.equal(acct.upsert.restrictions[0].type, 'RESTRICTED_ADD_PHONE_NUMBER');
assert.ok(acct.upsert.restrictions[0].expiration instanceof Date, 'restriction expiration parsed to Date');
console.log('  ✓ account_update → waba upsert with parsed restrictions[]');

// name update
const name = parsePlatformEvent('phone_number_name_update', { decision: 'APPROVED' }, { phoneNumberIdHint: 'p1' });
assert.equal(name.kind, 'phone_number');
assert.equal(name.upsert.name_status, 'APPROVED');

// capability → capability kind (informational)
const cap = parsePlatformEvent('business_capability_update', { max_phone_numbers: 2, max_daily_conversation_per_phone: 1000 });
assert.equal(cap.kind, 'capability');
assert.equal(cap.info.max_phone_numbers, 2);
console.log('  ✓ name + capability fields route correctly');

// dedupe stability: same event twice → identical dedupe key
const a = parsePlatformEvent('message_template_status_update', { message_template_name: 't', message_template_language: 'en', event: 'APPROVED', timestamp: 1700000000 });
const b = parsePlatformEvent('message_template_status_update', { message_template_name: 't', message_template_language: 'en', event: 'APPROVED', timestamp: 1700000000 });
assert.equal(a.dedupe, b.dedupe, 'identical events → identical dedupe key');
console.log('  ✓ dedupe key is stable for identical events');

// every monitored field parses to a non-ignored kind (with hints where needed)
for (const f of MONITORED_FIELDS) {
  const r = parsePlatformEvent(
    f,
    { message_template_name: 't', event: 'APPROVED', restriction_info: [] },
    { phoneNumberIdHint: 'p', wabaIdHint: 'w' },
  );
  assert.notEqual(r.kind, 'ignored', `monitored field ${f} should not be ignored`);
}
console.log('  ✓ all MONITORED_FIELDS parse to a concrete kind');

console.log('\n✅ webhook routing passed\n');
