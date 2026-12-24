#!/usr/bin/env node
/**
 * Ops migration backfill a `brand` field onto every existing document
 * across the brand-scoped collections (NON-DESTRUCTIVE half of).
 *
 * WHY THIS SCRIPT EXISTS:
 *   O2 adds `{ brand, ... }` compound *unique* indexes to these models. If those
 *   uniques are built against un-branded rows they throw `E11000` on every
 *   un-branded doc (or silently keep the stale single-field unique index). So
 *   this script backfills `brand` first, drops the stale single-field uniques,
 *   and THEN — in apply mode only — builds the new compound + brand-fronted
 *   indexes itself (buildBrandIndexes). With non-local autoIndex OFF (see
 *   connectMongo in db/mongo.ts), boot no longer builds these; this migration is
 *   the single place they get created in non-local envs.
 *
 *   LOAD-BEARING ORDER — do not reorder:
 *     1. backfill `brand` on all rows        ← the backfill loop (migrateAddBrand)
 *     2. drop stale single-field unique idx   ← the drop loop, immediately AFTER
 *                                                the backfill loop inside
 *                                                migrateAddBrand
 *     3. build new compound + brand-fronted   ← buildBrandIndexes(), called from
 *        indexes (apply mode only)              main() AFTER (1)+(2)+self-check
 *
 *   Steps (1) and (2) live inside `migrateAddBrand` (drop existence-guarded; the
 *   `Account.account_key_1` drop is additionally gated behind
 *   `--drop-account-key`). Reordering (2) before (1) reintroduces the E11000 risk
 *   this script exists to prevent. Step (3) is deliberately OUTSIDE
 *   migrateAddBrand — it runs `syncIndexes()` over branded data only, from
 *   main()'s apply path, so the pure backfill+drops function stays free of any
 *   index *creation* (the memory-server test drives it directly against
 *   schema-invalid seed docs that would E11000 on a unique build).
 *
 * PROPERTIES:
 *   - Idempotent + safe to re-run (run by hand once per env at O2 deploy time):
 *     a re-run finds already-dropped indexes absent and records skipped-absent;
 *     a re-run of the index build is a no-op (syncIndexes is declarative).
 *   - Fresh/empty-DB safe: an absent collection makes `coll.indexes()` throw
 *     NamespaceNotFound (code 26); that entry is recorded skipped-absent and the
 *     run continues rather than aborting.
 *   - Dry-run first: `--dry-run` reports per-collection counts AND the
 *     index-drop actions it WOULD take, with ZERO writes / ZERO dropIndex calls
 *     and ZERO index builds (buildBrandIndexes is skipped in dry-run).
 *   - Brand is resolved + validated BEFORE any DB connection, so a bad
 *     invocation never touches Mongo.
 *   - Post-apply self-check re-counts un-branded docs across all collections.
 *
 * Usage:
 *   node dist/scripts/migrate-add-brand.js --brand=<slug>             # apply
 *   node dist/scripts/migrate-add-brand.js --brand=<slug> --dry-run   # report only
 *   node dist/scripts/migrate-add-brand.js --brand=<slug> \
 *        --drop-account-key                                           # also drop account_key_1
 *   DEFAULT_BRAND=<slug> node dist/scripts/migrate-add-brand.js       # env fallback
 */

import mongoose, { type Collection } from 'mongoose';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { createLogger } from '../utils/logger.js';

