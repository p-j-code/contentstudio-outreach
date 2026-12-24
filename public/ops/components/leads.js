/**
 * Leads browser + lead detail.
 *
 * The detail pane is the "everything about this business" view the operator
 * asked for: the record, every thread (one per contact per channel — a business
 * can have several), and a way into any of them.
 */

import { useEffect, useState, useCallback } from '../vendor/hooks.mjs';
import { html, Badge, Spinner, ErrorBox, Empty, timeAgo, ConfirmButton } from '../ui.js';
import { api } from '../api.js';
import { LeadManualPanel } from './lead-manual.js';
import { ProposalPreview } from './close.js';

export function LeadList({ selectedId, onSelect, onNew, refreshKey }) {
  const [q, setQ] = useState('');
  const [state, setState] = useState({ loading: true, data: null, error: null });

  const load = useCallback(async (query) => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await api.leads({ q: query, limit: 100 });
      setState({ loading: false, data, error: null });
    } catch (error) {
      setState({ loading: false, data: null, error });
    }
  }, []);

  // Debounced search — one request per pause in typing, not per keystroke.
  // `refreshKey` re-runs it after a create so the new lead appears without a
  // reload; it deliberately keeps whatever the operator has typed.
  useEffect(() => {
    const t = setTimeout(() => load(q), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, load, refreshKey]);

  return html`
    <aside class="lead-list">
      <div class="lead-list-head">
        <input
          class="search"
          type="search"
          placeholder="Search business, owner, email…"
          value=${q}
          onInput=${(e) => setQ(e.currentTarget.value)}
        />
        ${onNew &&
        html`<button class="btn btn-sm btn-primary" title="Add a business by hand" onClick=${onNew}>+ New</button>`}
      </div>
      ${state.loading && html`<${Spinner} label="Searching…" />`}
      ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${() => load(q)} />`}
      ${state.data && state.data.leads.length === 0 && html`<${Empty}>No leads match.<//>`}
      ${state.data &&
      html`<div class="lead-items">
        ${state.data.leads.map(
          (l) => html`
            <button
              key=${l.id}
              class="lead-item ${selectedId === l.id ? 'lead-item-on' : ''}"
              onClick=${() => onSelect(l.id)}
            >
              <div class="lead-item-top">
                <span class="lead-name">${l.business_name}</span>
                ${l.pending_drafts > 0 && html`<${Badge} kind="warn">${l.pending_drafts}<//>`}
              </div>
              <div class="lead-item-sub">
                ${l.city || '—'} ${l.pipeline_stage ? `· ${l.pipeline_stage}` : ''}
                ${l.unsubscribed ? ' · unsubscribed' : ''}
              </div>
              <div class="lead-item-sub muted">${l.email || 'no email'} · ${timeAgo(l.last_activity_at)}</div>
            </button>
          `,
        )}
      </div>`}
    </aside>
  `;
}

/**
 * Persona note editor. This text is fed to the reply planner and lands in the
 * model prompt, so the label says so — presenting it as an ordinary CRM field
 * would hide that editing it changes what customers are told.
 */
function PersonaNote({ leadId, initial, onToast, onSaved }) {
  const [note, setNote] = useState(initial ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => setNote(initial ?? ''), [leadId, initial]);

  const run = async (fn, label) => {
    setBusy(true);
    try {
      await fn();
      onToast({ kind: 'good', text: label });
      onSaved();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return html`
    <div class="panel">
      <h3 style="margin-top:0">Persona note</h3>
      <div class="sub">Read by the planner before it writes a reply — this shapes customer-facing copy.</div>
      <textarea
        class="draft-body"
        rows="3"
        placeholder="e.g. Speaks Hinglish, price-sensitive, prefers WhatsApp"
        value=${note}
        disabled=${busy}
        onInput=${(e) => setNote(e.currentTarget.value)}
      ></textarea>
      <div class="draft-actions">
        <button
          class="btn btn-primary btn-sm"
          disabled=${busy || !note.trim() || note === (initial ?? '')}
          onClick=${() => run(() => api.setNote(leadId, note), 'Persona note saved')}
        >
          Save note
        </button>
        ${initial &&
        html`<button
          class="btn btn-sm"
          disabled=${busy}
          onClick=${() => run(() => api.clearNote(leadId), 'Persona note cleared')}
        >
          Clear
        </button>`}
      </div>
    </div>
  `;
}

function LeadProfileEditor({ lead, onToast, onSaved }) {
  const fields = [
    ['business_name', 'Business name'], ['owner_name', 'Owner name'], ['email', 'Email'],
    ['whatsapp', 'WhatsApp'], ['instagram', 'Instagram'], ['website', 'Website'],
    ['area', 'Area'], ['city', 'City'], ['state', 'State'],
  ];
  const initial = Object.fromEntries(fields.map(([key]) => [key, lead[key] ?? '']));
  const [form, setForm] = useState(initial);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => setForm(initial), [lead.id, lead.updated_at]);
  const dirty = fields.some(([key]) => form[key] !== initial[key]);

  const save = async () => {
    setBusy(true);
    try {
      const patch = Object.fromEntries(fields.filter(([key]) => form[key] !== initial[key]).map(([key]) => [key, form[key]]));
      await api.updateLeadProfile(lead.id, patch, lead.updated_at);
      onToast({ kind: 'good', text: 'Lead profile updated' });
      setOpen(false);
      onSaved();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  if (!open) return html`<button class="btn btn-sm" onClick=${() => setOpen(true)}>Edit profile</button>`;
  return html`
    <div class="panel profile-editor">
      <div class="section-head"><div><h3 style="margin:0">Edit lead profile</h3><div class="sub">Contact and CRM fields only. Consent, scores, and lifecycle state are protected.</div></div></div>
      <div class="form-grid">
        ${fields.map(([key, label]) => html`<label><span>${label}</span><input
          type=${key === 'email' ? 'email' : key === 'website' ? 'url' : 'text'}
          value=${form[key]} disabled=${busy} required=${key === 'business_name'}
          onInput=${(e) => setForm({ ...form, [key]: e.currentTarget.value })}
        /></label>`)}
      </div>
      <div class="draft-actions">
        <button class="btn btn-primary btn-sm" disabled=${busy || !dirty || !form.business_name.trim()} onClick=${save}>Save profile</button>
        <button class="btn btn-sm" disabled=${busy} onClick=${() => { setForm(initial); setOpen(false); }}>Cancel</button>
        ${dirty && html`<span class="hint">unsaved changes</span>`}
      </div>
    </div>
  `;
}

/**
 * Duplicate merge. Discovery finds the same shop through two providers often
 * enough that this matters, and the endpoint existed with nothing calling it —
 * so the only way to collapse a duplicate was Telegram.
 */
function MergeLeads({ leadId, onToast, onMerged }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [target, setTarget] = useState(null); // {id, business_name, city}
  const [busy, setBusy] = useState(false);

  // Search by name instead of asking for an id. Nobody knows a 24-character
  // ObjectId by heart, so the old input meant leaving the console to look one
  // up — for an action whose whole point is that you already spotted the
  // duplicate on screen. Self is filtered out: merging a lead into itself is
  // rejected server-side, but offering it at all reads as a valid choice.
  useEffect(() => {
    const needle = q.trim();
    if (needle.length < 2) {
      setResults([]);
      return undefined;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .leads({ q: needle, limit: 8 })
        .then((d) => {
          if (!cancelled) setResults((d.leads ?? []).filter((l) => l.id !== leadId));
        })
        .catch(() => {
          if (!cancelled) setResults([]);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [q, leadId]);

  const merge = async () => {
    setBusy(true);
    try {
      const r = await api.mergeLeads(leadId, target.id);
      onToast({ kind: 'good', text: `Merged into ${target.business_name} — ${r.moved_messages ?? 0} messages moved` });
      onMerged();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  if (target) {
    return html`
      <div class="manual-log-row">
        <span class="sub">
          Merge this lead into <strong>${target.business_name}</strong>
          ${target.city ? html`<span class="muted"> · ${target.city}</span>` : ''} — this record is absorbed and
          disappears.
        </span>
        <${ConfirmButton}
          label="Merge"
          confirmLabel="Click again — this lead is absorbed"
          className="btn btn-sm btn-danger"
          disabled=${busy}
          onConfirm=${merge}
        />
        <button class="btn btn-sm btn-ghost" disabled=${busy} onClick=${() => setTarget(null)}>Pick another</button>
      </div>
    `;
  }

  return html`
    <div class="merge-picker">
      <input
        class="input-grow"
        placeholder="merge THIS lead into… (search the surviving business by name)"
        value=${q}
        onInput=${(e) => setQ(e.currentTarget.value)}
      />
      ${results.length > 0 &&
      html`<div class="merge-results">
        ${results.map(
          (l) => html`
            <button key=${l.id} class="merge-result" onClick=${() => setTarget(l)}>
              <strong>${l.business_name}</strong>
              <span class="sub muted">
                ${[l.city, l.pipeline_stage, l.email].filter(Boolean).join(' · ') || 'no details'}
              </span>
            </button>
          `,
        )}
      </div>`}
      ${q.trim().length >= 2 && results.length === 0 && html`<div class="sub muted">No other lead matches.</div>`}
    </div>
  `;
}

/** Full decision trail for one lead — every stage change, draft and dispatch. */
function LeadAudit({ leadId }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState({ loading: false, data: null, error: null });

  const load = useCallback(async () => {
    setState({ loading: true, data: null, error: null });
    try {
      setState({ loading: false, data: await api.auditLead(leadId), error: null });
    } catch (error) {
      setState({ loading: false, data: null, error });
    }
  }, [leadId]);

  return html`
    <div class="lead-audit">
      <button
        class="btn btn-sm btn-ghost"
        onClick=${() => {
          const next = !open;
          setOpen(next);
          if (next && !state.data) load();
        }}
      >
        ${open ? 'Hide audit trail' : 'Audit trail'}
      </button>
      ${open && state.loading && html`<${Spinner} label="Loading audit…" />`}
      ${open && state.error && html`<${ErrorBox} error=${state.error} onRetry=${load} />`}
      ${open &&
      state.data &&
      html`<div class="timeline">
        ${(state.data.events ?? state.data.audit ?? []).map(
          (e, i) => html`
            <div class="tl-entry" key=${i}>
              <div class="tl-gutter">•</div>
              <div class="tl-body">
                <div class="tl-head">
                  <strong>${e.type ?? e.event ?? 'event'}</strong>
                  <span class="sub muted">${timeAgo(e.at ?? e.ts ?? e.createdAt)}</span>
                </div>
                ${(e.detail ?? e.summary) && html`<div class="tl-text">${e.detail ?? e.summary}</div>`}
              </div>
            </div>
          `,
        )}
        ${(state.data.events ?? state.data.audit ?? []).length === 0 &&
        html`<${Empty}>No audit events recorded.<//>`}
      </div>`}
    </div>
  `;
}

