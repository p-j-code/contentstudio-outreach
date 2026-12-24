/**
 * Shared brand/account registry loader.
 *
 * The registry is a CROSS-REPO shared artifact (co-owned with the social poster) describing
 * which brands exist and which channel accounts belong to them. It lives on a
 * SECOND, external mount — `REGISTRY_DIR` (e.g. `~/acme/registry/`) — distinct
 * from the bundled `config/` that `loader.ts` reads. This module loads it,
 * validates every file with zod, exposes a typed singleton accessor, and watches
 * for hot edits.
 *
 * Two behaviours are deliberately asymmetric (this is the whole point of):
 *
 *   - BOOT LOAD is FAIL-LOUD. A registry file that fails to parse (bad YAML) or
 *     fails zod validation (typo / wrong type / missing required field) makes
 *     `loadRegistry()` THROW a typed `RegistryValidationError` naming the
 *     offending file. The boot wrapper (index.ts) catches it, logs file + path,
 *     and `process.exit(1)`. The agent must NOT start with a registry that would
 *     silently degrade brand routing to `undefined` later.
 *
 *   - RUNTIME WATCH-RELOAD is KEEP-PREVIOUS. A malformed hot edit while running is
 *     NON-fatal: log the error and retain the previous valid registry (mirrors
 *     `loader.ts`'s "Config reload failed — keeping previous version"). Don't
 *     crash a running agent over a bad save.
 *
 * THROW/EXIT SEPARATION: this module NEVER calls `process.exit` — it throws. The
 * `process.exit(1)` lives only in index.ts. That separation is what lets the unit
 * test assert the fatal path by catching the typed error WITHOUT killing the test
 * runner.
 *
 * SINGLE-BRAND SAFE: an absent / non-existent / empty `REGISTRY_DIR` yields an
 * empty `{ brands: [], accounts: [] }` registry and boot proceeds unchanged — the
 * current Acme-only (`defaultBrand()`) deployment needs no registry. Fail-loud
 * applies only when a file IS present and IS wrong.
 *
 * SCOPE: loader + validation + watch + fail-loud. SCOPE (
 * this file): `${ENV_VAR}` interpolation (`interpolateEnvVars`), the
 * `identifier → { brand, account_key }` reverse index, and
 * `brandForAccount()` / `accountForIdentifier()` — built on the seams
 * (`registry()` singleton + `onRegistryReload`). The `accounts.yaml`
 * reconcile (persisting the registry brand/identifier onto Mongo `Account`s)
 * lives in `account-selector.ts > syncAccountsFromYaml`, which reuses
 * `interpolateEnvVars` so interpolation has ONE home. The router
 * CONSUMES `brandForAccount`/`accountForIdentifier` to route inbound — the
 * routing itself is NOT built here.
 *
 * `RegistryAccount.identifier` is still STORED raw (it MAY contain `${...}`);
 * interpolation happens only at the reverse-index build + sync boundaries, so a
 * hot registry reload re-interpolates against the then-current `process.env`.
 */

