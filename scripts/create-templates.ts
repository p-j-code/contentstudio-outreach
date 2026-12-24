/**
 * CLI entry point — `npx tsx scripts/create-templates.ts [--status | --only <name>]`.
 *
 * The real implementation lives in `src/scripts/create-templates.ts` so it is
 * covered by `tsc --noEmit`, compiled to `dist/scripts/create-templates.js`,
 * and importable by `tests/unit/whatsapp-staging-golive.test.mjs` for unit coverage.
 * This file only exists so the documented CLI path (
 * this script's own usage comment) keeps working unchanged. tsx resolves the
 * `.js`-suffixed specifier below back to the sibling `.ts` source, same as
 * every other import in this codebase ("all imports use .js
 * extensions even for .ts sources").
 *
 * top-level `scripts/` is intentionally excluded from `tsc`'s build (see the
 * NOTE in tsconfig.json) — this shim is never part of the compiled program,
 * so it can't affect `tsc --noEmit`.
 */
import { main } from '../src/scripts/create-templates.js';

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