import { Lead } from '../db/models/lead.js';
import { Conversation } from '../db/models/conversation.js';
import { Message } from '../db/models/message.js';
import { Account } from '../db/models/account.js';
import { AiCallLog } from '../db/models/ai-call-log.js';
import { DailyCostRollup } from '../db/models/daily-cost-rollup.js';
import { ConversationScore } from '../db/models/conversation-score.js';
import { VariantStats } from '../db/models/variant-stats.js';
import { OpenerVariant } from '../db/models/opener-variant.js';
import { DiscoveryRun } from '../db/models/discovery-run.js';
import { DocsEmbedding } from '../db/models/docs-embedding.js';
import { DocsSyncRun } from '../db/models/docs-sync-run.js';
import { ContentPost } from '../db/models/content-post.js';
import { ApprovalOverride } from '../db/models/approval-override.js';
import { ConversationTrace } from '../db/models/conversation-trace.js';
import { OutreachSequence } from '../db/models/outreach-sequence.js';
import { CallLog } from '../db/models/call-log.js';
import { Proposal } from '../db/models/proposal.js';
import { EvalRun } from '../db/models/eval-run.js';
import { BanditCredit } from '../db/models/bandit-credit.js';
import { PlatformState } from '../db/models/platform-state.js';
import { EmailSuppression } from '../db/models/email-suppression.js';
import { PhoneSuppression } from '../db/models/phone-suppression.js';
import { DiscoveryCandidate } from '../db/models/discovery-candidate.js';
import { PendingDecision } from '../db/models/pending-decision.js';
import { ParkedInbound } from '../db/models/parked-inbound.js';
import { Contact } from '../db/models/contact.js';
import { DeliveryAttempt } from '../db/models/delivery-attempt.js';
import { VoiceAttemptBudget } from '../db/models/voice-attempt-budget.js';
import { DocsViewReceipt } from '../db/models/docs-view-receipt.js';
import { ChannelSendCounter } from '../db/models/channel-send-counter.js';
import { BackupRun } from '../db/models/backup-run.js';

const log = createLogger('migrate:brand');

/**
 * Brand slug rule (plan default per `open_decisions_parameterized
 * .default_brand_validation`, still a [NEEDS USER INPUT] open question —
 * implemented as the safe default). Lowercase letters, digits, hyphens; at
 * least one char. This value becomes a permanent index key, so it is
 * validated at the boundary. NO specific brand literal is hardcoded anywhere.
 */
const BRAND_SLUG_RE = /^[a-z0-9-]+$/;

/**
 * The brand-scoped collections (13 as of O4 — grows as new brand-scoped models
 * land), in the canonical order. Held as one extensible `const` array so the
 * index-drop, post-state self-check, AND the apply-mode index build
 * (buildBrandIndexes) reuse the exact same list. Typed structurally on
 * `.collection` + `.syncIndexes()` — the backfill/drop steps touch the raw driver
 * handle and the build step calls the Mongoose model's `syncIndexes()`, which lets
 * the differently-typed Mongoose models share one array without `any` and without
 * fighting `Model<T>`'s invariance. Schema-level
 * `brand` field/index defs are the models' job; the backfill/drop steps operate
 * on the raw collection regardless of schema state.
 */
interface BrandCollection {
  label: string;
  model: {
    collection: Collection;
    /** Mongoose `Model.syncIndexes()` — builds missing schema indexes, prunes
     *  non-schema ones, and returns the names it dropped. */
    syncIndexes(): Promise<string[]>;
    /** Build declared indexes without pruning legacy ones. Used for Account's
     * staged global→brand-local uniqueness transition. */
    createIndexes(): Promise<void>;
  };
}