import { existsSync, readFileSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { BRAND_SLUG_RE, defaultBrand } from './brand.js';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';
import { interpolateEnvVars } from '../utils/interpolate-env.js';

const log = createLogger('registry');

/**
 * PROVISIONAL D1 — the shared registry schema is an OPEN cross-repo contract
 * co-owned with the social poster. Keep it as this SINGLE declared constant so a frozen D1 that
 * differs is a one-line edit; everything below (load / validate / watch / expose)
 * is schema-shape-agnostic.
 *
 * - Brand slugs reuse `BRAND_SLUG_RE` (`^[a-z0-9-]+$`) from `brand.ts` so the
 *   registry agrees byte-for-byte with the runtime brand rule.
 * - `identifier` MAY contain `${ENV_VAR}` — it is validated as a raw string and
 *   is NOT interpolated here.
 * - Top-level `brands` / `accounts` default to `[]` so the registry may be split
 *   across files (e.g. one file with only `brands:`, another with only
 *   `accounts:`); each file validates independently and the loader concatenates
 *   them. The INNER fields stay required, so a typo'd account still fails loud.
 */
const RegistrySchema = z.object({
  brands: z
    .array(
      z.object({
        slug: z.string().regex(BRAND_SLUG_RE),
        name: z.string().optional(),
      }),
    )
    .default([]),
  accounts: z
    .array(
      z.object({
        account_key: z.string().min(1),
        brand: z.string().regex(BRAND_SLUG_RE),
        identifier: z.string().min(1), // MAY contain ${ENV_VAR} — NOT interpolated here
        use: z.array(z.enum(['posting', 'outbound'])).min(1),
        platform: z.string().min(1),
      }),
    )
    .default([]),
});

export type RegistryFile = z.infer<typeof RegistrySchema>;
export type RegistryBrand = RegistryFile['brands'][number];
export type RegistryAccount = RegistryFile['accounts'][number];

/** The merged, validated registry exposed to app code via `registry()`. */
export interface LoadedRegistry {
  brands: RegistryBrand[];
  accounts: RegistryAccount[];
}

/**
 * Typed error thrown when a registry file fails to parse or validate. Carries the
 * offending file path + the zod issues so the boot wrapper can tell the operator
 * exactly what to fix. This module THROWS this; it never `process.exit`s — the
 * exit lives in index.ts (throw/exit separation → testability).
 */
export class RegistryValidationError extends Error {
  readonly file: string;
  readonly issues?: z.ZodIssue[];

  constructor(file: string, message: string, issues?: z.ZodIssue[]) {
    super(`${message} (${file})`);
    this.name = 'RegistryValidationError';
    this.file = file;
    this.issues = issues;
  }
}

function emptyRegistry(): LoadedRegistry {
  return { brands: [], accounts: [] };
}

/**
 * Read + validate + merge every `*.yaml` in `dir`. Pure: it returns the registry
 * or THROWS `RegistryValidationError` (offending file + zod issues) on any
 * parse/validation failure. It does NOT touch the singleton.
 *
 * An absent/unconfigured dir is the explicit single-brand mode. A configured
 * path must exist, be readable, contain at least one yaml file, and contain at
 * least one brand or account. Anything else fails closed.
 */
function readRegistryDir(dir: string | undefined): LoadedRegistry {
  if (!dir) return emptyRegistry(); // REGISTRY_DIR absent → empty, boot proceeds
  if (!existsSync(dir)) {
    throw new RegistryValidationError(dir, 'Configured REGISTRY_DIR does not exist');
  }

  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith('.yaml'))
      .sort(); // deterministic merge order
  } catch (err) {
    throw new RegistryValidationError(
      dir,
      `Configured REGISTRY_DIR is not readable: ${(err as Error).message}`,
    );
  }

  if (files.length === 0) {
    throw new RegistryValidationError(dir, 'Configured REGISTRY_DIR contains no *.yaml files');
  }

  const merged = emptyRegistry();
  for (const file of files) {
    const path = join(dir, file);

    let raw: string;
    try {
      raw = readFileSync(path, 'utf-8');
    } catch (err) {
      throw new RegistryValidationError(path, `Failed to read registry file: ${(err as Error).message}`);
    }

    let parsed: unknown;
    try {
      // `?? {}` mirrors loader.ts — an empty file parses to `null`/`undefined`,
      // which we treat as an empty (no-op) registry file rather than a failure.
      parsed = parseYaml(raw) ?? {};
    } catch (err) {
      throw new RegistryValidationError(path, `Malformed YAML in registry file: ${(err as Error).message}`);
    }

    const result = RegistrySchema.safeParse(parsed);
    if (!result.success) {
      throw new RegistryValidationError(path, 'Registry file failed schema validation', result.error.issues);
    }

    merged.brands.push(...result.data.brands);
    merged.accounts.push(...result.data.accounts);
  }

  if (merged.brands.length === 0 && merged.accounts.length === 0) {
    throw new RegistryValidationError(dir, 'Configured registry contains no brands or accounts');
  }
  assertRegistryUniqueness(merged, dir);

  return merged;
}

