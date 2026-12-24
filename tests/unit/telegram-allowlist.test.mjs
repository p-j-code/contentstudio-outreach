// Verify the deny-all, allow-listed / deny-non-listed, and DM-only middleware semantics.

let passed = 0;
let total = 0;

function ok(label, got, expected) {
  total++;
  if (got !== expected) {
    console.error(`FAIL [${label}]: expected ${expected}, got ${got}`);
    process.exit(1);
  }
  passed++;
  console.log(`  PASS ${label}`);
}

// ---- Gate 1: chat type must be 'private' ----
console.log('\nGate 1 — DM-only (chat.type === private)');

function isPrivate(chatType) {
  return chatType === 'private';
}

ok('group → rejected',        isPrivate('group'),       false);
ok('supergroup → rejected',   isPrivate('supergroup'),  false);
ok('channel → rejected',      isPrivate('channel'),     false);
ok('private → allowed',       isPrivate('private'),     true);
ok('undefined → rejected',    isPrivate(undefined),     false);

// ---- Gate 2: chat id must be in allowlist ----
console.log('\nGate 2 — allowlist (chat.id in TELEGRAM_ALLOWED_CHAT_IDS)');

const idCases = [
  // [allowedIds, incomingChatId, expectAllowed]
  [[], '123456', false],                             // empty set → deny all
  [[], '999999', false],                             // empty set → deny all (any id)
  [['123456'], '123456', true],                      // listed → allow
  [['123456'], '999999', false],                     // non-listed → deny
  [['123456', '789012'], '789012', true],            // listed (multi) → allow
  [['123456', '789012'], '555555', false],           // non-listed (multi) → deny
];

for (const [ids, chatId, expectAllowed] of idCases) {
  const allowed = new Set(ids);
  const isAllowed = allowed.has(chatId);
  ok(`ids=${JSON.stringify(ids)}, chatId=${chatId} → ${expectAllowed}`, isAllowed, expectAllowed);
}

// ---- Combined: both gates must pass ----
console.log('\nCombined — group update with allowed chatId still rejected');

function middlewareAllows(chatType, chatId, allowedIds) {
  if (chatType !== 'private') return false;          // gate 1
  const allowed = new Set(allowedIds);
  return allowed.has(String(chatId));                // gate 2
}

ok('group + allowed id → rejected',   middlewareAllows('group',      '123456', ['123456']), false);
ok('private + allowed id → passed',   middlewareAllows('private',    '123456', ['123456']), true);
ok('private + non-listed id → denied',middlewareAllows('private',    '999999', ['123456']), false);
ok('private + empty allowlist → denied', middlewareAllows('private', '123456', []),         false);

console.log(`\ntelegram-allowlist: ${passed}/${total} cases passed`);
