/**
 * `/api/ops` — the mutating REST surface behind the ops console.
 *
 * AUTH. Reuses the dashboard's fail-closed gate verbatim (`requireDashboardToken`
 * → bearer header OR HttpOnly session cookie, timing-safe compare) plus the
 * brand allowlist (`requireKnownDashboardBrand`). Nothing new is trusted.
 *
 * CSRF. The session cookie means a browser attaches credentials automatically,
 * so every mutating route additionally requires:
 *   1. `x-ops-request: 1` — a NON-SIMPLE header. A cross-origin page cannot send
 *      it without a CORS preflight, and no CORS middleware exists in this app to
 *      answer one, so the preflight fails and the request never happens.
 *   2. `Origin`/`Referer` host === `Host` when the header is present.
 * Together with the cookie's SameSite flag that is three independent defences;
 * any one of them alone would be enough on a modern browser, and the cost of the
 * other two is a header.
 *
 * BODY SIZE. Mutations parse their own body with a 256 KB cap rather than
 * inheriting the global 2 MB webhook limit — an operator draft is a few KB, and
 * the smaller ceiling bounds what an authenticated mistake can push into Mongo.
 */

import type { Router, Request, Response, NextFunction } from 'express';
import { Router as createRouter } from 'express';
import express from 'express';
import {
  requireDashboardToken,
  requireKnownDashboardBrand,
  resolveBrand,
  setDashboardSecurityHeaders,
} from '../dashboard/api.js';
import { createLogger } from '../utils/logger.js';
import { listInbox, getInboxCounts, listLeads, getLead } from './inbox.js';
import { listThreadsForLead, getThread } from './threads.js';
import {
  applyDraftEdit,
  approveAndDispatch,
  listPersonas,
  markSentManually,
  regenerateDraft,
  rejectDraft,
} from './drafts.js';
import { commitCsvImport, previewCsvImport } from './csv-import.js';
import { FOUNDER_PRESETS, getFounderStatus, setFounderState } from './founder.js';
import { listApprovalModes, revertApprovalMode, setApprovalMode } from './approval-modes.js';
import {
  approveProposal,
  createPaymentLink,
  createProposal,
  listProposals,
  placeCall,
  previewProposalTier,
} from './close.js';
import { listDiscoveryStrategies, previewAutoPick, rankDiscovery, runDiscovery } from './discovery.js';
import {
  auditLead,
  getTraceStats,
  listBanditArms,
  listDecisions,
  listEvalRuns,
  listScores,
  markTraceGold,
  reclassifySentiment,
  refreshTraces,
  resolveDecision,
  scoreOneConversation,
} from './learning.js';
import {
  approveTouchNow,
  getChannelLimits,
  getDocsStatus,
  getKbIntent,
  getKnowledgeBase,
  getPlatformState,
  getSendTimeGrid,
  getWeeklyDigest,
  killSequence,
  listSequenceStrategyConfig,
  listSequences,
  rankSequences,
  reloadKnowledgeBase,
  resumeWhatsApp,
} from './config-ops.js';
import { composeDraft, listContactsForLead } from './compose.js';
import { dismissParked, getStatus, listParked, resumeParked, setHaltState } from './control.js';
import {
  clearPersonaNote,
  createLead,
  decideReview,
  enrichLead,
  listContacts,
  listReviewQueue,
  mergeLeads,
  removeLead,
  setPersonaNote,
  updateLeadProfile,
} from './leads-admin.js';
import { getLeadOwnership, setChannelPolicy, setLeadOwnership } from '../manual/ownership.js';
import type { OutreachMode } from '../manual/ownership-state.js';
import {
  logManualTouch,
  type LogManualTouchInput,
  MANUAL_SETTABLE_STAGES,
  MANUAL_TOUCH_CHANNELS,
  MANUAL_TOUCH_OUTCOMES,
  type ManualSettableStage,
  type ManualTouchChannel,
  type ManualTouchOutcome,
} from '../manual/touch-log.js';
import {
  cancelTask,
  completeTask,
  createTask,
  getTaskCounts,
  listTasks,
  nextActionForLead,
  reassignTask,
  rescheduleTask,
  snoozeTask,
} from '../manual/tasks.js';
import { answerQuestion, askOperator, listOpenQuestions } from '../manual/questions.js';
import { getLeadTimeline } from '../manual/timeline.js';
import { suggestOwnerForStage } from '../manual/stage-policy.js';
import { channelStats, leadReach, REACH_CHANNELS } from '../manual/channel-reach.js';
import { confirmLadder, previewLadder, stopLadder } from '../manual/channel-ladder.js';
import {
  allowAutoSend,
  explainBlock,
  holdTask,
  neverAutoSend,
  sendTaskNow,
} from '../manual/escalation.js';
import { prepareTaskDraft } from '../manual/task-draft.js';
import {
  FINDING_INTEREST,
  FINDING_OBJECTIONS,
  FINDING_ROLES,
  recordFindings,
  type TouchFindings,
} from '../manual/findings.js';
import { escalationPolicy } from '../manual/manual-config.js';
import { CHANNEL_POLICIES, type ChannelPolicy } from '../manual/ownership-state.js';
import type { LeadTaskKind } from '../db/models/lead-task.js';
import { OPS_ERROR_STATUS, type OpsActor, type OpsResult } from './types.js';

