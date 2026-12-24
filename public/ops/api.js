/**
 * Typed-ish client for /api/ops.
 *
 * Every mutating call carries `x-ops-request: 1` — the non-simple header the
 * server's CSRF gate requires. Auth itself rides on the HttpOnly session cookie
 * the /dashboard token exchange sets, so no secret is ever held in JS.
 *
 * The brand is a query parameter on every request because the server resolves
 * and re-validates it against the registry allowlist per call.
 */

/** Read the brand from the URL, defaulting to whatever the server considers default. */
export function currentBrand() {
  const q = new URLSearchParams(location.search).get('brand');
  return q && q.trim() ? q.trim() : '';
}

/** The operator label sent for the audit trail (not an auth input). */
export function currentOperator() {
  try {
    return localStorage.getItem('ops_operator') || '';
  } catch {
    return '';
  }
}

export function setOperator(name) {
  try {
    localStorage.setItem('ops_operator', name);
  } catch {
    /* private mode — attribution silently degrades to 'console' */
  }
}

function withBrand(path, params = {}) {
  const url = new URL(path, location.origin);
  const brand = currentBrand();
  if (brand) url.searchParams.set('brand', brand);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.pathname + url.search;
}

/**
 * A failed request throws an Error carrying the server's structured reason, so
 * callers can surface the real cause ("draft changed since it was loaded")
 * rather than a generic failure.
 */
async function request(path, options = {}) {
  const res = await fetch(path, options);
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    /* non-JSON (e.g. a 502 from a proxy) — fall through to status-based error */
  }

  if (!res.ok || (payload && payload.ok === false)) {
    const err = new Error(
      (payload && (payload.reason || payload.error)) || `Request failed (${res.status})`,
    );
    err.code = payload && payload.error;
    err.status = res.status;
    throw err;
  }
  return payload;
}

