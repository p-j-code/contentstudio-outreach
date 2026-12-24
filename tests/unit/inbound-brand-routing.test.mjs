/**
 * route inbound by receiving account → brand.
 *
 * Proves the cross-brand-isolation FLOOR at the entry point:
 * brand is derived from the RECEIVING account (brandForAccount(receiving_id)),
 * NOT from the lead, and threaded into lead resolution + account selection +
 * persona. A Globex inbound creates/binds a Globex lead, selects a Globex
 * account, and uses a Globex persona — and NEVER an Acme one, even when a
 * pre-existing Acme lead + contact carry the SAME WhatsApp handle (the
 * non-vacuous proof). An unmapped receiving id falls back to defaultBrand() and
 * is still processed (never dropped). An empty registry makes the
 * single-brand path byte-identical.
 *
 * Drives the entry-point path directly — resolveContactAndLead(msg, brand) +
 * selectAccount({ ..., brand }) + brandPersona(account.persona, brand) — which is
 * exactly what handleInbound now wires, without the planner/Telegram machinery.
 *
 * Run: AI_PROVIDER_MODE=mock AGENT_ENV=local node tests/unit/inbound-brand-routing.test.mjs
 *      (build dist first: tsc)
 */

// ── Env setup — MUST precede any project module import ────────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DISABLE_TELEGRAM_SEND ||= '1';
process.env.DRY_RUN ||= 'true';
process.env.RESEND_API_KEY ||= 're_test_stub';
process.env.EMAIL_FROM_COLD ||= 'test@acme.example';

