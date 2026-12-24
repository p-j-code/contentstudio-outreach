import "../helpers/env-preamble.mjs"; // provision hermetic env before dist imports call env()
// KB promotion pure helpers (no Mongo, no FS writes).
import assert from 'node:assert/strict';
import { normalizeReply, replySignature, nextVariantLetter } from '../../dist/conversation/kb-promotion.js';

// normalizeReply: lowercase + whitespace collapse + trim
assert.equal(normalizeReply('  Hello   World \n'), 'hello world');
assert.equal(normalizeReply('Pricing\tka\n answer'), 'pricing ka answer');

// replySignature: stable, intent-sensitive, reply-sensitive
const a = replySignature('pricing_question', 'hello world');
assert.equal(a, replySignature('pricing_question', 'hello world'), 'signature must be stable');
assert.notEqual(a, replySignature('demo_request', 'hello world'), 'intent changes signature');
assert.notEqual(a, replySignature('pricing_question', 'hello there'), 'reply changes signature');
assert.match(a, /^[0-9a-f]{16}$/, 'signature is a 16-hex digest');

// nextVariantLetter: next unused single uppercase letter
assert.equal(nextVariantLetter([]), 'A');
assert.equal(nextVariantLetter(['A', 'B', 'C']), 'D');
assert.equal(nextVariantLetter(['A', 'B', 'C', 'D_email']), 'D', 'multi-char letters do not block single D');
assert.equal(nextVariantLetter(['A', 'C']), 'B', 'fills the gap');

console.log('✅ normalize + signature + letter-assignment helpers verified.');