const BRAND_COLLECTIONS: ReadonlyArray<BrandCollection> = [
  { label: 'Lead', model: Lead },
  { label: 'Conversation', model: Conversation },
  { label: 'Message', model: Message },
  { label: 'Account', model: Account },
  { label: 'AiCallLog', model: AiCallLog },
  { label: 'DailyCostRollup', model: DailyCostRollup },
  { label: 'ConversationScore', model: ConversationScore },
  { label: 'VariantStats', model: VariantStats },
  { label: 'OpenerVariant', model: OpenerVariant },
  { label: 'DiscoveryRun', model: DiscoveryRun },
  { label: 'DocsEmbedding', model: DocsEmbedding },
  { label: 'DocsSyncRun', model: DocsSyncRun },
  // brand-new, empty at migration time. Registered here so its
  // new uniques (incl. the partial-unique manual-send key) build via
  // buildBrandIndexes() — the ONLY index builder when non-local autoIndex is OFF.
  // The backfill/self-check steps are no-ops for an empty collection (no E11000).
  { label: 'ContentPost', model: ContentPost },
  // ApprovalOverride gains brand + compound {brand,stage} unique.
  // Registered here so the old stage_1 unique is dropped and the new compound
  // unique is built by buildBrandIndexes() — prevents E11000 on live DBs.
  { label: 'ApprovalOverride', model: ApprovalOverride },
  // ConversationTrace gains brand (no prior unique to drop — only its
  // brand-fronted read index needs building via buildBrandIndexes()).
  { label: 'ConversationTrace', model: ConversationTrace },
  // OutreachSequence gains brand (no prior unique to drop — the
  // existing {lead_id,status} partial-unique stays brand-less by design, see
  // outreach-sequence.ts; only the new {brand,status} / {brand,started_at}
  // read indexes need building via buildBrandIndexes()).
  { label: 'OutreachSequence', model: OutreachSequence },
  // CallLog, Proposal, EvalRun already carry a schema-level
  // `brand` field + thunk default (see call-log.ts, proposal.ts, eval-run.ts) but
  // were never registered here — any pre-existing doc from before those fields
  // landed stays un-branded forever (missed by the backfill loop), and with
  // non-local autoIndex OFF their brand-fronted read indexes never get BUILT on a
  // live DB. No prior single-field unique to drop for any of the three.
  { label: 'CallLog', model: CallLog },
  { label: 'Proposal', model: Proposal },
  { label: 'EvalRun', model: EvalRun },
  // DiscoveryCandidate gains brand (no prior unique to drop —
  // only its new brand-fronted drain/dedup index needs building via
  // buildBrandIndexes()). Mirrors the CallLog/Proposal/EvalRun precedent above.
  { label: 'DiscoveryCandidate', model: DiscoveryCandidate },
  // Operator queues added after the original O2 rollout. Non-local autoIndex is
  // disabled, so registering them here is the only way their brand-fronted and
  // uniqueness indexes reach staging/beta/canary/prod.
  { label: 'PendingDecision', model: PendingDecision },
  { label: 'ParkedInbound', model: ParkedInbound },
  // Contacts are now first-class brand records. Registering the model is
  // required both to backfill legacy contacts and to build the one-primary
  // partial unique plus brand-fronted resolver indexes outside local mode.
  { label: 'Contact', model: Contact },
  // Durable delivery/voice idempotency and webhook receipts landed after the
  // original migration. Their indexes otherwise never reach non-local DBs,
  // where autoIndex is disabled.
  { label: 'DeliveryAttempt', model: DeliveryAttempt },
  { label: 'VoiceAttemptBudget', model: VoiceAttemptBudget },
  { label: 'DocsViewReceipt', model: DocsViewReceipt },
  // Per-channel send caps (outreach.channel_caps). Registration is LOAD-BEARING,
  // not cosmetic: the admission CAS relies on the
  // {brand,channel,period_kind,period_start} UNIQUE index to stop two concurrent
  // first-sends of a period each inserting their own row. Without the index
  // built, duplicate rows each carry their own count and the cap is silently
  // MULTIPLIED — a safety ceiling that quietly stops ceiling. Non-local
  // autoIndex is off, so this list is the only path that index has to a live DB.
  { label: 'ChannelSendCounter', model: ChannelSendCounter },
];

/**
 * models with a schema-level `unique: true` index that are NOT
 * brand-scoped (no `brand` field at all) and were never meant to join
 * BRAND_COLLECTIONS. With non-local autoIndex OFF (connectMongo) and boot
 * building nothing, these uniques had NO path to ever get created on a fresh
 * staging/beta/canary/prod DB. They get ONLY the index-build treatment
 * (buildNonBrandIndexes → syncIndexes) — no brand backfill, no stale-index
 * drop, since none of that logic applies to a brand-less model.
 *
 *   - BanditCredit       {conversation_id,intent_key,variant_letter} unique
 *                        (bandit-credit.ts — deliberately brand-LESS: already
 *                        brand-unique transitively via conversation_id)
 *   - PlatformState      {entity_type,entity_key} unique (platform-state.ts:110)
 *   - EmailSuppression   {address} unique (email-suppression.ts:5)
 *   - PhoneSuppression   {number} unique (phone-suppression.ts:7)
 */
