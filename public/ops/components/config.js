/**
 * Config & content — knowledge base, docs corpus, WhatsApp platform health,
 * send-time grid, approval modes, and the weekly digest.
 *
 * Read-mostly. The three mutations (KB reload, WhatsApp resume, approval-mode
 * flip to auto) all change how the agent behaves toward customers, so each
 * states what it does in the control itself.
 */

import { useState } from '../vendor/hooks.mjs';
import { html, Badge, Empty, Panel, KvGrid, useAsync, ConfirmButton, timeAgo } from '../ui.js';
import { api } from '../api.js';

function ApprovalModesPanel({ onToast }) {
  const state = useAsync(() => api.approvalModes(), []);
  const [busy, setBusy] = useState(null);

  const act = async (stage, fn, label) => {
    setBusy(stage);
    try {
      await fn();
      onToast({ kind: 'good', text: label });
      state.reload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(null);
    }
  };

  return html`
    <${Panel}
      title="Approval modes"
      note="Per-stage: does the agent send autonomously, or wait for you? Safety gates (kill switch, shadow, low confidence, high value) still force review on individual drafts regardless of what this says."
      state=${state}
    >
      <div class="rows">
        ${(state.data?.stages ?? []).map(
          (s) => html`
            <article class="row" key=${s.stage}>
              <div class="row-main" style="cursor:default">
                <div class="row-top">
                  <strong class="row-name">${s.stage}</strong>
                  <${Badge} kind=${s.effective === 'auto' ? 'warn' : 'good'}>${s.effective}<//>
                  ${s.override && html`<${Badge} kind="info">override<//>`}
                  ${s.override && html`<span class="row-age">${timeAgo(s.override.set_at)}</span>`}
                </div>
                ${s.override &&
                s.override.mode !== s.configured &&
                html`<div class="row-sub">configured: ${s.configured}</div>`}
                <div class="draft-actions">
                  ${s.effective !== 'auto' &&
                  html`<${ConfirmButton}
                    label="Set auto"
                    confirmLabel="Click again — removes the human"
                    className="btn btn-sm"
                    disabled=${busy === s.stage}
                    onConfirm=${() => act(s.stage, () => api.setApprovalMode(s.stage, 'auto', true), 'Stage set to auto')}
                  />`}
                  ${s.effective !== 'review' &&
                  html`<button
                    class="btn btn-sm"
                    disabled=${busy === s.stage}
                    onClick=${() => act(s.stage, () => api.setApprovalMode(s.stage, 'review'), 'Stage set to review')}
                  >
                    Set review
                  </button>`}
                  ${s.override &&
                  html`<button
                    class="btn btn-ghost btn-sm"
                    disabled=${busy === s.stage}
                    onClick=${() => act(s.stage, () => api.revertApprovalMode(s.stage), 'Override reverted')}
                  >
                    Revert to configured
                  </button>`}
                </div>
              </div>
            </article>
          `,
        )}
      </div>
    <//>
  `;
}

/**
 * One intent, opened up: what makes it fire and what it actually says.
 *
 * The list can only ever show counts, and a count is the one thing you never
 * need to know — "12 triggers" doesn't tell you why a lead's message matched
 * this intent, or which of the four variants they were sent. Editing still
 * happens in the YAML on disk; this is the read half, so you can check the copy
 * without leaving the console to open a file.
 */
