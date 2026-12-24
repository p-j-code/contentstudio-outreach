/**
 * Reconcile job — the backstop for missed webhooks.
 *
 * Polls Meta as source of truth and overwrites platform_state, alerting on any
 * divergence (via the shared apply+alert step). Runs hourly off the existing
 * scheduler (a `maintenance` kind), and on demand for a single template when
 * canSend hits an unknown template (cold start).
 *
 * Live HTTP only in prod (or when shadow_in_nonprod=false). In non-prod shadow
 * it no-ops so dev/test never calls Meta. fetch is injectable for tests.
 */

import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { config } from '../config/loader.js';
import { applyPhoneNumber, applyTemplate, applyWaba } from './apply.js';
import { platformMonitorConfig, primaryPhoneNumberId, wabaId } from './config.js';

const log = createLogger('platform-monitor:reconcile');

const GRAPH_BASE = 'https://graph.facebook.com';
const DEFAULT_API_VERSION = 'v21.0';
const TIMEOUT_MS = 15000;

// Test seam (mirrors __setWhatsAppFetch).
let rcFetch: typeof fetch = fetch;
export function __setReconcileFetch(f: typeof fetch): void {
  rcFetch = f;
}

function apiVersion(): string {
  return config().agent.outreach?.whatsapp?.api_version ?? DEFAULT_API_VERSION;
}

function liveAllowed(): boolean {
  const cfg = platformMonitorConfig();
  if (!cfg.enabled) return false;
  if (cfg.shadowInNonprod && env().AGENT_ENV !== 'prod') return false;
  if (!env().WHATSAPP_ACCESS_TOKEN) {
    log.warn('WHATSAPP_ACCESS_TOKEN not set — reconcile cannot poll Meta');
    return false;
  }
  return true;
}

async function graphGet<T>(path: string): Promise<T | null> {
  const token = env().WHATSAPP_ACCESS_TOKEN;
  const url = `${GRAPH_BASE}/${apiVersion()}/${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await rcFetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      log.warn({ path, status: res.status, err: (json as { error?: { message?: string } })?.error?.message }, 'graph GET failed');
      return null;
    }
    return json as T;
  } catch (err) {
    log.warn({ path, err: (err as Error).message }, 'graph GET threw');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function qualityFrom(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.toUpperCase();
  if (raw && typeof raw === 'object' && 'score' in raw) {
    const s = (raw as { score?: unknown }).score;
    if (typeof s === 'string') return s.toUpperCase();
  }
  return undefined;
}

export interface ReconcileSummary {
  ok: boolean;
  skipped?: string;
  templates: number;
  numbers: number;
  waba: number;
  divergences: number;
}

interface TemplateRow {
  name?: string;
  language?: string;
  status?: string;
  category?: string;
  quality_score?: unknown;
  components?: unknown;
}

export async function runReconcile(): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { ok: true, templates: 0, numbers: 0, waba: 0, divergences: 0 };
  if (!liveAllowed()) {
    log.info('Reconcile skipped (disabled or non-prod shadow)');
    return { ...summary, ok: true, skipped: 'shadow_or_disabled' };
  }
  const now = new Date();
  const wid = wabaId();
  const pnid = primaryPhoneNumberId();

  // 1. Templates
  if (wid) {
    const tpl = await graphGet<{ data?: TemplateRow[] }>(
      `${wid}/message_templates?fields=name,status,category,language,quality_score,components&limit=200`,
    );
    for (const row of tpl?.data ?? []) {
      if (!row.name) continue;
      summary.templates++;
      const changed = await applyTemplate(
        {
          name: row.name,
          language: row.language ?? 'en',
          status: row.status?.toUpperCase(),
          category: row.category?.toUpperCase(),
          quality_rating: qualityFrom(row.quality_score),
          components: row.components,
        },
        now,
        'reconcile',
      );
      if (changed) summary.divergences++;
    }
  } else {
    log.warn('No WABA id (WHATSAPP_BUSINESS_ACCOUNT_ID) — skipping template reconcile');
  }

  // 2. Primary phone number
  if (pnid) {
    const num = await graphGet<{
      quality_rating?: string;
      messaging_limit_tier?: string;
      status?: string;
      name_status?: string;
    }>(`${pnid}?fields=quality_rating,messaging_limit_tier,status,name_status,throughput`);
    if (num) {
      summary.numbers++;
      const changed = await applyPhoneNumber(
        {
          phone_number_id: pnid,
          quality_rating: num.quality_rating?.toUpperCase(),
          messaging_limit_tier: num.messaging_limit_tier?.toUpperCase(),
          number_status: num.status?.toUpperCase(),
          name_status: num.name_status?.toUpperCase(),
        },
        now,
        'reconcile',
      );
      if (changed) summary.divergences++;
    }
  }

  // 3. WABA review status
  if (wid) {
    const waba = await graphGet<{ account_review_status?: string }>(`${wid}?fields=account_review_status`);
    if (waba) {
      summary.waba++;
      const changed = await applyWaba(
        { waba_id: wid, account_review_status: waba.account_review_status?.toUpperCase() },
        now,
        'reconcile',
      );
      if (changed) summary.divergences++;
    }
  }

  log.info(summary, 'Reconcile complete');
  return summary;
}

/** On-demand reconcile of a single template (cold start before first send). */
export async function reconcileSingleTemplate(name: string, language: string): Promise<boolean> {
  if (!liveAllowed()) return false;
  const wid = wabaId();
  if (!wid) return false;
  const tpl = await graphGet<{ data?: TemplateRow[] }>(
    `${wid}/message_templates?fields=name,status,category,language,quality_score,components&name=${encodeURIComponent(name)}`,
  );
  const row = (tpl?.data ?? []).find(
    (r) => r.name === name && (r.language ?? 'en') === language,
  );
  if (!row) {
    log.warn({ name, language }, 'On-demand reconcile: template not found at Meta');
    return false;
  }
  await applyTemplate(
    {
      name: row.name!,
      language: row.language ?? 'en',
      status: row.status?.toUpperCase(),
      category: row.category?.toUpperCase(),
      quality_rating: qualityFrom(row.quality_score),
      components: row.components,
    },
    new Date(),
    'reconcile',
  );
  return true;
}