function mutation(path, body) {
  const headers = {
    'content-type': 'application/json',
    'x-ops-request': '1',
  };
  const operator = currentOperator();
  if (operator) headers['x-ops-operator'] = operator;
  return request(path, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
}

/**
 * Read a panel from the pre-existing read-only dashboard API. Kept separate
 * from `api` because these are NOT ops routes — they are the same endpoints the
 * /dashboard page and the Telegram reports read, reused so both surfaces quote
 * identical numbers.
 */
export function dashboard(endpoint, params) {
  return request(withBrand(`/api/dashboard/${endpoint}`, params ?? {}));
}

export const api = {
  // reads
  counts: (channel) => request(withBrand('/api/ops/counts', { channel })),
  inbox: (params) => request(withBrand('/api/ops/inbox', params)),
  leads: (params) => request(withBrand('/api/ops/leads', params)),
  lead: (id) => request(withBrand(`/api/ops/leads/${id}`)),
  leadThreads: (id, channel) => request(withBrand(`/api/ops/leads/${id}/threads`, { channel })),
  leadContacts: (id, channel) => request(withBrand(`/api/ops/leads/${id}/contacts`, { channel })),
  thread: (conversationId, limit) => request(withBrand(`/api/ops/threads/${conversationId}`, { limit })),

  // mutations
  editDraft: (id, body, expectedUpdatedAt) =>
    mutation(withBrand(`/api/ops/drafts/${id}/edit`), { body, expected_updated_at: expectedUpdatedAt }),
  sendDraft: (id, expectedUpdatedAt) =>
    mutation(withBrand(`/api/ops/drafts/${id}/send`), { expected_updated_at: expectedUpdatedAt }),
  editAndSend: (id, body, expectedUpdatedAt) =>
    mutation(withBrand(`/api/ops/drafts/${id}/edit-and-send`), { body, expected_updated_at: expectedUpdatedAt }),
  rejectDraft: (id, reason) => mutation(withBrand(`/api/ops/drafts/${id}/reject`), { reason }),
  compose: (payload) => mutation(withBrand('/api/ops/compose'), payload),

  // draft regeneration
  personas: () => request(withBrand('/api/ops/personas')),
  regenerateDraft: (id, mode, personaKey, expectedUpdatedAt) =>
    mutation(withBrand(`/api/ops/drafts/${id}/regenerate`), {
      mode,
      ...(personaKey && { persona_key: personaKey }),
      expected_updated_at: expectedUpdatedAt,
      // A persona rewrite always bills; the server demands this for that mode.
      confirm: true,
    }),

  // CSV bulk import
  previewImport: (csv) => mutation(withBrand('/api/ops/leads/import/preview'), { csv }),
  commitImport: (csv) => mutation(withBrand('/api/ops/leads/import/commit'), { csv, confirm: true }),

  // lead administration
  reviewQueue: (params) => request(withBrand('/api/ops/review-queue', params)),
  contactDetails: (id) => request(withBrand(`/api/ops/leads/${id}/contact-details`)),
  createLead: (payload) => mutation(withBrand('/api/ops/leads'), payload),
  removeLead: (id) => mutation(withBrand(`/api/ops/leads/${id}/remove`)),
  updateLeadProfile: (id, payload, expectedUpdatedAt) =>
    mutation(withBrand(`/api/ops/leads/${id}/profile`), { ...payload, expected_updated_at: expectedUpdatedAt }),
  setNote: (id, note) => mutation(withBrand(`/api/ops/leads/${id}/note`), { note }),
  clearNote: (id) => mutation(withBrand(`/api/ops/leads/${id}/note/clear`)),
  decideReview: (id, decision) => mutation(withBrand(`/api/ops/leads/${id}/review`), { decision }),
  enrichLead: (id) => mutation(withBrand(`/api/ops/leads/${id}/enrich`)),

  // control
  status: () => request(withBrand('/api/ops/status')),
  parked: (params) => request(withBrand('/api/ops/parked', params)),
  setHalt: ({ reason, active, scope }) => mutation(withBrand('/api/ops/control/halt'), { reason, active, scope }),
  resumeParked: (id) => mutation(withBrand(`/api/ops/parked/${id}/resume`)),
  dismissParked: (id) => mutation(withBrand(`/api/ops/parked/${id}/dismiss`)),

  // founder availability
  founder: () => request(withBrand('/api/ops/founder')),
  setFounder: (payload) => mutation(withBrand('/api/ops/founder'), payload),

  // approval modes
  approvalModes: () => request(withBrand('/api/ops/approval-modes')),
  setApprovalMode: (stage, mode, confirm) =>
    mutation(withBrand(`/api/ops/approval-modes/${encodeURIComponent(stage)}`), { mode, confirm }),
  revertApprovalMode: (stage) =>
    mutation(withBrand(`/api/ops/approval-modes/${encodeURIComponent(stage)}/revert`)),

  // drafts (extra)
  markSentManually: (id) => mutation(withBrand(`/api/ops/drafts/${id}/sent-manually`)),

  // close motion
  proposals: (params) => request(withBrand('/api/ops/proposals', params)),
  proposalPreview: (leadId) => request(withBrand(`/api/ops/leads/${leadId}/proposal-preview`)),
  propose: (leadId, payload) =>
    mutation(withBrand(`/api/ops/leads/${leadId}/propose`), { ...payload, confirm: true }),
  approveProposal: (id) => mutation(withBrand(`/api/ops/proposals/${id}/approve`)),
  createPaymentLink: (id) => mutation(withBrand(`/api/ops/proposals/${id}/payment-link`), { confirm: true }),
  placeCall: (leadId) => mutation(withBrand(`/api/ops/leads/${leadId}/call`), { confirm: true }),
  mergeLeads: (sourceId, targetId) =>
    mutation(withBrand(`/api/ops/leads/${sourceId}/merge-into/${targetId}`), { confirm: true }),

  // discovery
  discoveryStrategies: () => request(withBrand('/api/ops/discovery/strategies')),
  discoveryRank: (days) => request(withBrand('/api/ops/discovery/rank', { days })),
  discoveryAutoPreview: (days) => request(withBrand('/api/ops/discovery/auto-preview', { days })),
  runDiscovery: (payload) => mutation(withBrand('/api/ops/discovery/run'), { ...payload, confirm: true }),

  // learning
  bandit: (params) => request(withBrand('/api/ops/bandit', params)),
  traces: (days) => request(withBrand('/api/ops/traces', { days })),
  refreshTraces: () => mutation(withBrand('/api/ops/traces/refresh'), { confirm: true }),
  markTraceGold: (id, gold) => mutation(withBrand(`/api/ops/traces/${id}/gold`), { gold }),
  decisions: (params) => request(withBrand('/api/ops/decisions', params)),
  resolveDecision: (id, resolution) =>
    mutation(withBrand(`/api/ops/decisions/${id}/resolve`), { resolution }),
  scores: (params) => request(withBrand('/api/ops/scores', params)),
  scoreConversation: (id) => mutation(withBrand(`/api/ops/conversations/${id}/score`), { confirm: true }),
  reclassifySentiment: (id) =>
    mutation(withBrand(`/api/ops/messages/${id}/reclassify-sentiment`), { confirm: true }),
  auditLead: (leadId) => request(withBrand(`/api/ops/leads/${leadId}/audit`)),
  evalRuns: (limit) => request(withBrand('/api/ops/eval-runs', { limit })),

  // config + content
  kb: (search) => request(withBrand('/api/ops/kb', { search })),
  kbIntent: (key) => request(withBrand(`/api/ops/kb/${encodeURIComponent(key)}`)),
  reloadKb: () => mutation(withBrand('/api/ops/kb/reload'), { confirm: true }),
  docs: () => request(withBrand('/api/ops/docs')),
  platform: () => request(withBrand('/api/ops/platform')),
  resumeWhatsApp: () => mutation(withBrand('/api/ops/platform/resume-whatsapp'), { confirm: true }),
  sendtime: () => request(withBrand('/api/ops/sendtime')),
  sequences: (params) => request(withBrand('/api/ops/sequences', params)),
  sequenceStrategies: () => request(withBrand('/api/ops/sequences/strategies')),
  sequenceRank: (days) => request(withBrand('/api/ops/sequences/rank', { days })),
  approveTouch: (id) => mutation(withBrand(`/api/ops/sequences/${id}/approve-touch`), { confirm: true }),
  killSequence: (id, note) => mutation(withBrand(`/api/ops/sequences/${id}/kill`), { note, confirm: true }),
  channelLimits: () => request(withBrand('/api/ops/channel-limits')),
  digest: () => request(withBrand('/api/ops/digest')),

  // manual outreach — the operator's own reachouts, tasks and handoffs
  manualTasks: (params) => request(withBrand('/api/ops/manual/tasks', params)),
  manualCounts: () => request(withBrand('/api/ops/manual/counts')),
  manualQuestions: (limit) => request(withBrand('/api/ops/manual/questions', { limit })),
  leadManual: (leadId) => request(withBrand(`/api/ops/leads/${leadId}/manual`)),
  leadTimeline: (leadId, limit) => request(withBrand(`/api/ops/leads/${leadId}/timeline`, { limit })),
  setOwnership: (leadId, payload) => mutation(withBrand(`/api/ops/leads/${leadId}/ownership`), payload),
  logTouch: (leadId, payload) => mutation(withBrand(`/api/ops/leads/${leadId}/touch`), payload),
  createTask: (leadId, payload) => mutation(withBrand(`/api/ops/leads/${leadId}/tasks`), payload),
  completeTask: (id, payload) => mutation(withBrand(`/api/ops/manual/tasks/${id}/complete`), payload ?? {}),
  snoozeTask: (id, until) => mutation(withBrand(`/api/ops/manual/tasks/${id}/snooze`), { until }),
  rescheduleTask: (id, dueAt) => mutation(withBrand(`/api/ops/manual/tasks/${id}/reschedule`), { due_at: dueAt }),
  cancelTask: (id) => mutation(withBrand(`/api/ops/manual/tasks/${id}/cancel`)),
  reassignTask: (id, owner, reason) =>
    mutation(withBrand(`/api/ops/manual/tasks/${id}/reassign`), { owner, ...(reason && { reason }) }),
  answerQuestion: (id, answer) => mutation(withBrand(`/api/ops/manual/questions/${id}/answer`), { answer }),

  // per-channel reachability, the channel ladder, and the escalation controls
  leadChannels: (leadId) => request(withBrand(`/api/ops/leads/${leadId}/channels`)),
  channelStats: (days) => request(withBrand('/api/ops/manual/channel-stats', { days })),
  escalationPolicy: () => request(withBrand('/api/ops/manual/escalation-policy')),
  findingsVocab: () => request(withBrand('/api/ops/manual/findings-vocab')),
  recordFindings: (leadId, findings) =>
    mutation(withBrand(`/api/ops/leads/${leadId}/findings`), { findings }),
  setChannelPolicy: (leadId, channel, policy) =>
    mutation(withBrand(`/api/ops/leads/${leadId}/channel-policy`), { channel, policy }),
  ladderAction: (leadId, action, reason) =>
    mutation(withBrand(`/api/ops/leads/${leadId}/ladder`), { action, ...(reason && { reason }) }),
  holdTask: (id, hours) => mutation(withBrand(`/api/ops/manual/tasks/${id}/hold`), hours ? { hours } : {}),
  sendTaskNow: (id) => mutation(withBrand(`/api/ops/manual/tasks/${id}/send-now`), { confirm: true }),
  setTaskAutoSend: (id, mode) => mutation(withBrand(`/api/ops/manual/tasks/${id}/auto-send`), { mode }),
  prepareTaskDraft: (id, payload) =>
    mutation(withBrand(`/api/ops/manual/tasks/${id}/draft`), payload ?? {}),
  askOperator: (payload) => mutation(withBrand('/api/ops/manual/ask'), payload),
};
