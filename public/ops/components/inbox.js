/**
 * Approval queue — every outbound draft awaiting an operator decision.
 *
 * This is the screen the operator lives in. Each row is actionable without
 * leaving the list (edit inline, send, reject) because the common case is a
 * quick yes; opening the full thread is one click away for the cases that need
 * context.
 */

import { useEffect, useState, useCallback } from '../vendor/hooks.mjs';
import { html, Badge, StatusBadge, Spinner, ErrorBox, Empty, timeAgo, ConfirmButton } from '../ui.js';
import { api } from '../api.js';
import { RegenerateControls } from './regenerate.js';

const STATUS_FILTERS = [
  { value: '', label: 'Awaiting decision' },
  { value: 'queued', label: 'Queued' },
  { value: 'dispatch_failed', label: 'Failed' },
  { value: 'sent', label: 'Sent' },
  { value: 'rejected', label: 'Rejected' },
];

/**
 * One draft in the approval queue.
 *
 * "I sent this by hand" exists for shadow mode, which holds a draft back and
 * asks the operator to send it themselves. Confirming that used to be possible
 * only through Telegram's `/shadow sent <id>`, so an operator working in the
 * console was left with an approved draft they could neither send nor close.
 */
function InboxRow({ item, onChanged, onError, onOpenThread }) {
  const [expanded, setExpanded] = useState(false);
  const [body, setBody] = useState(item.body);
  const [busy, setBusy] = useState(false);
  const dirty = body !== item.body;
  const actionable = ['pending', 'edited', 'dispatch_failed'].includes(item.approval_status);

  useEffect(() => setBody(item.body), [item.draft_id, item.body]);

  const run = async (fn, label) => {
    setBusy(true);
    try {
      await fn();
      onChanged(label);
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  return html`
    <article class="row ${item.hallucination_flags > 0 ? 'row-flagged' : ''}">
      <div class="row-main" onClick=${() => setExpanded(!expanded)}>
        <div class="row-top">
          <strong class="row-name">${item.business_name}</strong>
          <${StatusBadge} status=${item.approval_status} />
          ${item.ops_composed && html`<${Badge} kind="info">operator-written<//>`}
          ${item.hallucination_flags > 0 && html`<${Badge} kind="bad">⚠ ${item.hallucination_flags}<//>`}
          <span class="row-age">${timeAgo(item.created_at)}</span>
        </div>
        <div class="row-sub">
          ${item.channel}
          ${item.subject ? html` · <span class="row-subject">${item.subject}</span>` : ''}
          ${item.pipeline_stage ? ` · ${item.pipeline_stage}` : ''}
          ${item.tier ? ` · tier ${item.tier}` : ''}
          ${item.variant_label ? ` · ${item.variant_label}` : ''}
        </div>
        ${!expanded && html`<div class="row-preview">${item.preview}</div>`}
      </div>

      ${expanded &&
      html`
        <div class="row-detail">
          <textarea
            class="draft-body"
            rows=${Math.min(18, Math.max(4, body.split('\n').length + 2))}
            value=${body}
            disabled=${busy || !actionable}
            onInput=${(e) => setBody(e.currentTarget.value)}
          ></textarea>
          <div class="draft-actions">
            ${actionable &&
            html`
              <button
                class="btn btn-primary"
                disabled=${busy || !body.trim()}
                onClick=${() =>
                  run(
                    () =>
                      dirty
                        ? api.editAndSend(item.draft_id, body, item.updated_at)
                        : api.sendDraft(item.draft_id, item.updated_at),
                    dirty ? 'Edited and approved' : 'Approved',
                  )}
              >
                ${busy ? 'Working…' : dirty ? 'Save & Send' : 'Send'}
              </button>
              <button
                class="btn"
                disabled=${busy || !dirty || !body.trim()}
                onClick=${() => run(() => api.editDraft(item.draft_id, body, item.updated_at), 'Draft saved')}
              >
                Save only
              </button>
              <${ConfirmButton}
                label="Reject"
                confirmLabel="Click again to reject"
                disabled=${busy}
                onConfirm=${() => run(() => api.rejectDraft(item.draft_id, 'rejected from ops console'), 'Rejected')}
              />
              <${RegenerateControls}
                draftId=${item.draft_id}
                updatedAt=${item.updated_at}
                disabled=${busy || dirty}
                onDone=${onChanged}
                onError=${onError}
              />
              <${ConfirmButton}
                label="I sent this by hand"
                confirmLabel="Click again to confirm"
                className="btn btn-sm btn-ghost"
                disabled=${busy}
                onConfirm=${() => run(() => api.markSentManually(item.draft_id), 'Marked as sent by hand')}
              />
            `}
            <button class="btn btn-ghost" onClick=${() => onOpenThread(item)}>Open full thread</button>
            ${dirty && html`<span class="hint">unsaved changes</span>`}
          </div>
        </div>
      `}
    </article>
  `;
}

export function InboxView({ channel, onToast, onOpenThread }) {
  const [status, setStatus] = useState('');
  const [state, setState] = useState({ loading: true, data: null, error: null });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await api.inbox({ channel, status, limit: 100 });
      setState({ loading: false, data, error: null });
    } catch (error) {
      setState({ loading: false, data: null, error });
    }
  }, [channel, status]);

  useEffect(() => {
    load();
  }, [load]);

  const onChanged = useCallback(
    (label) => {
      onToast({ kind: 'good', text: label });
      load();
    },
    [load, onToast],
  );
  const onError = useCallback((err) => onToast({ kind: 'bad', text: err.message }), [onToast]);

  return html`
    <section class="inbox">
      <header class="section-head">
        <h2>Approval queue</h2>
        <div class="filters">
          ${STATUS_FILTERS.map(
            (f) => html`
              <button
                class="chip ${status === f.value ? 'chip-on' : ''}"
                onClick=${() => setStatus(f.value)}
              >
                ${f.label}
              </button>
            `,
          )}
          <button class="btn btn-sm" onClick=${load}>Refresh</button>
        </div>
      </header>

      ${state.loading && html`<${Spinner} label="Loading queue…" />`}
      ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${load} />`}
      ${state.data &&
      state.data.items.length === 0 &&
      html`<${Empty}>Nothing here. ${status === '' ? 'The queue is clear.' : 'No drafts in this state.'}<//>`}
      ${state.data &&
      html`
        <div class="rows">
          ${state.data.items.map(
            (item) =>
              html`<${InboxRow}
                key=${item.draft_id}
                item=${item}
                onChanged=${onChanged}
                onError=${onError}
                onOpenThread=${onOpenThread}
              />`,
          )}
        </div>
        ${state.data.total > state.data.items.length &&
        html`<div class="notice">
          Showing ${state.data.items.length} of ${state.data.total}. Narrow the filter to see the rest.
        </div>`}
      `}
    </section>
  `;
}
