/**
 * Unit tests for src/ops/email-envelope.ts — the RFC-5322 threading helpers
 * that make a multi-touch email sequence land as ONE thread in the prospect's
 * client instead of N unrelated cold emails.
 *
 * Pure functions, no Mongo, no network.
 *
 * Run: node tests/unit/email-envelope.test.mjs
 */

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'test_email_envelope';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1';
process.env.DRY_RUN ||= 'true';

const {
  normalizeMessageId,
  toHeaderMessageId,
  parseReferences,
  mintMessageId,
  buildThreadingHeaders,
  nextReferences,
  replySubject,
  readEnvelope,
  envelopeFromInboundRaw,
} = await import('../../dist/ops/email-envelope.js');

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg ?? 'mismatch'} — expected ${e}, got ${a}`);
}

// ── normalizeMessageId / toHeaderMessageId ───────────────────────────────────
check('normalizeMessageId strips angle brackets', () => {
  eq(normalizeMessageId('<abc@example.com>'), 'abc@example.com');
  eq(normalizeMessageId('  <abc@example.com>  '), 'abc@example.com');
  eq(normalizeMessageId('abc@example.com'), 'abc@example.com');
});

check('normalizeMessageId rejects empty and non-strings', () => {
  eq(normalizeMessageId(''), undefined);
  eq(normalizeMessageId('   '), undefined);
  eq(normalizeMessageId('<>'), undefined);
  eq(normalizeMessageId(undefined), undefined);
  eq(normalizeMessageId(null), undefined);
  eq(normalizeMessageId(42), undefined);
});

check('toHeaderMessageId round-trips without doubling brackets', () => {
  eq(toHeaderMessageId('abc@example.com'), '<abc@example.com>');
  eq(toHeaderMessageId('<abc@example.com>'), '<abc@example.com>');
  eq(normalizeMessageId(toHeaderMessageId('abc@example.com')), 'abc@example.com');
});

// ── parseReferences ──────────────────────────────────────────────────────────
check('parseReferences reads a standard whitespace-separated header', () => {
  eq(parseReferences('<a@x.com> <b@x.com>  <c@x.com>'), ['a@x.com', 'b@x.com', 'c@x.com']);
});

check('parseReferences tolerates newlines (folded headers) and commas', () => {
  eq(parseReferences('<a@x.com>\r\n <b@x.com>'), ['a@x.com', 'b@x.com']);
  eq(parseReferences('a@x.com, b@x.com'), ['a@x.com', 'b@x.com']);
});

check('parseReferences returns [] for junk', () => {
  eq(parseReferences(undefined), []);
  eq(parseReferences(''), []);
  eq(parseReferences(null), []);
});

// ── mintMessageId ────────────────────────────────────────────────────────────
check('mintMessageId derives the domain from the sending address', () => {
  const id = mintMessageId('hello@outreach.acme-mail.example');
  assert(id.endsWith('@outreach.acme-mail.example'), `expected domain suffix, got ${id}`);
  assert(!id.startsWith('<'), 'minted id must be bare, not header-wrapped');
});

check('mintMessageId is unique per call', () => {
  const a = mintMessageId('hello@x.com');
  const b = mintMessageId('hello@x.com');
  assert(a !== b, 'two mints collided — threading would break');
});

check('mintMessageId falls back on a malformed sender', () => {
  // A forged/garbage domain in Message-ID gets the mail treated as spoofed, so
  // anything non-conforming must fall back to a domain we actually own.
  for (const bad of ['not-an-address', 'a@', 'a@bad domain.com', 'a@<script>']) {
    const id = mintMessageId(bad);
    assert(id.endsWith('@outreach.acme-mail.example'), `expected fallback domain for "${bad}", got ${id}`);
  }
});

// ── buildThreadingHeaders ────────────────────────────────────────────────────
check('a thread root carries no threading headers', () => {
  eq(buildThreadingHeaders(undefined), {});
  eq(buildThreadingHeaders({}), {});
  eq(buildThreadingHeaders({ message_id: undefined, references: [] }), {});
});

check('a first reply points at its parent', () => {
  const h = buildThreadingHeaders({ message_id: 'root@x.com', references: [] });
  eq(h['In-Reply-To'], '<root@x.com>');
  eq(h['References'], '<root@x.com>');
});

check('a deeper reply carries the whole ancestor chain, parent last', () => {
  const h = buildThreadingHeaders({ message_id: 'b@x.com', references: ['a@x.com'] });
  eq(h['In-Reply-To'], '<b@x.com>');
  eq(h['References'], '<a@x.com> <b@x.com>');
});

check('duplicate ancestors are collapsed', () => {
  const h = buildThreadingHeaders({ message_id: 'b@x.com', references: ['a@x.com', 'b@x.com', 'a@x.com'] });
  eq(h['References'], '<a@x.com> <b@x.com>', 'References must not repeat an id');
});

// ── nextReferences ───────────────────────────────────────────────────────────
check('nextReferences extends the chain with the parent', () => {
  eq(nextReferences({ message_id: 'b@x.com', references: ['a@x.com'] }), ['a@x.com', 'b@x.com']);
});

check('nextReferences is empty with no parent', () => {
  eq(nextReferences(undefined), []);
  eq(nextReferences({}), []);
});

check('nextReferences caps growth but keeps the thread root', () => {
  // Clients group on the ROOT; trimming it would split a long thread in two.
  const refs = Array.from({ length: 40 }, (_, i) => `id${i}@x.com`);
  const out = nextReferences({ message_id: 'newest@x.com', references: refs });
  assert(out.length <= 20, `chain must be capped, got ${out.length}`);
  eq(out[0], 'id0@x.com', 'thread root must survive trimming');
  eq(out[out.length - 1], 'newest@x.com', 'parent must be last');
});

// ── replySubject ─────────────────────────────────────────────────────────────
check('replySubject adds one Re: and never stacks', () => {
  eq(replySubject('Pricing question'), 'Re: Pricing question');
  eq(replySubject('Re: Pricing question'), 'Re: Pricing question');
  eq(replySubject('RE: Pricing question'), 'RE: Pricing question');
  eq(replySubject('re:  Pricing question'), 're:  Pricing question');
});

check('replySubject returns undefined with nothing to inherit', () => {
  eq(replySubject(undefined), undefined);
  eq(replySubject('   '), undefined);
});

// ── readEnvelope ─────────────────────────────────────────────────────────────
check('readEnvelope tolerates every shape of absence', () => {
  // Every Message written before this feature existed has no `email` key, so a
  // throw here would break the thread view for all historical mail.
  eq(readEnvelope(undefined), undefined);
  eq(readEnvelope(null), undefined);
  eq(readEnvelope({}), undefined);
  eq(readEnvelope({ email: null }), undefined);
  eq(readEnvelope({ email: 'nonsense' }), undefined);
  eq(readEnvelope('nonsense'), undefined);
});

check('readEnvelope extracts known fields and ignores junk', () => {
  const env = readEnvelope({
    email: {
      subject: 'Hi',
      message_id: 'a@x.com',
      references: ['r1@x.com', 5, null],
      html: '<p>hi</p>',
      bogus: 'ignored',
    },
  });
  eq(env.subject, 'Hi');
  eq(env.message_id, 'a@x.com');
  eq(env.references, ['r1@x.com'], 'non-string references must be dropped');
  eq(env.html, '<p>hi</p>');
  eq(env.bogus, undefined);
});

check('readEnvelope ignores wrongly-typed fields', () => {
  const env = readEnvelope({ email: { subject: 42, references: 'not-an-array' } });
  eq(env.subject, undefined);
  eq(env.references, undefined);
});

// ── envelopeFromInboundRaw ───────────────────────────────────────────────────
check('envelopeFromInboundRaw reads a Google Workspace payload', () => {
  const env = envelopeFromInboundRaw({
    from: 'owner@shop.com',
    to: 'hello@outreach.acme-mail.example',
    message_id: '<inbound-1@shop.com>',
    subject: 'Re: Regarding our pricing',
    body_text: 'Interested, send details',
    body_html: '<p>Interested</p>',
    in_reply_to: '<ours-1@outreach.acme-mail.example>',
    references: '<ours-0@outreach.acme-mail.example> <ours-1@outreach.acme-mail.example>',
  });
  eq(env.from, 'owner@shop.com');
  eq(env.subject, 'Re: Regarding our pricing');
  eq(env.message_id, 'inbound-1@shop.com', 'angle brackets must be stripped for storage');
  eq(env.in_reply_to, 'ours-1@outreach.acme-mail.example');
  eq(env.references, ['ours-0@outreach.acme-mail.example', 'ours-1@outreach.acme-mail.example']);
  eq(env.html, '<p>Interested</p>');
});

check('envelopeFromInboundRaw returns undefined for nothing usable', () => {
  eq(envelopeFromInboundRaw(undefined), undefined);
  eq(envelopeFromInboundRaw(null), undefined);
  eq(envelopeFromInboundRaw({}), undefined);
  eq(envelopeFromInboundRaw('nope'), undefined);
});

check('envelopeFromInboundRaw omits blank fields rather than storing empties', () => {
  const env = envelopeFromInboundRaw({ from: 'a@b.com', subject: '   ', body_html: '' });
  eq(env.subject, undefined);
  eq(env.html, undefined);
  eq(env.from, 'a@b.com');
});

// ── round-trip: the property that actually matters ───────────────────────────
check('round-trip: inbound reply → our reply threads correctly', () => {
  // Our cold touch.
  const ourFirst = { message_id: mintMessageId('hello@outreach.acme-mail.example'), subject: 'Regarding your collection' };

  // They reply (Google Workspace forwards headers).
  const theirReply = envelopeFromInboundRaw({
    from: 'owner@shop.com',
    message_id: '<their-1@shop.com>',
    subject: 'Re: Regarding your collection',
    in_reply_to: `<${ourFirst.message_id}>`,
    references: `<${ourFirst.message_id}>`,
    body_text: 'How much?',
  });

  // We reply to them.
  const headers = buildThreadingHeaders(theirReply);
  eq(headers['In-Reply-To'], `<their-1@shop.com>`);
  eq(headers['References'], `<${ourFirst.message_id}> <their-1@shop.com>`);
  eq(replySubject(theirReply.subject), 'Re: Regarding your collection', 'must not become "Re: Re:"');
});

// ── report ───────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`\n❌ test-email-envelope: ${failures.length} failure(s), ${passed} passed\n`);
  for (const f of failures) console.error(`   • ${f}`);
  process.exit(1);
}
console.log(`✅ test-email-envelope: all ${passed} checks passed`);