/** Reject ambiguous merged registries before they become routing state. */
function assertRegistryUniqueness(reg: LoadedRegistry, source: string): void {
  const brandSlugs = new Map<string, number>();
  for (const [index, brand] of reg.brands.entries()) {
    const first = brandSlugs.get(brand.slug);
    if (first !== undefined) {
      throw new RegistryValidationError(
        source,
        `Duplicate brand slug "${brand.slug}" at merged positions ${first} and ${index}`,
      );
    }
    brandSlugs.set(brand.slug, index);
  }

  const accountKeys = new Map<string, number>();
  const rawIdentifiers = new Map<string, number>();
  const resolvedIdentifiers = new Map<string, { index: number; accountKey: string }>();
  for (const [index, account] of reg.accounts.entries()) {
    const firstKey = accountKeys.get(account.account_key);
    if (firstKey !== undefined) {
      throw new RegistryValidationError(
        source,
        `Duplicate account_key "${account.account_key}" at merged positions ${firstKey} and ${index}`,
      );
    }
    accountKeys.set(account.account_key, index);

    const firstRaw = rawIdentifiers.get(account.identifier);
    if (firstRaw !== undefined) {
      throw new RegistryValidationError(
        source,
        `Duplicate raw account identifier "${account.identifier}" at merged positions ${firstRaw} and ${index}`,
      );
    }
    rawIdentifiers.set(account.identifier, index);

    const resolved = interpolateEnvVars(account.identifier);
    // Missing-variable identifiers are not active yet. They remain covered by
    // raw duplicate checks and are re-evaluated on each successful reload.
    if (resolved.missing.length > 0) continue;
    const firstResolved = resolvedIdentifiers.get(resolved.value);
    if (firstResolved) {
      throw new RegistryValidationError(
        source,
        `Duplicate resolved account identifier "${resolved.value}" for account_key "${firstResolved.accountKey}" (position ${firstResolved.index}) and "${account.account_key}" (position ${index})`,
      );
    }
    resolvedIdentifiers.set(resolved.value, { index, accountKey: account.account_key });
  }
}

let instance: LoadedRegistry | null = null;
const listeners = new Set<() => void>();

/**
 * Load + validate the registry from `dir` (defaults to `REGISTRY_DIR`). On
 * success, populates the `registry()` singleton and returns the validated
 * registry. THROWS `RegistryValidationError` on any bad file (FAIL-LOUD AT BOOT).
 *
 * Takes an explicit `dir` so unit tests pass a tmp fixture dir (mirrors
 * `loadKb(brand, configDir)`). The throw — not a `process.exit` — is what lets
 * the test assert the fatal path by catching the typed error.
 */
export function loadRegistry(dir = env().REGISTRY_DIR): LoadedRegistry {
  const loaded = readRegistryDir(dir); // throws on a present-but-invalid file
  instance = loaded; // only reached on success → keep-previous holds on throw
  reverseIndex = null; // derived index is stale once `instance` is reassigned
  return loaded;
}

/**
 * Typed singleton accessor for app code (mirrors `config()`'s lazy `instance`
 * pattern). Populated by the boot `loadRegistry()`; lazily loads from the env dir
 * if accessed before boot.
 */
export function registry(): LoadedRegistry {
  if (!instance) instance = loadRegistry();
  return instance;
}

/**
 * enumerate the brands a per-brand cron should
 * iterate THIS tick. The set is the deduped, order-stable union of THREE sources:
 *
 *   1. `defaultBrand()` — ALWAYS first ⇒ an empty/absent registry collapses to
 *      `[defaultBrand()]`, so the single-brand (Acme-only) crons iterate
 *      exactly once and behave BYTE-IDENTICALLY to before the registry existed.
 *   2. `registry().brands[].slug` — the PRIMARY, registry-driven source. A brand
 *      ADDED to the registry is picked up on the NEXT cron tick because this is
 *      read FRESH from the singleton on every call (no memoization) — so a single
 *      repeatable cron per job suffices and NO cron re-registration is needed
 *      when the brand set changes (the whole point of).
 *   3. `dataDriven` — a per-cron LOSSLESS safety net. A brand that has DATA this
 *      period (spend for cost-rollup; active conversations for scoring) but isn't
 *      (yet) in the registry is still processed, so switching a cron's brand
 *      source from a raw `distinct()` to the registry drops NO cost/score data.
 *
 * Reads the registry singleton on every call so each tick sees the current list.
 * Empty/blank slugs (defensive) are skipped. Order: default, then registry order,
 * then data-driven order; first occurrence wins.
 */