let pass = 0;
let fail = 0;
function ok(label, value, expected) {
  if (value === expected) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`);
    fail++;
  }
}
function okTrue(label, value) {
  ok(label, Boolean(value), true);
}

// ── Imports (compiled artifacts) ──────────────────────────────────────────────
const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');
const { __setRegistryForTest, brandForAccount } = await import('../../dist/config/registry.js');
const { defaultBrand } = await import('../../dist/config/brand.js');
const { resolveContactAndLead } = await import('../../dist/conversation/contact-resolver.js');
const { selectAccount } = await import('../../dist/engagement/account-selector.js');
const { brandPersona, lookupOrCreateConversation } = await import('../../dist/conversation/orchestrator.js');
const { Lead } = await import('../../dist/db/models/lead.js');
const { Account } = await import('../../dist/db/models/account.js');
const { Contact } = await import('../../dist/db/models/contact.js');

const DEFAULT = defaultBrand(); // 'acme'
ok('precondition: defaultBrand() resolves to acme', DEFAULT, 'acme');

// Raw receiving identifiers (what a webhook stamps as msg.receiving_id).
const GLOBEX_PHONE_ID = 'globex-pnid-111';
const ASH_PHONE_ID = 'ash-pnid-222';

// ============================================================
// Registry mapping: receiving id → owning brand.
// ============================================================
__setRegistryForTest({
  brands: [{ slug: 'acme' }, { slug: 'globex' }],
  accounts: [
    { account_key: 'globex_wa', brand: 'globex', identifier: GLOBEX_PHONE_ID, use: ['outbound'], platform: 'whatsapp' },
    { account_key: 'ash_wa', brand: 'acme', identifier: ASH_PHONE_ID, use: ['outbound'], platform: 'whatsapp' },
  ],
});

console.log('\nSection 0 — brandForAccount derives brand from the receiving id (non-vacuous + Q6)');
ok('brandForAccount(GLOBEX receiving id) === globex (non-default)', brandForAccount(GLOBEX_PHONE_ID), 'globex');
ok('brandForAccount(ASH receiving id) === acme', brandForAccount(ASH_PHONE_ID), 'acme');
ok('brandForAccount(unmapped) === defaultBrand() (Q6 — never undefined)', brandForAccount('unmapped-xyz'), DEFAULT);

// ============================================================
// Mongo: seed brand-scoped accounts + drive the entry-point path.
// ============================================================
await startTestMongo();
await clearTestDb();

async function seedAccount({ key, brand, persona, identifier, daily_cap = 50 }) {
  return Account.create({
    brand,
    account_key: key,
    channel: 'whatsapp',
    persona,
    identifier,
    display_name: key,
    daily_cap,
    status: 'active',
    current_daily_count: 0,
    current_daily_reset_at: new Date(),
    total_sent_lifetime: 0,
  });
}

const globexAcct = await seedAccount({ key: 'globex_wa', brand: 'globex', persona: 'globex_team', identifier: GLOBEX_PHONE_ID });
const ashAcct = await seedAccount({ key: 'ash_wa', brand: 'acme', persona: 'brand_team', identifier: ASH_PHONE_ID });

// ─────────────────────────────────────────────────────────────────────────────
// Section 1 — Globex inbound binds ONLY Globex. NON-VACUOUS: a pre-existing
// Acme lead + contact carry the SAME WhatsApp handle. The Globex inbound must
// NOT bind them — it creates/uses a brand-correct Globex lead instead.
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nSection 1 — Globex inbound binds only Globex (even with an existing Acme lead+contact for the same handle)');

const SHARED_WA = '+910000011000';
const ashLead = await Lead.create({
  brand: 'acme',
  source: 'manual',
  business_name: 'Acme Pre-existing',
  channels: { whatsapp: { number: SHARED_WA, opted_in: true } },
  pipeline_stage: 'engaged',
  deal_weight: 20,
  tier: 'B',
});
const ashContact = await Contact.create({
  business_id: ashLead._id,
  is_primary: true,
  first_seen_via: 'whatsapp',
  channels: { whatsapp: { number: SHARED_WA } },
});

const brandL = brandForAccount(GLOBEX_PHONE_ID); // 'globex'
const msgGlobex = {
  from: SHARED_WA,
  body: 'hello, prices?',
  channel: 'whatsapp',
  account_id: '', // webhooks may leave this empty; brand must NOT depend on it
  receiving_id: GLOBEX_PHONE_ID,
  raw: {},
  received_at: new Date(),
};
const resL = await resolveContactAndLead(msgGlobex, brandL);

ok('globex inbound resolved a globex-branded lead (create-with-brand)', resL.lead.brand, 'globex');
ok('globex inbound did NOT bind the pre-existing ACME lead', String(resL.lead._id) !== String(ashLead._id), true);
ok('globex inbound did NOT bind the ACME contact (cross-brand guard)', String(resL.contact._id) !== String(ashContact._id), true);
ok('new globex contact points at the globex lead', String(resL.contact.business_id), String(resL.lead._id));
okTrue('globex inbound created a fresh lead (created_lead)', resL.created_lead);

// The pre-existing Acme lead/contact are untouched (no cross-brand mutation).
const ashLeadAfter = await Lead.findById(ashLead._id).lean();
ok('pre-existing acme lead still brand=acme', ashLeadAfter?.brand, 'acme');
const ashContactAfter = await Contact.findById(ashContact._id).lean();
ok('acme contact still points at the acme lead', String(ashContactAfter?.business_id), String(ashLead._id));

// selectAccount returns a GLOBEX account, never the Acme one.
const selL = await selectAccount({ lead_id: resL.lead._id, channel: 'whatsapp', brand: brandL });
okTrue('selectAccount returned a selection for the globex lead', selL);
ok('selected account is the GLOBEX account', selL?.account.account_key, 'globex_wa');
ok('selected account brand is globex (never acme)', selL?.account.brand, 'globex');

// Persona is brand-derived from the (brand-scoped) account — never the hardcode.
const personaL = brandPersona(selL?.account.persona, brandL);
ok('brand-derived persona is the globex account persona', personaL, 'globex_team');
okTrue('persona is NOT the old hardcoded brand_team', personaL !== 'brand_team');

// 1d — the CONVERSATION created via the orchestrator's own helper carries the
//      RECEIVING brand, not the schema default. Would FAIL (→ defaultBrand) if
//      lookupOrCreateConversation didn't thread brand into Conversation.create.
//      This closes the gap the cron test masked by hand-stamping conv.brand.
const convL = await lookupOrCreateConversation(resL.lead._id, 'whatsapp', brandL, resL.contact._id);
ok('conversation created for the globex inbound carries brand=globex (not default)', convL.brand, 'globex');
okTrue('globex conversation brand is NOT the default (non-vacuous)', convL.brand !== DEFAULT);

// ─────────────────────────────────────────────────────────────────────────────
// Section 2 — Unmapped receiving id → defaultBrand() (processed, not dropped).
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nSection 2 — unmapped receiving id → defaultBrand(), lead still created (Q6 never dropped)');

const brandU = brandForAccount('totally-unmapped-id');
ok('unmapped receiving id resolves to defaultBrand()', brandU, DEFAULT);
const msgU = {
  from: '+910000011037',
  body: 'hi there',
  channel: 'whatsapp',
  account_id: '',
  receiving_id: 'totally-unmapped-id',
  raw: {},
  received_at: new Date(),
};
const resU = await resolveContactAndLead(msgU, brandU);
okTrue('unmapped inbound created a lead (NOT dropped/quarantined)', resU.created_lead);
ok('unmapped inbound lead brand = defaultBrand()', resU.lead.brand, DEFAULT);

// ─────────────────────────────────────────────────────────────────────────────
// Section 3 — selectAccount NOT bypassed: sticky reuse, wrong-brand sticky
// fall-through, and daily-cap enforcement all still owned by selectAccount.
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nSection 3 — selectAccount still owns sticky / wrong-brand fall-through / daily cap (brand threaded, logic intact)');

// 3a — same-brand sticky is reused (globex lead from Section 1 is now sticky to globex_wa).
const selL2 = await selectAccount({ lead_id: resL.lead._id, channel: 'whatsapp', brand: brandL });
ok('same-brand sticky reused (was_sticky)', selL2?.was_sticky, true);
ok('sticky reuse returns the SAME globex account', selL2?.account.account_key, 'globex_wa');

// 3b — a WRONG-brand sticky (acme account bound to a globex lead) is treated as
//      unusable → fall through to a fresh brand-scoped pick + sticky is corrected.
const globexLead2 = await Lead.create({
  brand: 'globex',
  source: 'manual',
  business_name: 'Globex w/ wrong sticky',
  channels: { whatsapp: { number: '+910000011074', opted_in: true } },
  pipeline_stage: 'touched',
  deal_weight: 10,
  tier: 'C',
  sticky_account: ashAcct._id, // wrong brand (acme)
});
const selWrong = await selectAccount({ lead_id: globexLead2._id, channel: 'whatsapp', brand: 'globex' });
ok('wrong-brand sticky NOT reused (fell through)', selWrong?.was_sticky, false);
ok('fell through to the brand-correct globex account', selWrong?.account.account_key, 'globex_wa');
const globexLead2After = await Lead.findById(globexLead2._id).lean();
ok('sticky corrected to the brand-correct globex account', String(globexLead2After?.sticky_account), String(globexAcct._id));

// 3c — daily cap still enforced: max out the only globex account → a fresh globex
//      lead (no sticky) gets NO selection (cap owned by selectAccount, not bypassed).
await Account.updateOne(
  { _id: globexAcct._id },
  { $set: { current_daily_count: 50, current_daily_reset_at: new Date() } },
);
const globexLead3 = await Lead.create({
  brand: 'globex',
  source: 'manual',
  business_name: 'Globex over-cap',
  channels: { whatsapp: { number: '+910000011111', opted_in: true } },
  pipeline_stage: 'touched',
  deal_weight: 10,
  tier: 'C',
});
const selCapped = await selectAccount({ lead_id: globexLead3._id, channel: 'whatsapp', brand: 'globex' });
ok('over-cap globex account → no selection (daily cap enforced, not bypassed)', selCapped, null);

// ─────────────────────────────────────────────────────────────────────────────
// Section 4 — single-brand path: empty registry ⇒ every id → defaultBrand(),
// byte-identical to the Acme-only deployment.
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nSection 4 — empty registry ⇒ single-brand path byte-identical (every id → defaultBrand())');

__setRegistryForTest({ brands: [], accounts: [] });
const brandSingle = brandForAccount(GLOBEX_PHONE_ID); // now defaultBrand()
ok('empty registry: even the globex id resolves to defaultBrand()', brandSingle, DEFAULT);

const msgSingle = {
  from: '+910000011148',
  body: 'hello',
  channel: 'whatsapp',
  account_id: '',
  receiving_id: GLOBEX_PHONE_ID,
  raw: {},
  received_at: new Date(),
};
const resSingle = await resolveContactAndLead(msgSingle, brandSingle);
ok('empty registry: new lead gets defaultBrand() (single-brand identical)', resSingle.lead.brand, DEFAULT);

const selSingle = await selectAccount({ lead_id: resSingle.lead._id, channel: 'whatsapp', brand: brandSingle });
ok('empty registry: selects an acme account', selSingle?.account.brand, DEFAULT);
ok('empty registry: selected the acme account by key', selSingle?.account.account_key, 'ash_wa');
ok('empty registry: persona derives from the acme account', brandPersona(selSingle?.account.persona, brandSingle), 'brand_team');

// ── Teardown ──────────────────────────────────────────────────────────────────
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
console.log(
  '\n✅ inbound routed by receiving account → brand (brandForAccount); brand-scoped lead/account/persona; Globex binds only Globex (non-vacuous); unmapped → defaultBrand() (Q6); selectAccount ownership intact; empty registry single-brand identical.',
);
