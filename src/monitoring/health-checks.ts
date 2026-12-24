import axios from 'axios';
import { config } from '../config/loader.js';
import { defaultBrand } from '../config/brand.js';
import { createLogger } from '../utils/logger.js';
import { sendToOperatorCritical } from '../telegram/bot.js';

const log = createLogger('health');

interface CheckState {
  consecutive_failures: number;
  last_status?: number;
  last_ok_at?: Date;
  last_alerted_at?: Date;
  /** True once the down alert for the CURRENT outage actually reached Telegram —
   *  until then, every failing tick retries it. */
  down_alert_delivered?: boolean;
}

const states = new Map<string, CheckState>();
const monitorTimers = new Set<NodeJS.Timeout>();

/**
 * Render a health-check target without credentials or query values. The full
 * URL is used for the HTTP request, but never for logs or Telegram alerts.
 */
export function redactHealthCheckUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    const queryKeys = [...new Set(parsed.searchParams.keys())];
    parsed.search = '';
    for (const key of queryKeys) parsed.searchParams.append(key, '[redacted]');
    return parsed.toString();
  } catch {
    // Config validation normally guarantees an absolute URL. Keep the fallback
    // conservative in case this helper is used before validation.
    return raw
      .replace(/\/\/[^/@\s]+@/g, '//[redacted]@')
      .replace(/\?.*?(?=#|$)/, '?[redacted]')
      .replace(/#.*$/, '');
  }
}

/**
 * Start the health monitor. Pings each URL from config.monitoring.health_checks
 * at its configured interval. After 3 consecutive failures, sends a Telegram alert.
 */
export function startHealthMonitor(): void {
  // Defensive restart semantics (useful for hot-test harnesses): never leave a
  // second set of intervals alive if this function is called twice.
  stopHealthMonitor();
  const checks = config().agent.monitoring.health_checks;
  if (!checks || checks.length === 0) {
    log.warn('No health checks configured');
    return;
  }

  const now = new Date();
  let scheduled = 0;
  let expired = 0;

  for (const check of checks) {
    // `expires_on` was parsed by the config schema but read by nothing, so an
    // entry that had aged out kept getting pinged and would page the operator as
    // "down" the moment its token/URL stopped resolving — a self-inflicted false
    // alarm the field exists precisely to prevent. (Live example: the
    // guided-demo entry carries a token that expires 2026-08-24.)
    if (isExpired(check.expires_on, now)) {
      expired++;
      log.warn(
        { url: redactHealthCheckUrl(check.url), expires_on: check.expires_on },
        'Health check has passed its expires_on — NOT scheduling it. Refresh the URL/token and update expires_on, or remove the entry.',
      );
      continue;
    }
    schedule(check.url, check.interval_min);
    scheduled++;
  }

  if (expired > 0) {
    // One consolidated startup nudge — silent on the happy path, and never a
    // recurring nag (this runs once per boot).
    void sendToOperatorCritical(
      defaultBrand(),
      `⚠️ *${expired} health check${expired === 1 ? '' : 's'} skipped — past \`expires_on\`*\n\n` +
        `They are no longer being monitored. Refresh the URL/token and bump \`expires_on\` in ` +
        `\`config/agent.yaml > monitoring.health_checks\`, or drop the entry.`,
    ).catch((err) => log.warn({ err: (err as Error).message }, 'Expired-health-check alert failed'));
  }

  log.info({ scheduled, expired, total: checks.length }, 'Health monitor started');
}

/** Stop every pending initial probe and recurring interval. */
export function stopHealthMonitor(): void {
  for (const timer of monitorTimers) clearTimeout(timer);
  monitorTimers.clear();
}

/**
 * True when `expires_on` is a valid date that is strictly in the past. An absent
 * or unparseable value returns false — fail OPEN, because dropping a check on a
 * typo'd date would silently stop monitoring a live product URL, which is the
 * worse failure of the two.
 */
export function isExpired(expiresOn: string | undefined, now: Date): boolean {
  if (!expiresOn) return false;
  const parsed = new Date(expiresOn);
  if (Number.isNaN(parsed.getTime())) {
    log.warn({ expires_on: expiresOn }, 'Unparseable expires_on on a health check — treating as not expired');
    return false;
  }
  return parsed.getTime() < now.getTime();
}

function schedule(url: string, intervalMin: number): void {
  // Stagger initial check by random fraction to avoid thundering herd
  const initialDelay = Math.random() * 30_000;
  const initialTimer = setTimeout(() => {
    monitorTimers.delete(initialTimer);
    void runCheck(url);
    const intervalTimer = setInterval(() => void runCheck(url), intervalMin * 60_000);
    monitorTimers.add(intervalTimer);
  }, initialDelay);
  monitorTimers.add(initialTimer);
}

async function runCheck(url: string): Promise<void> {
  const state = states.get(url) ?? { consecutive_failures: 0 };
  const safeUrl = redactHealthCheckUrl(url);
  try {
    const res = await axios.get(url, {
      timeout: 10_000,
      maxRedirects: 3,
      validateStatus: (s) => s < 500,
    });
    state.last_status = res.status;
    if (res.status >= 200 && res.status < 400) {
      if (state.consecutive_failures >= 3) {
        // Recovered
        await alertRecovery(url);
      }
      state.consecutive_failures = 0;
      state.down_alert_delivered = false;
      state.last_ok_at = new Date();
    } else {
      state.consecutive_failures += 1;
      log.warn({ url: safeUrl, status: res.status, consecutive: state.consecutive_failures }, 'Health check non-2xx');
    }
  } catch (err) {
    state.consecutive_failures += 1;
    // Axios/network error messages can echo the full target URL. Log only
    // coarse error identity and the already-redacted target.
    const error = err as Error & { code?: string };
    log.warn(
      { url: safeUrl, error_name: error.name, error_code: error.code, consecutive: state.consecutive_failures },
      'Health check error',
    );
  }

  // >= 3 with a delivered flag (was === 3, one shot): if the down alert itself
  // fails to send — plausible, since the same box/network just broke — retry it
  // on every subsequent failing tick instead of losing it for the whole outage.
  if (state.consecutive_failures >= 3 && !state.down_alert_delivered) {
    state.down_alert_delivered = await alertFailure(url, state);
  }

  states.set(url, state);
}

async function alertFailure(url: string, state: CheckState): Promise<boolean> {
  const message = `🚨 *Site Down Alert*\n\nURL: ${redactHealthCheckUrl(url)}\nLast status: ${state.last_status ?? 'no response'}\nLast OK: ${
    state.last_ok_at?.toISOString() ?? 'never'
  }\n\nSuggested checks: DNS, Railway/Render status, Cloudflare R2 access, container logs.`;
  const sent = await sendToOperatorCritical(defaultBrand(), message);
  if (sent) state.last_alerted_at = new Date();
  return sent;
}

async function alertRecovery(url: string): Promise<void> {
  await sendToOperatorCritical(defaultBrand(), `✅ *Recovered*\n\nURL: ${redactHealthCheckUrl(url)}\nBack to healthy.`);
}
