/**
 * Growth — lead discovery and outreach sequences.
 *
 * Both halves spend money or contact customers, so every action here states its
 * consequence in the button rather than in a tooltip. Discovery is split into
 * "what would auto pick?" and "run it", because Telegram's `/discover auto`
 * fuses the two and there is no way to see the choice without paying for it.
 */

import { useState } from '../vendor/hooks.mjs';
import { html, Badge, Empty, Panel, KvGrid, useAsync, timeAgo, ConfirmButton } from '../ui.js';
import { api } from '../api.js';

function DiscoveryRunner({ strategies, onToast }) {
  const [mode, setMode] = useState('source');
  const [source, setSource] = useState('mock');
  const [strategy, setStrategy] = useState('');
  const [geo, setGeo] = useState('Pune');
  const [max, setMax] = useState(10);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const r = await api.runDiscovery({
        ...(mode === 'source' ? { source } : { strategy }),
        geo,
        max_results: Number(max),
      });
      onToast({
        kind: 'good',
        text: `Dispatched ${r.jobs.length} discovery job${r.jobs.length === 1 ? '' : 's'} for ${r.geo}`,
      });
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const names = (strategies?.strategies ?? []).map((s) => s.name);
  const synth = (strategies?.synthesized ?? []).map((s) => s.name);
  const allStrategies = [...names, ...synth, strategies?.hybrid_all].filter(Boolean);

  return html`
    <div class="composer">
      <div class="composer-head">
        <span>Run discovery — every real provider bills per call</span>
      </div>
      <div class="filters" style="margin-bottom:9px">
        <button class="chip ${mode === 'source' ? 'chip-on' : ''}" onClick=${() => setMode('source')}>
          Single provider
        </button>
        <button class="chip ${mode === 'strategy' ? 'chip-on' : ''}" onClick=${() => setMode('strategy')}>
          Strategy fan-out
        </button>
      </div>
      <div class="form-grid">
        ${mode === 'source'
          ? html`<label class="field">
              <span>Provider</span>
              <select value=${source} disabled=${busy} onChange=${(e) => setSource(e.currentTarget.value)}>
                ${(strategies?.valid_sources ?? []).map((s) => html`<option value=${s} key=${s}>${s}</option>`)}
              </select>
            </label>`
          : html`<label class="field">
              <span>Strategy</span>
              <select value=${strategy} disabled=${busy} onChange=${(e) => setStrategy(e.currentTarget.value)}>
                <option value="">— pick —</option>
                ${allStrategies.map((s) => html`<option value=${s} key=${s}>${s}</option>`)}
              </select>
            </label>`}
        <label class="field">
          <span>Geo</span>
          <input value=${geo} disabled=${busy} onInput=${(e) => setGeo(e.currentTarget.value)} />
        </label>
        <label class="field">
          <span>Max results</span>
          <input type="number" min="1" max="50" value=${max} disabled=${busy} onInput=${(e) => setMax(e.currentTarget.value)} />
        </label>
      </div>
      <div class="draft-actions">
        <${ConfirmButton}
          label="Run discovery (spends money)"
          confirmLabel="Click again to dispatch"
          className="btn btn-primary"
          disabled=${busy || (mode === 'strategy' && !strategy)}
          onConfirm=${run}
        />
      </div>
    </div>
  `;
}

