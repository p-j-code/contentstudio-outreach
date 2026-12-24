/**
 * Smoke test — enrichment contact-completeness.
 *
 * Covers, all mock-mode / Mongo-free (fake lead objects + injected DNS/fetch
 * seams, mirroring tests/unit/nits.test.mjs and tests/unit/ssrf-guard.test.mjs):
 *   A. Phone backfill: web-research parses a phone → channels.whatsapp.number
 *      is filled when the lead has none (computePhoneBackfill), and the fix to
 *      mergeIntoLead (previously dropped channels.whatsapp/.email entirely)
 *      actually persists it.
 *   B. Website email-scrape fallback: mailto:/plain-text extraction from raw
 *      HTML, MX-validated before being trusted (findWebsiteEmailFallback).
 *   C. email_unavailable: set when nothing is found on any fetched page.
 *   D. icp-scorer: contactable bonus fires for validated phone/WA even when
 *      live_adapters=[email] (the default) and no email is present.
 *   E. channel-validator: contactable requires an actual send channel — a
 *      reachable website alone must NOT count.
 *   F. End-to-end (no Mongo): a gmaps-sourced phone-only lead, run through
 *      channel_validator → icp_scorer → outreachReadiness, reaches ready=true.
 *
 * Run: MONGODB_URI=x REDIS_URL=x TELEGRAM_BOT_TOKEN=x AI_PROVIDER_MODE=mock \
 *      AGENT_ENV=local node tests/unit/enrichment-completeness.test.mjs
 * Requires: npx tsc to have run first (reads from dist/)
 */
import '../helpers/env-preamble.mjs';
import assert from 'node:assert/strict';
import { randomMobile, spaced } from '../helpers/phone.mjs';

const {
  computePhoneBackfill,
  extractEmailFromHtml,
  findWebsiteEmailFallback,
} = await import('../../dist/enrichment/web-research-provider.js');
const { channelValidatorProvider, __setValidatorFetch, isValidIndianPhone, normalizePhone } =
  await import('../../dist/enrichment/channel-validator.js');
const { icpScorerProvider } = await import('../../dist/enrichment/icp-scorer.js');
const { __setMxLookup, __setDnsLookup } = await import('../../dist/enrichment/url-guard.js');
const { config } = await import('../../dist/config/loader.js');
// The local overlay turns website requests off; these tests stub the network instead.
config().__setAgentOverrideForTest({
  enrichment: {
    ...config().agent.enrichment,
    website_profile: { ...config().agent.enrichment.website_profile, enabled: true },
    channel_validation: { enabled: true, check_website: true },
  },
});
const { mergeIntoLead } = await import('../../dist/jobs/workers/enrichment.js');
const { outreachReadiness } = await import('../../dist/lead-management/outreach-gate.js');

let passed = 0, failed = 0;
function check(cond, label) {
  if (cond) { console.log(`  PASS  ${label}`); passed++; }
  else { console.error(`  FAIL  ${label}`); failed++; }
}

// mergeIntoLead calls lead.markModified(...) — real Mongoose hydrated docs have
// it; these fake lead objects need a no-op stand-in.
function noopMarkModified(lead) {
  lead.markModified = () => {};
  return lead;
}

const MOBILE = randomMobile();

// ══════════════════════════════════════════════════════════════
// A. Phone backfill
// ══════════════════════════════════════════════════════════════
console.log('\n=== A: phone backfill (computePhoneBackfill) ===\n');

{
  const backfill = computePhoneBackfill(undefined, `+91 ${spaced(MOBILE)}`);
  check(backfill !== null, 'no existing phone + valid parsed phone → backfill returned');
  check(backfill?.number === `+91${MOBILE}`, `backfill normalizes to E.164 (got ${backfill?.number})`);
}
{
  const backfill = computePhoneBackfill('+910000010149', `+91 ${spaced(MOBILE)}`);
  check(backfill === null, 'existing phone present → backfill is null (fill-if-missing, never overwrite)');
}
{
  const backfill = computePhoneBackfill(undefined, '12345');
  check(backfill === null, 'garbage parsed phone → backfill is null (validated, not blindly trusted)');
}
{
  const backfill = computePhoneBackfill(undefined, null);
  check(backfill === null, 'no parsed phone → backfill is null');
}