const NON_BRAND_UNIQUE_COLLECTIONS: ReadonlyArray<BrandCollection> = [
  { label: 'BanditCredit', model: BanditCredit },
  { label: 'PlatformState', model: PlatformState },
  { label: 'EmailSuppression', model: EmailSuppression },
  { label: 'PhoneSuppression', model: PhoneSuppression },
  // BackupRun has no unique key, but its operational query indexes still need
  // the same controlled build path when autoIndex is disabled.
  { label: 'BackupRun', model: BackupRun },
];

/**
 * The stale single-field UNIQUE indexes that O2's `{ brand, ... }` compound
 * unique indexes will replace. Held as one `const` list (mirrors the
 * `BRAND_COLLECTIONS` shape, reusing the same raw-handle structural typing) so
 * the drop step iterates it the same way the backfill iterates collections.
 *
 * Names are exact (verified against the live models):
 *   - DailyCostRollup.date_1                         (daily-cost-rollup.ts:5)
 *   - VariantStats.intent_key_1_variant_letter_1     (variant-stats.ts:58)
 *   - Account.account_key_1                          (account.ts:14)
 *
 * `gated: true` marks a drop deferred behind `--drop-account-key` (default OFF)
 * because the `account_key` cardinality decision (#2) is still open. We only
 * ever drop what `indexes()` reports present — dropping a missing index throws
 * and would break idempotent re-runs.
 */
interface StaleUniqueIndex {
  label: string;
  model: { collection: Collection };
  index: string;
  gated: boolean;
}

const STALE_UNIQUE_INDEXES: ReadonlyArray<StaleUniqueIndex> = [
  { label: 'DailyCostRollup', model: DailyCostRollup, index: 'date_1', gated: false },
  { label: 'VariantStats', model: VariantStats, index: 'intent_key_1_variant_letter_1', gated: false },
  { label: 'Account', model: Account, index: 'account_key_1', gated: true },
  // the old single-field stage unique replaced by {brand,stage} compound.
  // Must be dropped before buildBrandIndexes() creates the compound unique or
  // the old unique blocks the new one on a live DB (E11000 risk).
  { label: 'ApprovalOverride', model: ApprovalOverride, index: 'stage_1', gated: false },
];

/**
 * Structural view of one entry from `collection.indexes()` — mirrors the
 * `IndexInfo` shape in `migrate-conversation-index.ts` so we avoid `any` while
 * reading the raw driver result. We only consult `name` + `unique` here.
 */
interface IndexInfo {
  name: string;
  key: Record<string, number>;
  unique?: boolean;
}

export interface BrandBackfillEntry {
  label: string;
  /** Docs matched by `{ brand: { $exists: false } }` (the backfill candidates). */
  matched: number;
  /** Docs actually modified. Always 0 in dry-run. */
  modified: number;
}

/** Outcome of one stale-index drop attempt. */
export type IndexDropAction = 'dropped' | 'would-drop' | 'skipped-absent' | 'skipped-gated';
export interface IndexDropEntry {
  label: string;
  index: string;
  action: IndexDropAction;
}

/** Post-apply per-collection verification: un-branded docs that remain. */
export interface SelfCheckEntry {
  label: string;
  unbranded_remaining: number;
}

export interface MigrationSummary {
  brand: string;
  dry_run: boolean;
  backfilled: BrandBackfillEntry[];
  /** Stale single-field unique index drops, in STALE_UNIQUE_INDEXES order. */
  index_drops: IndexDropEntry[];
  /** Post-apply self-check over all BRAND_COLLECTIONS. */
  self_check: SelfCheckEntry[];
}

/** Result of `syncIndexes()` over one model in the controlled build. */
export interface IndexBuildEntry {
  label: string;
  /** Index names `syncIndexes()` pruned (non-schema indexes it removed). */
  dropped: string[];
}
export interface IndexBuildSummary {
  /** Per-model build result, in BRAND_COLLECTIONS order. */
  builds: IndexBuildEntry[];
}

/** Throw on empty / whitespace / uppercase / any non-slug input. */
function assertValidBrand(brand: string): void {
  if (!BRAND_SLUG_RE.test(brand)) {
    throw new Error(
      `Invalid brand "${brand}": must match ${BRAND_SLUG_RE.source} ` +
        `(lowercase letters, digits, hyphens; no spaces, uppercase, or empty). ` +
        `This value becomes a permanent index key in O2.`,
    );
  }
}

