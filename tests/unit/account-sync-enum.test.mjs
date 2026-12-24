/**
 * Widen persona/channel enums to bare String + no-drop sync.
 *
 * Proves:
 *   Section A — schema enums dropped: a NON-LISTED persona/channel persists via
 *       Account.create / OpenerVariant.create / Conversation.create WITHOUT a
 *       Mongoose validation throw, and round-trips through the DB. The schema
 *       paths carry no enumValues anymore (the closed enum is gone). The
 *       still-closed enums (OpenerVariant.language) are untouched.
 *   Section B — syncAccountsFromYaml no-drop: an unknown account `type`
 *       (e.g. 'sms_gateway') is CREATED (channel passed through best-effort),
 *       NOT skipped. The known whatsapp/instagram/email mapping is byte-identical
 *       (wa_official→whatsapp, ig_brand→instagram, email_cold→email).
 *
 * Run: node tests/unit/account-sync-enum.test.mjs   (build dist first: tsc)
 */

import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
void __dirname;

// ── Env setup — MUST precede any project module import ────────────────────────
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'acme-test';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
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

/** Assert `fn` resolves (no validation throw). */
async function expectNoThrow(label, fn) {
  try {
    const out = await fn();
    console.log(`  ✓ ${label}`);
    pass++;
    return out;
  } catch (err) {
    console.error(`  ✗ ${label}: unexpected throw ${err && (err.message ?? err)}`);
    fail++;
    return undefined;
  }
}

const { startTestMongo, stopTestMongo, clearTestDb } = await import('../integration/_setup.mjs');

await startTestMongo();
await clearTestDb();

const { Account } = await import('../../dist/db/models/account.js');
const { OpenerVariant } = await import('../../dist/db/models/opener-variant.js');
const { Conversation } = await import('../../dist/db/models/conversation.js');
const { ConversationTrace } = await import('../../dist/db/models/conversation-trace.js');
const { OutreachSequence } = await import('../../dist/db/models/outreach-sequence.js');
const { syncAccountsFromYaml } = await import('../../dist/engagement/account-selector.js');
const { config } = await import('../../dist/config/loader.js');
const { Types } = await import('mongoose');

// ============================================================
// Section A — schema enums dropped: widened persona/channel round-trips
// ============================================================
console.log('\nSection A — non-listed persona/channel persists without validation throw');

// Structural: the closed enum is gone (enumValues empty) on the widened paths.
ok('Account.persona enum dropped (enumValues empty)', (Account.schema.path('persona').enumValues ?? []).length, 0);
ok('Account.channel enum dropped (enumValues empty)', (Account.schema.path('channel').enumValues ?? []).length, 0);
ok('Conversation.channel enum dropped (enumValues empty)', (Conversation.schema.path('channel').enumValues ?? []).length, 0);
ok('OpenerVariant.persona enum dropped (enumValues empty)', (OpenerVariant.schema.path('persona').enumValues ?? []).length, 0);
ok('OpenerVariant.channel enum dropped (enumValues empty)', (OpenerVariant.schema.path('channel').enumValues ?? []).length, 0);
// Not-in-scope enums stay closed.
ok('OpenerVariant.language enum still closed (en|hi|hinglish)', (OpenerVariant.schema.path('language').enumValues ?? []).length, 3);
ok('Account.status enum still closed', (Account.schema.path('status').enumValues ?? []).length, 5);
ok('Conversation.avg_sentiment enum still closed', (Conversation.schema.path('avg_sentiment').enumValues ?? []).length, 5);

const acct = await expectNoThrow('Account.create with non-listed persona+channel does not throw', () =>
  Account.create({
    account_key: 'studio_partner_sms',
    channel: 'sms', // non-listed channel
    persona: 'studio_partner', // non-listed persona
    identifier: '+910000000000',
    display_name: 'Studio Partner SMS',
    roles: [],
    daily_cap: 5,
    status: 'active',
  }),
);
if (acct) {
  const reloaded = await Account.findById(acct._id).lean();
  ok('Account widened channel round-trips through DB', reloaded.channel, 'sms');
  ok('Account widened persona round-trips through DB', reloaded.persona, 'studio_partner');
}

const opener = await expectNoThrow('OpenerVariant.create with non-listed persona+channel does not throw', () =>
  OpenerVariant.create({
    template_family: 'cold_intro',
    variant_letter: 'A',
    persona: 'studio_partner',
    language: 'hinglish', // still-closed enum — a valid value
    channel: 'sms',
  }),
);
if (opener) {
  const reOpener = await OpenerVariant.findById(opener._id).lean();
  ok('OpenerVariant widened persona round-trips', reOpener.persona, 'studio_partner');
  ok('OpenerVariant widened channel round-trips', reOpener.channel, 'sms');
}

const convo = await expectNoThrow('Conversation.create with non-listed channel does not throw', () =>
  Conversation.create({
    lead_id: new Types.ObjectId(),
    channel: 'sms',
    started_at: new Date(),
  }),
);
if (convo) {
  const reConvo = await Conversation.findById(convo._id).lean();
  ok('Conversation widened channel round-trips', reConvo.channel, 'sms');
}

