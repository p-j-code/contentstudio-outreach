/**
 * Analytics — the read-only observability surface, covering what /cost, /score,
 * /eval, /sources, /calls, /sequences and /status report in Telegram.
 *
 * These panels deliberately consume the EXISTING `/api/dashboard/*` endpoints
 * rather than new ones. Those functions are already the single reconciled
 * source the Telegram commands read from, so re-deriving the same numbers here
 * would create a second definition of "spend today" that could silently drift
 * from the first. Same origin, same session cookie, no new server code.
 */

import { useEffect, useState, useCallback } from '../vendor/hooks.mjs';
import { html, Badge, Spinner, ErrorBox, Empty, timeAgo } from '../ui.js';
import { dashboard } from '../api.js';

function money(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function num(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-IN') : '—';
}

/** One panel = one endpoint. Each loads and fails independently, so a single
 *  slow or broken aggregation cannot blank the whole page. */
function Panel({ title, endpoint, params, render, note }) {
  const [state, setState] = useState({ loading: true, data: null, error: null });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await dashboard(endpoint, params);
      setState({ loading: false, data, error: null });
    } catch (error) {
      setState({ loading: false, data: null, error });
    }
  }, [endpoint, JSON.stringify(params ?? {})]);

  useEffect(() => {
    load();
  }, [load]);

  return html`
    <div class="panel">
      <div class="section-head">
        <div>
          <h3 style="margin-top:0">${title}</h3>
          ${note && html`<div class="sub">${note}</div>`}
        </div>
        <button class="btn btn-sm btn-ghost" onClick=${load}>↻</button>
      </div>
      ${state.loading && html`<${Spinner} label="Loading…" />`}
      ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${load} />`}
      ${state.data && render(state.data)}
    </div>
  `;
}

function KvRows({ rows }) {
  if (!rows.length) return html`<${Empty}>No data.<//>`;
  return html`<div class="kv-grid">
    ${rows.map(([k, v]) => html`<div class="kv"><span class="kv-k">${k}</span><span class="kv-v">${v}</span></div>`)}
  </div>`;
}

/** A proportional bar chart — the funnel is the one place shape beats numbers. */
function Bars({ rows }) {
  if (!rows.length) return html`<${Empty}>No data.<//>`;
  const max = Math.max(...rows.map((r) => r.value), 1);
  return html`<div class="bars">
    ${rows.map(
      (r) => html`
        <div class="bar-row">
          <span class="bar-label">${r.label}</span>
          <span class="bar-track"><span class="bar-fill" style=${`width:${(r.value / max) * 100}%`}></span></span>
          <span class="bar-value">${num(r.value)}</span>
        </div>
      `,
    )}
  </div>`;
}

