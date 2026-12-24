/**
 * Insights — the learning loop's read surfaces plus the decision queue.
 *
 * Bandit arms, conversation scores, trace curation, eval history and the
 * strategic decision queue. The only expensive action here is the trace
 * refresh, which is labelled as a sweep rather than a refresh.
 */

import { useState } from '../vendor/hooks.mjs';
import { html, Badge, Empty, Panel, KvGrid, useAsync, timeAgo, ConfirmButton } from '../ui.js';
import { api } from '../api.js';

function DecisionsPanel({ onToast }) {
  const state = useAsync(() => api.decisions({ limit: 100 }), []);
  const [busyId, setBusyId] = useState(null);

  const resolve = async (id, resolution) => {
    setBusyId(id);
    try {
      await api.resolveDecision(id, resolution);
      onToast({ kind: 'good', text: `Decision ${resolution}` });
      state.reload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  return html`
    <${Panel}
      title="Decision queue"
      note="Strategic items the agent surfaced for a human call. Resolving is not reversible."
      state=${state}
    >
      ${state.data?.decisions?.length === 0 && html`<${Empty}>Nothing open.<//>`}
      <div class="rows">
        ${(state.data?.decisions ?? []).map(
          (d) => html`
            <article class="row" key=${d.id}>
              <div class="row-main" style="cursor:default">
                <div class="row-top">
                  <strong class="row-name">${d.summary || '(no summary)'}</strong>
                  ${d.kind && html`<${Badge} kind="muted">${d.kind}<//>`}
                  <span class="row-age">${timeAgo(d.created_at)}</span>
                </div>
                ${d.detail && html`<div class="row-preview">${d.detail}</div>`}
                <div class="draft-actions">
                  <button
                    class="btn btn-primary btn-sm"
                    disabled=${busyId === d.id}
                    onClick=${() => resolve(d.id, 'approved')}
                  >
                    Approve
                  </button>
                  <${ConfirmButton}
                    label="Dismiss"
                    confirmLabel="Click again to dismiss"
                    className="btn btn-danger btn-sm"
                    disabled=${busyId === d.id}
                    onConfirm=${() => resolve(d.id, 'dismissed')}
                  />
                </div>
              </div>
            </article>
          `,
        )}
      </div>
    <//>
  `;
}

function BanditPanel() {
  const state = useAsync(() => api.bandit({ limit: 200 }), []);
  const arms = state.data?.arms ?? [];

  // Group by intent so an operator compares A vs B within one intent, which is
  // the only comparison that means anything — arms across intents are unrelated.
  const byIntent = {};
  for (const a of arms) {
    (byIntent[a.intent_key] ??= []).push(a);
  }

  return html`
    <${Panel} title="Bandit arms" note="Beta(α,β) per intent. Mean is the current estimated win rate." state=${state}>
      ${arms.length === 0 && html`<${Empty}>No arms recorded yet.<//>`}
      ${Object.entries(byIntent).map(
        ([intent, group]) => html`
          <div key=${intent} style="margin-bottom:10px">
            <div class="sub" style="margin-bottom:4px"><strong>${intent}</strong></div>
            <div class="bars">
              ${group.map(
                (a) => html`
                  <div class="bar-row" key=${a.variant_letter}>
                    <span class="bar-label">
                      ${a.variant_letter}
                      ${a.trials > 0 ? html`<span class="muted"> · ${a.trials.toFixed(0)} obs</span>` : ''}
                    </span>
                    <span class="bar-track">
                      <span class="bar-fill" style=${`width:${Math.round(a.mean * 100)}%`}></span>
                    </span>
                    <span class="bar-value">${Math.round(a.mean * 100)}%</span>
                  </div>
                `,
              )}
            </div>
          </div>
        `,
      )}
    <//>
  `;
}

function ScoresPanel({ onToast }) {
  const [order, setOrder] = useState('top');
  const state = useAsync(() => api.scores({ order, limit: 15 }), [order]);
  const [busyId, setBusyId] = useState(null);

  // Re-scoring one conversation on demand: the endpoint shipped with no caller,
  // so a score that looked wrong could only be re-run from Telegram.
  const rescore = async (conversationId) => {
    setBusyId(conversationId);
    try {
      await api.scoreConversation(conversationId);
      onToast({ kind: 'good', text: 'Re-scored' });
      state.reload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  return html`
    <${Panel}
      title="Conversation scores"
      note="Re-score spends one AI call."
      state=${state}
      actions=${html`
        <button class="chip ${order === 'top' ? 'chip-on' : ''}" onClick=${() => setOrder('top')}>Best</button>
        <button class="chip ${order === 'bottom' ? 'chip-on' : ''}" onClick=${() => setOrder('bottom')}>Worst</button>
      `}
    >
      ${state.data?.scores?.length === 0 && html`<${Empty}>No scored conversations yet.<//>`}
      <${KvGrid}
        rows=${(state.data?.scores ?? []).map((s) => [
          s.business_name || s.conversation_id.slice(-6),
          html`<span class="score-cell">
            ${typeof s.score === 'number' ? s.score.toFixed(1) : '—'}
            <button
              class="btn btn-sm btn-ghost"
              disabled=${busyId === s.conversation_id}
              title="Re-run conversation scoring (one AI call)"
              onClick=${() => rescore(s.conversation_id)}
            >
              ↻
            </button>
          </span>`,
        ])}
      />
    <//>
  `;
}

function TracesPanel({ onToast }) {
  const state = useAsync(() => api.traces(30), []);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    setBusy(true);
    try {
      const r = await api.refreshTraces();
      onToast({ kind: 'good', text: `Swept ${r.scanned} traces, updated ${r.updated}` });
      state.reload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return html`
    <${Panel} title="Conversation traces" note="Training-set curation, last 30 days" state=${state}>
      <${KvGrid}
        rows=${[
          ['In window', state.data?.total ?? '—'],
          ['Training eligible', state.data?.training_eligible ?? '—'],
          ['Gold', state.data?.gold ?? '—'],
        ]}
      />
      <div class="draft-actions">
        <${ConfirmButton}
          label="Refresh outcomes (slow sweep)"
          confirmLabel="Click again to start"
          className="btn btn-sm"
          disabled=${busy}
          onConfirm=${refresh}
        />
      </div>
      <${GoldMarker} onToast=${onToast} onDone=${state.reload} />
    <//>
  `;
}

/**
 * Mark one trace as training-grade.
 *
 * By id rather than from a list because the traces endpoint reports aggregates
 * only — there is no per-trace listing to click through. The id comes from the
 * Telegram `/traces` output or a log line.
 */
function GoldMarker({ onToast, onDone }) {
  const [id, setId] = useState('');
  const [busy, setBusy] = useState(false);

  const mark = async (gold) => {
    setBusy(true);
    try {
      await api.markTraceGold(id.trim(), gold);
      onToast({ kind: 'good', text: gold ? 'Marked gold' : 'Gold flag removed' });
      setId('');
      onDone?.();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return html`
    <div class="manual-log-row">
      <input
        class="input-grow"
        placeholder="trace id — mark as training-grade"
        value=${id}
        onInput=${(e) => setId(e.currentTarget.value)}
      />
      <button class="btn btn-sm" disabled=${busy || id.trim().length < 12} onClick=${() => mark(true)}>
        Mark gold
      </button>
      <button class="btn btn-sm btn-ghost" disabled=${busy || id.trim().length < 12} onClick=${() => mark(false)}>
        Un-gold
      </button>
    </div>
  `;
}

function EvalPanel() {
  const state = useAsync(() => api.evalRuns(10), []);
  return html`
    <${Panel} title="Eval runs" note="Output of npm run eval" state=${state}>
      ${state.data?.runs?.length === 0 && html`<${Empty}>No eval runs recorded.<//>`}
      <${KvGrid}
        rows=${(state.data?.runs ?? []).map((r) => [
          timeAgo(r.created_at),
          typeof r.pass_rate === 'number'
            ? `${Math.round(r.pass_rate * 100)}%${r.total_cases ? ` of ${r.total_cases}` : ''}`
            : (r.status ?? '—'),
        ])}
      />
    <//>
  `;
}

export function InsightsView({ onToast }) {
  return html`
    <section>
      <header class="section-head">
        <h2>Insights</h2>
        <div class="sub">What the agent is learning, and what it needs you to decide.</div>
      </header>

      <${DecisionsPanel} onToast=${onToast} />

      <div class="control-grid">
        <${BanditPanel} />
        <${ScoresPanel} onToast=${onToast} />
        <${TracesPanel} onToast=${onToast} />
        <${EvalPanel} />
      </div>
    </section>
  `;
}