const log = createLogger('ops:api');

/** Mutations parse their own, much smaller body. */
const opsJson = express.json({ limit: '256kb' });

/**
 * Identify the acting operator. The dashboard token is a single shared secret
 * and cannot name a human, so an optional `x-ops-operator` header lets a
 * multi-person setup attribute actions; it is a LABEL for the audit trail, never
 * an authorization input — access was already decided by requireDashboardToken.
 */
function actorFor(req: Request): OpsActor {
  const raw = req.header('x-ops-operator');
  const label = typeof raw === 'string' ? raw.trim().slice(0, 60).replace(/[^\w.@ -]/g, '') : '';
  const id = label || 'console';
  return { kind: 'web', id, label: `ops:${id}` };
}

/** Same-origin + non-simple-header CSRF gate for every mutating route. */
function requireOpsMutation(req: Request, res: Response, next: NextFunction): void {
  if (req.header('x-ops-request') !== '1') {
    res.status(403).json({ ok: false, error: 'missing_ops_request_header' });
    return;
  }

  const origin = req.header('origin') ?? req.header('referer');
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      res.status(403).json({ ok: false, error: 'bad_origin' });
      return;
    }
    if (originHost !== req.headers.host) {
      log.warn({ origin: originHost, host: req.headers.host }, 'Ops mutation rejected — cross-origin');
      res.status(403).json({ ok: false, error: 'cross_origin_forbidden' });
      return;
    }
  }

  next();
}

/** Async route wrapper — mirrors the dashboard's `h()`. */
function h(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response): void => {
    fn(req, res).catch((err: Error) => {
      log.error({ err: err.message, path: req.path, method: req.method }, 'Ops API route threw');
      if (!res.headersSent) res.status(500).json({ ok: false, error: 'internal_error' });
    });
  };
}

/** Render an OpsResult as JSON with the mapped status code. */
function send<T>(res: Response, brand: string, result: OpsResult<T>): void {
  if (result.ok) {
    res.json({ ok: true, brand, ...(result.data as Record<string, unknown>) });
    return;
  }
  res.status(OPS_ERROR_STATUS[result.code]).json({ ok: false, brand, error: result.code, reason: result.reason });
}

function intParam(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === 'string' ? parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, max);
}

/** Parse the optimistic-concurrency token a client echoes back. */
function expectedUpdatedAt(body: Record<string, unknown>): Date | undefined {
  const raw = body['expected_updated_at'];
  if (typeof raw !== 'string') return undefined;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? undefined : d;
}

