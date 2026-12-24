/**
 * ESM face of tests/helpers/env-guard.cjs — see that file for the full rationale.
 *
 * The guard itself is CommonJS because NODE_OPTIONS is inherited by every child
 * process a test spawns, and node rejects the ESM `--import` preload whenever the
 * child also passes `--input-type=module` (ERR_INPUT_TYPE_NOT_ALLOWED). A
 * `--require` CJS preload composes with it cleanly.
 *
 * This wrapper exists so ESM callers — `tests/helpers/env-preamble.mjs` and the tests that
 * assert on the credential list — can `import` it normally. Importing it executes
 * the CJS module, so the env-clearing side effect happens exactly as it does under
 * `--require`; the list is never duplicated.
 */
import guard from './env-guard.cjs';

export const { OUTBOUND_PROVIDER_CREDENTIALS, NEUTERED_CREDENTIALS } = guard;