function KbIntentDetail({ intentKey, onClose }) {
  const state = useAsync(() => api.kbIntent(intentKey), [intentKey]);
  const intent = state.data?.intent;
  const variants = Array.isArray(intent?.variants) ? intent.variants : [];
  const triggers = Array.isArray(intent?.triggers) ? intent.triggers : [];

  return html`
    <div class="kb-detail">
      <div class="kb-detail-head">
        <strong>${intentKey}</strong>
        <button class="btn btn-sm btn-ghost" onClick=${onClose}>✕ close</button>
      </div>
      ${state.loading && html`<div class="sub muted">Loading…</div>`}
      ${state.error && html`<div class="sub bad">${state.error.message}</div>`}
      ${intent &&
      html`
        ${intent.description && html`<div class="sub">${String(intent.description).trim()}</div>`}
        ${triggers.length > 0 &&
        html`
          <div class="kb-section">
            <span class="kv-k">Fires on</span>
            <div class="chips">${triggers.map((t) => html`<span class="chip" key=${t}>${t}</span>`)}</div>
          </div>
        `}
        ${variants.length > 0
          ? html`
              <div class="kb-section">
                <span class="kv-k">Replies (${variants.length} variant${variants.length === 1 ? '' : 's'})</span>
                ${variants.map(
                  (v, i) => html`
                    <div class="kb-variant" key=${v.variant_letter ?? i}>
                      <div class="kb-variant-head">
                        <${Badge} kind="info">${v.variant_letter ?? String(i + 1)}<//>
                        ${v.language && html`<${Badge} kind="muted">${v.language}<//>`}
                        ${Array.isArray(v.channel_constraints) &&
                        html`<span class="sub muted">${v.channel_constraints.join(', ')}</span>`}
                      </div>
                      <div class="kb-copy">${String(v.copy_template ?? '').trim()}</div>
                    </div>
                  `,
                )}
              </div>
            `
          : html`<div class="sub muted">No variants — this intent falls through to the planner.</div>`}
      `}
    </div>
  `;
}

