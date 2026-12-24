/**
 * /calls — voice-channel operator surface. Mirrors `/score`'s read-only
 * command pattern: Mongo-only reads of `CallLog`, ZERO AI calls.
 *
 * Subcommands:
 *   /calls                    — usage
 *   /calls recent [n] [brand] — n most recent calls (default 10, max 25)
 *   /calls today [brand]      — today's (IST calendar day) connect/booking-rate summary
 *   /calls <call_id>          — one call's transcript + structured outcome
 *
 * `summarizeCallLogs()` / `getCallsSummaryForBrand()` are the SAME functions the
 * dashboard `/api/dashboard/calls` endpoint (`getCallsPanel()` in
 * src/dashboard/api.ts) calls for its rate math — one counting implementation
 * shared by both surfaces, so the same brand/window always reconciles. Rate math
 * itself reuses `computeVoiceCallMetrics()` eval harness
 * (src/scripts/eval.ts) — the connect/booking-rate definitions are frozen there,
 * not re-derived here.
 */

import type { Telegraf } from 'telegraf';
import { Types } from 'mongoose';
import { CallLog } from '../../db/models/call-log.js';
import { Lead } from '../../db/models/lead.js';
import { withBrand } from '../../db/brand-scope.js';
import { defaultBrand } from '../../config/brand.js';
import { computeVoiceCallMetrics, type VoiceCallMetricInput } from '../../scripts/eval.js';
import { selectAccount } from '../../engagement/account-selector.js';
import { placeCallForLead } from '../../outreach/voice-runner.js';
import { createLogger } from '../../utils/logger.js';
import { brandTag } from '../brand-tag.js';
import { escapeMarkdownLegacy } from '../escape.js';

const log = createLogger('cmd:calls');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** [start, end) of "today" in IST, expressed as UTC Date instants — mirrors
 *  dashboard/api.ts's todayIstRange() (duplicated here per the /cost / /score
 *  convention of a small local IST-day helper rather than a cross-file import). */
function todayIstRange(now: Date = new Date()): { start: Date; end: Date } {
  const nowIst = new Date(now.getTime() + IST_OFFSET_MS);
  const dateStr = nowIst.toISOString().slice(0, 10);
  const start = new Date(`${dateStr}T00:00:00.000+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}

// ============================================================
// Windowed calls summary — shared by /calls and the dashboard Calls panel
// ============================================================
interface CallLogSummaryRow extends VoiceCallMetricInput {
  duration_sec?: number | null;
}

export interface CallsWindowSummary {
  calls_placed: number;
  connect_rate: number;
  booking_rate: number;
  avg_duration_sec: number;
  dnc_hits: number;
  escalations: number;
}

/** Pure: rate math is `computeVoiceCallMetrics()` (frozen eval
 *  harness); `avg_duration_sec`/`dnc_hits`/`escalations` are fresh counts over
 *  the same row set. Never NaN — every average/rate is 0 on an empty window. */
export function summarizeCallLogs(rows: CallLogSummaryRow[]): CallsWindowSummary {
  const metrics = computeVoiceCallMetrics(rows);
  const durations = rows
    .map((r) => r.duration_sec)
    .filter((d): d is number => typeof d === 'number');
  const avg_duration_sec =
    durations.length > 0 ? durations.reduce((s, d) => s + d, 0) / durations.length : 0;
  const dnc_hits = rows.filter((r) => r.call_outcome?.outcome === 'do_not_call').length;
  const escalations = rows.filter(
    (r) => (r.call_outcome as { low_confidence?: boolean } | null | undefined)?.low_confidence === true,
  ).length;
  return {
    calls_placed: metrics.dialed,
    connect_rate: metrics.connect_rate,
    booking_rate: metrics.booking_rate,
    avg_duration_sec,
    dnc_hits,
    escalations,
  };
}

/** Mongo-touching wrapper: brand-scoped, `started_at`-windowed CallLog read,
 *  then the pure computation above. `until` is exclusive; omit for an open-ended
 *  "since X" window (mirrors getWhatsAppPanel's `days`-window convention). */
export async function getCallsSummaryForBrand(
  brand: string,
  since: Date,
  until?: Date,
): Promise<CallsWindowSummary> {
  const started_at: Record<string, Date> = { $gte: since };
  if (until) started_at['$lt'] = until;
  const rows = (await CallLog.find(withBrand(brand, { started_at }))
    .select({ status: 1, call_outcome: 1, duration_sec: 1 })
    .lean()) as unknown as CallLogSummaryRow[];
  return summarizeCallLogs(rows);
}

// ============================================================
// /calls recent [n] [brand]
// ============================================================
async function listRecentCalls(brand: string, n: number): Promise<string> {
  const rows = await CallLog.find(withBrand(brand, {}))
    .sort({ started_at: -1, createdAt: -1 })
    .limit(n)
    .select('lead_id status direction to started_at duration_sec call_outcome')
    .lean();

  if (rows.length === 0) {
    return `${brandTag(brand)}\n📞 *Recent calls* — none yet.`;
  }

  const leadIds = [...new Set(rows.map((r) => String(r.lead_id)))];
  const leads = await Lead.find(withBrand(brand, { _id: { $in: leadIds } })).select('business_name').lean();
  const nameById = new Map(leads.map((l) => [String(l._id), l.business_name]));

  const lines: string[] = [brandTag(brand), `📞 *Recent calls* (${rows.length})`, ''];
  for (const r of rows) {
    const business = nameById.get(String(r.lead_id)) ?? '?';
    const outcome = r.call_outcome?.outcome ?? r.status ?? '?';
    const dur = typeof r.duration_sec === 'number' ? `${r.duration_sec}s` : '-';
    lines.push(`\`${String(r._id).slice(-8)}\` ${escapeMarkdownLegacy(business)} · ${outcome} · ${dur}`);
    lines.push(`  \`/calls ${String(r._id)}\``);
  }
  return lines.join('\n');
}

