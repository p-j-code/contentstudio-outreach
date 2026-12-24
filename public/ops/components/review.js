/**
 * Review queue — tier A/B leads waiting to be admitted to automated outreach,
 * plus manual lead creation.
 *
 * Approving is the moment a business starts receiving automated cold email, so
 * each card shows the ICP evidence (tier, score, channels) rather than making
 * the operator open the lead to decide. Rejecting is effectively terminal, so
 * it is a confirm-twice action.
 */

import { useEffect, useState, useCallback } from '../vendor/hooks.mjs';
import { html, Badge, Spinner, ErrorBox, Empty, timeAgo, ConfirmButton } from '../ui.js';
import { api } from '../api.js';
import { ImportView } from './import.js';
import { NewLeadForm } from './new-lead.js';

export function ReviewView({ onToast, onOpenLead }) {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [busyId, setBusyId] = useState(null);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await api.reviewQueue({ limit: 100 });
      setState({ loading: false, data, error: null });
    } catch (error) {
      setState({ loading: false, data: null, error });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const decide = async (leadId, decision) => {
    setBusyId(leadId);
    try {
      await api.decideReview(leadId, decision);
      onToast({
        kind: decision === 'approve' ? 'good' : 'bad',
        text: decision === 'approve' ? 'Lead approved for outreach' : 'Lead rejected',
      });
      await load();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  return html`
    <section>
      <header class="section-head">
        <div>
          <h2>Review queue</h2>
          <div class="sub">
            Tier A/B leads awaiting admission to automated outreach. Approving starts real cold email.
          </div>
        </div>
        <div class="filters">
          <button class="btn btn-sm" onClick=${load}>Refresh</button>
          <button class="btn btn-sm" onClick=${() => setImporting(!importing)}>Bulk import</button>
          <button class="btn btn-sm btn-primary" onClick=${() => setCreating(!creating)}>New lead</button>
        </div>
      </header>

      ${importing &&
      html`<${ImportView}
        onToast=${onToast}
        onImported=${() => {
          setImporting(false);
          load();
        }}
      />`}

      ${creating &&
      html`<${NewLeadForm}
        onDone=${(msg, leadId) => {
          onToast({ kind: 'good', text: msg });
          setCreating(false);
          load();
          if (leadId) onOpenLead(leadId);
        }}
        onError=${(err) => onToast({ kind: 'bad', text: err.message })}
        onCancel=${() => setCreating(false)}
      />`}

      ${state.loading && html`<${Spinner} label="Loading review queue…" />`}
      ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${load} />`}
      ${state.data && state.data.leads.length === 0 && html`<${Empty}>Nothing waiting for review.<//>`}

      ${state.data &&
      html`<div class="rows">
        ${state.data.leads.map(
          (l) => html`
            <article class="row" key=${l.lead_id}>
              <div class="row-main" style="cursor:default">
                <div class="row-top">
                  <strong class="row-name">${l.business_name}</strong>
                  ${l.tier && html`<${Badge} kind=${l.tier === 'A' ? 'good' : 'info'}>tier ${l.tier}<//>`}
                  ${typeof l.icp_score === 'number' && html`<${Badge} kind="muted">ICP ${l.icp_score}<//>`}
                  <span class="row-age">${timeAgo(l.created_at)}</span>
                </div>
                <div class="row-sub">
                  ${[l.owner_name, l.city, l.email, l.instagram].filter(Boolean).join(' · ') || 'no contact details'}
                </div>
                <div class="draft-actions">
                  <button
                    class="btn btn-primary btn-sm"
                    disabled=${busyId === l.lead_id}
                    onClick=${() => decide(l.lead_id, 'approve')}
                  >
                    ${busyId === l.lead_id ? 'Working…' : 'Approve for outreach'}
                  </button>
                  <${ConfirmButton}
                    label="Reject"
                    confirmLabel="Click again — this is terminal"
                    className="btn btn-danger btn-sm"
                    disabled=${busyId === l.lead_id}
                    onConfirm=${() => decide(l.lead_id, 'reject')}
                  />
                  <button class="btn btn-ghost btn-sm" onClick=${() => onOpenLead(l.lead_id)}>Open lead</button>
                </div>
              </div>
            </article>
          `,
        )}
      </div>
      ${state.data.total > state.data.leads.length &&
      html`<div class="notice">Showing ${state.data.leads.length} of ${state.data.total}.</div>`}`}
    </section>
  `;
}