/** True for a JSON object literal (not null, not an array). Used to narrow a
 *  request-body field before spreading it into a typed input. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function strField(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key];
  return typeof v === 'string' ? v : undefined;
}

export function createOpsApiRouter(): Router {
  const router = createRouter();
  router.use(setDashboardSecurityHeaders);
  router.use(requireDashboardToken);
  router.use(requireKnownDashboardBrand);

  // ---------------------------------------------------------------- reads

  router.get(
    '/inbox',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const result = await listInbox(brand, {
        channel: typeof req.query.channel === 'string' ? req.query.channel : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        limit: intParam(req.query.limit, 50, 200),
        skip: intParam(req.query.skip, 0, 100_000),
      });
      send(res, brand, result);
    }),
  );

  router.get(
    '/counts',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await getInboxCounts(brand, typeof req.query.channel === 'string' ? req.query.channel : undefined),
      );
    }),
  );

  router.get(
    '/leads',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const result = await listLeads(brand, {
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        stage: typeof req.query.stage === 'string' ? req.query.stage : undefined,
        limit: intParam(req.query.limit, 50, 200),
        skip: intParam(req.query.skip, 0, 100_000),
      });
      send(res, brand, result);
    }),
  );

  router.get(
    '/leads/:leadId',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await getLead(brand, req.params.leadId as string));
    }),
  );

  router.get(
    '/leads/:leadId/threads',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const channel = typeof req.query.channel === 'string' ? req.query.channel : undefined;
      send(res, brand, await listThreadsForLead(brand, req.params.leadId as string, channel));
    }),
  );

  router.get(
    '/leads/:leadId/contacts',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const channel = typeof req.query.channel === 'string' ? req.query.channel : 'email';
      send(res, brand, await listContactsForLead(brand, req.params.leadId as string, channel));
    }),
  );

  router.get(
    '/threads/:conversationId',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const limit = intParam(req.query.limit, 200, 500);
      send(res, brand, await getThread(brand, req.params.conversationId as string, limit));
    }),
  );

  // ------------------------------------------------------------ mutations

  router.post(
    '/drafts/:id/edit',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const newBody = strField(body, 'body');
      if (newBody === undefined) {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'body is required' });
        return;
      }
      send(
        res,
        brand,
        await applyDraftEdit(req.params.id as string, brand, newBody, actorFor(req), {
          ...(expectedUpdatedAt(body) && { expected_updated_at: expectedUpdatedAt(body) }),
        }),
      );
    }),
  );

  router.post(
    '/drafts/:id/send',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await approveAndDispatch(req.params.id as string, brand, actorFor(req), {
          ...(expectedUpdatedAt(body) && { expected_updated_at: expectedUpdatedAt(body) }),
        }),
      );
    }),
  );

  /** Edit and send in one operator gesture — still two guarded writes. */
  router.post(
    '/drafts/:id/edit-and-send',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const newBody = strField(body, 'body');
      if (newBody === undefined) {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'body is required' });
        return;
      }
      const actor = actorFor(req);
      const edited = await applyDraftEdit(req.params.id as string, brand, newBody, actor, {
        ...(expectedUpdatedAt(body) && { expected_updated_at: expectedUpdatedAt(body) }),
      });
      if (!edited.ok) {
        send(res, brand, edited);
        return;
      }
      // Chain on the updatedAt the edit just produced, so nothing can slip in
      // between the two writes.
      send(
        res,
        brand,
        await approveAndDispatch(req.params.id as string, brand, actor, {
          expected_updated_at: new Date(edited.data.updated_at),
        }),
      );
    }),
  );

  router.post(
    '/drafts/:id/reject',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(res, brand, await rejectDraft(req.params.id as string, brand, actorFor(req), strField(body, 'reason')));
    }),
  );

  // --------------------------------------------------- lead administration

  router.get(
    '/review-queue',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await listReviewQueue(brand, {
          limit: intParam(req.query.limit, 50, 200),
          skip: intParam(req.query.skip, 0, 100_000),
        }),
      );
    }),
  );

  router.get(
    '/leads/:leadId/contact-details',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await listContacts(brand, req.params.leadId as string));
    }),
  );

  router.post(
    '/leads',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const businessName = strField(body, 'business_name');
      if (!businessName?.trim()) {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'business_name is required' });
        return;
      }
      send(
        res,
        brand,
        await createLead(
          brand,
          {
            business_name: businessName,
            ...(strField(body, 'phone') && { phone: strField(body, 'phone') as string }),
            ...(strField(body, 'ig_handle') && { ig_handle: strField(body, 'ig_handle') as string }),
            ...(strField(body, 'website') && { website: strField(body, 'website') as string }),
            ...(strField(body, 'email') && { email: strField(body, 'email') as string }),
            ...(strField(body, 'area') && { area: strField(body, 'area') as string }),
            ...(strField(body, 'city') && { city: strField(body, 'city') as string }),
            ...(strField(body, 'owner_name') && { owner_name: strField(body, 'owner_name') as string }),
            ...(strField(body, 'notes') && { notes: strField(body, 'notes') as string }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  router.post(
    '/leads/:leadId/remove',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await removeLead(brand, req.params.leadId as string, actorFor(req)));
    }),
  );

  router.post(
    '/leads/:leadId/profile',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const keys = ['business_name', 'owner_name', 'city', 'area', 'state', 'email', 'whatsapp', 'instagram', 'website'] as const;
      const patch: Record<string, string> = {};
      for (const key of keys) {
        const value = strField(body, key);
        if (value !== undefined) patch[key] = value;
      }
      send(res, brand, await updateLeadProfile(brand, req.params.leadId as string, patch, actorFor(req), expectedUpdatedAt(body)));
    }),
  );

  /** Explicit set/clear rather than a magic 'clear' string — see leads-admin.ts. */
  router.post(
    '/leads/:leadId/note',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const note = strField(body, 'note');
      if (note === undefined) {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'note is required' });
        return;
      }
      send(res, brand, await setPersonaNote(brand, req.params.leadId as string, note, actorFor(req)));
    }),
  );

  router.post(
    '/leads/:leadId/note/clear',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await clearPersonaNote(brand, req.params.leadId as string, actorFor(req)));
    }),
  );

  router.post(
    '/leads/:leadId/review',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const decision = strField(body, 'decision');
      if (decision !== 'approve' && decision !== 'reject') {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'decision must be "approve" or "reject"' });
        return;
      }
      send(res, brand, await decideReview(brand, req.params.leadId as string, decision, actorFor(req)));
    }),
  );

  router.post(
    '/leads/:leadId/enrich',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await enrichLead(brand, req.params.leadId as string, actorFor(req)));
    }),
  );

  // ------------------------------------------------- operational control

  router.get(
    '/status',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await getStatus(brand));
    }),
  );

  router.get(
    '/parked',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await listParked(brand, {
          limit: intParam(req.query.limit, 50, 200),
          skip: intParam(req.query.skip, 0, 100_000),
        }),
      );
    }),
  );

  /**
   * The kill switch. `scope` is required and NOT defaulted: "pause" meaning
   * global-vs-this-brand is precisely the ambiguity that gets someone to think
   * they stopped the agent when they stopped one brand of it.
   */
  router.post(
    '/control/halt',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const reason = strField(body, 'reason') ?? 'paused';
      const scope = strField(body, 'scope');
      const active = body['active'];

      if (typeof active !== 'boolean') {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'active must be a boolean' });
        return;
      }
      if (scope !== 'global' && scope !== 'brand') {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'scope must be "global" or "brand"' });
        return;
      }

      send(
        res,
        brand,
        await setHaltState(brand, actorFor(req), {
          reason: reason as 'paused' | 'forced_shadow',
          active,
          scope,
        }),
      );
    }),
  );

  router.post(
    '/parked/:id/resume',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await resumeParked(brand, req.params.id as string, actorFor(req)));
    }),
  );

  router.post(
    '/parked/:id/dismiss',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await dismissParked(brand, req.params.id as string, actorFor(req)));
    }),
  );

  router.post(
    '/compose',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const leadId = strField(body, 'lead_id');
      const text = strField(body, 'body');
      if (!leadId || text === undefined) {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'lead_id and body are required' });
        return;
      }
      send(
        res,
        brand,
        await composeDraft(
          {
            brand,
            lead_id: leadId,
            body: text,
            ...(strField(body, 'channel') && { channel: strField(body, 'channel') as string }),
            ...(strField(body, 'subject') && { subject: strField(body, 'subject') as string }),
            ...(strField(body, 'in_reply_to_message_id') && {
              in_reply_to_message_id: strField(body, 'in_reply_to_message_id') as string,
            }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  // =====================================================================
  // Full command parity — everything below mirrors a Telegram command.
  // Operations that spend money, send to a customer, or are irreversible
  // additionally require `confirm: true` in the body (see requireConfirm).
  // =====================================================================

  /** Guard for high-consequence actions: an explicit, typed confirmation. */
  function requireConfirm(req: Request, res: Response): boolean {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body['confirm'] !== true) {
      res.status(400).json({
        ok: false,
        error: 'confirmation_required',
        reason: 'This action spends money, contacts a customer, or cannot be undone. Re-send with confirm: true.',
      });
      return false;
    }
    return true;
  }

  // ------------------------------------------------------- founder state

  router.get(
    '/founder',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const status = await getFounderStatus();
      if (!status.ok) {
        send(res, brand, status);
        return;
      }
      res.json({ ok: true, brand, ...status.data, presets: FOUNDER_PRESETS });
    }),
  );

  router.post(
    '/founder',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const preset = strField(body, 'preset');
      if (!preset) {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'preset is required' });
        return;
      }
      const duration = body['duration'] as { amount?: number; unit?: string } | undefined;
      send(
        res,
        brand,
        await setFounderState(
          {
            preset,
            ...(duration?.amount && (duration.unit === 'h' || duration.unit === 'm')
              ? { duration: { amount: Number(duration.amount), unit: duration.unit } }
              : {}),
            ...(strField(body, 'until') && { until: strField(body, 'until') as string }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  // ------------------------------------------------------ approval modes

  router.get(
    '/approval-modes',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await listApprovalModes(brand));
    }),
  );

  router.post(
    '/approval-modes/:stage',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const mode = strField(body, 'mode');
      if (mode !== 'auto' && mode !== 'review') {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'mode must be "auto" or "review"' });
        return;
      }
      // Flipping a stage to `auto` removes a human from the loop for every
      // future draft at that stage — confirmation-worthy in a way `review` is not.
      if (mode === 'auto' && !requireConfirm(req, res)) return;
      send(
        res,
        brand,
        await setApprovalMode(brand, req.params.stage as string, mode, actorFor(req), strField(body, 'reason')),
      );
    }),
  );

  router.post(
    '/approval-modes/:stage/revert',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await revertApprovalMode(brand, req.params.stage as string, actorFor(req)));
    }),
  );

  // ------------------------------------------------ draft regeneration

  router.get(
    '/personas',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      res.json({ ok: true, brand, personas: listPersonas(brand) });
    }),
  );

  router.post(
    '/drafts/:id/regenerate',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const mode = strField(body, 'mode') ?? 'redraft';
      if (mode !== 'redraft' && mode !== 'persona') {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'mode must be "redraft" or "persona"' });
        return;
      }
      // A persona rewrite is always a paid AI call; a redraft may be a free KB
      // variant swap, so only the guaranteed-cost path demands confirmation.
      if (mode === 'persona' && !requireConfirm(req, res)) return;

      send(
        res,
        brand,
        await regenerateDraft(req.params.id as string, brand, mode, actorFor(req), {
          ...(strField(body, 'persona_key') && { persona_key: strField(body, 'persona_key') as string }),
          ...(expectedUpdatedAt(body) && { expected_updated_at: expectedUpdatedAt(body) }),
        }),
      );
    }),
  );

  // ------------------------------------------------------- CSV bulk import

  /** Preview writes NOTHING — deliberately not behind requireConfirm. */
  router.post(
    '/leads/import/preview',
    requireOpsMutation,
    // A 500-row CSV is bigger than a draft; still far under the global 2 MB.
    express.json({ limit: '2mb' }),
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const csv = strField(body, 'csv');
      if (!csv) {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'csv is required' });
        return;
      }
      send(res, brand, await previewCsvImport(brand, csv));
    }),
  );

  router.post(
    '/leads/import/commit',
    requireOpsMutation,
    express.json({ limit: '2mb' }),
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const csv = strField(body, 'csv');
      if (!csv) {
        res.status(400).json({ ok: false, error: 'invalid', reason: 'csv is required' });
        return;
      }
      send(res, brand, await commitCsvImport(brand, csv, actorFor(req)));
    }),
  );

  // ------------------------------------------------- shadow + lead merge

  router.post(
    '/drafts/:id/sent-manually',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await markSentManually(req.params.id as string, brand, actorFor(req)));
    }),
  );

  router.post(
    '/leads/:leadId/merge-into/:targetId',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await mergeLeads(brand, req.params.leadId as string, req.params.targetId as string, actorFor(req)),
      );
    }),
  );

  // ------------------------------------------------------- close motion

  router.get(
    '/proposals',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await listProposals(brand, {
          limit: intParam(req.query.limit, 50, 200),
          ...(typeof req.query.status === 'string' && { status: req.query.status }),
        }),
      );
    }),
  );

  router.get(
    '/leads/:leadId/proposal-preview',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await previewProposalTier(brand, req.params.leadId as string));
    }),
  );

  router.post(
    '/leads/:leadId/propose',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await createProposal(brand, req.params.leadId as string, actorFor(req), {
          ...(strField(body, 'tier') && { tier: strField(body, 'tier') as string }),
          ...(strField(body, 'channel') && { channel: strField(body, 'channel') as string }),
        }),
      );
    }),
  );

  router.post(
    '/proposals/:id/approve',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await approveProposal(brand, req.params.id as string, actorFor(req)));
    }),
  );

  router.post(
    '/proposals/:id/payment-link',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await createPaymentLink(brand, req.params.id as string, actorFor(req), {
          ...(strField(body, 'channel') && { channel: strField(body, 'channel') as string }),
        }),
      );
    }),
  );

  router.post(
    '/leads/:leadId/call',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      send(res, brand, await placeCall(brand, req.params.leadId as string, actorFor(req)));
    }),
  );

  // ---------------------------------------------------------- discovery

  router.get(
    '/discovery/strategies',
    h(async (req, res) => {
      send(res, resolveBrand(req), await listDiscoveryStrategies());
    }),
  );

  router.get(
    '/discovery/rank',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await rankDiscovery(brand, intParam(req.query.days, 30, 180)));
    }),
  );

  router.get(
    '/discovery/auto-preview',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await previewAutoPick(brand, intParam(req.query.days, 30, 180)));
    }),
  );

  router.post(
    '/discovery/run',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const categories = Array.isArray(body['categories'])
        ? (body['categories'] as unknown[]).filter((c): c is string => typeof c === 'string')
        : undefined;
      send(
        res,
        brand,
        await runDiscovery(
          brand,
          {
            ...(strField(body, 'source') && { source: strField(body, 'source') as string }),
            ...(strField(body, 'strategy') && { strategy: strField(body, 'strategy') as string }),
            ...(strField(body, 'geo') && { geo: strField(body, 'geo') as string }),
            ...(typeof body['max_results'] === 'number' && { max_results: body['max_results'] }),
            ...(categories?.length && { categories }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  // ----------------------------------------------------- learning + QA

  router.get(
    '/bandit',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await listBanditArms(brand, {
          ...(typeof req.query.intent === 'string' && { intent: req.query.intent }),
          limit: intParam(req.query.limit, 200, 500),
        }),
      );
    }),
  );

  router.get(
    '/traces',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await getTraceStats(brand, intParam(req.query.days, 30, 365)));
    }),
  );

  router.post(
    '/traces/:id/gold',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(res, brand, await markTraceGold(brand, req.params.id as string, body['gold'] !== false, actorFor(req)));
    }),
  );

  router.post(
    '/traces/refresh',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(res, brand, await refreshTraces(actorFor(req), Number(body['limit'] ?? 500)));
    }),
  );

  router.get(
    '/decisions',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await listDecisions(brand, {
          ...(typeof req.query.status === 'string' && { status: req.query.status }),
          limit: intParam(req.query.limit, 50, 200),
        }),
      );
    }),
  );

  router.post(
    '/decisions/:id/resolve',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const resolution = strField(body, 'resolution');
      if (resolution !== 'approved' && resolution !== 'dismissed') {
        res
          .status(400)
          .json({ ok: false, error: 'invalid', reason: 'resolution must be "approved" or "dismissed"' });
        return;
      }
      send(res, brand, await resolveDecision(brand, req.params.id as string, resolution, actorFor(req)));
    }),
  );

  router.get(
    '/scores',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await listScores(brand, {
          order: req.query.order === 'bottom' ? 'bottom' : 'top',
          limit: intParam(req.query.limit, 20, 100),
        }),
      );
    }),
  );

  router.post(
    '/conversations/:id/score',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      send(res, brand, await scoreOneConversation(brand, req.params.id as string, actorFor(req)));
    }),
  );

  router.post(
    '/messages/:id/reclassify-sentiment',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      send(res, brand, await reclassifySentiment(brand, req.params.id as string, actorFor(req)));
    }),
  );

  router.get(
    '/leads/:leadId/audit',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await auditLead(brand, req.params.leadId as string));
    }),
  );

  router.get(
    '/eval-runs',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await listEvalRuns(brand, intParam(req.query.limit, 10, 50)));
    }),
  );

  // ------------------------------------------------------ config + content

  router.get(
    '/kb',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await getKnowledgeBase(brand, {
          ...(typeof req.query.search === 'string' && { search: req.query.search }),
        }),
      );
    }),
  );

  router.get(
    '/kb/:intentKey',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await getKbIntent(brand, req.params.intentKey as string));
    }),
  );

  router.post(
    '/kb/reload',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      send(res, brand, await reloadKnowledgeBase(brand, actorFor(req)));
    }),
  );

  router.get(
    '/docs',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await getDocsStatus(brand));
    }),
  );

  router.get(
    '/platform',
    h(async (req, res) => {
      send(res, resolveBrand(req), await getPlatformState());
    }),
  );

  router.post(
    '/platform/resume-whatsapp',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      send(res, resolveBrand(req), await resumeWhatsApp(actorFor(req)));
    }),
  );

  router.get(
    '/sendtime',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await getSendTimeGrid(brand));
    }),
  );

  router.get(
    '/sequences',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await listSequences(brand, {
          ...(typeof req.query.status === 'string' && { status: req.query.status }),
          limit: intParam(req.query.limit, 50, 200),
        }),
      );
    }),
  );

  router.get(
    '/sequences/strategies',
    h(async (req, res) => {
      send(res, resolveBrand(req), await listSequenceStrategyConfig());
    }),
  );

  router.get(
    '/sequences/rank',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await rankSequences(brand, intParam(req.query.days, 60, 365)));
    }),
  );

  router.post(
    '/sequences/:id/approve-touch',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      send(res, brand, await approveTouchNow(brand, req.params.id as string, actorFor(req)));
    }),
  );

  router.post(
    '/sequences/:id/kill',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      if (!requireConfirm(req, res)) return;
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(res, brand, await killSequence(brand, req.params.id as string, actorFor(req), strField(body, 'note')));
    }),
  );

  router.get(
    '/channel-limits',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await getChannelLimits(brand));
    }),
  );

  router.get(
    '/digest',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await getWeeklyDigest(brand));
    }),
  );

  // ------------------------------------------------- manual outreach (src/manual)
  //
  // The operator's half of the loop: who owns a lead, what they did by hand,
  // what happens next, and the questions the agent has raised. Every handler is
  // a thin transport wrapper — the rules live in src/manual/, which Telegram
  // calls the same way (see src/telegram/commands/manual.ts), so the two
  // surfaces cannot drift.

  router.get(
    '/manual/tasks',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await listTasks(brand, {
          ...(typeof req.query.owner === 'string' && { owner: req.query.owner as 'operator' | 'agent' }),
          ...(typeof req.query.status === 'string' && { status: req.query.status }),
          ...(typeof req.query.kind === 'string' && { kind: req.query.kind as LeadTaskKind }),
          ...(typeof req.query.lead_id === 'string' && { lead_id: req.query.lead_id }),
          ...(typeof req.query.due_before === 'string' && { due_before: req.query.due_before }),
          include_undated: req.query.include_undated === '1',
          limit: intParam(req.query.limit, 100, 500),
          skip: intParam(req.query.skip, 0, 100_000),
        }),
      );
    }),
  );

  router.get(
    '/manual/counts',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      res.json({ ok: true, brand, ...(await getTaskCounts(brand)) });
    }),
  );

  router.get(
    '/manual/questions',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      res.json({ ok: true, brand, questions: await listOpenQuestions(brand, intParam(req.query.limit, 50, 200)) });
    }),
  );

  router.get(
    '/leads/:leadId/manual',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const leadId = req.params.leadId as string;
      const ownership = await getLeadOwnership(brand, leadId);
      if (!ownership.ok) {
        send(res, brand, ownership);
        return;
      }
      const tasks = await listTasks(brand, { lead_id: leadId, status: 'open', limit: 50 });
      const lead = await getLead(brand, leadId);
      const stage = lead.ok ? (lead.data.lead as { pipeline_stage?: string }).pipeline_stage : undefined;
      res.json({
        ok: true,
        brand,
        ownership: ownership.data,
        next_action: await nextActionForLead(brand, leadId),
        tasks: tasks.ok ? tasks.data.tasks : [],
        channels: MANUAL_TOUCH_CHANNELS,
        outcomes: MANUAL_TOUCH_OUTCOMES,
        settable_stages: MANUAL_SETTABLE_STAGES,
        // Which owner the next-step form should open on, and why. A suggestion
        // the operator overrides with one click — never an enforcement.
        suggested_owner: suggestOwnerForStage(stage),
        stage: stage ?? null,
      });
    }),
  );

  // ---- per-channel reachability, the ladder, and the escalation controls ----
  //
  // The console asks three questions this section answers and nothing else did:
  // which doors does this lead have, which have we knocked on, and what is the agent
  // about to do about it.

  router.get(
    '/leads/:leadId/channels',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const leadId = req.params.leadId as string;
      const reach = await leadReach(brand, leadId);
      if (!reach) {
        res.status(404).json({ ok: false, brand, error: 'lead not found' });
        return;
      }
      res.json({
        ok: true,
        brand,
        reach,
        // What the ladder would do RIGHT NOW, computed by the same function the
        // sweep uses — a preview from a second code path is a preview that will
        // eventually disagree with what actually happens.
        ladder: await previewLadder(brand, leadId),
        // Per-channel ownership is already resolved onto each entry of
        // `reach.channels` — sending a second, separately-computed copy is how
        // a console ends up rendering two different answers to one question.
        vocab: { channels: REACH_CHANNELS, policies: CHANNEL_POLICIES },
      });
    }),
  );

  router.get(
    '/manual/channel-stats',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const days = intParam(req.query.days, 30, 365);
      res.json({ ok: true, brand, days, channels: await channelStats(brand, days) });
    }),
  );

  /** The live escalation policy, so the console can say "The agent will send this in
   *  36h" using the same numbers the sweep will actually use. */
  router.get(
    '/manual/escalation-policy',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const p = escalationPolicy();
      res.json({
        ok: true,
        brand,
        policy: p,
        /** Reason codes → the sentence the operator should read. Sent once so
         *  the client never has to hard-code a copy of this mapping. */
        block_reasons: Object.fromEntries(
          [
            'not_permitted',
            'no_draft',
            'no_channel',
            'operator_only_channel',
            'channel_is_yours',
            'guarded_stage',
            'draft_gone',
            'holds_exhausted',
          ].map((r) => [r, explainBlock(r)]),
        ),
      });
    }),
  );

  router.post(
    '/manual/tasks/:id/hold',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const hours = typeof body['hours'] === 'number' ? (body['hours'] as number) : undefined;
      send(res, brand, await holdTask(brand, req.params.id as string, actorFor(req), hours));
    }),
  );

  router.post(
    '/manual/tasks/:id/send-now',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await sendTaskNow(brand, req.params.id as string, actorFor(req)));
    }),
  );

  /** Flip a task between "The agent may send this for me" and "this one is mine".
   *  Two verbs on one route because they are the same decision, and a UI toggle
   *  that has to know two URLs is a UI toggle that gets one of them wrong. */
  router.post(
    '/manual/tasks/:id/auto-send',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const mode = strField(body, 'mode');
      const id = req.params.id as string;
      if (mode === 'allow') {
        send(res, brand, await allowAutoSend(brand, id, actorFor(req)));
        return;
      }
      if (mode === 'never') {
        send(res, brand, await neverAutoSend(brand, id, actorFor(req)));
        return;
      }
      res.status(400).json({ ok: false, brand, error: "mode must be 'allow' or 'never'" });
    }),
  );

  /** Prepare (or regenerate) the message a task will send. With a body, the
   *  operator's own copy is used verbatim and no AI call happens. */
  router.post(
    '/manual/tasks/:id/draft',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await prepareTaskDraft(
          {
            brand,
            task_id: req.params.id as string,
            ...(strField(body, 'body') && { body: strField(body, 'body') as string }),
            ...(strField(body, 'subject') && { subject: strField(body, 'subject') as string }),
            replace: body['replace'] === true,
          },
          actorFor(req),
        ),
      );
    }),
  );

  /** Record findings without logging a touch — for when you learn something
   *  about a lead outside a conversation (a mutual contact, their website). */
  router.post(
    '/leads/:leadId/findings',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const raw = (req.body ?? {}) as { findings?: TouchFindings };
      send(
        res,
        brand,
        await recordFindings(
          brand,
          req.params.leadId as string,
          // Accept both `{findings: {...}}` and a bare findings object, because
          // the console posts the former and a curl from the terminal will
          // always post the latter.
          raw.findings ?? (raw as TouchFindings),
          actorFor(req),
        ),
      );
    }),
  );

  /** The findings vocabulary, so the form's dropdowns and the server's
   *  validation can never disagree about what an objection is called. */
  router.get(
    '/manual/findings-vocab',
    h(async (req, res) => {
      res.json({
        ok: true,
        brand: resolveBrand(req),
        roles: FINDING_ROLES,
        interest: FINDING_INTEREST,
        objections: FINDING_OBJECTIONS,
      });
    }),
  );

  /** Confirm or stop the channel ladder on one lead. */
  router.post(
    '/leads/:leadId/ladder',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const action = strField(body, 'action');
      const leadId = req.params.leadId as string;
      if (action === 'confirm') {
        send(res, brand, await confirmLadder(brand, leadId, actorFor(req)));
        return;
      }
      if (action === 'stop') {
        send(
          res,
          brand,
          await stopLadder(brand, leadId, actorFor(req), strField(body, 'reason') ?? 'stopped by operator'),
        );
        return;
      }
      res.status(400).json({ ok: false, brand, error: "action must be 'confirm' or 'stop'" });
    }),
  );

  /**
   * Reserve a channel on a lead, or hand it back.
   *
   * "The agent can keep chasing on WhatsApp, but nobody rings this shop except me" —
   * the granular version of taking a lead manual, which used to cost you the
   * agent's follow-ups on every other channel.
   */
  router.post(
    '/leads/:leadId/channel-policy',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const channel = strField(body, 'channel');
      const policy = strField(body, 'policy') ?? 'inherit';

      if (!channel || !(REACH_CHANNELS as readonly string[]).includes(channel)) {
        res.status(400).json({ ok: false, brand, error: `channel must be one of ${REACH_CHANNELS.join(', ')}` });
        return;
      }
      send(
        res,
        brand,
        await setChannelPolicy(
          brand,
          req.params.leadId as string,
          channel,
          policy as ChannelPolicy | 'inherit',
          actorFor(req),
        ),
      );
    }),
  );

  router.get(
    '/leads/:leadId/timeline',
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(
        res,
        brand,
        await getLeadTimeline(brand, req.params.leadId as string, { limit: intParam(req.query.limit, 100, 400) }),
      );
    }),
  );

  router.post(
    '/leads/:leadId/ownership',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await setLeadOwnership(
          {
            brand,
            lead_id: req.params.leadId as string,
            mode: (strField(body, 'mode') ?? 'agent') as OutreachMode,
            ...(strField(body, 'reason') && { reason: strField(body, 'reason') as string }),
            ...(strField(body, 'auto_resume_at') && { auto_resume_at: strField(body, 'auto_resume_at') as string }),
            ...(strField(body, 'brief') && { brief: strField(body, 'brief') as string }),
            ...(body['resume_outreach'] === false && { resume_outreach: false }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  router.post(
    '/leads/:leadId/touch',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      // Narrowed once, up front: an inline `body['x'] && typeof … && {…}` spread
      // types as `unknown` and will not compile.
      const findings = isPlainObject(body['findings']) ? (body['findings'] as TouchFindings) : undefined;
      const nextStep = isPlainObject(body['next_step'])
        ? (body['next_step'] as NonNullable<LogManualTouchInput['next_step']>)
        : undefined;
      send(
        res,
        brand,
        await logManualTouch(
          {
            brand,
            lead_id: req.params.leadId as string,
            channel: (strField(body, 'channel') ?? 'call') as ManualTouchChannel,
            direction: (strField(body, 'direction') ?? 'outbound') as 'outbound' | 'inbound',
            body: strField(body, 'body') ?? '',
            ...(strField(body, 'occurred_at') && { occurred_at: strField(body, 'occurred_at') as string }),
            ...(strField(body, 'outcome') && { outcome: strField(body, 'outcome') as ManualTouchOutcome }),
            ...(strField(body, 'outcome_note') && { outcome_note: strField(body, 'outcome_note') as string }),
            ...(strField(body, 'set_stage') && { set_stage: strField(body, 'set_stage') as ManualSettableStage }),
            ...(strField(body, 'conversation_id') && { conversation_id: strField(body, 'conversation_id') as string }),
            let_agent_reply: body['let_agent_reply'] === true,
            ...(body['credit_sequence'] === false && { credit_sequence: false }),
            // Structured findings and the next step ride along with the touch so
            // the whole "what happened / what I learned / what's next" is ONE
            // request. Split across three calls, the last two are the ones that
            // get skipped when the operator is between calls.
            ...(findings && { findings }),
            ...(nextStep && { next_step: nextStep }),
            ...(strField(body, 'completes_task_id') && {
              completes_task_id: strField(body, 'completes_task_id') as string,
            }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  router.post(
    '/leads/:leadId/tasks',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await createTask(
          {
            brand,
            lead_id: req.params.leadId as string,
            title: strField(body, 'title') ?? '',
            ...(strField(body, 'kind') && { kind: strField(body, 'kind') as LeadTaskKind }),
            ...(strField(body, 'detail') && { detail: strField(body, 'detail') as string }),
            ...(strField(body, 'owner') && { owner: strField(body, 'owner') as 'operator' | 'agent' }),
            ...(strField(body, 'due_at') && { due_at: strField(body, 'due_at') as string }),
            ...(strField(body, 'channel') && { channel: strField(body, 'channel') as string }),
            ...(strField(body, 'priority') && {
              priority: strField(body, 'priority') as 'low' | 'normal' | 'high',
            }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  router.post(
    '/manual/tasks/:id/complete',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await completeTask(
          brand,
          req.params.id as string,
          {
            ...(strField(body, 'outcome') && { outcome: strField(body, 'outcome') as string }),
            ...(strField(body, 'outcome_note') && { outcome_note: strField(body, 'outcome_note') as string }),
            ...(strField(body, 'touch_message_id') && {
              touch_message_id: strField(body, 'touch_message_id') as string,
            }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  router.post(
    '/manual/tasks/:id/snooze',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(res, brand, await snoozeTask(brand, req.params.id as string, strField(body, 'until') ?? '', actorFor(req)));
    }),
  );

  router.post(
    '/manual/tasks/:id/reschedule',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await rescheduleTask(brand, req.params.id as string, strField(body, 'due_at') ?? null, actorFor(req)),
      );
    }),
  );

  router.post(
    '/manual/tasks/:id/cancel',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      send(res, brand, await cancelTask(brand, req.params.id as string, actorFor(req)));
    }),
  );

  router.post(
    '/manual/tasks/:id/reassign',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await reassignTask(
          brand,
          req.params.id as string,
          (strField(body, 'owner') ?? 'agent') as 'operator' | 'agent',
          actorFor(req),
          {
            ...(body['move_lead'] === false && { move_lead: false }),
            ...(strField(body, 'reason') && { reason: strField(body, 'reason') as string }),
          },
        ),
      );
    }),
  );

  router.post(
    '/manual/questions/:id/answer',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(res, brand, await answerQuestion(brand, req.params.id as string, strField(body, 'answer') ?? '', actorFor(req)));
    }),
  );

  router.post(
    '/manual/ask',
    requireOpsMutation,
    opsJson,
    h(async (req, res) => {
      const brand = resolveBrand(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      send(
        res,
        brand,
        await askOperator(
          {
            brand,
            lead_id: strField(body, 'lead_id') ?? '',
            question: strField(body, 'question') ?? '',
            ...(Array.isArray(body['options']) && { options: (body['options'] as unknown[]).map(String) }),
            blocking: body['blocking'] === true,
            ...(strField(body, 'detail') && { detail: strField(body, 'detail') as string }),
          },
          actorFor(req),
        ),
      );
    }),
  );

  return router;
}