// ============================================================
// /calls today [brand]
// ============================================================
async function formatTodaySummary(brand: string): Promise<string> {
  const { start, end } = todayIstRange();
  const summary = await getCallsSummaryForBrand(brand, start, end);
  const lines: string[] = [brandTag(brand), '📞 *Calls — today*', ''];
  lines.push(`Calls placed: \`${summary.calls_placed}\``);
  lines.push(`Connect rate: \`${(summary.connect_rate * 100).toFixed(1)}%\``);
  lines.push(`Booking rate: \`${(summary.booking_rate * 100).toFixed(1)}%\``);
  lines.push(`Avg duration: \`${summary.avg_duration_sec.toFixed(1)}s\``);
  lines.push(`DNC hits: \`${summary.dnc_hits}\``);
  lines.push(`Escalations (low-confidence): \`${summary.escalations}\``);
  return lines.join('\n');
}

// ============================================================
// /calls <call_id>
// ============================================================
interface CallCardOutcome {
  outcome?: string;
  summary?: string;
  next_action?: string;
  low_confidence?: boolean;
}

interface CallCardRow {
  _id: unknown;
  brand?: string;
  status?: string;
  direction?: string;
  to?: string;
  started_at?: Date;
  duration_sec?: number;
  variant_label?: string;
  consent_given?: boolean;
  consent_review_required?: boolean;
  call_outcome?: CallCardOutcome | null;
  booking?: { event_id?: string; mock?: boolean } | null;
  transcript?: string;
}

function formatCallCard(row: CallCardRow): string {
  const lines: string[] = [];
  lines.push(brandTag(row.brand ?? defaultBrand()));
  lines.push(`📞 *Call* — \`${String(row._id).slice(-8)}\``);
  lines.push('');
  lines.push(`Status: \`${row.status ?? '?'}\` · Direction: \`${row.direction ?? '?'}\` · To: \`${row.to ?? '?'}\``);
  if (row.started_at) lines.push(`Started: \`${new Date(row.started_at).toISOString()}\``);
  if (typeof row.duration_sec === 'number') lines.push(`Duration: \`${row.duration_sec}s\``);
  if (row.variant_label) lines.push(`Variant: \`${row.variant_label}\``);
  if (row.consent_given !== undefined) lines.push(`Consent given: \`${row.consent_given}\``);
  if (row.consent_review_required) lines.push('⚠️ Consent review required');

  lines.push('');
  if (row.call_outcome) {
    lines.push('*Outcome*');
    lines.push(
      `  \`${row.call_outcome.outcome ?? '?'}\`${row.call_outcome.low_confidence ? ' ⚠️ low_confidence' : ''}`,
    );
    if (row.call_outcome.summary) lines.push(`  ${escapeMarkdownLegacy(row.call_outcome.summary)}`);
    if (row.call_outcome.next_action && row.call_outcome.next_action !== 'none') {
      lines.push(`  next_action: \`${row.call_outcome.next_action}\``);
    }
  } else {
    lines.push('_No outcome recorded yet._');
  }

  if (row.booking?.event_id) {
    lines.push('');
    lines.push('*Booking*');
    lines.push(`  event_id: \`${row.booking.event_id}\`${row.booking.mock ? ' (mock)' : ''}`);
  }

  lines.push('');
  if (row.transcript) {
    lines.push('*Transcript*');
    const t = row.transcript.length > 3000 ? `${row.transcript.slice(0, 3000)}…` : row.transcript;
    lines.push(escapeMarkdownLegacy(t));
  } else {
    lines.push('_No transcript recorded._');
  }
  return lines.join('\n');
}

