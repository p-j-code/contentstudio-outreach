/**
 * Thread view — the complete conversation with one contact on one channel,
 * including un-sent drafts in their true chronological position, so the
 * operator reads what the agent is about to say in the context of everything
 * already said.
 *
 * A draft is editable inline. "Send" routes through /drafts/:id/edit-and-send,
 * which applies the edit and dispatches under an optimistic-concurrency token —
 * if Telegram (or another tab) changed the draft since this page loaded, the
 * server returns 409 and we surface it rather than sending stale text.
 */

import { useEffect, useState, useCallback } from '../vendor/hooks.mjs';
import { html, Badge, StatusBadge, Spinner, ErrorBox, Empty, timeAgo, absTime, ConfirmButton } from '../ui.js';
import { api } from '../api.js';
import { RegenerateControls } from './regenerate.js';

/**
 * Raw email HTML is rendered in a sandboxed iframe: `sandbox` with no
 * allow-scripts and no allow-same-origin means the markup cannot run script,
 * reach our DOM, read our cookie, or navigate the top frame. Injecting it into
 * the page instead would hand a prospect's mail server script execution inside
 * an authenticated ops console.
 */
function HtmlPart({ html: raw }) {
  // Hook first, THEN the early return — a conditional hook call would desync
  // preact's hook list for this component on the render where `raw` appears.
  const [open, setOpen] = useState(false);
  if (!raw) return null;
  return html`
    <div class="html-part">
      <button class="btn btn-sm btn-ghost" onClick=${() => setOpen(!open)}>
        ${open ? '▾ Hide original HTML' : '▸ Show original HTML'}
      </button>
      ${open &&
      html`<iframe
        class="html-frame"
        sandbox=""
        srcdoc=${raw}
        title="Original email HTML"
      ></iframe>`}
    </div>
  `;
}

function DeliveryLine({ message: m }) {
  const bits = [];
  if (m.sent_at) bits.push(`sent ${absTime(m.sent_at)}`);
  if (m.delivered_at) bits.push(`delivered ${absTime(m.delivered_at)}`);
  if (m.read_at) bits.push(`opened ${absTime(m.read_at)}`);
  if (m.delivery && m.delivery.state && m.delivery.state !== 'delivered') {
    bits.push(`attempt: ${m.delivery.state}${m.delivery.error ? ` — ${m.delivery.error}` : ''}`);
  }
  if (!bits.length) return null;
  return html`<div class="delivery">${bits.join(' · ')}</div>`;
}

function DraftEditor({ message: m, onDone, onError }) {
  const [body, setBody] = useState(m.body);
  const [busy, setBusy] = useState(false);
  const dirty = body !== m.body;

  // A draft replaced underneath us (Telegram approval, regeneration) must not
  // silently keep the stale text in the textarea.
  useEffect(() => setBody(m.body), [m.id, m.body]);

  const run = useCallback(
    async (fn, label) => {
      setBusy(true);
      try {
        await fn();
        onDone(label);
      } catch (err) {
        onError(err);
      } finally {
        setBusy(false);
      }
    },
    [onDone, onError],
  );

  return html`
    <div class="draft-editor">
      <textarea
        class="draft-body"
        rows=${Math.min(20, Math.max(5, body.split('\n').length + 2))}
        value=${body}
        disabled=${busy}
        onInput=${(e) => setBody(e.currentTarget.value)}
      ></textarea>
      <div class="draft-actions">
        <button
          class="btn btn-primary"
          disabled=${busy || !body.trim()}
          onClick=${() =>
            run(
              () =>
                dirty
                  ? api.editAndSend(m.id, body, m.updated_at)
                  : api.sendDraft(m.id, m.updated_at),
              dirty ? 'Edited and approved' : 'Approved',
            )}
        >
          ${busy ? 'Working…' : dirty ? 'Save & Send' : 'Send'}
        </button>
        <button
          class="btn"
          disabled=${busy || !dirty || !body.trim()}
          onClick=${() => run(() => api.editDraft(m.id, body, m.updated_at), 'Draft saved')}
        >
          Save only
        </button>
        <${ConfirmButton}
          label="Reject"
          confirmLabel="Click again to reject"
          disabled=${busy}
          onConfirm=${() => run(() => api.rejectDraft(m.id, 'rejected from ops console'), 'Draft rejected')}
        />
        <${RegenerateControls}
          draftId=${m.id}
          updatedAt=${m.updated_at}
          disabled=${busy || dirty}
          onDone=${onDone}
          onError=${onError}
        />
        ${dirty && html`<span class="hint">unsaved changes</span>`}
      </div>
    </div>
  `;
}

