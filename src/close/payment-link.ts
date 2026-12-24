/**
 * Razorpay payment-link generator — tied to an approved Proposal,
 * dispatched through the existing approval-gated send path.
 *
 * Mirrors voice-adapter.ts's mock-first / real-branch split exactly:
 * `createPaymentLink()` takes the deterministic mock branch whenever
 * AI_PROVIDER_MODE=mock OR RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET are unset —
 * zero network calls, byte-identical output for the same proposal id. The real
 * branch is reached ONLY with both keys present AND live mode, and calls
 * Razorpay's Payment Links API (POST /v1/payment_links).
 *
 * The link amount is ALWAYS `proposal.total_price_inr` — never independently
 * recomputed or accepted from a caller-supplied figure (NFR: "never send a
 * payment link ... without operator approval"; a wrong amount here is a
 * compliance failure, not a formatting bug).
 *
 * `createPaymentLinkDraft()` below is the money-touching, operator-gated half
 * — it mirrors createProposalDraft's (proposal-generator.ts) "no auto-send
 * bypass" discipline: approval.mode is HARDCODED to 'review', never read off
 * config/approval_matrix.yaml's payment_link_share entry (that entry exists
 * only for dashboard/operator visibility — see the yaml comment). The
 * resulting Message flows through the SAME dispatchApprovedDraft() →
 * executeDispatch() → guardSend() path every other channel uses; there is no
 * new dispatch bypass anywhere in this file.
 */

import { Types, type HydratedDocument } from 'mongoose';
import { createLogger } from '../utils/logger.js';
import { env } from '../utils/env.js';
import { defaultBrand } from '../config/brand.js';
import { Proposal, type ProposalDoc } from '../db/models/proposal.js';
import { Message } from '../db/models/message.js';
import type { ChannelKind } from '../engagement/types.js';

const log = createLogger('payment-link');

type ProposalHydrated = HydratedDocument<ProposalDoc>;

// Test seam (mirrors voice-adapter.ts's __setVoiceFetch) — lets the real-branch
// unit test drive createPaymentLink() with a fake fetch and no real network.
let paymentLinkFetch: typeof fetch = fetch;
export function __setPaymentLinkFetch(f: typeof fetch): void {
  paymentLinkFetch = f;
}

/** Abort the Razorpay create-payment-link fetch after this long so a hung/
 *  unreachable endpoint never stalls the caller (mirrors WA/voice's SEND_TIMEOUT_MS). */
const SEND_TIMEOUT_MS = 15000;

// ============================================================
// Mock/real gate
// ============================================================

/** True when both Razorpay API keys are configured — the real branch has
 *  something to authenticate with. */
function hasRealRazorpayKeys(): boolean {
  const e = env();
  return Boolean(e.RAZORPAY_KEY_ID) && Boolean(e.RAZORPAY_KEY_SECRET);
}

/** Mock mode per the phase: AI_PROVIDER_MODE=mock OR no real Razorpay keys. */
function isMockPaymentLink(): boolean {
  return env().AI_PROVIDER_MODE === 'mock' || !hasRealRazorpayKeys();
}

// ============================================================
// createPaymentLink — pure link creation (mock or real), no DB writes.
// ============================================================

export interface PaymentLinkProposalLike {
  _id: unknown;
  tier: string;
  total_price_inr: number;
  brand?: string;
}

export interface PaymentLinkCustomer {
  name?: string;
  contact?: string;
  email?: string;
}

export interface CreatePaymentLinkSuccess {
  ok: true;
  payment_link_id: string;
  short_url: string;
  amount_inr: number;
  currency: 'INR';
  mock: boolean;
}

export interface CreatePaymentLinkFailure {
  ok: false;
  error: string;
}

export type CreatePaymentLinkResult = CreatePaymentLinkSuccess | CreatePaymentLinkFailure;

/**
 * Deterministic mock link — same proposal id always yields the same
 * payment_link_id/short_url (mirrors voice-adapter's mockOutcomeForLead
 * determinism discipline). amount_inr is read straight off the proposal —
 * never recomputed.
 */
function createMockPaymentLink(proposal: PaymentLinkProposalLike): CreatePaymentLinkSuccess {
  const seed = String(proposal._id);
  return {
    ok: true,
    payment_link_id: `mock_plink_${seed}`,
    short_url: `https://rzp.io/i/mock_${seed}`,
    amount_inr: proposal.total_price_inr,
    currency: 'INR',
    mock: true,
  };
}

/**
 * Builds the Razorpay `POST /v1/payment_links` request (pure, fetch-free —
 * unit-testable by asserting the returned url/headers/body, mirrors
 * buildExotelDialRequest in voice-adapter.ts). `amount` is paise
 * (proposal.total_price_inr * 100) per Razorpay's API contract.
 */
