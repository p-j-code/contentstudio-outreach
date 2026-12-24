/**
 * Smoke test for email-inbound webhook authentication.
 * Tests verifyInboundSignature and isValidEmailAddress as pure unit functions.
 *
 * Run: node tests/unit/email-inbound-auth.test.mjs
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

// ---- Inline the two pure functions mirroring src/webhooks/email-inbound.ts ----

function verifyInboundSignature(rawBody, signatureHeader, secret) {
  if (!rawBody || !signatureHeader) return false;
  const eq = signatureHeader.indexOf('=');
  if (eq < 0) return false;
  const algo = signatureHeader.slice(0, eq);
  const provided = signatureHeader.slice(eq + 1);
  if (algo !== 'sha256') return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function isValidEmailAddress(addr) {
  if (typeof addr !== 'string') return false;
  const at = addr.indexOf('@');
  if (at < 1) return false;
  if (at === addr.length - 1) return false;
  if (addr.includes(' ')) return false;
  const domain = addr.slice(at + 1);
  if (!domain.includes('.')) return false;
  if (domain.startsWith('.') || domain.endsWith('.')) return false;
  return true;
}

// ---- Test helpers ----
let passed = 0;
let failed = 0;

function assert(label, condition) {
  if (condition) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.error(`  FAIL  ${label}`);
    failed++;
  }
}

// ---- verifyInboundSignature tests ----
console.log('\n[verifyInboundSignature]');
const SECRET = 'test-secret-abc123';
const BODY = Buffer.from(JSON.stringify({ from: 'a@b.com', to: 'c@d.com', body_text: 'hi' }));
const GOOD_SIG = 'sha256=' + createHmac('sha256', SECRET).update(BODY).digest('hex');

assert('valid signature passes', verifyInboundSignature(BODY, GOOD_SIG, SECRET));
assert('missing rawBody returns false', verifyInboundSignature(undefined, GOOD_SIG, SECRET) === false);
assert('missing header returns false', verifyInboundSignature(BODY, undefined, SECRET) === false);
assert('wrong algo prefix returns false', verifyInboundSignature(BODY, 'sha1=' + createHmac('sha1', SECRET).update(BODY).digest('hex'), SECRET) === false);
assert('tampered body returns false', verifyInboundSignature(Buffer.from('tampered'), GOOD_SIG, SECRET) === false);
assert('wrong secret returns false', verifyInboundSignature(BODY, GOOD_SIG, 'wrong-secret') === false);
assert('no = in header returns false', verifyInboundSignature(BODY, 'noseparator', SECRET) === false);
assert('mismatched hex length returns false', verifyInboundSignature(BODY, 'sha256=abc', SECRET) === false);

// ---- isValidEmailAddress tests ----
console.log('\n[isValidEmailAddress]');
assert('valid simple address', isValidEmailAddress('a@b.com'));
assert('valid subdomain', isValidEmailAddress('user@mail.example.co.in'));
assert('rejects no @', isValidEmailAddress('notanemail') === false);
assert('rejects @ at start', isValidEmailAddress('@b.com') === false);
assert('rejects @ at end', isValidEmailAddress('a@') === false);
assert('rejects space', isValidEmailAddress('a b@c.com') === false);
assert('rejects domain no dot', isValidEmailAddress('a@nodot') === false);
assert('rejects domain starts with dot', isValidEmailAddress('a@.example.com') === false);
assert('rejects domain ends with dot', isValidEmailAddress('a@example.') === false);
assert('non-string returns false', isValidEmailAddress(42) === false);

// ---- Summary ----
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
