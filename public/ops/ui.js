/**
 * Shared primitives: the htm/preact binding plus small presentational pieces
 * used across screens. Kept deliberately tiny — this console is a tool, not a
 * design system.
 *
 * XSS: everything renders through preact's VDOM, which sets text via the DOM
 * rather than innerHTML, so a hostile business_name or email body from a real
 * discovery source is inert. The ONE exception is the raw-HTML email part,
 * which is rendered inside a sandboxed iframe (see thread.js) rather than
 * injected into this document.
 */

import { h } from './vendor/preact.mjs';
import { useCallback, useEffect, useState } from './vendor/hooks.mjs';
import htmModule from './vendor/htm.mjs';

export const html = htmModule.bind(h);

/**
 * Load-once-with-reload data hook. Every panel in the console is the same
 * shape — fetch, show a spinner, show an error with a retry, render — so this
 * exists to stop that being written twenty times.
 *
 * `deps` must be primitives (or a stable string); the hook re-fetches when they
 * change.
 */
export function useAsync(fn, deps = []) {
  const [state, setState] = useState({ loading: true, data: null, error: null });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await fn();
      setState({ loading: false, data, error: null });
    } catch (error) {
      setState({ loading: false, data: null, error });
    }
    // fn is intentionally not a dep — callers pass an inline closure, which
    // would change identity every render and loop forever.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    load();
  }, [load]);

  return { ...state, reload: load };
}

/** Standard panel chrome: title, refresh, and the loading/error/empty states. */
export function Panel({ title, note, actions, state, children }) {
  return html`
    <div class="panel">
      <div class="section-head">
        <div>
          <h3 style="margin-top:0">${title}</h3>
          ${note && html`<div class="sub">${note}</div>`}
        </div>
        <div class="filters">
          ${actions}
          ${state && html`<button class="btn btn-sm btn-ghost" onClick=${state.reload}>↻</button>`}
        </div>
      </div>
      ${state?.loading && html`<${Spinner} />`}
      ${state?.error && html`<${ErrorBox} error=${state.error} onRetry=${state.reload} />`}
      ${(!state || (!state.loading && !state.error)) && children}
    </div>
  `;
}

/** Simple key/value grid used by most read panels. */
export function KvGrid({ rows }) {
  if (!rows?.length) return html`<${Empty}>No data.<//>`;
  return html`<div class="kv-grid">
    ${rows.map(
      ([k, v]) => html`<div class="kv"><span class="kv-k">${k}</span><span class="kv-v">${v}</span></div>`,
    )}
  </div>`;
}

/** Relative time, because "14m ago" is what an operator triages on. */
/**
 * Relative time, in both directions.
 *
 * This started life as past-only, which was fine while every timestamp on
 * screen was something that had already happened. The manual-outreach layer
 * broke that assumption: task due dates and `auto_resume_at` are FUTURE
 * instants, and a negative age fell through `mins < 1` — so every follow-up you
 * scheduled, however far out, rendered as "due just now". Forward times now get
 * their own branch; the past-tense output is unchanged.
 */
export function timeAgo(iso) {
  if (!iso) return '—';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '—';
  const mins = Math.round((Date.now() - then) / 60000);

  if (mins < 0) {
    const ahead = -mins;
    if (ahead < 1) return 'just now';
    if (ahead < 60) return `in ${ahead}m`;
    const hrs = Math.round(ahead / 60);
    if (hrs < 24) return `in ${hrs}h`;
    const days = Math.round(hrs / 24);
    if (days < 30) return `in ${days}d`;
    return `on ${new Date(iso).toLocaleDateString()}`;
  }

  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function absTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

export function Badge({ kind = 'neutral', children, title }) {
  return html`<span class="badge badge-${kind}" title=${title ?? ''}>${children}</span>`;
}

/** Map an approval status to a colour band with a consistent meaning. */
export function StatusBadge({ status }) {
  if (!status) return null;
  const kind =
    status === 'sent'
      ? 'good'
      : status === 'rejected'
        ? 'muted'
        : status === 'dispatch_failed'
          ? 'bad'
          : status === 'queued' || status === 'sending'
            ? 'info'
            : 'warn';
  return html`<${Badge} kind=${kind}>${status}<//>`;
}

export function Spinner({ label = 'Loading…' }) {
  return html`<div class="spinner">${label}</div>`;
}

export function ErrorBox({ error, onRetry }) {
  if (!error) return null;
  return html`
    <div class="error-box">
      <strong>${error.message || String(error)}</strong>
      ${onRetry && html`<button class="btn btn-sm" onClick=${onRetry}>Retry</button>`}
    </div>
  `;
}

export function Empty({ children }) {
  return html`<div class="empty">${children}</div>`;
}

/** A confirm-once destructive button, so a stray click cannot reject a draft. */
export function ConfirmButton({ label, confirmLabel, onConfirm, className = 'btn btn-danger', disabled }) {
  return html`
    <button
      class=${className}
      disabled=${disabled}
      onClick=${(e) => {
        const el = e.currentTarget;
        if (el.dataset.armed === '1') {
          el.dataset.armed = '0';
          onConfirm();
        } else {
          el.dataset.armed = '1';
          el.textContent = confirmLabel;
          setTimeout(() => {
            if (el.isConnected && el.dataset.armed === '1') {
              el.dataset.armed = '0';
              el.textContent = label;
            }
          }, 4000);
        }
      }}
    >
      ${label}
    </button>
  `;
}