// mergeIntoLead actually persists the backfilled phone (the bug this phase fixes:
// mergeIntoLead previously had no handling at all for channels.whatsapp/.email).
{
  const lead = noopMarkModified({ channels: {}, signals: {} });
  mergeIntoLead(lead, { channels: { whatsapp: { number: '+910000010741' } } });
  check(lead.channels?.whatsapp?.number === '+910000010741', 'mergeIntoLead persists channels.whatsapp.number (was silently dropped before this phase)');
}
{
  // fill-if-missing: an existing number must not be clobbered
  const lead = noopMarkModified({ channels: { whatsapp: { number: '+910000011111' } }, signals: {} });
  mergeIntoLead(lead, { channels: { whatsapp: { number: '+910000010741' } } });
  check(lead.channels.whatsapp.number === '+910000011111', 'mergeIntoLead does not overwrite an existing whatsapp number');
}
{
  const lead = noopMarkModified({ channels: {}, signals: {} });
  mergeIntoLead(lead, { channels: { email: { address: 'shop@example.co.in' } } });
  check(lead.channels?.email?.address === 'shop@example.co.in', 'mergeIntoLead persists channels.email.address (was also silently dropped before)');
}

// ══════════════════════════════════════════════════════════════
// B. Website email-scrape fallback
// ══════════════════════════════════════════════════════════════
console.log('\n=== B: website email-scrape fallback ===\n');

check(
  extractEmailFromHtml('<a href="mailto:owner@honeycrustbakers.example">Email us</a>') === 'owner@honeycrustbakers.example',
  'extractEmailFromHtml: finds mailto: link (mailto: hrefs are stripped by htmlToText, so this must read raw HTML)',
);
check(
  extractEmailFromHtml('<p>Contact: shop@riversidebakes.example for orders</p>') === 'shop@riversidebakes.example',
  'extractEmailFromHtml: finds a bare in-text email',
);
check(
  extractEmailFromHtml('<img src="tracker@sentry.io/beacon.png">') === null,
  'extractEmailFromHtml: filters known junk domains (sentry.io)',
);
check(
  extractEmailFromHtml('<p>No email here, just some text.</p>') === null,
  'extractEmailFromHtml: returns null when nothing looks like an email',
);

{
  // MX-valid candidate on the /contact page → accepted
  __setMxLookup(async (domain) => {
    if (domain === 'honeycrustbakers.example') return [{ exchange: 'mx1.honeycrustbakers.example', priority: 10 }];
    return [];
  });
  const pages = [
    { url: 'https://honeycrustbakers.example/', path: '', html: '<p>Welcome to Honeycrust Bakers</p>' },
    { url: 'https://honeycrustbakers.example/contact', path: '/contact', html: '<a href="mailto:info@honeycrustbakers.example">Email</a>' },
  ];
  const found = await findWebsiteEmailFallback(pages);
  check(found === 'info@honeycrustbakers.example', `findWebsiteEmailFallback: finds + MX-validates /contact mailto (got ${found})`);
}
{
  // Candidate found but domain has no MX record → rejected, treated as not-found
  __setMxLookup(async () => []);
  const pages = [
    { url: 'https://deadmail.example/', path: '', html: '<a href="mailto:owner@deadmail.example">Email</a>' },
  ];
  const found = await findWebsiteEmailFallback(pages);
  check(found === null, 'findWebsiteEmailFallback: rejects a candidate whose domain has no MX record');
}
{
  // No email anywhere on any fetched page → null (drives email_unavailable)
  __setMxLookup(async () => [{ exchange: 'mx1', priority: 10 }]);
  const pages = [
    { url: 'https://noemailhere.example/', path: '', html: '<p>Bread and cakes since 1980</p>' },
    { url: 'https://noemailhere.example/contact', path: '/contact', html: `<p>Call us: +91 ${spaced(MOBILE)}</p>` },
  ];
  const found = await findWebsiteEmailFallback(pages);
  check(found === null, 'findWebsiteEmailFallback: null when no page has an email (email_unavailable path)');
}
{
  // MX lookup throws (DNS failure) → treated as no record, not a crash
  __setMxLookup(async () => { throw new Error('ENOTFOUND'); });
  const pages = [{ url: 'https://x.in/', path: '', html: '<a href="mailto:a@x.in">a</a>' }];
  const found = await findWebsiteEmailFallback(pages);
  check(found === null, 'findWebsiteEmailFallback: DNS failure degrades to null, does not throw');
}

// ══════════════════════════════════════════════════════════════
// C/D. icp-scorer: contactable bonus for validated phone/WA
// ══════════════════════════════════════════════════════════════
console.log('\n=== C/D: icp-scorer contactable bonus (phone/WA, no email) ===\n');