// ============================================================
// Command
// ============================================================
function parseNumAndBrand(rest: string[], defaultN: number, maxN: number): { n: number; brand: string } {
  let n = defaultN;
  let brand = defaultBrand();
  const first = rest[0];
  if (first && /^\d+$/.test(first)) {
    n = Math.min(parseInt(first, 10), maxN);
    if (rest[1]) brand = rest[1];
  } else if (first) {
    brand = first;
  }
  return { n, brand };
}

export function registerCallsCommand(tg: Telegraf): void {
  tg.command('calls', async (ctx) => {
    const text = ctx.message.text.replace('/calls', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);

    if (tokens.length === 0) {
      return ctx.reply(usage(), { parse_mode: 'Markdown' });
    }

    const first = tokens[0]!;

    if (first === 'recent') {
      const { n, brand } = parseNumAndBrand(tokens.slice(1), 10, 25);
      log.info({ brand, n }, '/calls recent queried');
      return ctx.reply(await listRecentCalls(brand, n), { parse_mode: 'Markdown' });
    }

    if (first === 'today') {
      const brand = tokens[1] && tokens[1].length > 0 ? tokens[1] : defaultBrand();
      log.info({ brand }, '/calls today queried');
      return ctx.reply(await formatTodaySummary(brand), { parse_mode: 'Markdown' });
    }

    // Otherwise interpret as call_id
    if (!Types.ObjectId.isValid(first)) {
      return ctx.reply(`❌ Invalid call ID: \`${first}\`\n\n${usage()}`, { parse_mode: 'Markdown' });
    }

    const row = (await CallLog.findById(first).lean()) as unknown as CallCardRow | null;
    if (!row) {
      return ctx.reply(`❌ Call \`${first}\` not found`, { parse_mode: 'Markdown' });
    }

    log.info({ call_id: first }, '/calls <call_id> queried');
    return ctx.reply(formatCallCard(row), { parse_mode: 'Markdown' });
  });
}

function usage(): string {
  return (
    '*Usage*\n\n' +
    '`/calls recent [n] [brand]` — n most recent calls (default 10, max 25)\n' +
    '`/calls today [brand]` — today\'s connect/booking-rate summary\n' +
    '`/calls <call_id>` — one call\'s transcript + outcome'
  );
}

// ============================================================
// /call <lead_id> — operator ignition. The ONLY new voice trigger this
// wave: channel-selector/touch-runner stay fully manual for voice. Runs the
// FULL pre-dial gauntlet via placeCallForLead — voicePreDialCheck (DND →
// call-window → suppression → per-lead cap) → guardSend (dry-run → halt →
// whitelist → shadow) → the daily-cap increment — and dials ONLY on passing
// every gate. No gate is re-implemented here: this command just resolves a
// voice account for the lead and hands off to the existing, tested gauntlet.
// A blocked gate reports its exact reason to the operator; the call is never
// placed.
// ============================================================

/** Human-readable copy for every PlaceCallResult reason, plus the two
 *  resolution failures this command itself can hit (lead / account lookup)
 *  before placeCallForLead is even called. Missing map entries fall back to
 *  the raw code — never a silent unlabeled block. */
