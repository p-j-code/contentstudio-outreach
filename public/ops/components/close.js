/**
 * Close motion — proposals and payment links.
 *
 * These four endpoints (`proposals`, `proposalPreview`, `approveProposal`,
 * `createPaymentLink`) shipped on the server and in the client, and no component
 * ever called them: the console could CREATE a proposal from the lead detail but
 * had no way to see, approve or bill one. Closing a deal meant switching to
 * Telegram halfway through.
 *
 * The two-step draft → approved → payment link is preserved exactly as the
 * server enforces it, and both irreversible steps are confirm-gated: approving
 * is what licenses a live Razorpay link, and creating the link is what puts a
 * real payment request in front of a customer.
 */

import { useState } from '../vendor/hooks.mjs';
import { html, Badge, Panel, Empty, useAsync, timeAgo, ConfirmButton } from '../ui.js';
import { api } from '../api.js';

const STATUS_KIND = {
  draft: 'warn',
  approved: 'info',
  sent: 'good',
  paid: 'good',
  expired: 'muted',
  rejected: 'muted',
};

function inr(n) {
  if (typeof n !== 'number') return '—';
  return `₹${n.toLocaleString('en-IN')}`;
}

export function CloseView({ onToast }) {
  const [status, setStatus] = useState('');
  const state = useAsync(() => api.proposals({ limit: 100, status: status || undefined }), [status]);
  const [busyId, setBusyId] = useState(null);

  const act = async (id, fn, label) => {
    setBusyId(id);
    try {
      const res = await fn();
      onToast({ kind: 'good', text: typeof label === 'function' ? label(res) : label });
      state.reload();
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
          <h2>Close</h2>
          <div class="sub">
            Proposals and payment links. A proposal must be approved before a link can be minted against it.
          </div>
        </div>
        <div class="filters">
          <select value=${status} onChange=${(e) => setStatus(e.currentTarget.value)}>
            <option value="">all statuses</option>
            <option value="draft">draft</option>
            <option value="approved">approved</option>
            <option value="sent">sent</option>
            <option value="paid">paid</option>
          </select>
          <button class="btn btn-sm btn-ghost" onClick=${state.reload}>↻</button>
        </div>
      </header>

      <${Panel} title="Proposals" note=${`${state.data?.total ?? 0} total`} state=${state}>
        ${state.data?.proposals?.length === 0 &&
        html`<${Empty}>
          No proposals yet. Generate one from a lead's Record tab, or with \`/propose &lt;lead_id&gt;\`.
        <//>`}
        <div class="rows">
          ${(state.data?.proposals ?? []).map(
            (p) => html`
              <article class="row" key=${p.id}>
                <div class="row-main" style="cursor:default">
                  <div class="row-top">
                    <strong class="row-name">${p.business_name || '(unknown lead)'}</strong>
                    <${Badge} kind=${STATUS_KIND[p.status] ?? 'neutral'}>${p.status}<//>
                    ${p.tier && html`<${Badge} kind="muted">${p.tier}<//>`}
                    <${Badge} kind="info">${inr(p.total_price_inr)}<//>
                    <span class="row-age">${timeAgo(p.created_at)}</span>
                  </div>

                  ${p.payment_link_url &&
                  html`<div class="sub">
                    <a href=${p.payment_link_url} target="_blank" rel="noreferrer noopener">
                      ${p.payment_link_url}
                    </a>
                  </div>`}

                  <div class="draft-actions">
                    ${p.status === 'draft' &&
                    html`<${ConfirmButton}
                      label="Approve"
                      confirmLabel="Click again — allows a live payment link"
                      className="btn btn-primary btn-sm"
                      disabled=${busyId === p.id}
                      onConfirm=${() => act(p.id, () => api.approveProposal(p.id), 'Proposal approved')}
                    />`}

                    ${p.status === 'approved' &&
                    !p.payment_link_url &&
                    html`<${ConfirmButton}
                      label="Create payment link"
                      confirmLabel="Click again — creates a real payment request"
                      className="btn btn-primary btn-sm"
                      disabled=${busyId === p.id}
                      onConfirm=${() =>
                        act(
                          p.id,
                          () => api.createPaymentLink(p.id),
                          (r) =>
                            r.payment_link_url
                              ? 'Payment link created and drafted for approval'
                              : 'Payment link created',
                        )}
                    />`}
                  </div>
                </div>
              </article>
            `,
          )}
        </div>
      <//>
    </section>
  `;
}

/**
 * Tier preview + generate, shown on a lead. Separated from the list above
 * because it is lead-scoped: it answers "what would we quote THIS business?"
 * before spending an AI call generating the document.
 */
export function ProposalPreview({ leadId, onToast, onCreated }) {
  const preview = useAsync(() => api.proposalPreview(leadId), [leadId]);
  const [tier, setTier] = useState('');
  const [busy, setBusy] = useState(false);

  const generate = async () => {
    setBusy(true);
    try {
      await api.propose(leadId, { ...(tier && { tier }) });
      onToast({ kind: 'good', text: 'Proposal generated — it is in Close, awaiting approval' });
      onCreated?.();
      preview.reload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const d = preview.data;
  const recommended = d?.tier ?? '';

  return html`
    <${Panel}
      title="Proposal"
      note="The tier we'd quote, before spending an AI call generating the document"
      state=${preview}
    >
      ${d &&
      html`
        <div class="manual-log-row">
          <select value=${tier || recommended} onChange=${(e) => setTier(e.currentTarget.value)}>
            ${(d.tiers ?? []).map(
              (t) => html`<option key=${t} value=${t}>${t}${t === recommended ? ' (recommended)' : ''}</option>`,
            )}
          </select>
          <${ConfirmButton}
            label="Generate proposal"
            confirmLabel="Click again — this bills an AI call"
            className="btn btn-sm btn-primary"
            disabled=${busy}
            onConfirm=${generate}
          />
        </div>
        <div class="sub muted">
          Generated proposals are price-guarded and always routed to review — nothing is sent automatically.
        </div>
      `}
    <//>
  `;
}
