import "../helpers/env-preamble.mjs"; // provision hermetic env before dist imports call env()
// digest renders read-only without throwing (no Mongo; queries fail
// fast and each section is guarded, so the header still renders).
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
mongoose.set('bufferCommands', false);
import { renderWeeklyDigest } from '../../dist/telegram/digest.js';

const out = await renderWeeklyDigest(new Date());
assert.equal(typeof out, 'string', 'digest must return a string');
assert.match(out, /Weekly digest/, 'digest must include its header');
assert.ok(out.length > 0, 'digest non-empty');
// Read-only guarantee is structural (no aiClient import in digest); here we just
// confirm it composes from stored-data queries without throwing.
console.log('✅ weekly digest renders (read-only) without throwing.');
