import {
  existsSync,
  readFileSync,
  readdirSync,
  watch,
  watchFile,
  unwatchFile,
  type FSWatcher,
  type Stats,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import type { ZodTypeAny } from 'zod';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { interpolateEnvVars } from '../utils/interpolate-env.js';
import type {
  AgentConfig,
  AccountsConfig,
  ApprovalMatrix,
  CalendarConfig,
  BrandOverlay,
  BrandConfigView,
  BackupConfig,
} from './types.js';
import {
  ConfigValidationError,
  validateConfig,
  AgentConfigSchema,
  AgentConfigOverlaySchema,
  AccountsConfigSchema,
  ApprovalMatrixSchema,
  CalendarConfigSchema,
  ContactWhitelistSchema as ContactWhitelistZodSchema,
  BrandOverlaySchema,
  BackupConfigSchema,
  assertVoiceSelectorCanaryCap,
} from './schemas.js';

export { ConfigValidationError };

const log = createLogger('config');
const BRAND_CONFIG_SLUG_RE = /^[a-z0-9-]+$/;
const BRAND_OVERLAY_FILE_RE = /^agent\.([a-z0-9-]+)\.brand\.overlay\.yaml$/;

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = join(__dirname, '..', '..', 'config');

/**
 * Deep merge two plain objects. Arrays in `overlay` REPLACE base arrays
 * (don't try to be clever — overlays often want to fully replace lists).
 * Returns a new merged object.
 */
function deepMerge<T>(base: T, overlay: Partial<T>): T {
  if (overlay === null || overlay === undefined) return base;
  if (base === null || base === undefined) return overlay as T;
  if (Array.isArray(overlay)) return overlay as unknown as T;
  if (typeof base !== 'object' || typeof overlay !== 'object') return overlay as T;

  const out = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(overlay as Record<string, unknown>)) {
    // A YAML overlay is externally-authored config, not trusted code — `out[k]
    // = v` for k === '__proto__' would reassign `out`'s actual prototype
    // (object-literal bracket assignment, not an own property) rather than
    // merging a value. `constructor`/`prototype` are excluded for the same
    // class of reason. Silently skipped, never fatal — same posture as any
    // other overlay key the base schema doesn't recognize.
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const baseVal = (base as Record<string, unknown>)[k];
    if (baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal) && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = deepMerge(baseVal, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

/**
 * `${VAR}`-style interpolation for every string value in a parsed YAML config
 * (mirrors registry.ts's convention for account identifiers). Walks
 * objects/arrays recursively; a `${VAR}` referencing an unset/empty env var
 * expands to `''` and is logged (never left as a literal unresolved `${VAR}`
 * string, and never fatal — a config value is not as load-bearing as a
 * registry identifier's routing match). `external_docs.product_docs.git_url:
 * ${PRODUCT_DOCS_GIT_URL}` in agent.yaml is the one shipped example today.
 */
function interpolateYamlValues(value: unknown, filename: string, layer: string): unknown {
  if (typeof value === 'string') {
    const { value: interpolated, missing } = interpolateEnvVars(value);
    if (missing.length > 0) {
      log.warn(
        { file: filename, layer, missing },
        `Config value references unset env var(s) [${missing.join(', ')}] — interpolated to empty string`,
      );
    }
    return interpolated;
  }
  if (Array.isArray(value)) {
    return value.map((v) => interpolateYamlValues(v, filename, layer));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateYamlValues(v, filename, layer);
    }
    return out;
  }
  return value;
}

interface ContactWhitelist {
  whatsapp_numbers?: string[];
  instagram_handles?: string[];
  email_addresses?: string[];
  voice_numbers?: string[];
  sms_numbers?: string[];
  allow_any_internal_domain?: boolean;
}

// ── Whitelist matching helpers ───────────────────────────────────────────────
// The typed lists above say `string[]`, but YAML parses an unquoted
// `- +910000010001` as the NUMBER 910000010001 (YAML 1.2 core-schema int, '+'
// dropped), so at runtime an entry may be a number. Every helper coerces via
// String() first — entry quoting in the yaml files is a style choice, never a
// correctness requirement.

/**
 * Company-internal email domains cleared by `allow_any_internal_domain`.
 *
 * BOTH Acme domains are internal and both must be listed:
 *   - `acme.example` — product/marketing (docs.*, studio.*, the demo links).
 *   - `acme-mail.example`  — the outreach infra domain. `outreach.acme-mail.example` is the
 *                     REAL Resend-verified sending domain (EMAIL_FROM_COLD/WARM),
 *                     and `hooks.acme-mail.example` terminates the webhook tunnel.
 *
 * The `.in` entries were missing until this fix, so with an empty
 * `email_addresses:` list (as canary ships) NO address could clear the gate —
 * every canary email was whitelist-blocked with no error, i.e. a silent
 * zero-send. See
 */
const INTERNAL_EMAIL_DOMAINS = [
  '@outreach.acme.example',
  '@acme.example',
  '@outreach.acme-mail.example',
  '@acme-mail.example',
] as const;

/** Coerce a whitelist entry to a lowercase trimmed string. */
function entryStr(v: unknown): string {
  return String(v).toLowerCase().trim();
}

/** True when any entry is the '*' wildcard (safe on string or number entries). */
function hasWildcard(list: unknown[]): boolean {
  return list.some((v) => String(v).trim() === '*');
}

/**
 * Normalize a phone contact/entry to a bare `91XXXXXXXXXX` digit key so every
 * format in circulation matches: the stored E.164 `+91XXXXXXXXXX` contact,
 * entries written `+91 XXXXX XXXXX` / `XXXXXXXXXX` / `0XXXXXXXXXX`, and the
 * YAML-number form. Placeholders like `+91XXXXXXXXXX` normalize to `'91'`,
 * which can never equal a real >=10-digit key — fail-closed.
 */
function phoneKey(v: unknown): string {
  const digits = String(v).replace(/\D/g, '');
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0') && /^[6-9]/.test(digits[1] ?? '')) {
    return `91${digits.slice(1)}`;
  }
  return digits;
}

/** Phone-list membership with coercion + digit normalization on both sides. */
function phoneListAllows(list: unknown[], contact: string): boolean {
  if (hasWildcard(list)) return true;
  // Exact (lowercased, trimmed) match first — byte-preserves the pre-hardening
  // behavior, including test fixtures that whitelist a literal placeholder as
  // the contact itself. Real leads can never carry a placeholder number
  // (channel-validator normalizes to digits), so this adds no prod exposure.
  const exact = contact.toLowerCase().trim();
  if (exact.length > 0 && list.some((n) => entryStr(n) === exact)) return true;
  // Digit-normalized match — entry and contact reduced to a 91XXXXXXXXXX key.
  // Degenerate contacts ('' or a fragment) must never match a degenerate entry.
  const key = phoneKey(contact);
  if (key.length < 10) return false;
  return list.some((n) => phoneKey(n) === key);
}

/**
 * Count the phone entries in a whitelist that could ever match a real contact.
 *
 * The shipped whitelist files carry `+91XXXXXXXXXX` placeholders. `phoneKey()`
 * reduces those to `'91'` (2 digits), and `phoneListAllows` fails closed on any
 * key shorter than 10 — so a placeholder can never admit a real number. Counting
 * them in the boot log made an all-placeholder whitelist read `wa: 1`, which
 * looks like a live entry during exactly the go-live check where it matters.
 * A `'*'` wildcard IS effective (it admits everything), so it counts.
 *
 * Exported for tests. Phone lists only: `+91XXXXXXXXXX` is a deterministic
 * sentinel, whereas an email/handle placeholder (`founder@acme.example`)
 * is indistinguishable from a real address, so those keep a plain length.
 */
export function effectivePhoneEntryCount(list: unknown[] | undefined): number {
  if (!list) return 0;
  return list.filter((v) => String(v).trim() === '*' || phoneKey(v).length >= 10).length;
}

/**
 * Emit `<channel>_raw` only for phone lists where placeholders inflate the count,
 * so the boot log stays quiet on a clean whitelist and loud on a placeholder one.
 */
function placeholderCounts(wl: ContactWhitelist): Record<string, number> {
  const out: Record<string, number> = {};
  const pairs: Array<[string, unknown[] | undefined]> = [
    ['wa', wl.whatsapp_numbers],
    ['voice', wl.voice_numbers],
    ['sms', wl.sms_numbers],
  ];
  for (const [key, list] of pairs) {
    const raw = list?.length ?? 0;
    if (raw !== effectivePhoneEntryCount(list)) out[`${key}_raw`] = raw;
  }
  return out;
}

export class Config {
  private configDir: string;
  private _agent: AgentConfig;
  private _accounts: AccountsConfig;
  private _approvalMatrix: ApprovalMatrix;
  private _calendar: CalendarConfig;
  private _whitelist: ContactWhitelist;
  private _backup: BackupConfig;
  private listeners = new Set<() => void>();
  /** Memoized brand-overlaid views (reply hot path) — cleared on config reload. */
  private _brandViews = new Map<string, BrandConfigView>();
  /** Test-injected brand overlays (see `__setBrandOverlayForTest`) — bypass files. */
  private _brandOverlayOverrides = new Map<string, BrandOverlay>();
  private _watchedFiles = new Map<string, (curr: Stats, prev: Stats) => void>();
  private _rootWatcher: FSWatcher | null = null;
  private _overlayWatcher: FSWatcher | null = null;
  private _reloadTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Takes an explicit `configDir` (defaults to the real `config/`) so unit
   * tests can point a fresh instance at a tmp fixture dir (mirrors
   * `loadKb(brand, configDir)` / `loadRegistry(dir)`) without touching the
   * `config()` singleton or the real config files.
   */
  constructor(configDir: string = CONFIG_DIR) {
    this.configDir = configDir;
    const e = env();
    log.info({ agent_env: e.AGENT_ENV }, 'Loading config for environment');

    // 1. Load base configs — every one of these is REQUIRED (optional=false):
    // a missing/malformed file is a fatal boot error, not a silent {} default.
    const baseAgent = this.loadYaml<AgentConfig>('agent.yaml', false, AgentConfigSchema, 'base');
    this._accounts = this.loadYaml<AccountsConfig>('accounts.yaml', false, AccountsConfigSchema, 'accounts');
    this._approvalMatrix = this.loadYaml<ApprovalMatrix>(
      'approval_matrix.yaml',
      false,
      ApprovalMatrixSchema,
      'approval_matrix',
    );
    this._calendar = this.loadYaml<CalendarConfig>('calendar.yaml', false, CalendarConfigSchema, 'calendar');
    // The file is optional for historical compatibility, but backup execution
    // validates the effective section strictly before invoking either script.
    this._backup = this.loadYaml<BackupConfig>('backup.yaml', true, BackupConfigSchema, 'backup');

    // 2. Apply environment overlay — REQUIRED for the active env (fixes
    // the prior silent-{}-on-missing-file gap; per-brand overlays below stay
    // legitimately optional).
    const overlayPath = `overlays/agent.${e.AGENT_ENV}.overlay.yaml`;
    const overlay = this.loadYaml<Partial<AgentConfig>>(
      overlayPath,
      false,
      AgentConfigOverlaySchema,
      `overlay:${e.AGENT_ENV}`,
    );
    this._agent = deepMerge(baseAgent, overlay);
    log.info({ overlay: overlayPath }, 'Overlay applied');
    assertVoiceSelectorCanaryCap(
      this._agent.outreach?.voice?.selector_enabled,
      this._agent.outreach?.voice?.max_selector_calls_per_day,
      e.AGENT_ENV,
    );

    // 3. Load whitelist (no prod whitelist by design — prod = anyone). REQUIRED
    // for every non-prod active env — a missing whitelist file is fatal, same
    // reasoning as the overlay above (a silently-empty whitelist would look
    // identical to "everyone blocked", which is dangerously ambiguous at boot).
    if (e.AGENT_ENV === 'prod') {
      this._whitelist = {};
    } else {
      this._whitelist = this.loadYaml<ContactWhitelist>(
        `whitelist/contacts.${e.AGENT_ENV}.yaml`,
        false,
        ContactWhitelistZodSchema,
        `whitelist:${e.AGENT_ENV}`,
      );
      log.info(
        {
          env: e.AGENT_ENV,
          // Phone counts are EFFECTIVE (placeholder entries excluded) — see
          // effectivePhoneEntryCount. `*_raw` is emitted only where the two
          // differ, so an all-placeholder list reads `wa: 0, wa_raw: 1` instead
          // of the old misleading `wa: 1`.
          wa: effectivePhoneEntryCount(this._whitelist.whatsapp_numbers),
          ig: this._whitelist.instagram_handles?.length ?? 0,
          email: this._whitelist.email_addresses?.length ?? 0,
          voice: effectivePhoneEntryCount(this._whitelist.voice_numbers),
          sms: effectivePhoneEntryCount(this._whitelist.sms_numbers),
          ...placeholderCounts(this._whitelist),
        },
        'Whitelist loaded'
      );
    }

    log.info({ shadow_mode: this._agent.shadow_mode ?? false }, 'Configuration loaded successfully');
  }

  /**
   * Read + parse + zod-validate one config file. `optional=true` (per-brand
   * overlay only, per the) returns `{}` when the file is absent;
   * `optional=false` makes an absent file a fatal `ConfigValidationError`
   * naming the file + layer. A present-but-invalid file is ALWAYS fatal
   * (type/range violation), regardless of `optional`.
   */
  private loadYaml<T>(filename: string, optional: boolean, schema: ZodTypeAny, layer: string): T {
    const path = join(this.configDir, filename);
    if (!existsSync(path)) {
      if (optional) return validateConfig<T>({}, schema, filename, layer);
      throw new ConfigValidationError(filename, layer, `Required config file not found in ${this.configDir}`);
    }
    let raw: string;
    try {
      raw = readFileSync(path, 'utf-8');
    } catch (err) {
      log.error({ err, path }, 'Failed to load config file');
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = parseYaml(raw) ?? {};
    } catch (err) {
      throw new ConfigValidationError(filename, layer, `Malformed YAML: ${(err as Error).message}`);
    }
    // `accounts.yaml` is deliberately EXCLUDED from loader-level `${VAR}`
    // interpolation: its account identifiers (`phone_number_id` / `handle` /
    // `address`) are interpolated downstream by `account-selector.ts`'s
    // `resolveIdentifier` at syncAccountsFromYaml() time, which owns semantics
    // the loader can't reproduce — registry-authority reconciliation, reverse-
    // index exclusion of unset-var placeholders, the placeholder-vs-real
    // distinction (an unset `${VAR}` must fall back to the account_key, NOT an
    // empty string), and live-env resolution at sync time. Collapsing `${VAR}`
    // to '' here would erase that distinction and persist empty identifiers.
    if (filename !== 'accounts.yaml') {
      parsed = interpolateYamlValues(parsed, filename, layer);
    }
    return validateConfig<T>(parsed, schema, filename, layer);
  }

  get agent(): AgentConfig {
    return this._agent;
  }
  get accounts(): AccountsConfig {
    return this._accounts;
  }
  get approvalMatrix(): ApprovalMatrix {
    return this._approvalMatrix;
  }
  get calendar(): CalendarConfig {
    return this._calendar;
  }
  get whitelist(): ContactWhitelist {
    return this._whitelist;
  }
  get backup(): BackupConfig {
    return this._backup;
  }

  /**
   * Check whether a contact is allowed to receive messages in the current env.
   * Prod = always true. Non-prod = must be on whitelist.
   * The string "*" in any list acts as a wildcard (used by canary, since
   * canary uses shadow_mode for actual safety instead of whitelisting).
   *
   * Entries are coerced to strings before matching: YAML parses an unquoted
   * `- +910000010001` as the NUMBER 910000010001 (YAML 1.2 core-schema int, the
   * '+' dropped), and calling a string method on it would throw mid-guardSend —
   * one unquoted entry must never crash a whole channel's dispatch. Phone
   * channels additionally digit-normalize BOTH sides so `+91 XXXXX XXXXX`,
   * `XXXXXXXXXX`, and the YAML-number form all match the stored E.164 contact.
   *
   * `brand` is threaded from guardSend so the whitelist CAN become
   * brand-aware later without changing call sites. Today the whitelist is the
   * shared per-ENV safety floor (an env switch, not a per-brand rollout stage —
   * the per-brand levers are shadow_mode + pause), so matching is brand-agnostic;
   * the param is reserved for a future per-brand whitelist overlay.
   */
  isContactAllowed(
    channel: 'whatsapp' | 'instagram' | 'email' | 'voice' | 'sms',
    contact: string,
    _brand?: string,
  ): boolean {
    if (env().AGENT_ENV === 'prod') return true;
    const norm = contact.toLowerCase().trim();
    switch (channel) {
      case 'whatsapp':
        return phoneListAllows(this._whitelist.whatsapp_numbers ?? [], contact);
      case 'instagram': {
        const list = this._whitelist.instagram_handles ?? [];
        if (hasWildcard(list)) return true;
        // Strip a leading '@' from BOTH sides — an `@handle` whitelist entry
        // must match a bare-handle contact and vice versa.
        const bare = norm.replace(/^@/, '');
        if (list.some((h) => entryStr(h).replace(/^@/, '') === bare)) return true;
        // igsid-fallback: a lead resolved from a first-time IG
        // DM has no handle yet, so `contact` (orchestrator.ts's recipientForChannel)
        // may be a bare numeric IGSID rather than a handle — comparing it against
        // handle-format entries above always fails (deep-analysis finding). Digit-
        // normalize BOTH sides (mirrors phoneListAllows) so a quoted numeric
        // whitelist entry still matches the exact IGSID digit string even with
        // stray formatting; entries must be quoted in YAML (same "ALWAYS QUOTE"
        // convention as phone entries) to avoid unquoted-large-integer precision
        // loss.
        if (/^\d{6,}$/.test(bare)) {
          return list.some((h) => String(h).replace(/\D/g, '') === bare);
        }
        return false;
      }
      case 'email': {
        const list = this._whitelist.email_addresses ?? [];
        if (hasWildcard(list)) return true;
        if (this._whitelist.allow_any_internal_domain) {
          if (INTERNAL_EMAIL_DOMAINS.some((d) => norm.endsWith(d))) return true;
        }
        return list.some((e) => entryStr(e) === norm);
      }
      case 'voice':
        // closes the gap flagged in five consecutive phase ledgers
        // (63/66/67/68/69): genuinely the same coerce/normalize/'*'-wildcard
        // logic as whatsapp_numbers, just reading voice_numbers instead.
        return phoneListAllows(this._whitelist.voice_numbers ?? [], contact);
      case 'sms':
        // mirrors voice's phone-list gate exactly (same
        // coerce/normalize/'*'-wildcard logic), just reading sms_numbers.
        return phoneListAllows(this._whitelist.sms_numbers ?? [], contact);
    }
  }

  isShadowMode(): boolean {
    return this._agent.shadow_mode === true;
  }

  /**
   * Per-brand config view (per-brand config).
   *
   * Returns a brand-overlaid view of the config the synchronous hot-path helpers
   * read (`agent`, `approvalMatrix`, `isShadowMode()`). Precedence is
   * `base ∘ env ∘ brand`: the brand overlay is `deepMerge`d ON TOP of the
   * already env-resolved config, so a brand inherits every env setting and only
   * diffs the keys it overrides.
   *
   * With NO per-brand overlay (the common case) the view returns the base config
   * objects BY REFERENCE — a `defaultBrand()`-only deployment behaves identically
   * to today. Views are memoized per brand (this is the reply hot path); the
   * cache is cleared on any config reload (see `watch`).
   *
   * Takes a REQUIRED `brand` — callers pass `defaultBrand()` when brand is
   * absent. Importing `defaultBrand` here would create a `loader → brand →
   * loader` cycle (`brand.ts` already imports this module), so the default is
   * applied at the call sites, not here.
  */
  forBrand(brand: string): BrandConfigView {
    if (!BRAND_CONFIG_SLUG_RE.test(brand)) {
      throw new ConfigValidationError(
        `overlays/agent.${brand}.brand.overlay.yaml`,
        `brand-overlay:${brand}`,
        'Brand must match ^[a-z0-9-]+$',
      );
    }
    const cached = this._brandViews.get(brand);
    if (cached) return cached;

    const overlay =
      this._brandOverlayOverrides.get(brand) ??
      this.loadYaml<BrandOverlay>(
        `overlays/agent.${brand}.brand.overlay.yaml`,
        true,
        BrandOverlaySchema,
        `brand-overlay:${brand}`,
      );

    const view = this.buildBrandView(brand, overlay);
    this._brandViews.set(brand, view);
    return view;
  }

  private buildBrandView(brand: string, overlay: BrandOverlay): BrandConfigView {
    // An absent domain keeps the base reference — provably identical to today.
    const agent = overlay.agent ? deepMerge(this._agent, overlay.agent) : this._agent;
    const approvalMatrix = overlay.approval_matrix
      ? deepMerge(this._approvalMatrix, overlay.approval_matrix)
      : this._approvalMatrix;

    return {
      brand,
      agent,
      approvalMatrix,
      isShadowMode: () => agent.shadow_mode === true,
    };
  }

  watch(): () => void {
    this.closeWatchers();
    const e = env();
    const overlayPath = `overlays/agent.${e.AGENT_ENV}.overlay.yaml`;
    const files: Array<[string, () => void]> = [
      ['agent.yaml', () => this.reloadAgent(overlayPath)],
      [overlayPath, () => this.reloadAgent(overlayPath)],
      ['accounts.yaml', () => {
        this._accounts = this.loadYaml<AccountsConfig>('accounts.yaml', false, AccountsConfigSchema, 'accounts');
      }],
      ['approval_matrix.yaml', () => {
        this._approvalMatrix = this.loadYaml<ApprovalMatrix>(
          'approval_matrix.yaml',
          false,
          ApprovalMatrixSchema,
          'approval_matrix',
        );
      }],
      ['calendar.yaml', () => {
        this._calendar = this.loadYaml<CalendarConfig>('calendar.yaml', false, CalendarConfigSchema, 'calendar');
      }],
      ['backup.yaml', () => {
        this._backup = this.loadYaml<BackupConfig>('backup.yaml', true, BackupConfigSchema, 'backup');
      }],
    ];
    if (e.AGENT_ENV !== 'prod') {
      files.push([`whitelist/contacts.${e.AGENT_ENV}.yaml`, () => {
        this._whitelist = this.loadYaml<ContactWhitelist>(
          `whitelist/contacts.${e.AGENT_ENV}.yaml`,
          false,
          ContactWhitelistZodSchema,
          `whitelist:${e.AGENT_ENV}`,
        );
      }]);
    }

    const schedule = (key: string, reload: () => void): void => {
      const prior = this._reloadTimers.get(key);
      if (prior) clearTimeout(prior);
      const timer = setTimeout(() => {
        this._reloadTimers.delete(key);
        this.tryReload(key, reload);
      }, 100);
      this._reloadTimers.set(key, timer);
    };

    for (const [filename, reload] of files) {
      const path = join(this.configDir, filename);
      if (!existsSync(path)) continue;
      const listener = (): void => schedule(filename, reload);
      watchFile(path, { interval: 2000, persistent: false }, listener);
      this._watchedFiles.set(path, listener);
    }

    const validateAllBrandOverlays = (): void => {
      // The required environment overlay is the canary for an atomic overlays/
      // directory replacement. If the directory vanished or is only partly
      // copied, this throws before the prior brand views are invalidated.
      this.loadYaml<Partial<AgentConfig>>(
        overlayPath,
        false,
        AgentConfigOverlaySchema,
        `overlay:${e.AGENT_ENV}`,
      );
      const overlaysDir = join(this.configDir, 'overlays');
      for (const file of readdirSync(overlaysDir).sort()) {
        const match = BRAND_OVERLAY_FILE_RE.exec(file);
        if (!match?.[1]) continue;
        this.loadYaml<BrandOverlay>(
          `overlays/${file}`,
          false,
          BrandOverlaySchema,
          `brand-overlay:${match[1]}`,
        );
      }
    };

    const attachOverlayWatcher = (): void => {
      this._overlayWatcher?.close();
      this._overlayWatcher = null;
      const overlaysDir = join(this.configDir, 'overlays');
      if (!existsSync(overlaysDir)) return;
      try {
        const watcher = watch(overlaysDir, (_event, filename) => {
          const name = filename?.toString();
          if (name === undefined) {
            schedule('overlays', validateAllBrandOverlays);
            return;
          }
          const match = BRAND_OVERLAY_FILE_RE.exec(name);
          if (!match?.[1]) return;
          const brand = match[1];
          const relativePath = `overlays/${name}`;
          schedule(relativePath, () => {
            // optional=true deliberately makes deletion a valid reload to the
            // inherited base view; a malformed replacement throws and keeps the
            // previously memoized view.
            this.loadYaml<BrandOverlay>(
              relativePath,
              true,
              BrandOverlaySchema,
              `brand-overlay:${brand}`,
            );
          });
        });
        watcher.on('error', (err) => {
          log.error({ dir: overlaysDir, err: err.message }, 'Brand-overlay directory watcher failed');
        });
        watcher.unref();
        this._overlayWatcher = watcher;
      } catch (err) {
        log.error(
          { dir: overlaysDir, err: (err as Error).message },
          'Unable to attach brand-overlay directory watcher',
        );
      }
    };

    attachOverlayWatcher();
    const rootReloaders = new Map(files.filter(([filename]) => !filename.includes('/')));
    try {
      const watcher = watch(this.configDir, (_event, filename) => {
        const name = filename?.toString();
        if (name === undefined || name === 'overlays') {
          attachOverlayWatcher();
          schedule('overlays', validateAllBrandOverlays);
        }
        if (name !== undefined) {
          const reload = rootReloaders.get(name);
          if (reload) schedule(name, reload);
        }
      });
      watcher.on('error', (err) => {
        log.error({ dir: this.configDir, err: err.message }, 'Config directory watcher failed');
      });
      watcher.unref();
      this._rootWatcher = watcher;
    } catch (err) {
      log.error(
        { dir: this.configDir, err: (err as Error).message },
        'Unable to attach config directory watcher',
      );
    }

    return () => this.closeWatchers();
  }

  /** Idempotently release all file/directory watchers and debounce timers. */
  closeWatchers(): void {
    for (const [path, listener] of this._watchedFiles) unwatchFile(path, listener);
    this._watchedFiles.clear();
    this._rootWatcher?.close();
    this._rootWatcher = null;
    this._overlayWatcher?.close();
    this._overlayWatcher = null;
    for (const timer of this._reloadTimers.values()) clearTimeout(timer);
    this._reloadTimers.clear();
  }

  /**
   * Try a hot-reload; on ANY failure (bad YAML, schema violation, file
   * removed) log and keep the previous config — never crash the running
   * process. Extracted from the `watchFile` callback so it's directly
   * unit-testable (see `__reloadAgentForTest`) without waiting on
   * `watchFile`'s poll interval. Returns `true` if the reload swapped in new
   * config, `false` if it was rejected and the previous config was kept.
   */
  private tryReload(filename: string, reload: () => void): boolean {
    try {
      reload();
      // Brand views derive from the (now-reloaded) base/env config — drop
      // them so the next forBrand() rebuilds against fresh values.
      this._brandViews.clear();
      log.info({ file: filename }, 'Config file reloaded');
      for (const cb of this.listeners) {
        try {
          cb();
        } catch (err) {
          log.error({ err: (err as Error).message }, 'Config reload listener failed');
        }
      }
      return true;
    } catch (err) {
      log.error({ err, file: filename }, 'Config reload failed — keeping previous version');
      return false;
    }
  }

  private reloadAgent(overlayPath: string): void {
    const base = this.loadYaml<AgentConfig>('agent.yaml', false, AgentConfigSchema, 'base');
    const overlay = this.loadYaml<Partial<AgentConfig>>(
      overlayPath,
      false,
      AgentConfigOverlaySchema,
      `overlay:${env().AGENT_ENV}`,
    );
    const merged = deepMerge(base, overlay);
    // Same FATAL gate the constructor runs — tryReload's try/catch (the only
    // caller of reloadAgent) turns a violation here into a keep-previous-config
    // rejection, never a crash, exactly like any other bad hot-reload.
    assertVoiceSelectorCanaryCap(
      merged.outreach?.voice?.selector_enabled,
      merged.outreach?.voice?.max_selector_calls_per_day,
      env().AGENT_ENV,
    );
    this._agent = merged;
  }

  onReload(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /**
   * Test seam — exercises the EXACT hot-reload try/catch/keep-previous
   * code path `watch()`'s `watchFile` callback runs for agent.yaml/overlay,
   * without waiting on `watchFile`'s 2s poll interval. Returns `true` if the
   * reload swapped in new config, `false` if a bad reload was rejected and the
   * previous `agent` config was kept (log.error fires either way — see
   * `tryReload`). Test-only — never call from production code.
   */
  __reloadAgentForTest(): boolean {
    const overlayPath = `overlays/agent.${env().AGENT_ENV}.overlay.yaml`;
    return this.tryReload('agent.yaml', () => this.reloadAgent(overlayPath));
  }

  /**
   * Test seam: inject a brand overlay WITHOUT a fixture file, so unit
   * tests assert per-brand resolution through this singleton. Mirrors
   * `__setOverrideCacheForTest` in approval-overrides.ts. Drops any memoized view
   * for the brand so the next `forBrand(brand)` rebuilds from the injected overlay.
   */
  __setBrandOverlayForTest(brand: string, overlay: BrandOverlay): void {
    this._brandOverlayOverrides.set(brand, overlay);
    this._brandViews.delete(brand);
  }

  /**
   * Test seam (go-live) — deep-merge a patch into the base agent config
   * WITHOUT a fixture overlay file, so unit tests can deterministically
   * exercise config-driven thresholds (e.g. discovery.cost_cap_inr_per_run)
   * without a real key/network call. Mirrors `__setBrandOverlayForTest` above,
   * but patches the base `_agent` (what `config().agent.*` reads) rather than
   * a per-brand view. Test-only — never call from production code.
   */
  __setAgentOverrideForTest(patch: Partial<AgentConfig>): void {
    this._agent = deepMerge(this._agent, patch);
    this._brandViews.clear();
  }

  /**
   * Test seam — deep-merge a patch into the contact whitelist
   * WITHOUT a fixture file, so unit tests can exercise `isContactAllowed()`
   * against a deterministic list (e.g. proving a number IS/ISN'T whitelisted,
   * or that canary's voice_numbers ships empty by design — see
   * contacts.canary.yaml) without editing the real
   * `config/whitelist/contacts.<env>.yaml`. Mirrors `__setAgentOverrideForTest`
   * above. Test-only — never call from production code.
   */
  __setWhitelistOverrideForTest(patch: Partial<ContactWhitelist>): void {
    this._whitelist = deepMerge(this._whitelist, patch);
  }
}

let instance: Config | null = null;
export function config(): Config {
  if (!instance) instance = new Config();
  return instance;
}

// Test-only export — mirrors lead-csv-upload-handler.ts's _formatSummaryForTest.
export { deepMerge as __deepMergeForTest };