export function enumerateBrands(dataDriven: readonly string[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (brand: string | undefined): void => {
    if (typeof brand !== 'string' || brand.length === 0 || seen.has(brand)) return;
    seen.add(brand);
    out.push(brand);
  };
  add(defaultBrand());
  for (const b of registry().brands) add(b.slug);
  for (const b of dataDriven) add(b);
  return out;
}

/**
 * Reload from `dir` and, on FAILURE, KEEP the previous registry (NON-fatal). This
 * is the runtime watch body, extracted so the keep-previous branch is unit-testable
 * without a live `watchFile`. Returns `true` if the registry was swapped, `false`
 * if a bad reload was rejected and the previous registry retained.
 *
 * Mirrors `loader.ts`'s watch try/catch: "Config reload failed — keeping previous
 * version". `readRegistryDir` throws before any state mutates, so on failure
 * `instance` is untouched.
 */
export function reloadRegistryFrom(dir: string | undefined): boolean {
  try {
    const reloaded = readRegistryDir(dir);
    instance = reloaded;
    log.info(
      { dir, brands: reloaded.brands.length, accounts: reloaded.accounts.length },
      'Registry reloaded',
    );
    for (const cb of listeners) {
      try {
        cb();
      } catch (err) {
        log.error({ err: (err as Error).message }, 'Registry reload listener failed');
      }
    }
    return true;
  } catch (err) {
    log.error(
      { err: (err as Error).message, dir },
      'Registry reload failed — keeping previous version',
    );
    return false;
  }
}

/**
 * Directory watchers are required here (rather than one `watchFile` per existing
 * yaml) so additions, deletions, and atomic directory/file replacement all cause
 * a whole-registry revalidation. A parent watcher survives replacement of the
 * registry mount itself and reattaches the child watcher when it reappears.
 */
let registryDirWatcher: FSWatcher | null = null;
let registryParentWatcher: FSWatcher | null = null;
let registryReloadTimer: ReturnType<typeof setTimeout> | null = null;
let registryWatchGeneration = 0;

function closeRegistryWatchHandles(): void {
  registryDirWatcher?.close();
  registryDirWatcher = null;
  registryParentWatcher?.close();
  registryParentWatcher = null;
  if (registryReloadTimer) clearTimeout(registryReloadTimer);
  registryReloadTimer = null;
}

/** Close all registry watch resources. Idempotent and useful during test shutdown. */
export function closeRegistryWatcher(): void {
  registryWatchGeneration += 1;
  closeRegistryWatchHandles();
}

export function watchRegistry(dir = env().REGISTRY_DIR): () => void {
  closeRegistryWatcher();
  if (!dir) return () => undefined;
  if (!existsSync(dir)) {
    throw new RegistryValidationError(dir, 'Cannot watch configured REGISTRY_DIR because it does not exist');
  }

  const generation = registryWatchGeneration;
  const parent = dirname(dir);
  const targetName = basename(dir);

  const scheduleReload = (): void => {
    if (generation !== registryWatchGeneration) return;
    if (registryReloadTimer) clearTimeout(registryReloadTimer);
    registryReloadTimer = setTimeout(() => {
      registryReloadTimer = null;
      if (generation === registryWatchGeneration) reloadRegistryFrom(dir);
    }, 100);
  };

  const attachDirectoryWatcher = (): void => {
    registryDirWatcher?.close();
    registryDirWatcher = null;
    if (!existsSync(dir) || generation !== registryWatchGeneration) return;
    try {
      const watcher = watch(dir, (_event, filename) => {
        const name = filename?.toString();
        if (name === undefined || name.endsWith('.yaml')) scheduleReload();
      });
      watcher.on('error', (err) => {
        log.error({ dir, err: err.message }, 'Registry directory watcher failed');
      });
      registryDirWatcher = watcher;
    } catch (err) {
      log.error({ dir, err: (err as Error).message }, 'Unable to attach registry directory watcher');
    }
  };

  attachDirectoryWatcher();
  try {
    const watcher = watch(parent, (_event, filename) => {
      const name = filename?.toString();
      if (name !== undefined && name !== targetName) return;
      attachDirectoryWatcher();
      scheduleReload();
    });
    watcher.on('error', (err) => {
      log.error({ parent, err: err.message }, 'Registry parent watcher failed');
    });
    registryParentWatcher = watcher;
  } catch (err) {
    closeRegistryWatchHandles();
    throw new RegistryValidationError(
      parent,
      `Unable to watch REGISTRY_DIR parent: ${(err as Error).message}`,
    );
  }

  return () => {
    if (generation === registryWatchGeneration) closeRegistryWatcher();
  };
}

/** Register a callback fired after a successful watch-reload (mirror `onReload`). */
export function onRegistryReload(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Test seam (mirror loader's `__setBrandOverlayForTest`): inject a registry
 * directly so unit tests can assert `registry()` resolution without a fixture dir.
 * ALSO invalidates the derived reverse index (below) so the next
 * `brandForAccount`/`accountForIdentifier` rebuilds against the injected registry
 * — mirrors what a real `onRegistryReload` does. ONLY for tests.
 */
export function __setRegistryForTest(reg: LoadedRegistry | null): void {
  if (reg) assertRegistryUniqueness(reg, '<test-registry>');
  instance = reg;
  reverseIndex = null;
}

// ============================================================================
// O0-2: ${ENV_VAR} interpolation + identifier→{brand,account_key}
// reverse index + brandForAccount(). Built on the seams above.
// ============================================================================

// `interpolateEnvVars` now lives in `src/utils/interpolate-env.ts` — a
// dependency-free module so `config/loader.ts` can also use it (for agent.yaml/
// overlay `${VAR}` values) without creating a
// loader.ts -> registry.ts -> brand.ts -> loader.ts import cycle. Re-exported
// here so existing consumers (`account-selector.ts`'s `syncAccountsFromYaml`)
// keep importing it from this module — still ONE home for the convention,
// just backed by a shared standalone implementation.
export { interpolateEnvVars } from '../utils/interpolate-env.js';

/** A reverse-index entry: the brand + account_key that own a receiving identifier. */
export interface AccountMapping {
  brand: string;
  account_key: string;
}

/**
 * Lazily-built reverse index: interpolated receiving `identifier` → owning
 * `{ brand, account_key }`. `null` = not yet built / invalidated. Rebuilt lazily
 * (like the `registry()` singleton) and invalidated on registry reload via
 * `onRegistryReload` below + on `__setRegistryForTest`.
 */
let reverseIndex: Map<string, AccountMapping> | null = null;

/**
 * Build the reverse index from the current registry's accounts, interpolating
 * each `identifier`. Accounts whose identifier references an UNSET var are
 * excluded (a `${...}` that can't resolve is not a real receiving id) and logged.
 * Duplicates are rejected at load/reload time. The defensive check here also
 * throws if callers somehow bypass those boundaries.
 */
function buildReverseIndex(): Map<string, AccountMapping> {
  const idx = new Map<string, AccountMapping>();
  for (const acct of registry().accounts) {
    const { value, missing } = interpolateEnvVars(acct.identifier);
    if (missing.length > 0) {
      log.warn(
        { account_key: acct.account_key, identifier: acct.identifier, missing },
        'Registry account identifier references unset env var(s) — excluded from the reverse index until the var is set (cannot match a real inbound)',
      );
      continue;
    }
    const existing = idx.get(value);
    if (existing) {
      throw new RegistryValidationError(
        '<registry-singleton>',
        `Duplicate resolved account identifier "${value}" for account_key "${existing.account_key}" and "${acct.account_key}"`,
      );
    }
    idx.set(value, { brand: acct.brand, account_key: acct.account_key });
  }
  return idx;
}

/** Lazy accessor mirroring `registry()` — builds the index once, reuses thereafter. */
function reverseIndexLazy(): Map<string, AccountMapping> {
  if (!reverseIndex) reverseIndex = buildReverseIndex();
  return reverseIndex;
}

/**
 * Full reverse lookup: the `{ brand, account_key }` that own `realId`, or
 * `undefined` if no configured account claims it. The router needs the
 * `account_key` to brand-scope `selectAccount`, so it's returned alongside the
 * brand (free — same lookup).
 *
 * Empty/absent registry ⇒ empty index ⇒ always `undefined` (single-brand
 * deployment has no mappings; everything resolves to `defaultBrand()` via
 * `brandForAccount`).
 */
export function accountForIdentifier(realId: string): AccountMapping | undefined {
  return reverseIndexLazy().get(realId);
}

/**
 * The brand that owns a receiving identifier. Returns the mapped brand for a
 * configured account, and `defaultBrand()` for an UNMAPPED id (NEVER
 * `undefined`, never drop the lead). Empty/absent registry ⇒ every id resolves to
 * `defaultBrand()`, so the current single-brand deployment is unchanged.
 *
 * This is the Mongo-free inbound hot-path lookup the router uses.
 */
export function brandForAccount(realId: string): string {
  return reverseIndexLazy().get(realId)?.brand ?? defaultBrand();
}

// Rebuild the reverse index on a hot registry reload (re-interpolates against the
// then-current process.env). Registered on the onRegistryReload seam;
// reloadRegistryFrom fires listeners only AFTER a successful swap, so keep-previous
// reloads leave the index intact.
onRegistryReload(() => {
  reverseIndex = null;
});