function KbPanel({ onToast }) {
  const [search, setSearch] = useState('');
  const [openIntent, setOpenIntent] = useState(null);
  const state = useAsync(() => api.kb(search), [search]);
  const [busy, setBusy] = useState(false);

  const reload = async () => {
    setBusy(true);
    try {
      const r = await api.reloadKb();
      onToast({ kind: 'good', text: `KB reloaded — ${r.intents} intents, ${r.embeddedIntents} embedded` });
      state.reload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return html`
    <${Panel}
      title="Knowledge base"
      note=${`${state.data?.stats?.intents ?? 0} intents, ${state.data?.stats?.embeddedIntents ?? 0} embedded`}
      state=${state}
      actions=${html`<input
        class="search"
        style="width:150px;margin:0"
        placeholder="filter intents"
        value=${search}
        onInput=${(e) => setSearch(e.currentTarget.value)}
      />`}
    >
      ${state.data?.intents?.length === 0 && html`<${Empty}>No intents match.<//>`}
      <div class="kb-list">
        ${(state.data?.intents ?? []).map(
          (i) => html`
            <button
              key=${i.intent_key}
              class="kb-row ${openIntent === i.intent_key ? 'kb-row-on' : ''}"
              onClick=${() => setOpenIntent(openIntent === i.intent_key ? null : i.intent_key)}
            >
              <span class="kv-k">${i.intent_key}</span>
              <span class="kv-v">${i.variants} variants · ${i.triggers} triggers</span>
            </button>
          `,
        )}
      </div>
      ${openIntent && html`<${KbIntentDetail} intentKey=${openIntent} onClose=${() => setOpenIntent(null)} />`}
      <div class="draft-actions">
        <${ConfirmButton}
          label="Reload + re-embed (spends money)"
          confirmLabel="Click again to reload"
          className="btn btn-sm"
          disabled=${busy}
          onConfirm=${reload}
        />
      </div>
    <//>
  `;
}

function PlatformPanel({ onToast }) {
  const state = useAsync(() => api.platform(), []);
  const [busy, setBusy] = useState(false);

  const resume = async () => {
    setBusy(true);
    try {
      const r = await api.resumeWhatsApp();
      onToast({ kind: 'good', text: `${r.accounts_resumed} WhatsApp account(s) resumed` });
      state.reload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return html`
    <${Panel} title="WhatsApp platform" note="Meta-reported template and number health" state=${state}>
      ${state.data?.entities?.length === 0 && html`<${Empty}>No platform state recorded.<//>`}
      <${KvGrid}
        rows=${(state.data?.entities ?? []).map((e) => [
          `${e.name ?? e.entity_id ?? '—'}`,
          `${e.status ?? '—'}${e.quality ? ` · ${e.quality}` : ''}`,
        ])}
      />
      <div class="draft-actions">
        <${ConfirmButton}
          label="Resume paused WhatsApp sends"
          confirmLabel="Click again — re-enables customer sends"
          className="btn btn-sm"
          disabled=${busy}
          onConfirm=${resume}
        />
      </div>
    <//>
  `;
}

/** Weekday × hour heatmap of learned send performance. */
function SendTimePanel() {
  const state = useAsync(() => api.sendtime(), []);
  const slots = state.data?.slots ?? [];
  const labels = state.data?.weekday_labels ?? [];
  const maxScore = Math.max(...slots.map((s) => s.score), 0.0001);

  const byDay = {};
  for (const s of slots) (byDay[s.weekday] ??= []).push(s);

  return html`
    <${Panel}
      title="Send-time grid"
      note=${state.data?.enabled ? 'Steering cold outreach placement' : 'Learned but NOT steering (disabled in config)'}
      state=${state}
    >
      ${slots.length === 0 && html`<${Empty}>No send-time data yet.<//>`}
      ${slots.length > 0 &&
      html`<div class="heatmap">
        ${Object.keys(byDay)
          .sort((a, b) => a - b)
          .map(
            (day) => html`
              <div class="heat-row" key=${day}>
                <span class="heat-label">${labels[day] ?? day}</span>
                <span class="heat-cells">
                  ${byDay[day]
                    .sort((a, b) => a.hour - b.hour)
                    .map(
                      (s) => html`
                        <span
                          key=${s.hour}
                          class="heat-cell ${s.allowed ? '' : 'heat-blocked'}"
                          title=${`${s.hour}:00 — score ${s.score.toFixed(2)}, ${s.sends} sends, ${s.replies} replies${s.allowed ? '' : ' (outside allowed window)'}`}
                          style=${`opacity:${s.allowed ? 0.15 + (s.score / maxScore) * 0.85 : 0.08}`}
                        ></span>
                      `,
                    )}
                </span>
              </div>
            `,
          )}
      </div>
      <div class="sub" style="margin-top:6px">Darker = better historical reply rate. Faded = outside the allowed send window.</div>`}
    <//>
  `;
}

function DigestPanel() {
  const state = useAsync(() => api.digest(), []);
  return html`
    <${Panel} title="Weekly digest" note="Rendered on demand — not sent to Telegram" state=${state}>
      <pre class="digest">${state.data?.digest ?? ''}</pre>
    <//>
  `;
}

function DocsPanel() {
  const state = useAsync(() => api.docs(), []);
  const s = state.data?.last_sync;
  return html`
    <${Panel} title="Docs corpus" note="External product-docs repo, embedded for RAG" state=${state}>
      <${KvGrid}
        rows=${[
          ['Embedded chunks', state.data?.embedded_chunks ?? '—'],
          ['Last sync', s ? timeAgo(s.at) : 'never'],
          ['Status', s?.status ?? '—'],
          ['Files', s?.files ?? '—'],
        ]}
      />
    <//>
  `;
}

export function ConfigView({ onToast }) {
  return html`
    <section>
      <header class="section-head">
        <h2>Config</h2>
        <div class="sub">What the agent knows and how autonomously it acts. Nothing here writes YAML to disk.</div>
      </header>

      <${ApprovalModesPanel} onToast=${onToast} />

      <div class="control-grid">
        <${KbPanel} onToast=${onToast} />
        <${DocsPanel} />
        <${PlatformPanel} onToast=${onToast} />
        <${SendTimePanel} />
      </div>

      <${DigestPanel} />
    </section>
  `;
}