export interface ResolveBrandInput {
  argv: readonly string[];
  env: Record<string, string | undefined>;
}

/**
 * Resolve the target brand from CLI args / env, applying slug validation.
 * Precedence: `--brand=<value>` flag > `DEFAULT_BRAND` env var.
 *
 * Returns `null` when neither source supplies a value (ABSENT) — distinct from
 * throwing when a value IS supplied but fails `^[a-z0-9-]+$` (INVALID). Keeping
 * the two signals distinct lets `main()` print the right message and lets tests
 * assert each path separately. Pure: reads only its `argv`/`env` args, no
 * `process.*` and no DB access, so it short-circuits before any connection.
 */
export function resolveBrand({ argv, env }: ResolveBrandInput): string | null {
  let raw: string | undefined;
  for (const arg of argv) {
    if (arg.startsWith('--brand=')) {
      raw = arg.slice('--brand='.length);
    }
  }
  if (raw === undefined) {
    raw = env.DEFAULT_BRAND;
  }
  // Empty/whitespace-only env or flag is treated as absent — an unset value.
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  assertValidBrand(raw);
  return raw;
}

/**
 * Backfill `brand=<resolved>` on every un-branded doc across all collections.
 *
 * PURE w.r.t. the connection lifecycle: it does NOT call connectMongo /
 * disconnectMongo — the wrapper (`main`) and the memory-server tests own the
 * connection so they can drive this directly. Re-validates `brand` at this
 * boundary and throws BEFORE issuing any write, so a bad brand passed straight
 * to this function mutates zero docs.
 *
 * Dry-run: counts only (`countDocuments`), zero writes. Apply: `updateMany`.
 * Idempotent: a second apply matches 0 candidates and reports 0 modified.
 */
