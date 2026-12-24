/**
 * Operational control — runtime status, the kill switch, and parked inbounds.
 *
 * The halt controls are deliberately unglamorous and explicit about scope. A
 * single "Pause" button would hide the global-vs-brand distinction, which is
 * how someone ends up believing they stopped the agent when they stopped one
 * brand of it (or vice versa). Both states are always shown.
 */

import { useEffect, useState, useCallback } from '../vendor/hooks.mjs';
import { html, Badge, Spinner, ErrorBox, Empty, timeAgo, absTime, ConfirmButton } from '../ui.js';
import { api } from '../api.js';

function StatusPanel({ status, onToast, onChanged }) {
  const [busy, setBusy] = useState(false);

  const setHalt = async (reason, active, scope) => {
    setBusy(true);
    try {
      await api.setHalt({ reason, active, scope });
      onToast({
        kind: active ? 'bad' : 'good',
        text: active
          ? `${reason === 'paused' ? 'Sending paused' : 'Shadow mode forced'} (${scope})`
          : `Cleared ${reason} (${scope})`,
      });
      onChanged();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const globalPaused = status.global_halt_reasons.includes('paused');
  const brandPaused = status.halt_reasons.includes('paused') && !globalPaused;
  const globalShadow = status.global_halt_reasons.includes('forced_shadow');

  return html`
    <div class="control-grid">
      <div class="panel ${status.halted ? 'panel-alert' : ''}">
        <h3>Dispatch</h3>
        <div class="big-state">
          ${status.halted
            ? html`<${Badge} kind="bad">HALTED<//>`
            : html`<${Badge} kind="good">RUNNING<//>`}
        </div>
        <div class="sub">
          ${status.halted
            ? `Active: ${status.halt_reasons.join(', ')}`
            : 'No halt armed — the agent will dispatch approved sends.'}
        </div>

        <div class="control-actions">
          ${globalPaused
            ? html`<button class="btn btn-primary" disabled=${busy} onClick=${() => setHalt('paused', false, 'global')}>
                Resume all brands
              </button>`
            : html`<${ConfirmButton}
                label="Pause ALL brands"
                confirmLabel="Click again to pause everything"
                disabled=${busy}
                onConfirm=${() => setHalt('paused', true, 'global')}
              />`}

          ${brandPaused
            ? html`<button class="btn" disabled=${busy} onClick=${() => setHalt('paused', false, 'brand')}>
                Resume ${status.brand} only
              </button>`
            : html`<${ConfirmButton}
                label=${`Pause ${status.brand} only`}
                confirmLabel="Click again to pause this brand"
                className="btn"
                disabled=${busy}
                onConfirm=${() => setHalt('paused', true, 'brand')}
              />`}
        </div>

        ${globalPaused &&
        status.halt_reasons.includes('paused') &&
        html`<div class="notice-inline">
          A GLOBAL pause is armed — clearing this brand's pause alone will not resume sending.
        </div>`}

        <div class="control-actions">
          ${globalShadow
            ? html`<button class="btn" disabled=${busy} onClick=${() => setHalt('forced_shadow', false, 'global')}>
                Clear forced shadow
              </button>`
            : html`<button class="btn" disabled=${busy} onClick=${() => setHalt('forced_shadow', true, 'global')}>
                Force shadow mode
              </button>`}
        </div>
      </div>

      <div class="panel">
        <h3>Runtime</h3>
        <div class="kv-grid">
          <div class="kv"><span class="kv-k">Environment</span><span class="kv-v">${status.env}</span></div>
          <div class="kv"><span class="kv-k">Brand</span><span class="kv-v">${status.brand}</span></div>
          <div class="kv">
            <span class="kv-k">Dry run</span>
            <span class="kv-v">${status.dry_run ? 'ON — nothing is sent' : 'off'}</span>
          </div>
          <div class="kv">
            <span class="kv-k">Shadow mode</span><span class="kv-v">${status.shadow_mode ? 'ON' : 'off'}</span>
          </div>
          <div class="kv">
            <span class="kv-k">Auto-send</span><span class="kv-v">${status.auto_send ? 'ON' : 'off (review)'}</span>
          </div>
          <div class="kv">
            <span class="kv-k">Awaiting approval</span><span class="kv-v">${status.awaiting_approval}</span>
          </div>
          <div class="kv">
            <span class="kv-k">Parked inbounds</span><span class="kv-v">${status.parked_inbounds}</span>
          </div>
        </div>
      </div>

      <div class="panel">
        <h3>Sending accounts</h3>
        ${status.accounts.length === 0 && html`<${Empty}>No accounts configured.<//>`}
        <div class="kv-grid">
          ${status.accounts.map(
            (a) => html`
              <div class="kv">
                <span class="kv-k">
                  ${a.account_key}
                  <${Badge} kind=${a.status === 'active' ? 'good' : 'muted'}>${a.status}<//>
                </span>
                <span class="kv-v">
                  ${a.sent_today ?? 0}${a.daily_cap ? ` / ${a.daily_cap}` : ''}
                </span>
              </div>
            `,
          )}
        </div>
      </div>
    </div>
  `;
}

function ParkedPanel({ onToast, onChanged }) {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await api.parked({ limit: 100 });
      setState({ loading: false, data, error: null });
    } catch (error) {
      setState({ loading: false, data: null, error });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (id, fn, label) => {
    setBusyId(id);
    try {
      const r = await fn();
      onToast({ kind: 'good', text: r.status === 'already_resolved' ? 'Already handled' : label });
      await load();
      onChanged();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  return html`
    <div class="panel">
      <div class="section-head">
        <div>
          <h3 style="margin-top:0">Parked inbounds</h3>
          <div class="sub">
            Replies the agent received but never answered — usually a planner failure. Resuming re-runs the turn
            (this costs an AI call).
          </div>
        </div>
        <button class="btn btn-sm" onClick=${load}>Refresh</button>
      </div>

      ${state.loading && html`<${Spinner} label="Loading parked inbounds…" />`}
      ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${load} />`}
      ${state.data && state.data.parked.length === 0 && html`<${Empty}>Nothing parked. Good.<//>`}

      ${state.data &&
      html`<div class="rows">
        ${state.data.parked.map(
          (p) => html`
            <article class="row" key=${p.id}>
              <div class="row-main" style="cursor:default">
                <div class="row-top">
                  <strong class="row-name">${p.business_name || '(unknown business)'}</strong>
                  <${Badge} kind=${p.status === 'resuming' ? 'info' : 'warn'}>${p.status}<//>
                  ${p.channel && html`<${Badge} kind="muted">${p.channel}<//>`}
                  ${p.resume_attempts > 0 && html`<${Badge} kind="muted">${p.resume_attempts} attempts<//>`}
                  <span class="row-age">${timeAgo(p.parked_at)}</span>
                </div>
                ${p.error && html`<div class="row-sub" style="color:var(--bad)">${p.error}</div>`}
                <div class="row-preview">${p.body_preview}</div>
                <div class="draft-actions">
                  <button
                    class="btn btn-primary btn-sm"
                    disabled=${busyId === p.id}
                    onClick=${() => act(p.id, () => api.resumeParked(p.id), 'Inbound resumed')}
                  >
                    ${busyId === p.id ? 'Working…' : 'Resume (re-run planner)'}
                  </button>
                  <${ConfirmButton}
                    label="Dismiss"
                    confirmLabel="Click again to dismiss"
                    className="btn btn-danger btn-sm"
                    disabled=${busyId === p.id}
                    onConfirm=${() => act(p.id, () => api.dismissParked(p.id), 'Inbound dismissed')}
                  />
                </div>
              </div>
            </article>
          `,
        )}
      </div>`}
    </div>
  `;
}

/**
 * Founder availability. The volatility warning is not decoration: the override
 * lives in process memory, so a restart silently reverts it — an operator who
 * set "holiday" and came back to alerts deserves to know why.
 */
function FounderPanel({ onToast }) {
  const [state, setState] = useState({ loading: true, data: null });
  const [busy, setBusy] = useState(false);
  const [hours, setHours] = useState(2);
  const [until, setUntil] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await api.founder();
      setState({ loading: false, data });
    } catch {
      setState({ loading: false, data: null });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const apply = async (preset) => {
    setBusy(true);
    try {
      const payload = { preset };
      if (preset === 'focus' || preset === 'afk') payload.duration = { amount: Number(hours), unit: 'h' };
      if ((preset === 'holiday' || preset === 'traveling') && until) payload.until = until;
      await api.setFounder(payload);
      onToast({ kind: 'good', text: `Availability set: ${preset}` });
      load();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const s = state.data;
  return html`
    <div class="panel">
      <h3 style="margin-top:0">Your availability</h3>
      <div class="sub">
        Gates how the agent escalates to you — <code>deep_work</code> defers non-critical alerts.
      </div>

      ${s &&
      html`
        <div class="big-state">
          <${Badge} kind=${s.overridden ? 'info' : 'muted'}>${s.value}<//>
        </div>
        <div class="sub">${s.reason}${s.expires_at ? ` · until ${absTime(s.expires_at)}` : ''}</div>
        <div class="notice-inline">
          Held in memory only — a process restart clears this back to the computed default.
        </div>
      `}

      <div class="form-grid" style="margin-top:10px">
        <label class="field">
          <span>Hours (focus / AFK)</span>
          <input type="number" min="1" max="24" value=${hours} onInput=${(e) => setHours(e.currentTarget.value)} />
        </label>
        <label class="field">
          <span>Until (holiday / traveling)</span>
          <input type="date" value=${until} onInput=${(e) => setUntil(e.currentTarget.value)} />
        </label>
      </div>

      <div class="control-actions">
        ${['back', 'sleep', 'focus', 'afk', 'holiday', 'traveling'].map(
          (p) => html`
            <button
              key=${p}
              class="btn btn-sm ${p === 'back' ? 'btn-primary' : ''}"
              disabled=${busy || ((p === 'holiday' || p === 'traveling') && !until)}
              onClick=${() => apply(p)}
            >
              ${p === 'back' ? 'I’m back' : p}
            </button>
          `,
        )}
      </div>
    </div>
  `;
}

export function ControlView({ onToast, onChanged }) {
  const [state, setState] = useState({ loading: true, status: null, error: null });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const status = await api.status();
      setState({ loading: false, status, error: null });
    } catch (error) {
      setState({ loading: false, status: null, error });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const refresh = useCallback(() => {
    load();
    onChanged();
  }, [load, onChanged]);

  return html`
    <section>
      <header class="section-head">
        <h2>Control</h2>
        <button class="btn btn-sm" onClick=${load}>Refresh</button>
      </header>

      ${state.loading && html`<${Spinner} label="Reading runtime state…" />`}
      ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${load} />`}
      ${state.status && html`<${StatusPanel} status=${state.status} onToast=${onToast} onChanged=${refresh} />`}

      <${FounderPanel} onToast=${onToast} />

      <${ParkedPanel} onToast=${onToast} onChanged=${refresh} />
    </section>
  `;
}