// Sanity: the closed language enum still rejects a bad value (proves we only
// widened persona/channel, not every enum).
await (async () => {
  try {
    await OpenerVariant.create({
      template_family: 'cold_intro',
      variant_letter: 'B',
      persona: 'studio_partner',
      language: 'klingon', // invalid — language enum is still closed
      channel: 'sms',
    });
    console.error('  ✗ closed language enum still rejects invalid value: expected throw, none');
    fail++;
  } catch (err) {
    ok('closed language enum still rejects invalid value (ValidationError)', err?.name, 'ValidationError');
  }
})();

// ──: channel enum dropped on the two missed models ─────────────
// conversation-trace.ts + outreach-sequence.ts (TouchSchema) carried the closed
// ['whatsapp','instagram','email'] enum after O2 widened Message.channel to bare
// String. trace-recorder.ts:123 writes `channel: message.channel` straight
// through, so a non-standard channel would throw a validation error on trace
// write. Prove a non-listed channel ('sms') now persists on both without throwing.
console.log('\nSection A — channel enum dropped on ConversationTrace + OutreachSequence Touch');

// Structural: the closed enum is gone on both widened paths.
ok('ConversationTrace.channel enum dropped (enumValues empty)', (ConversationTrace.schema.path('channel').enumValues ?? []).length, 0);
ok('OutreachSequence Touch.channel enum dropped (enumValues empty)', (OutreachSequence.schema.path('touches').schema.path('channel').enumValues ?? []).length, 0);

// Behavioral: a non-standard channel persists without a Mongoose validation throw.
// Supply ALL required fields; vary ONLY `channel` so a throw can only mean the enum.
const trace = await expectNoThrow('ConversationTrace.create with non-standard channel does not throw', () =>
  ConversationTrace.create({
    lead_id: new Types.ObjectId(),
    message_id: new Types.ObjectId(), // unique
    task: 'planner',
    channel: 'sms', // non-listed channel — pre-this threw
    system_prompt: 'sys',
    user_prompt: 'usr',
    model_response: 'resp',
    final_sent: 'sent',
    operator_decision: 'auto_sent',
  }),
);
if (trace) {
  const reTrace = await ConversationTrace.findById(trace._id).lean();
  ok('ConversationTrace widened channel round-trips through DB', reTrace.channel, 'sms');
}

const seq = await expectNoThrow('OutreachSequence.create with non-standard Touch channel does not throw', () =>
  OutreachSequence.create({
    lead_id: new Types.ObjectId(),
    strategy_name: 'fr4_strategy',
    total_steps: 3,
    touches: [{ step: 1, channel: 'sms' }], // non-listed channel on a Touch
  }),
);
if (seq) {
  const reSeq = await OutreachSequence.findById(seq._id).lean();
  ok('OutreachSequence Touch widened channel round-trips through DB', reSeq.touches[0].channel, 'sms');
}

// ============================================================
// Section B — syncAccountsFromYaml no-drop: unknown type is CREATED, not skipped
// ============================================================
console.log('\nSection B — syncAccountsFromYaml CREATES an unknown-type account (no-drop)');

await clearTestDb();

// Inject an unknown-type account into the live config object before sync.
config().accounts.accounts['weird_acct'] = {
  id: 'weird_acct',
  type: 'sms_gateway', // unrecognized — earlier this was dropped/skipped
  persona: 'studio_partner', // unrecognized persona too
  phone_number_id: '+910000000000',
  role: [],
  daily_cap: 5,
};

const yamlKeyCount = Object.keys(config().accounts.accounts).length;
const result = await syncAccountsFromYaml();

ok('sync created at least one account', result.created >= 1, true);

const weird = await Account.findOne({ account_key: 'weird_acct' }).lean();
ok('unknown-type account is CREATED (not skipped)', Boolean(weird), true);
if (weird) {
  ok('unknown channel passed through best-effort (raw type string)', weird.channel, 'sms_gateway');
  ok('unknown persona round-trips through sync', weird.persona, 'studio_partner');
}

// No account was dropped: DB count equals the number of YAML account defs.
const dbCount = await Account.countDocuments({});
ok('NO account dropped — DB count equals YAML def count', dbCount, yamlKeyCount);

// Known-type mapping is byte-identical (whatsapp_cloud_api→whatsapp, etc).
const waOfficial = await Account.findOne({ account_key: 'wa_official' }).lean();
ok('known type wa_official → channel whatsapp (mapping unchanged)', waOfficial?.channel, 'whatsapp');
const igBrand = await Account.findOne({ account_key: 'ig_brand' }).lean();
ok('known type ig_brand → channel instagram (mapping unchanged)', igBrand?.channel, 'instagram');
const emailCold = await Account.findOne({ account_key: 'email_cold' }).lean();
ok('known type email_cold → channel email (mapping unchanged)', emailCold?.channel, 'email');

// Idempotent re-sync updates (not re-creates) the weird account.
const result2 = await syncAccountsFromYaml();
ok('re-sync updates the weird account (no duplicate create)', result2.updated >= 1, true);
const weirdCount = await Account.countDocuments({ account_key: 'weird_acct' });
ok('exactly one weird_acct after re-sync (no duplicate)', weirdCount, 1);

// ── Teardown ──────────────────────────────────────────────────────────────────
await stopTestMongo();

console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  process.exit(1);
}