export async function migrateAddBrand({
  brand,
  dryRun,
  dropAccountKey,
}: {
  brand: string;
  dryRun?: boolean;
  /**
   * When true, also drop the gated `Account.account_key_1` stale unique index.
   * Default false: `account_key_1` is left intact (the cardinality decision #2
   * is still open), Account docs are still backfilled, and the drop is reported
   * as `skipped-gated`.
   */
  dropAccountKey?: boolean;
}): Promise<MigrationSummary> {
  assertValidBrand(brand);
  const dry = dryRun === true;
  const dropAcctKey = dropAccountKey === true;

  // Fail before the first write when a collection already carries a malformed
  // non-null brand. Silently overwriting it could fuse tenant data; silently
  // leaving it would make every scoped query lose those rows. Null/missing are
  // the only legacy states this one-brand backfill is allowed to repair.
  for (const { model, label } of BRAND_COLLECTIONS) {
    const existing = await model.collection.distinct('brand', {
      brand: { $exists: true, $ne: null },
    });
    const invalid = existing.find((value) => typeof value !== 'string' || !BRAND_SLUG_RE.test(value));
    if (invalid !== undefined) {
      throw new Error(
        `${label} contains invalid existing brand ${JSON.stringify(invalid)}; no writes performed. ` +
        `Repair/quarantine that value before retrying the migration.`,
      );
    }
  }

  const backfilled: BrandBackfillEntry[] = [];
  for (const { model, label } of BRAND_COLLECTIONS) {
    const coll = model.collection;
    const filter = { $or: [{ brand: { $exists: false } }, { brand: null }] };
    if (dry) {
      const matched = await coll.countDocuments(filter);
      backfilled.push({ label, matched, modified: 0 });
    } else {
      const res = await coll.updateMany(filter, { $set: { brand } });
      backfilled.push({ label, matched: res.matchedCount, modified: res.modifiedCount });
    }
  }

  // ── Step 2 (order matters): drop the stale single-field
  //    unique indexes that O2's `{ brand, ... }` compound unique indexes
  //    replace. Runs immediately AFTER the backfill loop — reordering it before
  //    the backfill reintroduces the E11000 risk O1 exists to prevent.
  //
  //    Each drop is existence-guarded via a `byName` map over the raw
  //    `indexes()` result (mirrors migrate-conversation-index.ts): dropping a
  //    missing index throws, so we only call `dropIndex` for an index that is
  //    present AND unique. Absent ⇒ `skipped-absent` (this is what makes a
  //    re-run idempotent). The Account drop is additionally gated behind
  //    `dropAcctKey`. Dry-run records `would-drop` and issues ZERO dropIndex
  //    calls. This step creates NO indexes — the new compound `{ brand, ... }`
  //    indexes are built later by buildBrandIndexes() in main()'s apply path.
  const index_drops: IndexDropEntry[] = [];
  for (const { label, model, index, gated } of STALE_UNIQUE_INDEXES) {
    if (gated && !dropAcctKey) {
      index_drops.push({ label, index, action: 'skipped-gated' });
      continue;
    }
    const coll = model.collection;
    // on a fresh/empty DB the collection may not exist yet — `indexes()`
    // then throws NamespaceNotFound (err.code === 26). Treat that as nothing to
    // drop (skipped-absent) and CONTINUE rather than aborting the whole run.
    let indexes: IndexInfo[];
    try {
      indexes = (await coll.indexes()) as IndexInfo[];
    } catch (err) {
      const e = err as { code?: number; codeName?: string; message?: string };
      const absent =
        e.code === 26 ||
        e.codeName === 'NamespaceNotFound' ||
        /NamespaceNotFound|ns does not exist/i.test(e.message ?? '');
      if (absent) {
        index_drops.push({ label, index, action: 'skipped-absent' });
        continue;
      }
      throw err;
    }
    const byName = new Map(indexes.map((i) => [i.name, i]));
    const existing = byName.get(index);
    if (existing && existing.unique) {
      if (dry) {
        index_drops.push({ label, index, action: 'would-drop' });
      } else {
        if (label === 'Account' && index === 'account_key_1') {
          // Build the brand-local replacement while the stricter legacy global
          // unique still protects traffic. A failed build aborts before drop.
          await Account.collection.createIndex(
            { brand: 1, account_key: 1 },
            { unique: true, name: 'brand_1_account_key_1' },
          );
        }
        await coll.dropIndex(index);
        index_drops.push({ label, index, action: 'dropped' });
      }
    } else {
      // Absent (or present but non-unique) — nothing stale to drop. Safe re-run.
      index_drops.push({ label, index, action: 'skipped-absent' });
    }
  }

  // ── Post-apply self-check: re-count un-branded docs across all
  //    BRAND_COLLECTIONS (reuses the same list). On an apply run every entry
  //    must read 0; surfaced in the summary + banner as a built-in verification
  //    beyond the raw backfill counts. In dry-run this reflects the un-written
  //    state, so a non-zero remaining is expected there.
  const self_check: SelfCheckEntry[] = [];
  for (const { model, label } of BRAND_COLLECTIONS) {
    const unbranded_remaining = await model.collection.countDocuments({
      $or: [{ brand: { $exists: false } }, { brand: null }],
    });
    self_check.push({ label, unbranded_remaining });
  }

  return { brand, dry_run: dry, backfilled, index_drops, self_check };
}

/**
 * Controlled post-backfill index build. Runs in APPLY mode only — called
 * from `main()` AFTER `migrateAddBrand()` (backfill + stale-unique drops) and the
 * self-check, against fully-branded data.
 *
 * WHY IT LIVES HERE (outside `migrateAddBrand`): `migrateAddBrand` is a pure
 * backfill+drops function with no connection lifecycle, and the memory-server
 * test calls it directly MANY times in apply mode against schema-invalid
 * `_seed`-only docs (no `date` / `intent_key`). Building the `{brand,date}` /
 * `{brand,intent_key,variant_letter}` unique over rows that share a null key
 * throws `E11000`. Keeping the build in this separate function — driven from
 * main() against real branded data — preserves migrateAddBrand's
 * zero-index-write contract while still owning the build.
 *
 * WHY IT BUILDS ALL OF BRAND_COLLECTIONS (not just the two uniques): once
 * non-local autoIndex is OFF (connectMongo), boot builds NOTHING, so this
 * migration is the ONLY thing that creates the brand-fronted *read* indexes too.
 * Skipping them would silently lose every brand-fronted read index in non-local
 * envs.
 *
 * `Model.syncIndexes()` makes the collection match the schema's declared
 * indexes: it builds missing ones and prunes any index NOT declared in the
 * schema, returning the dropped names. Over branded data this is safe — every
 * doc now has `brand`, so the compound uniques no longer collide on a shared
 * null key. Schema-declared indexes are KEPT, so the `AiCallLog` TTL index and
 * the `Conversation` `{contact_id,channel}` partial-unique survive the prune.
 */