function Message({ message: m, onChanged, onError, onReply }) {
  const inbound = m.direction === 'inbound';
  return html`
    <article class="msg ${inbound ? 'msg-in' : 'msg-out'} ${m.is_draft ? 'msg-draft' : ''}">
      <header class="msg-head">
        <span class="msg-dir">${inbound ? '↙ Received' : '↗ Sent'}</span>
        ${m.subject && html`<span class="msg-subject">${m.subject}</span>`}
        <span class="msg-time" title=${absTime(m.sent_at || m.created_at)}>
          ${timeAgo(m.sent_at || m.created_at)}
        </span>
      </header>

      <div class="msg-meta">
        ${m.approval_status && html`<${StatusBadge} status=${m.approval_status} />`}
        ${m.source && html`<${Badge} kind="muted">${m.source}<//>`}
        ${m.variant_label && html`<${Badge} kind="muted" title="bandit arm">${m.variant_label}<//>`}
        ${m.sentiment && html`<${Badge} kind="info">${m.sentiment.label}<//>`}
        ${m.hallucination_flags > 0 &&
        html`<${Badge}
          kind="bad"
          title=${[
            ...(m.hallucination_detail?.unsupported_claims ?? []),
            ...(m.hallucination_detail?.price_mismatches ?? []),
            ...(m.hallucination_detail?.unfilled_blanks ?? []).map((b) => `${b} is not filled in`),
          ].join(' | ')}
          >⚠ ${m.hallucination_flags} flag${m.hallucination_flags > 1 ? 's' : ''}<//
        >`}
        ${m.sent_manually && html`<${Badge} kind="muted">sent manually<//>`}
        ${m.in_reply_to && html`<${Badge} kind="muted" title=${m.in_reply_to}>threaded<//>`}
        ${m.ai_cost_inr ? html`<${Badge} kind="muted">₹${m.ai_cost_inr.toFixed(3)}<//>` : null}
      </div>

      ${m.is_draft
        ? html`<${DraftEditor} message=${m} onDone=${onChanged} onError=${onError} />`
        : html`<div class="msg-body">${m.body}</div>`}

      <${HtmlPart} html=${m.html} />
      <${DeliveryLine} message=${m} />

      ${!m.is_draft &&
      inbound &&
      html`<div class="msg-foot">
        <button class="btn btn-sm btn-ghost" onClick=${() => onReply(m)}>Reply to this message</button>
        <button
          class="btn btn-sm btn-ghost"
          title="Re-run the sentiment classifier on this message (one AI call)"
          onClick=${async () => {
            try {
              const r = await api.reclassifySentiment(m.id);
              onChanged(`Sentiment: ${r.sentiment?.label ?? 'reclassified'}`);
            } catch (err) {
              onError(err);
            }
          }}
        >
          Re-read sentiment
        </button>
      </div>`}

      ${m.original_draft &&
      m.original_draft !== m.body &&
      html`<details class="original">
        <summary>Agent's original draft (before edit)</summary>
        <div class="msg-body muted">${m.original_draft}</div>
      </details>`}
    </article>
  `;
}

/** Composer for a fresh mail or a reply that inherits the parent's thread. */
function Composer({ leadId, replyTo, onDone, onError, onCancel }) {
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  // A business commonly has several people on file. A fresh compose used to go
  // to whoever the primary contact happened to be, with no way to see who that
  // was — so this shows the recipients on record. (A reply is threaded to the
  // parent's contact and has no choice to make.)
  const [contacts, setContacts] = useState([]);

  useEffect(() => {
    if (replyTo) return undefined;
    let cancelled = false;
    api
      .leadContacts(leadId, 'email')
      .then((r) => {
        if (!cancelled) setContacts(r.contacts ?? []);
      })
      .catch(() => {
        /* the picker is an aid, not a gate — compose still works without it */
      });
    return () => {
      cancelled = true;
    };
  }, [leadId, replyTo]);

  const submit = async (thenSend) => {
    setBusy(true);
    try {
      const created = await api.compose({
        lead_id: leadId,
        body,
        channel: 'email',
        ...(replyTo ? { in_reply_to_message_id: replyTo.id } : { subject }),
      });
      if (thenSend) await api.sendDraft(created.draft_id, created.updated_at);
      onDone(thenSend ? 'Composed and sent' : 'Draft created');
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  return html`
    <div class="composer">
      <div class="composer-head">
        ${replyTo
          ? html`<span>Replying to the message from ${timeAgo(replyTo.sent_at || replyTo.created_at)} — subject and
              thread headers are inherited</span>`
          : html`<span>New email</span>`}
        <button class="btn btn-sm btn-ghost" onClick=${onCancel}>Cancel</button>
      </div>
      ${!replyTo &&
      contacts.length > 0 &&
      html`<div class="sub muted">
        To: ${contacts
          .map((c) => `${c.name || '(unnamed)'}${c.address ? ` <${c.address}>` : ''}${c.role ? ` · ${c.role}` : ''}`)
          .join(' · ')}
      </div>`}
      ${!replyTo &&
      html`<input
        class="composer-subject"
        placeholder="Subject"
        value=${subject}
        disabled=${busy}
        onInput=${(e) => setSubject(e.currentTarget.value)}
      />`}
      <textarea
        class="draft-body"
        rows="10"
        placeholder="Write the email…"
        value=${body}
        disabled=${busy}
        onInput=${(e) => setBody(e.currentTarget.value)}
      ></textarea>
      <div class="draft-actions">
        <button class="btn btn-primary" disabled=${busy || !body.trim()} onClick=${() => submit(true)}>
          ${busy ? 'Working…' : 'Send now'}
        </button>
        <button class="btn" disabled=${busy || !body.trim()} onClick=${() => submit(false)}>
          Save as draft for review
        </button>
      </div>
    </div>
  `;
}

export function ThreadView({ conversationId, leadId, onToast }) {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [composing, setComposing] = useState(null); // null | {replyTo?}

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await api.thread(conversationId);
      setState({ loading: false, data, error: null });
    } catch (error) {
      setState({ loading: false, data: null, error });
    }
  }, [conversationId]);

  useEffect(() => {
    load();
  }, [load]);

  const onChanged = useCallback(
    (label) => {
      onToast({ kind: 'good', text: label });
      setComposing(null);
      load();
    },
    [load, onToast],
  );
  const onError = useCallback((err) => onToast({ kind: 'bad', text: err.message }), [onToast]);

  if (state.loading) return html`<${Spinner} label="Loading thread…" />`;
  if (state.error) return html`<${ErrorBox} error=${state.error} onRetry=${load} />`;

  const { conversation: c, messages, truncated, lead } = state.data;
  const effectiveLeadId = leadId || (lead && lead.id);

  return html`
    <section class="thread">
      <header class="thread-head">
        <div>
          <h2>${c.contact.name || c.contact.address || 'Unknown contact'}</h2>
          <div class="sub">
            ${c.channel} · ${c.contact.address || 'no address'}
            ${c.contact.role ? ` · ${c.contact.role}` : ''} · ${c.total_inbound} in / ${c.total_outbound} out
            ${c.closed ? ' · closed' : ''}
          </div>
        </div>
        <div class="thread-actions">
          <button class="btn btn-sm" onClick=${load}>Refresh</button>
          <button class="btn btn-sm btn-primary" onClick=${() => setComposing({})}>New email</button>
        </div>
      </header>

      ${truncated &&
      html`<div class="notice">Showing the most recent messages only — this thread exceeds the display limit.</div>`}

      ${messages.length === 0 && html`<${Empty}>No messages in this thread yet.<//>`}

      <div class="msg-list">
        ${messages.map(
          (m) =>
            html`<${Message}
              key=${m.id}
              message=${m}
              onChanged=${onChanged}
              onError=${onError}
              onReply=${(msg) => setComposing({ replyTo: msg })}
            />`,
        )}
      </div>

      ${composing &&
      effectiveLeadId &&
      html`<${Composer}
        leadId=${effectiveLeadId}
        replyTo=${composing.replyTo}
        onDone=${onChanged}
        onError=${onError}
        onCancel=${() => setComposing(null)}
      />`}
    </section>
  `;
}
