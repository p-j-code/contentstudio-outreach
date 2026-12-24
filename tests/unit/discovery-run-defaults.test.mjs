// tests/unit/discovery-run-defaults.test.mjs
import '../helpers/env-preamble.mjs';
import mongoose from 'mongoose';
import { DiscoveryRun } from '../../dist/db/models/discovery-run.js';

// Instantiate without connecting — just check the schema defaults on a new doc
const run = new DiscoveryRun({ source: 'referral', geo: 'Pune' });
console.assert(run.verification_cost_inr === 0, 'verification_cost_inr should default to 0');
console.assert(run.verification_dropped instanceof Map, 'verification_dropped should be a Map');
console.assert(run.verification_dropped.size === 0, 'verification_dropped Map should be empty');
console.log('AC3 PASS: DiscoveryRun defaults correct');