async function syncIndexesFor(
  collections: ReadonlyArray<BrandCollection>,
  opts: { preserveLegacyAccountKey?: boolean } = {},
): Promise<IndexBuildSummary> {
  const builds: IndexBuildEntry[] = [];
  for (const { model, label } of collections) {
    // syncIndexes() returns the names of indexes it pruned (dropped). It also
    // `createCollection()`s first (Mongoose default `autoCreate`), so an absent
    // collection on a fresh DB is created rather than throwing — no explicit
    // NamespaceNotFound guard is needed here (unlike the raw `coll.indexes()`
    // calls in the stale-index drop loop above).
    if (label === 'Account' && opts.preserveLegacyAccountKey === true) {
      // `syncIndexes()` would prune the gated global `account_key_1` now that
      // the schema declares its brand-local replacement. createIndexes() builds
      // every new Account index but deliberately leaves that stricter legacy
      // constraint in place until --drop-account-key is explicit.
      await model.createIndexes();
      builds.push({ label, dropped: [] });
      continue;
    }
    const dropped = await model.syncIndexes();
    builds.push({ label, dropped });
  }
  return { builds };
}

export async function buildBrandIndexes(
  opts: { dropAccountKey?: boolean } = {},
): Promise<IndexBuildSummary> {
  return syncIndexesFor(BRAND_COLLECTIONS, { preserveLegacyAccountKey: opts.dropAccountKey !== true });
}

/**
 * builds the schema-declared unique indexes for models that are
 * NOT brand-scoped (see NON_BRAND_UNIQUE_COLLECTIONS). Same syncIndexes()
 * mechanism as buildBrandIndexes() — apply-mode only, dry-run performs ZERO
 * index writes (main() skips this call entirely under --dry-run) — and the
 * same prune-safety property documented in UPGRADE-NOTES.md §'syncIndexes()
 * prune-safety' holds: only indexes declared in each model's own schema are
 * touched.
 */
export async function buildNonBrandIndexes(): Promise<IndexBuildSummary> {
  return syncIndexesFor(NON_BRAND_UNIQUE_COLLECTIONS);
}