function LeadActions({ leadId, onToast, onReload, onRemoved }) {
  const [busy, setBusy] = useState(false);

  const run = async (fn, label) => {
    setBusy(true);
    try {
      const r = await fn();
      onToast({ kind: 'good', text: typeof label === 'function' ? label(r) : label });
      onReload();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return html`
    <div class="draft-actions">
      <button
        class="btn btn-sm"
        disabled=${busy}
        title="Re-runs the enrichment provider chain. This spends money."
        onClick=${() =>
          run(
            () => api.enrichLead(leadId),
            (r) => (r.added ? 'Enrichment queued' : 'Enrichment already queued'),
          )}
      >
        Re-enrich (costs money)
      </button>
      <${ConfirmButton}
        label="Draft proposal"
        confirmLabel="Click again — one AI call"
        className="btn btn-sm"
        disabled=${busy}
        onConfirm=${() =>
          run(
            () => api.propose(leadId, {}),
            (r) => `Proposal drafted (${r.tier}) — approve it in the queue`,
          )}
      />
      <${ConfirmButton}
        label="Call now"
        confirmLabel="Click again — this dials"
        className="btn btn-sm"
        disabled=${busy}
        onConfirm=${() =>
          run(
            () => api.placeCall(leadId),
            (r) => (r.status === 'dialing' ? 'Dialing…' : `Not dialed: ${r.reason}`),
          )}
      />
      <${ConfirmButton}
        label="Delete lead"
        confirmLabel="Click again — there is no undo"
        className="btn btn-danger btn-sm"
        disabled=${busy}
        onConfirm=${async () => {
          setBusy(true);
          try {
            const r = await api.removeLead(leadId);
            onToast({
              kind: 'good',
              text: r.already_deleted ? 'Already deleted' : `Lead deleted (${r.message_count} messages retained)`,
            });
            onRemoved();
          } catch (err) {
            onToast({ kind: 'bad', text: err.message });
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  `;
}

export function LeadDetail({ leadId, onOpenThread, onToast, onRemoved }) {
  const [state, setState] = useState({ loading: true, lead: null, threads: [], contacts: [], error: null });
  // Sub-tab rather than one long scroll: the record and the manual-outreach
  // workspace are used at different moments (looking something up vs. logging a
  // call you just finished), and stacking them buried the second one.
  const [view, setView] = useState('record');

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const [leadRes, threadRes, contactRes] = await Promise.all([
        api.lead(leadId),
        api.leadThreads(leadId),
        api.contactDetails(leadId),
      ]);
      setState({
        loading: false,
        lead: leadRes.lead,
        threads: threadRes.threads,
        contacts: contactRes.contacts,
        error: null,
      });
    } catch (error) {
      setState({ loading: false, lead: null, threads: [], contacts: [], error });
    }
  }, [leadId]);

  useEffect(() => {
    load();
  }, [load]);

  if (state.loading) return html`<${Spinner} label="Loading lead…" />`;
  if (state.error) return html`<${ErrorBox} error=${state.error} onRetry=${load} />`;
  if (!state.lead) return null;

  const l = state.lead;
  const fields = [
    ['Owner', l.owner_name],
    ['City', l.city],
    ['Stage', l.pipeline_stage],
    ['Tier', l.tier],
    ['ICP score', l.icp_score],
    ['Deal weight', l.deal_weight],
    ['Email', l.email],
    ['WhatsApp', l.whatsapp],
    ['Instagram', l.instagram],
    ['Subscription', l.subscription_tier],
    ['Revenue (₹)', l.revenue_inr],
  ].filter(([, v]) => v !== null && v !== undefined && v !== '');

  return html`
    <section class="lead-detail">
      <header class="section-head">
        <div>
          <h2>${l.business_name}</h2>
          <div class="sub">
            ${l.email_unsubscribed
              ? html`<${Badge} kind="bad">unsubscribed<//>`
              : l.email_verified
                ? html`<${Badge} kind="good">email verified<//>`
                : html`<${Badge} kind="muted">email unverified<//>`}
          </div>
        </div>
        <div class="filters">
          <button class="btn btn-sm ${view === 'record' ? 'btn-primary' : 'btn-ghost'}" onClick=${() => setView('record')}>
            Record
          </button>
          <button class="btn btn-sm ${view === 'manual' ? 'btn-primary' : 'btn-ghost'}" onClick=${() => setView('manual')}>
            Manual outreach
          </button>
          <button class="btn btn-sm btn-ghost" onClick=${load}>Refresh</button>
        </div>
      </header>

      ${view === 'manual' && html`<${LeadManualPanel} leadId=${leadId} onToast=${onToast} />`}

      ${view === 'record' &&
      html`<div>
      <div class="kv-grid">
        ${fields.map(([k, v]) => html`<div class="kv"><span class="kv-k">${k}</span><span class="kv-v">${v}</span></div>`)}
      </div>

      <div class="draft-actions"><${LeadProfileEditor} lead=${l} onToast=${onToast} onSaved=${load} /></div>

      <${LeadActions} leadId=${leadId} onToast=${onToast} onReload=${load} onRemoved=${onRemoved ?? load} />

      <${PersonaNote} leadId=${leadId} initial=${l.persona_notes} onToast=${onToast} onSaved=${load} />

      <${ProposalPreview} leadId=${leadId} onToast=${onToast} onCreated=${load} />

      <${LeadAudit} leadId=${leadId} />

      <${MergeLeads} leadId=${leadId} onToast=${onToast} onMerged=${onRemoved ?? load} />

      ${state.contacts.length > 0 &&
      html`
        <h3>People (${state.contacts.length})</h3>
        <div class="kv-grid">
          ${state.contacts.map(
            (c) => html`
              <div class="kv" key=${c.id}>
                <span class="kv-k">
                  ${c.name || '(unnamed)'}${c.role ? ` · ${c.role}` : ''}
                  ${c.is_primary && html`<${Badge} kind="info">primary<//>`}
                </span>
                <span class="kv-v">${c.email || c.whatsapp || c.instagram || '—'}</span>
              </div>
            `,
          )}
        </div>
      `}

      <h3>Conversations</h3>
      ${state.threads.length === 0 && html`<${Empty}>No conversations with this lead yet.<//>`}
      <div class="thread-cards">
        ${state.threads.map(
          (t) => html`
            <button key=${t.conversation_id} class="thread-card" onClick=${() => onOpenThread(t, l.id)}>
              <div class="thread-card-top">
                <strong>${t.contact.name || t.contact.address || 'Unknown contact'}</strong>
                <${Badge} kind="muted">${t.channel}<//>
                ${t.pending_drafts > 0 && html`<${Badge} kind="warn">${t.pending_drafts} pending<//>`}
              </div>
              <div class="sub">${t.subject || t.contact.address || '—'}</div>
              <div class="sub muted">
                ${t.total_inbound} in / ${t.total_outbound} out · ${timeAgo(t.last_activity_at)}
                ${t.avg_sentiment && t.avg_sentiment !== 'unknown' ? ` · ${t.avg_sentiment}` : ''}
              </div>
            </button>
          `,
        )}
      </div>
      </div>`}
    </section>
  `;
}