function SequencesPanel({ onToast }) {
  const state = useAsync(() => api.sequences({ limit: 100 }), []);
  const [busyId, setBusyId] = useState(null);

  const act = async (id, fn, label) => {
    setBusyId(id);
    try {
      await fn();
      onToast({ kind: 'good', text: label });
      state.reload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  return html`
    <${Panel}
      title="Outreach sequences"
      note="Multi-touch cold sequences. Approving a touch sends it immediately; killing one stops every remaining touch for that lead."
      state=${state}
    >
      ${state.data?.sequences?.length === 0 && html`<${Empty}>No sequences.<//>`}
      <div class="rows">
        ${(state.data?.sequences ?? []).map(
          (s) => html`
            <article class="row" key=${s.id}>
              <div class="row-main" style="cursor:default">
                <div class="row-top">
                  <strong class="row-name">${s.business_name || '(unknown)'}</strong>
                  <${Badge} kind=${s.status === 'active' ? 'good' : 'muted'}>${s.status}<//>
                  ${s.strategy && html`<${Badge} kind="muted">${s.strategy}<//>`}
                  <${Badge} kind="info">step ${s.step}<//>
                  ${s.pending_approval && html`<${Badge} kind="warn">awaiting approval<//>`}
                  <span class="row-age">${s.next_touch_at ? `next ${timeAgo(s.next_touch_at)}` : ''}</span>
                </div>
                ${s.status === 'active' &&
                html`<div class="draft-actions">
                  ${s.pending_approval &&
                  html`<${ConfirmButton}
                    label="Approve + send touch"
                    confirmLabel="Click again — this sends"
                    className="btn btn-primary btn-sm"
                    disabled=${busyId === s.id}
                    onConfirm=${() => act(s.id, () => api.approveTouch(s.id), 'Touch sent')}
                  />`}
                  <${ConfirmButton}
                    label="Kill sequence"
                    confirmLabel="Click again — irreversible"
                    className="btn btn-danger btn-sm"
                    disabled=${busyId === s.id}
                    onConfirm=${() => act(s.id, () => api.killSequence(s.id, 'killed from ops console'), 'Sequence killed')}
                  />
                </div>`}
              </div>
            </article>
          `,
        )}
      </div>
    <//>
  `;
}

export function GrowthView({ onToast }) {
  const strategies = useAsync(() => api.discoveryStrategies(), []);
  const rank = useAsync(() => api.discoveryRank(30), []);
  const auto = useAsync(() => api.discoveryAutoPreview(30), []);
  const limits = useAsync(() => api.channelLimits(), []);
  // Sequence STRATEGY performance, as opposed to discovery-provider performance
  // above. Both endpoints existed and neither was reachable from the console —
  // so "which opener sequence actually converts" was a Telegram-only answer.
  const seqStrategies = useAsync(() => api.sequenceStrategies(), []);
  const seqRank = useAsync(() => api.sequenceRank(30), []);

  return html`
    <section>
      <header class="section-head">
        <h2>Growth</h2>
        <div class="sub">Discovery and outreach sequences.</div>
      </header>

      <${DiscoveryRunner} strategies=${strategies.data} onToast=${onToast} />

      <div class="control-grid">
        <${Panel} title="Auto-pick preview" note="What /discover auto would choose — nothing runs" state=${auto}>
          <${KvGrid}
            rows=${[
              ['Would pick', auto.data?.picked ?? '—'],
              ['Reason', auto.data?.reason ?? '—'],
              ['Considered', (auto.data?.considered ?? []).join(', ') || '—'],
            ]}
          />
        <//>

        <${Panel} title="Channel caps today" state=${limits}>
          <${KvGrid}
            rows=${(limits.data?.channels ?? []).map((c) => [
              c.channel,
              c.cap === null ? '—' : `${c.used ?? 0} / ${c.cap}`,
            ])}
          />
        <//>

        <${Panel} title="Provider ranking" note="Last 30 days, composite score" state=${rank}>
          ${(rank.data?.rankings ?? []).length === 0
            ? html`<${Empty}>Not enough discovery history yet.<//>`
            : html`<${KvGrid}
                rows=${(rank.data?.rankings ?? []).map((r) => [
                  r.strategy ?? r.source ?? '—',
                  typeof r.composite_score === 'number' ? r.composite_score.toFixed(3) : '—',
                ])}
              />`}
        <//>

        <${Panel} title="Configured strategies" state=${strategies}>
          <${KvGrid}
            rows=${(strategies.data?.strategies ?? []).map((s) => [s.name, s.sources.join(', ') || '—'])}
          />
        <//>

        <${Panel} title="Sequence strategies" note="Configured multi-touch sequences" state=${seqStrategies}>
          <${KvGrid}
            rows=${(seqStrategies.data?.strategies ?? []).map((s) => [
              s.name ?? '—',
              `${s.steps ?? s.total_steps ?? '?'} steps${s.park_after_touches ? ` · park after ${s.park_after_touches}` : ''}`,
            ])}
          />
        <//>

        <${Panel} title="Sequence performance" note="Last 30 days — reply / demo / won rate per strategy" state=${seqRank}>
          ${(seqRank.data?.rankings ?? []).length === 0
            ? html`<${Empty}>Not enough sequence history yet.<//>`
            : html`<${KvGrid}
                rows=${(seqRank.data?.rankings ?? []).map((r) => [
                  r.strategy ?? r.strategy_name ?? '—',
                  `${r.sample ?? r.samples ?? 0} run${(r.sample ?? r.samples ?? 0) === 1 ? '' : 's'}` +
                    (typeof r.reply_rate === 'number' ? ` · ${(r.reply_rate * 100).toFixed(0)}% reply` : '') +
                    (typeof r.won_rate === 'number' ? ` · ${(r.won_rate * 100).toFixed(0)}% won` : ''),
                ])}
              />`}
        <//>
      </div>

      <${SequencesPanel} onToast=${onToast} />
    </section>
  `;
}