async function main(): Promise<void> {
  // disable autoIndex BEFORE connecting so the stale-unique drop loop is
  // never raced by an autoIndex rebuild mid-run, and the index build below is
  // the ONLY thing that creates indexes. connectMongo()'s own autoIndex-off is
  // CONDITIONAL (non-local only) precisely so this explicit set survives in
  // EVERY env — including `local`, where connectMongo deliberately leaves
  // autoIndex untouched. Must precede connectMongo().
  mongoose.set('autoIndex', false);

  const dryRun = process.argv.includes('--dry-run');
  // Presence of the flag ⇒ also drop the gated Account.account_key_1 index.
  const dropAccountKey = process.argv.includes('--drop-account-key');

  // Resolve + validate the brand BEFORE connecting to Mongo, so a missing or
  // invalid brand exits non-zero with ZERO writes and never touches the DB.
  let brand: string;
  try {
    const resolved = resolveBrand({ argv: process.argv, env: process.env });
    if (resolved === null) {
      log.error(
        'No brand supplied. Pass --brand=<slug> or set DEFAULT_BRAND. No writes performed.',
      );
      process.exit(1);
    }
    brand = resolved;
  } catch (err) {
    log.error(
      { err: (err as Error).message },
      'Invalid brand — no writes performed',
    );
    process.exit(1);
  }

  log.info(
    { brand, dryRun, dropAccountKey },
    dryRun ? 'Brand backfill — DRY RUN' : 'Brand backfill — applying',
  );

  await connectMongo();
  try {
    const summary = await migrateAddBrand({ brand, dryRun, dropAccountKey });
    log.info(
      {
        brand: summary.brand,
        dry_run: summary.dry_run,
        collections: summary.backfilled.length,
        index_drops: summary.index_drops.filter((d) => d.action === 'dropped').length,
        unbranded_remaining: summary.self_check.reduce((n, s) => n + s.unbranded_remaining, 0),
      },
      'Brand backfill complete',
    );

    // Human-facing summary banner — the one allowed console.log (mirrors the
    // migrate-conversation-index template). Operational logging is via `log.*`.
    console.log('');
    console.log(`Mode:             ${dryRun ? 'DRY RUN (no writes)' : 'APPLIED'}`);
    console.log(`Brand:            ${summary.brand}`);
    console.log(`Account key drop: ${dropAccountKey ? 'ENABLED (--drop-account-key)' : 'gated OFF (account_key_1 kept)'}`);
    console.log('Backfill (collection: candidates / modified):');
    for (const e of summary.backfilled) {
      const action = dryRun ? `${e.matched} would be set` : `${e.modified} modified`;
      console.log(`  ${e.label.padEnd(20)} ${e.matched} candidate(s), ${action}`);
    }
    console.log('Stale unique index drops (the { brand, ... } compound build below replaces these):');
    for (const d of summary.index_drops) {
      console.log(`  ${d.label.padEnd(20)} ${d.index.padEnd(34)} ${d.action}`);
    }
    console.log('Post-state self-check (un-branded docs remaining — expect 0 on apply):');
    for (const s of summary.self_check) {
      console.log(`  ${s.label.padEnd(20)} ${s.unbranded_remaining}${s.unbranded_remaining === 0 ? '' : '  ⚠️'}`);
    }

    // ── Controlled post-backfill index build — APPLY MODE ONLY. With
    //    non-local autoIndex OFF, this is the single place the new compound
    //    uniques + every brand-fronted read index get built. Skipped in
    //    --dry-run so a dry-run issues ZERO index writes (no drops, no builds).
    if (!dryRun) {
      log.info('Building brand-fronted indexes (syncIndexes over all collections)');
      const buildSummary = await buildBrandIndexes({ dropAccountKey });
      log.info(
        { pruned: buildSummary.builds.reduce((n, b) => n + b.dropped.length, 0) },
        'Brand index build complete',
      );
      console.log('Index build (syncIndexes — builds compound uniques + brand-fronted reads):');
      for (const b of buildSummary.builds) {
        const pruned = b.dropped.length > 0 ? `pruned ${b.dropped.join(', ')}` : 'in sync';
        console.log(`  ${b.label.padEnd(20)} ${pruned}`);
      }

      // same syncIndexes() build, over the brand-less
      // NON_BRAND_UNIQUE_COLLECTIONS list — these have no brand backfill/drop
      // step, only the index build.
      log.info('Building non-brand unique indexes (syncIndexes over unique-only collections)');
      const nonBrandBuildSummary = await buildNonBrandIndexes();
      log.info(
        { pruned: nonBrandBuildSummary.builds.reduce((n, b) => n + b.dropped.length, 0) },
        'Non-brand unique index build complete',
      );
      console.log('Non-brand unique index build (syncIndexes — no brand field, unique constraints only):');
      for (const b of nonBrandBuildSummary.builds) {
        const pruned = b.dropped.length > 0 ? `pruned ${b.dropped.join(', ')}` : 'in sync';
        console.log(`  ${b.label.padEnd(20)} ${pruned}`);
      }
    } else {
      console.log('Index build: SKIPPED (dry-run — zero index writes)');
    }
  } finally {
    await disconnectMongo();
  }
}

const invokedDirectly = process.argv[1]?.endsWith('migrate-add-brand.js');
if (invokedDirectly) {
  main().catch((err) => {
    log.error({ err: (err as Error).message }, 'Brand backfill failed');
    process.exit(1);
  });
}