export function AnalyticsView() {
  return html`
    <section>
      <header class="section-head">
        <h2>Analytics</h2>
        <div class="sub">Read-only. Same numbers the Telegram reports show — one shared source.</div>
      </header>

      <div class="control-grid">
        <${Panel}
          title="Today"
          endpoint="today"
          note="Since IST midnight"
          render=${(d) =>
            html`<${KvRows}
              rows=${Object.entries(d)
                .filter(([k, v]) => k !== 'ok' && k !== 'brand' && (typeof v === 'number' || typeof v === 'string'))
                .map(([k, v]) => [k.replace(/_/g, ' '), typeof v === 'number' ? num(v) : v])}
            />`}
        />

        <${Panel}
          title="Spend"
          endpoint="spend"
          note="AI + channel cost"
          render=${(d) =>
            html`<${KvRows}
              rows=${Object.entries(d)
                .filter(([k, v]) => k !== 'ok' && k !== 'brand' && typeof v === 'number')
                .map(([k, v]) => [k.replace(/_/g, ' '), /inr|cost|spend/i.test(k) ? money(v) : num(v)])}
            />`}
        />

        <${Panel}
          title="Pipeline funnel"
          endpoint="funnel"
          render=${(d) =>
            html`<${Bars} rows=${(d.funnel ?? []).map((f) => ({ label: f.stage, value: f.count }))} />`}
        />

        <${Panel}
          title="Channels"
          endpoint="channels"
          params=${{ days: 7 }}
          note="Last 7 days"
          render=${(d) =>
            html`<${Bars}
              rows=${(d.channels ?? []).map((c) => ({
                label: `${c.channel}${typeof c.reply_rate === 'number' ? ` (${Math.round(c.reply_rate * 100)}% reply)` : ''}`,
                value: c.sent ?? c.count ?? 0,
              }))}
            />`}
        />

        <${Panel}
          title="KB hit rate"
          endpoint="kb-hit-rate"
          params=${{ days: 7 }}
          note="How often a reply came from the KB instead of the model"
          render=${(d) =>
            html`<${KvRows}
              rows=${Object.entries(d)
                .filter(([k, v]) => k !== 'ok' && k !== 'brand' && typeof v === 'number')
                .map(([k, v]) => [k.replace(/_/g, ' '), /rate|pct/i.test(k) ? `${Math.round(v * 100)}%` : num(v)])}
            />`}
        />

        <${Panel}
          title="Source ROI"
          endpoint="source-roi"
          params=${{ days: 60 }}
          note="Last 60 days"
          render=${(d) => {
            const rows = d.sources ?? d.rows ?? [];
            if (!rows.length) return html`<${Empty}>No source data yet.<//>`;
            return html`<div class="kv-grid">
              ${rows.map(
                (r) => html`<div class="kv">
                  <span class="kv-k">${r.source ?? r._id ?? '—'}</span>
                  <span class="kv-v">${num(r.leads ?? r.count ?? 0)} leads${r.won ? ` · ${r.won} won` : ''}</span>
                </div>`,
              )}
            </div>`;
          }}
        />

        <${Panel}
          title="Sequences"
          endpoint="sequences"
          params=${{ days: 60 }}
          render=${(d) => {
            const rows = d.sequences ?? d.rows ?? [];
            if (!rows.length) return html`<${Empty}>No sequence data yet.<//>`;
            return html`<div class="kv-grid">
              ${rows.map(
                (r) => html`<div class="kv">
                  <span class="kv-k">${r.sequence ?? r.name ?? r._id ?? '—'}</span>
                  <span class="kv-v">${num(r.started ?? r.count ?? 0)}</span>
                </div>`,
              )}
            </div>`;
          }}
        />

        <${Panel}
          title="Latest evals"
          endpoint="eval"
          params=${{ limit: 5 }}
          render=${(d) => {
            const runs = d.runs ?? [];
            if (!runs.length) return html`<${Empty}>No eval runs recorded.<//>`;
            return html`<div class="kv-grid">
              ${runs.map(
                (r) => html`<div class="kv">
                  <span class="kv-k">${timeAgo(r.createdAt ?? r.started_at)}</span>
                  <span class="kv-v">
                    ${typeof r.pass_rate === 'number' ? `${Math.round(r.pass_rate * 100)}%` : (r.status ?? '—')}
                  </span>
                </div>`,
              )}
            </div>`;
          }}
        />
      </div>

      <${Panel}
        title="Recent activity"
        endpoint="activity"
        params=${{ limit: 30 }}
        render=${(d) => {
          const items = d.activity ?? [];
          if (!items.length) return html`<${Empty}>Nothing recent.<//>`;
          return html`<div class="rows">
            ${items.map(
              (a, i) => html`
                <div class="activity-row" key=${i}>
                  <span class="activity-when">${timeAgo(a.at ?? a.ts ?? a.createdAt)}</span>
                  ${a.channel && html`<${Badge} kind="muted">${a.channel}<//>`}
                  ${a.direction && html`<${Badge} kind=${a.direction === 'inbound' ? 'good' : 'info'}>${a.direction}<//>`}
                  <span class="activity-what">${a.business_name ?? a.lead ?? ''}</span>
                  <span class="activity-body muted">${(a.preview ?? a.body ?? '').slice(0, 120)}</span>
                </div>
              `,
            )}
          </div>`;
        }}
      />
    </section>
  `;
}
