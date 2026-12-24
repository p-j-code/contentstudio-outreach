// Load-smoke: import every new/modified module from dist and confirm it loads
// (catches circular imports, bad refs, model-registration + load-time throws —
// the bug class the pure-logic unit tests don't exercise). No DB/Redis needed:
// queue is disabled and Mongo calls would fail-fast (bufferCommands off).
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME ||= 'dummy';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= '123:dummy';
process.env.TELEGRAM_ALLOWED_CHAT_IDS ||= '1';
process.env.TELEGRAM_DEFAULT_CHAT_ID ||= '1';
process.env.AI_PROVIDER_MODE ||= 'mock';
process.env.AGENT_ENV ||= 'local';
process.env.DISABLE_QUEUE ||= '1'; // don't let queue.js import touch Redis
import mongoose from 'mongoose';
mongoose.set('bufferCommands', false);

const modules = [
  // models (registration)
  'db/models/variant-stats.js',
  'db/models/approval-override.js',
  'db/models/pending-decision.js',
  // learning
  'learning/bandit.js',
  'learning/score-conversation.js',
  // conversation wiring
  'conversation/opener-generator.js',
  'conversation/approval-overrides.js',
  'conversation/approval-autoflip.js',
  'conversation/kb-promotion.js',
  'conversation/kb-matcher.js',
  'conversation/orchestrator.js',
  'conversation/ai-client.js',
  // telegram
  'telegram/digest.js',
  'telegram/commands/approval.js',
  'telegram/commands/decisions.js',
  'telegram/bot.js',
  // job wiring (cron registration, worker switch)
  'jobs/queue.js',
  'jobs/workers/maintenance.js',
  'jobs/scheduler.js',
];

let failed = 0;
for (const m of modules) {
  process.stdout.write(`  importing ${m} ... `);
  try {
    await import(`../../dist/${m}`);
    console.log('ok');
  } catch (err) {
    failed++;
    console.log(`FAILED\n      ${err?.message ?? err}`);
  }
}

// Exported-symbol presence (the integration tests + wiring depend on these).
process.stdout.write('  checking exported symbols ... ');
const checks = [];
const need = async (mod, names) => {
  const ns = await import(`../../dist/${mod}`);
  for (const n of names) if (typeof ns[n] === 'undefined') checks.push(`${mod}:${n} missing`);
};
try {
  await need('learning/bandit.js', ['sampleVariant', 'partitionRetirement', 'recordOutcomesForConversation']);
  await need('conversation/approval-autoflip.js', ['runApprovalAutoflip', 'countVerbatimStreak', 'parseVariantLabelForStage']);
  await need('conversation/approval-overrides.js', ['computeApprovalMode', 'getOverrideMode', 'setOverride', 'clearOverride', 'refreshOverrideCache']);
  await need('conversation/kb-promotion.js', ['runKbPromotion', 'replySignature', 'normalizeReply', 'nextVariantLetter']);
  await need('conversation/kb-matcher.js', ['loadKb', 'kbIntentCount', 'kbVariantLetters']);
  await need('conversation/ai-client.js', ['computeAnthropicCostInr', 'computeGoogleCostInr', 'resolveStepModel', 'aiClient']);
  await need('telegram/digest.js', ['renderWeeklyDigest', 'sendWeeklyDigest']);
  await need('db/models/pending-decision.js', ['PendingDecision', 'appendPendingDecision']);
  await need('db/models/approval-override.js', ['ApprovalOverride']);
  if (checks.length) {
    failed++;
    console.log('FAILED\n      ' + checks.join('\n      '));
  } else {
    console.log('ok');
  }
} catch (err) {
  failed++;
  console.log(`FAILED\n      ${err?.message ?? err}`);
}

if (failed) {
  console.error(`\n❌ load-smoke: ${failed} failure(s)`);
  process.exit(1);
}
console.log('\n✅ load-smoke: all new/modified modules import cleanly and export expected symbols.');
process.exit(0);
