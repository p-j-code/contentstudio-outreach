/**
 * Shared `${VAR}` interpolation against `process.env` — the single home for
 * this convention across the codebase (registry.ts's account identifiers,
 * loader.ts's YAML config values). Extracted standalone with ZERO
 * project-internal imports so pulling it into `config/loader.ts` can never
 * create a circular-import chain (loader.ts -> registry.ts -> brand.ts ->
 * loader.ts would cycle if loader.ts imported registry.ts directly).
 */

/**
 * Matches a `${VAR}` token. The captured name is a conventional shell/env
 * identifier (`[A-Za-z_][A-Za-z0-9_]*`). Anything that doesn't match this shape
 * (e.g. `${1bad}`, `${}`) is left untouched — it was never a valid env ref.
 */
const ENV_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Interpolate every `${VAR}` in `str` from `process.env`, collecting the names
 * of any vars that are unset/empty.
 *
 * Invariant: the returned `value` NEVER contains a literal `${...}` for a
 * recognized token — a missing var expands to '' and its name lands in
 * `missing`, so the caller can decide the fallback (registry.ts's reverse
 * index → exclude the account; loader.ts's YAML config → warn + keep the
 * empty string). An empty-string env var is treated as missing. Tokens that
 * don't match the env-name shape are left verbatim (they were never an env
 * reference).
 */
export function interpolateEnvVars(str: string): { value: string; missing: string[] } {
  const missing: string[] = [];
  const value = str.replace(ENV_VAR_RE, (_match, name: string) => {
    const resolved = process.env[name];
    if (resolved === undefined || resolved === '') {
      missing.push(name);
      return '';
    }
    return resolved;
  });
  return { value, missing };
}
