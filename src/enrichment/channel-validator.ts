/**
 * Channel validator enrichment provider (`channel_validator`).
 *
 * Stops outreach burning effort on uncontactable leads. Validates each channel
 * cheaply (no AI):
 *   - WhatsApp/phone: Indian E.164 sanity (+91 + 10 digits, leading 6–9).
 *   - Website: one timeout-bounded GET; non-2xx/unreachable → dead_website.
 *   - Email: RFC-ish format check.
 *   - Instagram: "present" if discovery captured followers / a handle.
 *
 * Writes a `contactable` signal (≥1 working channel) and a structured
 * enrichment_data.channel_validation blob the outreach-readiness gate (#6)
 * consumes. Runs after web_research (which may have added an email/site) and
 * before the ICP scorer.
 */

import type {
  EnrichmentProvider,
  EnrichmentResult,
  LeadEnrichment,
  LeadHydrated,
} from './types.js';
import { config } from '../config/loader.js';
import { createLogger } from '../utils/logger.js';
import { normalizeUrl, checkHostnameSafe } from './url-guard.js';

const log = createLogger('enrichment:channel-validator');

let webFetch: typeof fetch = fetch;
export function __setValidatorFetch(f: typeof fetch): void {
  webFetch = f;
}

const FETCH_TIMEOUT_MS = 7000;

interface ChannelValidation {
  phone_valid: boolean;
  whatsapp_number?: string;
  website_status: 'ok' | 'dead' | 'none';
  email_valid: boolean;
  ig_present: boolean;
  contactable: boolean;
  checked_at: string;
}

export const channelValidatorProvider: EnrichmentProvider = {
  name: 'channel_validator',

  applicable(lead: LeadHydrated): boolean {
    if (config().agent.enrichment?.channel_validation?.enabled === false) return false;
    const ch = (lead.channels ?? {}) as Record<string, unknown>;
    return Boolean(ch.whatsapp || ch.instagram || ch.email || ch.website);
  },

  async enrich(lead: LeadHydrated): Promise<EnrichmentResult> {
    const ch = (lead.channels ?? {}) as {
      whatsapp?: { number?: string };
      instagram?: { handle?: string; followers?: number };
      email?: { address?: string };
      website?: string;
    };

    const phone = ch.whatsapp?.number;
    const phone_valid = phone ? isValidIndianPhone(phone) : false;

    const email = ch.email?.address;
    const email_valid = email ? isValidEmail(email) : false;

    const ig_present = Boolean(ch.instagram?.handle);

    let website_status: ChannelValidation['website_status'] = 'none';
    if (ch.website && config().agent.enrichment?.channel_validation?.check_website !== false) {
      website_status = (await isReachable(ch.website)) ? 'ok' : 'dead';
    }

    // A reachable website is a research signal, not a dispatchable channel —
    // channel-selector's ChannelKind is whatsapp|instagram|email only, so a
    // website-only lead marked "contactable" would pass outreach-readiness and
    // then have zero eligible channels at dispatch. Only an
    // actual send channel counts.
    const contactable = phone_valid || email_valid || ig_present;

    const validation: ChannelValidation = {
      phone_valid,
      ...(phone && phone_valid ? { whatsapp_number: normalizePhone(phone) } : {}),
      website_status,
      email_valid,
      ig_present,
      contactable,
      checked_at: new Date().toISOString(),
    };

    const updates: LeadEnrichment = {
      signals: { contactable },
      enrichment_data: { channel_validation: validation },
    };
    // Mark a valid WhatsApp number as format-verified (not opt-in — that's separate).
    if (phone && phone_valid) {
      updates.channels = { whatsapp: { number: normalizePhone(phone), verified: true } };
    }

    log.info(
      { lead_id: String(lead._id), phone_valid, website_status, email_valid, ig_present, contactable },
      'Channel validation complete',
    );
    return { provider: this.name, ok: true, updates };
  },
};

// ============================================================
// Validators
// ============================================================
export function isValidIndianPhone(raw: string): boolean {
  const digits = raw.replace(/[^\d]/g, '');
  // +91 XXXXXXXXXX  OR  XXXXXXXXXX (10 digits, leading 6-9)
  if (digits.length === 12 && digits.startsWith('91')) return /^[6-9]\d{9}$/.test(digits.slice(2));
  if (digits.length === 10) return /^[6-9]\d{9}$/.test(digits);
  return false;
}

export function normalizePhone(raw: string): string {
  const digits = raw.replace(/[^\d]/g, '');
  const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  return `+91${ten}`;
}

export function isValidEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(raw.trim());
}

// Export for direct testing.
export async function isReachable(rawUrl: string): Promise<boolean> {
  // Apply the shared SSRF guard: validates scheme, blocks private/loopback/internal hosts.
  const url = normalizeUrl(rawUrl);
  if (!url) return false;

  // DNS pre-resolution check — catches public hostnames resolving to private IPs.
  const hostname = new URL(url).hostname;
  if (!await checkHostnameSafe(hostname)) return false;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await webFetch(url, {
      method: 'GET',
      redirect: 'manual',   // Never follow redirects — prevents redirect-to-private-IP attacks.
      signal: controller.signal,
      headers: { 'user-agent': 'ContentStudioOutreach/1.0 (+https://acme.example)' },
    });
    // A 3xx means the site is alive (it responded and redirected).
    // We do not follow the redirect, so the redirect target is never fetched.
    // Treat 2xx and 3xx as "reachable"; 4xx/5xx/timeout = dead.
    if (res.status === 0) return false; // fetch: opaqueredirect on redirect:'manual'
    return res.ok || (res.status >= 300 && res.status < 400);
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}