export function buildRazorpayPaymentLinkRequest(
  proposal: PaymentLinkProposalLike,
  customer?: PaymentLinkCustomer,
): { url: string; headers: Record<string, string>; body: string } {
  const e = env();
  const auth = Buffer.from(`${e.RAZORPAY_KEY_ID ?? ''}:${e.RAZORPAY_KEY_SECRET ?? ''}`).toString('base64');

  const payload: Record<string, unknown> = {
    amount: Math.round(proposal.total_price_inr * 100),
    currency: 'INR',
    accept_partial: false,
    description: `Acme ${proposal.tier} plan — Proposal ${String(proposal._id)}`,
    // Acme sends the link itself via the approved WhatsApp/email draft —
    // Razorpay must never notify the lead directly on its own schedule.
    notify: { sms: false, email: false },
    reminder_enable: false,
    notes: { proposal_id: String(proposal._id), tier: proposal.tier },
  };
  if (customer && (customer.name || customer.contact || customer.email)) {
    payload.customer = {
      ...(customer.name && { name: customer.name }),
      ...(customer.contact && { contact: customer.contact }),
      ...(customer.email && { email: customer.email }),
    };
  }

  return {
    url: 'https://api.razorpay.com/v1/payment_links',
    headers: {
      authorization: `Basic ${auth}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  };
}

// Minimal Razorpay payment_links response shape (only what we read).
interface RazorpayPaymentLinkResponse {
  id?: string;
  short_url?: string;
  amount?: number;
  status?: string;
  error?: { code?: string; description?: string };
}

async function createRealPaymentLink(
  proposal: PaymentLinkProposalLike,
  customer?: PaymentLinkCustomer,
): Promise<CreatePaymentLinkResult> {
  const req = buildRazorpayPaymentLinkRequest(proposal, customer);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await paymentLinkFetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as RazorpayPaymentLinkResponse;
    if (!res.ok || json.error || !json.id || !json.short_url) {
      const errMsg = json.error?.description ?? `http_${res.status}`;
      log.warn(
        { proposal_id: String(proposal._id), httpStatus: res.status, errMsg },
        'Razorpay payment-link creation failed',
      );
      return { ok: false, error: errMsg };
    }
    log.info(
      { proposal_id: String(proposal._id), payment_link_id: json.id },
      'Razorpay payment link created',
    );
    return {
      ok: true,
      payment_link_id: json.id,
      short_url: json.short_url,
      // amount_inr is ALWAYS the proposal's own price, never Razorpay's echoed
      // `amount` (paise round-trip) — see module doc "never independently priced".
      amount_inr: proposal.total_price_inr,
      currency: 'INR',
      mock: false,
    };
  } catch (err) {
    const isAbort = (err as Error).name === 'AbortError';
    log.error(
      { proposal_id: String(proposal._id), err: (err as Error).message, isAbort },
      'Razorpay payment-link request threw',
    );
    return { ok: false, error: isAbort ? 'razorpay_timeout' : 'razorpay_request_threw' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Creates a payment link for `proposal` — mock branch (deterministic, zero
 * network) unless both RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET are configured AND
 * AI_PROVIDER_MODE!=='mock'. `amount_inr` on every result is
 * `proposal.total_price_inr`, read directly — never recomputed or accepted
 * from a caller-supplied figure.
 */
export async function createPaymentLink(
  proposal: PaymentLinkProposalLike,
  customer?: PaymentLinkCustomer,
): Promise<CreatePaymentLinkResult> {
  if (isMockPaymentLink()) {
    return createMockPaymentLink(proposal);
  }
  return createRealPaymentLink(proposal, customer);
}

// ============================================================
// createPaymentLinkDraft — persist payment_link on Proposal + review-gated
// Message. ALWAYS review — no auto-send path exists for payment_link_share.
// ============================================================

export const PAYMENT_LINK_SHARE_STAGE = 'payment_link_share';
export const PAYMENT_LINK_SHARE_VARIANT_LABEL = 'payment_link:payment_link_share';

export interface CreatePaymentLinkDraftInput {
  proposal: ProposalHydrated;
  conversation_id: Types.ObjectId;
  account_id: Types.ObjectId;
  channel: ChannelKind;
  customer?: PaymentLinkCustomer;
  brand?: string;
}

export interface CreatePaymentLinkDraftSuccess {
  ok: true;
  message_id: string;
  payment_link_id: string;
  short_url: string;
  /** True when this link came from the deterministic mock branch (only reachable
   *  in AGENT_ENV=local — every other env refuses outright). Surfaced so the
   *  operator card can label it unmistakably instead of presenting a dead URL as
   *  if it were real. */
  mock: boolean;
}

export interface CreatePaymentLinkDraftFailure {
  ok: false;
  reason: 'proposal_not_approved' | 'link_creation_failed' | 'mock_link_in_live_env';
  error?: string;
}

export type CreatePaymentLinkDraftResult = CreatePaymentLinkDraftSuccess | CreatePaymentLinkDraftFailure;

function renderPaymentLinkBody(proposal: PaymentLinkProposalLike, shortUrl: string): string {
  const titleTier = proposal.tier.charAt(0).toUpperCase() + proposal.tier.slice(1);
  return [
    `${titleTier} plan — payment link`,
    '',
    `Total: ₹${proposal.total_price_inr}/mo`,
    `Pay via: ${shortUrl}`,
    '',
    'UPI, bank transfer, and card all supported at that link.',
  ].join('\n');
}

/**
 * Generates the payment link for `proposal` (tied to an APPROVED proposal —
 * proposal.status must already be 'approved', mirroring the fact that a
 * payment link is only ever created for a quote the operator has already
 * signed off on) and routes a review-gated Message carrying it through the
 * standard approval → dispatchApprovedDraft → executeDispatch → guardSend
 * path. No auto-send path exists here by construction, exactly like
 * createProposalDraft.
 */
export async function createPaymentLinkDraft(
  input: CreatePaymentLinkDraftInput,
): Promise<CreatePaymentLinkDraftResult> {
  const { proposal } = input;
  const brand = input.brand ?? proposal.brand ?? defaultBrand();

  if (proposal.status !== 'approved') {
    log.warn(
      { proposal_id: String(proposal._id), status: proposal.status },
      'Payment-link creation refused — proposal is not approved',
    );
    return { ok: false, reason: 'proposal_not_approved' };
  }

  const proposalLike: PaymentLinkProposalLike = {
    _id: proposal._id,
    tier: proposal.tier,
    total_price_inr: proposal.total_price_inr,
    brand,
  };

  const link = await createPaymentLink(proposalLike, input.customer);
  if (!link.ok) {
    return { ok: false, reason: 'link_creation_failed', error: link.error };
  }

  // FAIL CLOSED on a mock link outside local dev.
  //
  // `link.mock` was already computed and even persisted onto Proposal.payment_link,
  // but NOTHING read it — not this function, not /paylink, not the approval card.
  // So with RAZORPAY_KEY_ID/SECRET unset (their state today) this drafted a dead
  // `https://rzp.io/i/mock_<seed>` URL, handed it to the operator with no warning,
  // and the approve tap would mail it to a real prospect at the single highest-
  // stakes moment in the funnel. A dead payment link doesn't just fail to collect
  // — it reads as a scam and burns the deal.
  //
  // local stays permissive so the flow is still exercisable in dev; every env
  // that can really transmit refuses. Ordered BEFORE the Proposal write so a
  // refused attempt leaves no half-built payment_link behind.
  if (link.mock && env().AGENT_ENV !== 'local') {
    log.error(
      { proposal_id: String(proposal._id), agent_env: env().AGENT_ENV, brand },
      'REFUSING to draft a MOCK payment link outside local — configure RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET (and RAZORPAY_WEBHOOK_SECRET, or nothing will ever reconcile to won)',
    );
    return {
      ok: false,
      reason: 'mock_link_in_live_env',
      error:
        'Razorpay is not configured, so the generated link is a non-functional mock. ' +
        'Set RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET (and RAZORPAY_WEBHOOK_SECRET, or paid ' +
        'events are dropped and the deal never reconciles to won), then retry.',
    };
  }

  await Proposal.updateOne(
    { _id: proposal._id },
    {
      $set: {
        payment_link: {
          id: link.payment_link_id,
          short_url: link.short_url,
          amount_inr: link.amount_inr,
          status: 'created',
        },
      },
    },
  );

  const body = renderPaymentLinkBody(proposalLike, link.short_url);

  // ALWAYS review, hardcoded — mirrors createProposalDraft's "no auto-send
  // bypass" discipline. payment_link_share has no auto-send path regardless
  // of the approval_matrix.yaml entry's mode (kept there for visibility only).
  const draft = await Message.create({
    conversation_id: input.conversation_id,
    lead_id: proposal.lead_id,
    account_id: input.account_id,
    brand,
    channel: input.channel,
    direction: 'outbound',
    body,
    source: 'manual',
    variant_label: PAYMENT_LINK_SHARE_VARIANT_LABEL,
    approval: { mode: 'review', status: 'pending', original_draft: body },
  });

  log.info(
    {
      proposal_id: String(proposal._id),
      message_id: String(draft._id),
      payment_link_id: link.payment_link_id,
      mock: link.mock,
    },
    'Payment-link draft created — routed to review (payment_link_share, no auto-send path)',
  );

  return {
    ok: true,
    message_id: String(draft._id),
    payment_link_id: link.payment_link_id,
    short_url: link.short_url,
    mock: link.mock,
  };
}