function makeGmapsPhoneOnlyLead() {
  return noopMarkModified({
    _id: '6648d200000000000000cc01',
    business_name: 'Honeycrust Bakers',
    source: 'gmaps',
    channels: { whatsapp: { number: `+91${MOBILE}` } },
    signals: {},
    enrichment_data: {},
    engagement: {},
    discovery_sources: ['gmaps'],
  });
}

{
  // Run channel_validator first (as the real pipeline does) so signals.contactable
  // and enrichment_data.channel_validation are populated from real code, not hand-rolled.
  __setValidatorFetch(async () => { throw new Error('no website — fetch must not be called'); });
  const lead = makeGmapsPhoneOnlyLead();
  const cvResult = await channelValidatorProvider.enrich(lead);
  check(cvResult.ok, 'channel_validator.enrich() succeeds for a phone-only lead');
  mergeIntoLead(lead, cvResult.updates);

  check(lead.signals?.contactable === true, 'channel_validator: phone-only lead is contactable=true (no email/site needed)');
  check(
    lead.enrichment_data?.channel_validation?.phone_valid === true,
    'channel_validator: phone_valid=true for a valid Indian mobile',
  );

  const icpResult = await icpScorerProvider.enrich(lead);
  check(icpResult.ok, 'icp_scorer.enrich() succeeds');
  check(
    (icpResult.updates?.icp_score ?? 0) >= 20,
    `icp_scorer: contactable bonus fires for validated phone/WA even though live_adapters defaults to [email] and no email is present (score=${icpResult.updates?.icp_score})`,
  );
  check(icpResult.updates?.tier !== 'rejected', `icp_scorer: phone-only lead does not land in 'rejected' tier (got ${icpResult.updates?.tier})`);
}

// ══════════════════════════════════════════════════════════════
// E. channel-validator: website-only is NOT "contactable"
// ══════════════════════════════════════════════════════════════
console.log('\n=== E: channel-validator — website reachability alone is not a channel ===\n');

{
  // isReachable's checkHostnameSafe does a real DNS lookup by default — stub it
  // so this test resolves the fake domain to a public IP deterministically
  // instead of hitting real DNS (or failing lookup and masking the assertion).
  __setDnsLookup(async () => [{ address: '1.1.1.1', family: 4 }]);
  __setValidatorFetch(async () => ({
    status: 200,
    ok: true,
    type: 'basic',
    headers: { get: () => 'text/html' },
    text: async () => '<html>ok</html>',
  }));
  const lead = {
    _id: '6648d200000000000000cc02',
    channels: { website: 'https://example-baker.example' },
    signals: {},
    enrichment_data: {},
  };
  const result = await channelValidatorProvider.enrich(lead);
  check(result.ok, 'channel_validator.enrich() succeeds for a website-only lead');
  check(
    result.updates?.enrichment_data?.channel_validation?.website_status === 'ok',
    'channel_validator: website_status=ok (site is reachable)',
  );
  check(
    result.updates?.signals?.contactable === false,
    `channel_validator: contactable=false for website-only (no phone/email/IG) — a live site is not a dispatchable channel (got ${result.updates?.signals?.contactable})`,
  );
}

// ══════════════════════════════════════════════════════════════
// F. End-to-end: gmaps phone-only lead reaches outreach_readiness=ready
// ══════════════════════════════════════════════════════════════
console.log('\n=== F: end-to-end — gmaps phone-only lead reaches ready ===\n');

{
  __setValidatorFetch(async () => { throw new Error('no website — fetch must not be called'); });
  const lead = makeGmapsPhoneOnlyLead();
  lead.engagement = { review_status: 'approved' };
  lead.pipeline_stage = 'cold';

  const cvResult = await channelValidatorProvider.enrich(lead);
  mergeIntoLead(lead, cvResult.updates);
  const icpResult = await icpScorerProvider.enrich(lead);
  mergeIntoLead(lead, icpResult.updates);
  // icp_scorer may also flip engagement.review_status via postIcpReviewStatus —
  // respect that the same way the real worker does (mergeIntoLead already applied it).

  const readiness = outreachReadiness(lead);
  check(
    readiness.ready === true,
    `gmaps phone-only lead reaches outreach_readiness=ready (tier=${lead.tier}, missing=${JSON.stringify(readiness.missing)})`,
  );
  check(
    Boolean(lead.channels?.whatsapp?.number) && lead.enrichment_data?.channel_validation?.phone_valid === true,
    'the ready lead has >=1 channel with a valid channel_validation entry (phone_valid=true)',
  );
}

// ══════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════
console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n✅ enrichment contact-completeness assertions passed.');