const CALL_REASON_MESSAGES: Record<string, string> = {
  lead_not_found: 'Lead not found.',
  no_recipient: 'Lead has no phone number on file.',
  account_not_found: 'Voice account not found.',
  no_voice_account: 'No active, in-hours voice account with capacity for this brand right now.',
  dnd_registered: 'Number is on the DND registry — will never be dialed.',
  outside_call_window: "Outside the voice account's call-time window.",
  suppressed: 'Number is on the suppression list (opt-out / prior do-not-call).',
  per_lead_attempt_cap: 'Per-lead voice attempt cap already reached for this window.',
  dry_run: 'Blocked by DRY_RUN — this environment never really dials.',
  halted: 'Blocked by the kill switch (paused / forced_shadow).',
  whitelist_block: 'Blocked by the non-prod whitelist — number is not on the allowed contacts list.',
  shadow_mode: 'Blocked by shadow mode — voice is not autonomous-send in this environment yet.',
  daily_cap_reached: "Voice account's daily call cap already reached.",
  channel_adapter_error: 'The voice adapter rejected or failed the call.',
};

function callReasonMessage(reason: string | undefined): string {
  if (!reason) return 'Unknown reason.';
  return CALL_REASON_MESSAGES[reason] ?? `\`${reason}\``;
}

export function registerCallCommand(tg: Telegraf): void {
  tg.command('call', async (ctx) => {
    const text = ctx.message.text.replace('/call', '').trim();
    const tokens = text.split(/\s+/).filter(Boolean);
    const leadIdArg = tokens[0];

    if (!leadIdArg || !Types.ObjectId.isValid(leadIdArg)) {
      return ctx.reply(callUsage(), { parse_mode: 'Markdown' });
    }

    const lead = await Lead.findById(leadIdArg);
    if (!lead) {
      return ctx.reply(`❌ Not dialing \`${leadIdArg}\`: ${callReasonMessage('lead_not_found')}`, {
        parse_mode: 'Markdown',
      });
    }

    const brand = lead.brand ?? defaultBrand();

    // Resolve a voice account for this lead (honors sticky_account, brand-scoped)
    // BEFORE the gauntlet — placeCallForLead requires an account_id, and an
    // operator giving only a lead_id has no account to hand it.
    const selection = await selectAccount({
      lead_id: lead._id as Types.ObjectId,
      channel: 'voice',
      brand,
      honor_sticky: true,
    });
    if (!selection) {
      log.warn({ lead_id: leadIdArg, brand }, '/call: no usable voice account — not dialing');
      return ctx.reply(`🚫 *Not dialing* \`${leadIdArg}\`\n\nReason: ${callReasonMessage('no_voice_account')}`, {
        parse_mode: 'Markdown',
      });
    }

    log.info(
      { lead_id: leadIdArg, brand, account: selection.account.account_key },
      '/call: resolved voice account — entering pre-dial gauntlet',
    );

    // The gauntlet, unmodified: voicePreDialCheck → guardSend → daily-cap
    // increment → adapter dial. Any failure returns {ok:false, reason} without
    // dialing (voice-runner.ts / voice-compliance.ts own every gate).
    const result = await placeCallForLead({
      lead_id: lead._id as Types.ObjectId,
      account_id: selection.account._id as Types.ObjectId,
      brand,
    });

    if (!result.ok) {
      log.info({ lead_id: leadIdArg, reason: result.reason }, '/call: blocked by the pre-dial gauntlet — not dialing');
      return ctx.reply(
        `🚫 *Not dialing* — ${escapeMarkdownLegacy(lead.business_name)}\n\nReason: ${callReasonMessage(result.reason)}`,
        { parse_mode: 'Markdown' },
      );
    }

    const row = await CallLog.findOne({ lead_id: lead._id, account_id: selection.account._id })
      .sort({ createdAt: -1 })
      .select('_id')
      .lean();
    const callIdLine = row ? `\n\`/calls ${String(row._id)}\`` : '';

    log.info(
      { lead_id: leadIdArg, provider_message_id: result.provider_message_id },
      '/call: call placed — passed the full pre-dial gauntlet',
    );
    return ctx.reply(
      `📞 *Call placed* — ${escapeMarkdownLegacy(lead.business_name)} (via \`${selection.account.account_key}\`)${callIdLine}`,
      { parse_mode: 'Markdown' },
    );
  });
}

function callUsage(): string {
  return (
    '*Usage*\n\n' +
    '`/call <lead_id>` — run the full pre-dial compliance gate (DND / call-window / ' +
    'suppression / per-lead cap / guard / daily cap) and place a voice call if every gate passes'
  );
}
