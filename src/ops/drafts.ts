/**
 * Draft mutations for the ops console — edit, send, reject.
 *
 * SAFETY: this module NEVER sends anything itself. `approveAndDispatch` hands
 * off to `dispatchApprovedDraft()`, the exact function the Telegram approval
 * button calls, which CASes the draft to `queued` and enqueues the stable
 * `outbound:<id>:send` job. Everything downstream — guardSend, suppression,
 * whitelist, shadow mode, dry-run, daily caps, warmup, bandit credit — is the
 * unchanged spine. There is no adapter import in this directory.
 *
 * Telegram is untouched and keeps its own handlers; both surfaces converge on
 * the same orchestrator entry points, so an approval from either behaves
 * identically.
 *
 * CONCURRENCY: two operators (or one operator and the approval-timeout sweep)
 * can act on the same draft. Every mutation is a conditional update — a CAS on
 * `approval.status`, plus an optional `expected_updated_at` precondition so a
 * stale browser tab cannot send a body that someone else has since rewritten.
 * Losing the race returns `conflict`, never a silent overwrite.
 */

import { Types } from 'mongoose';
import { Lead } from '../db/models/lead.js';
import { Message } from '../db/models/message.js';
import { withBrand } from '../db/brand-scope.js';
import { dispatchApprovedDraft } from '../conversation/orchestrator.js';
import { recordVariantRejection } from '../learning/bandit.js';
import {
  regenerateForPersona,
  regenerateForRedraft,
  resolveTelegramPersonas,
} from '../conversation/draft-regenerator.js';
import { createLogger } from '../utils/logger.js';
import { opsFail, opsOk, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:drafts');

/** Mirrors orchestrator.DISPATCHABLE_STATUSES — what an operator may still send. */
const EDITABLE_STATUSES = ['pending', 'approved', 'edited', 'dispatch_failed'] as const;
/** Reject additionally reclaims a `queued` draft, matching the Telegram handler. */
const REJECTABLE_STATUSES = ['pending', 'approved', 'queued', 'edited', 'dispatch_failed'] as const;

const MAX_BODY_LENGTH = 20_000;

export interface DraftMutationOptions {
  /** Optimistic-concurrency token: the `updatedAt` the client last read. */
  expected_updated_at?: Date;
}

function preconditionFilter(opts?: DraftMutationOptions): Record<string, unknown> {
  return opts?.expected_updated_at ? { updatedAt: opts.expected_updated_at } : {};
}

/**
 * Persist an operator's edit.
 *
 * `approval.original_draft` is preserved on the FIRST edit only — this is
 * load-bearing, not cosmetic: recordTrace reads it to decide whether the
 * conversation was `approved_verbatim` or `edited_and_approved`, which feeds
 * eval and the bandit. Overwriting it on every edit would erase the agent's
 * original proposal and silently corrupt that signal.
 */
export async function applyDraftEdit(
  draftId: string,
  brand: string,
  newBody: string,
  actor: OpsActor,
  opts?: DraftMutationOptions,
): Promise<OpsResult<{ id: string; body: string; original_draft: string | null; status: string; updated_at: string }>> {
  if (!Types.ObjectId.isValid(draftId)) return opsFail('invalid', 'draft id is not a valid ObjectId');

  const body = newBody.trim();
  if (!body) return opsFail('invalid', 'body cannot be empty');
  if (body.length > MAX_BODY_LENGTH) return opsFail('invalid', `body exceeds ${MAX_BODY_LENGTH} characters`);

  const existing = await Message.findOne(withBrand(brand, { _id: new Types.ObjectId(draftId) }));
  if (!existing) return opsFail('not_found', 'draft not found');
  if (existing.direction !== 'outbound') return opsFail('invalid', 'only outbound drafts can be edited');

  const status = existing.approval?.status ?? 'pending';
  if (!(EDITABLE_STATUSES as readonly string[]).includes(status)) {
    return opsFail('conflict', `draft is ${status} and can no longer be edited`);
  }

  // Only set original_draft when absent, inside the same atomic update that
  // writes the new body — a read-then-write would race a concurrent edit.
  const update: Record<string, unknown> = {
    body,
    'approval.status': 'edited',
    'approval.approver_action_at': new Date(),
    'outreach_metadata.ops_actor': actor.label,
  };
  if (!existing.approval?.original_draft) {
    update['approval.original_draft'] = existing.body;
  }

  const updated = await Message.findOneAndUpdate(
    withBrand(brand, {
      _id: new Types.ObjectId(draftId),
      'approval.status': { $in: [...EDITABLE_STATUSES] },
      ...preconditionFilter(opts),
    }),
    { $set: update },
    { returnDocument: 'after' },
  );

  if (!updated) {
    return opsFail('conflict', 'draft changed since it was loaded — reload and re-apply the edit');
  }

  log.info({ draft_id: draftId, actor: actor.label, length: body.length }, 'Draft edited from ops console');

  return opsOk({
    id: String(updated._id),
    body: updated.body,
    original_draft: updated.approval?.original_draft ?? null,
    status: updated.approval?.status ?? 'edited',
    updated_at: ((updated as { updatedAt?: Date }).updatedAt ?? new Date()).toISOString(),
  });
}

/**
 * Approve a draft and hand it to the send spine.
 *
 * A "held" outcome (shadow mode, dry-run, whitelist, global halt) is a real and
 * successful result, not a failure — the operator's decision was recorded and
 * the guard consciously withheld the bytes. Reporting it as an error would
 * train the operator to retry something that is working as designed.
 */
export async function approveAndDispatch(
  draftId: string,
  brand: string,
  actor: OpsActor,
  opts?: DraftMutationOptions,
): Promise<OpsResult<{ queued: boolean; job_id: string | null; status: string; reason: string | null }>> {
  if (!Types.ObjectId.isValid(draftId)) return opsFail('invalid', 'draft id is not a valid ObjectId');

  const draft = await Message.findOne(withBrand(brand, { _id: new Types.ObjectId(draftId) }));
  if (!draft) return opsFail('not_found', 'draft not found');
  if (draft.direction !== 'outbound') return opsFail('invalid', 'only outbound drafts can be sent');

  // Enforce the optimistic-concurrency precondition BEFORE the dispatch CAS,
  // so a stale tab is rejected rather than sending someone else's text.
  if (opts?.expected_updated_at) {
    const current = (draft as { updatedAt?: Date }).updatedAt;
    if (!current || current.getTime() !== opts.expected_updated_at.getTime()) {
      return opsFail('conflict', 'draft changed since it was loaded — reload before sending');
    }
  }

  const status = draft.approval?.status ?? 'pending';
  if (status === 'sent') return opsOk({ queued: false, job_id: null, status: 'sent', reason: 'already_sent' });
  if (status === 'rejected') return opsFail('conflict', 'draft was rejected');

  // Stamp the acting operator before dispatch so the audit trail survives even
  // if the send itself fails downstream.
  await Message.updateOne(
    withBrand(brand, { _id: draft._id }),
    { $set: { 'outreach_metadata.ops_actor': actor.label } },
  ).catch((err: Error) => log.warn({ draft_id: draftId, err: err.message }, 'ops_actor stamp failed — non-fatal'));

  const result = await dispatchApprovedDraft(draftId, { brand });

  if (!result.ok) {
    // `in_flight` and a non-dispatchable status are both concurrency outcomes.
    const reason = result.reason ?? 'unknown';
    if (reason === 'not_found') return opsFail('not_found', 'draft not found');
    return opsFail('conflict', `draft could not be dispatched: ${reason}`);
  }

  log.info(
    { draft_id: draftId, actor: actor.label, job_id: result.job_id, queued: result.queued },
    'Draft dispatched from ops console',
  );

  return opsOk({
    queued: result.queued === true,
    job_id: result.job_id ?? null,
    status: result.reason === 'already_sent' ? 'sent' : 'queued',
    reason: result.reason ?? null,
  });
}

/**
 * Reject a draft. The bandit penalty is fire-and-forget: a learning write must
 * never block or fail an operator action (the codebase-wide rule).
 */
export async function rejectDraft(
  draftId: string,
  brand: string,
  actor: OpsActor,
  reason?: string,
): Promise<OpsResult<{ id: string; status: string; variant_label: string | null }>> {
  if (!Types.ObjectId.isValid(draftId)) return opsFail('invalid', 'draft id is not a valid ObjectId');

  const rejected = await Message.findOneAndUpdate(
    withBrand(brand, {
      _id: new Types.ObjectId(draftId),
      'approval.status': { $in: [...REJECTABLE_STATUSES] },
    }),
    {
      $set: {
        'approval.status': 'rejected',
        'approval.approver_action_at': new Date(),
        'outreach_metadata.ops_actor': actor.label,
        ...(reason && { 'outreach_metadata.ops_reject_reason': reason.slice(0, 500) }),
      },
    },
    { returnDocument: 'after' },
  );

  if (!rejected) {
    const exists = await Message.exists(withBrand(brand, { _id: new Types.ObjectId(draftId) }));
    return exists
      ? opsFail('conflict', 'draft was already actioned')
      : opsFail('not_found', 'draft not found');
  }

  void recordVariantRejection(rejected.variant_label, rejected.brand).catch((err: Error) =>
    log.warn({ draft_id: draftId, err: err.message }, 'Bandit rejection credit failed — non-fatal'),
  );

  log.info({ draft_id: draftId, actor: actor.label }, 'Draft rejected from ops console');

  return opsOk({
    id: String(rejected._id),
    status: 'rejected',
    variant_label: rejected.variant_label ?? null,
  });
}

/** The tone variants an operator can regenerate a draft into. */
export function listPersonas(brand: string): { key: string; label: string; instruction: string }[] {
  return resolveTelegramPersonas(brand).map((p) => {
    const x = p as unknown as Record<string, unknown>;
    return {
      key: String(x['key'] ?? ''),
      label: String(x['label'] ?? x['key'] ?? ''),
      instruction: String(x['instruction'] ?? ''),
    };
  });
}

/**
 * Regenerate a draft — a different angle (`redraft`) or a different tone
 * (`persona`).
 *
 * COST: `redraft` is free when the draft came from a KB intent with an unused
 * variant letter (it swaps to that variant); otherwise it is one AI call.
 * `persona` is always an AI call. The returned `ai_cost_inr` reports what was
 * actually spent so the UI can be honest rather than warning generically.
 *
 * `variant_label` is REWRITTEN by regeneration, which is load-bearing for the
 * bandit: crediting the old arm for copy it did not produce would poison the
 * learning loop. The new label comes from the regenerator, not from us.
 *
 * The draft must still be actionable — regenerating a sent or rejected message
 * would silently spend money on something nobody can send.
 */
export async function regenerateDraft(
  draftId: string,
  brand: string,
  mode: 'redraft' | 'persona',
  actor: OpsActor,
  opts: { persona_key?: string } & DraftMutationOptions = {},
): Promise<
  OpsResult<{
    id: string;
    body: string;
    variant_label: string | null;
    ai_cost_inr: number;
    updated_at: string;
  }>
> {
  if (!Types.ObjectId.isValid(draftId)) return opsFail('invalid', 'draft id is not a valid ObjectId');

  const draft = await Message.findOne(withBrand(brand, { _id: new Types.ObjectId(draftId) }));
  if (!draft) return opsFail('not_found', 'draft not found');
  if (draft.direction !== 'outbound') return opsFail('invalid', 'only outbound drafts can be regenerated');

  const status = draft.approval?.status ?? 'pending';
  if (!(EDITABLE_STATUSES as readonly string[]).includes(status)) {
    return opsFail('conflict', `draft is ${status} and can no longer be regenerated`);
  }

  // A voice note's audio was synthesised at generation time; rewriting the text
  // would leave the audio and the transcript disagreeing.
  const meta = (draft as { outreach_metadata?: Record<string, unknown> }).outreach_metadata;
  if (meta?.['voice_note']) {
    return opsFail('invalid', 'a voice note cannot be regenerated — its audio was synthesised at generation');
  }

  if (opts.expected_updated_at) {
    const current = (draft as { updatedAt?: Date }).updatedAt;
    if (!current || current.getTime() !== opts.expected_updated_at.getTime()) {
      return opsFail('conflict', 'draft changed since it was loaded — reload before regenerating');
    }
  }

  const source = {
    body: draft.body,
    variant_label: draft.variant_label ?? null,
    channel: draft.channel,
    brand: draft.brand ?? brand,
  };

  let regenerated;
  if (mode === 'persona') {
    const personas = resolveTelegramPersonas(brand);
    const persona = personas.find(
      (p) => String((p as unknown as Record<string, unknown>)['key']) === opts.persona_key,
    );
    if (!persona) {
      return opsFail(
        'invalid',
        `unknown persona "${opts.persona_key ?? ''}" — valid keys: ${listPersonas(brand)
          .map((p) => p.key)
          .join(', ')}`,
      );
    }
    regenerated = await regenerateForPersona(source, persona);
  } else {
    const lead = await Lead.findOne(withBrand(brand, { _id: draft.lead_id })).select('owner_name business_name').lean();
    regenerated = await regenerateForRedraft(source, lead);
  }

  // Preserve the ORIGINAL agent draft exactly as an edit would — a regenerate
  // is a rewrite, and recordTrace still needs to know what was first proposed.
  const update: Record<string, unknown> = {
    body: regenerated.body,
    variant_label: regenerated.variant_label,
    'approval.status': 'edited',
    'approval.approver_action_at': new Date(),
    'outreach_metadata.ops_actor': actor.label,
    ...(regenerated.ai_model && { ai_model: regenerated.ai_model }),
  };
  if (!draft.approval?.original_draft) update['approval.original_draft'] = draft.body;
  if (regenerated.ai_cost_inr > 0) {
    update['ai_cost_inr'] = (draft.ai_cost_inr ?? 0) + regenerated.ai_cost_inr;
  }

  const updated = await Message.findOneAndUpdate(
    withBrand(brand, {
      _id: new Types.ObjectId(draftId),
      'approval.status': { $in: [...EDITABLE_STATUSES] },
    }),
    { $set: update },
    { returnDocument: 'after' },
  );
  if (!updated) return opsFail('conflict', 'draft changed while it was being regenerated');

  log.info(
    { draft_id: draftId, mode, actor: actor.label, cost_inr: regenerated.ai_cost_inr },
    'Draft regenerated from ops console',
  );

  return opsOk({
    id: draftId,
    body: updated.body,
    variant_label: updated.variant_label ?? null,
    ai_cost_inr: regenerated.ai_cost_inr,
    updated_at: ((updated as { updatedAt?: Date }).updatedAt ?? new Date()).toISOString(),
  });
}

/**
 * Record that a shadow-held draft was in fact sent BY HAND — the `/shadow sent`
 * loop-closer.
 *
 * When a channel is held in shadow, guardSend withholds the bytes and the
 * operator copies the text out and sends it themselves. Nothing downstream
 * knows that happened, so the draft would sit un-sent forever and the bandit
 * would never learn the arm was used. This closes that loop.
 *
 * A CAS on the eligible statuses makes a double-tap a no-op rather than
 * re-stamping a different timestamp. The Telegram version mutates a hydrated
 * doc and saves, which two taps can interleave.
 */
export async function markSentManually(
  draftId: string,
  brand: string,
  actor: OpsActor,
): Promise<OpsResult<{ id: string; status: string; sent_at: string | null }>> {
  if (!Types.ObjectId.isValid(draftId)) return opsFail('invalid', 'draft id is not a valid ObjectId');

  const sentAt = new Date();
  const claimed = await Message.findOneAndUpdate(
    withBrand(brand, {
      _id: new Types.ObjectId(draftId),
      direction: 'outbound',
      sent_manually: { $ne: true },
      'approval.status': { $in: [...EDITABLE_STATUSES] },
    }),
    {
      $set: {
        sent_manually: true,
        sent_manually_at: sentAt,
        'approval.status': 'sent',
        'approval.approver_action_at': sentAt,
        'outreach_metadata.ops_actor': actor.label,
      },
      // Preserve an existing sent_at rather than overwriting it.
      $setOnInsert: {},
    },
    { returnDocument: 'after' },
  );

  if (!claimed) {
    const existing = await Message.findOne(withBrand(brand, { _id: new Types.ObjectId(draftId) }))
      .select('approval.status sent_manually')
      .lean();
    if (!existing) return opsFail('not_found', 'draft not found');
    if ((existing as { sent_manually?: boolean }).sent_manually) {
      return opsFail('conflict', 'draft is already marked as manually sent');
    }
    const status = (existing as { approval?: { status?: string } }).approval?.status ?? 'unknown';
    return opsFail('conflict', `draft is ${status} and cannot be marked manually sent`);
  }

  // sent_at is only filled when absent, so a real dispatch timestamp survives.
  if (!claimed.sent_at) {
    await Message.updateOne(
      withBrand(brand, { _id: claimed._id, sent_at: { $exists: false } }),
      { $set: { sent_at: sentAt } },
    );
  }

  log.info({ draft_id: draftId, actor: actor.label }, 'Draft marked manually sent from ops console');
  return opsOk({
    id: draftId,
    status: 'sent',
    sent_at: (claimed.sent_at ?? sentAt).toISOString(),
  });
}
