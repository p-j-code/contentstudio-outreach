/**
 * The per-lead manual-outreach panel: who is driving, what happened, what next.
 *
 * Everything an operator does by hand on ONE lead lives here, in the order the
 * work actually happens: see who owns it → record what you just did → set what
 * comes next → read the whole history. Splitting those across tabs would mean
 * three navigations per phone call, which is how a CRM stops getting updated.
 *
 * The log form defaults to "I called them just now", because that is the single
 * most common thing being recorded and it should take one sentence and one click.
 */

import { useCallback, useEffect, useState } from '../vendor/hooks.mjs';
import { html, Badge, Spinner, ErrorBox, Empty, timeAgo, ConfirmButton } from '../ui.js';
import { api } from '../api.js';
import { ChannelBoard } from './channel-board.js';

const MODE_LABEL = {
  agent: { icon: '🤖', text: 'The agent is driving', kind: 'good' },
  manual: { icon: '🙋', text: 'You have this one', kind: 'warn' },
  paused: { icon: '⏸', text: 'Paused — nobody is chasing it', kind: 'muted' },
};

/** Relative shortcuts, because a date picker is the wrong tool for "in 2 hours". */
const WHEN_PRESETS = [
  ['2h', 2 * 3600e3],
  ['Tomorrow', 24 * 3600e3],
  ['3 days', 3 * 24 * 3600e3],
  ['Next week', 7 * 24 * 3600e3],
];

function isoIn(ms) {
  return new Date(Date.now() + ms).toISOString();
}

/** `datetime-local` wants a local-time string with no zone suffix. */
function toLocalInput(iso) {
  const d = iso ? new Date(iso) : new Date();
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - off).toISOString().slice(0, 16);
}

// ============================================================
// Ownership
// ============================================================

function OwnershipBar({ ownership, onChange, busy }) {
  const [reason, setReason] = useState('');
  const [brief, setBrief] = useState('');
  const mode = ownership?.mode ?? 'agent';
  const meta = MODE_LABEL[mode] ?? MODE_LABEL.agent;

  return html`
    <div class="manual-owner">
      <div class="manual-owner-head">
        <div>
          <span class="manual-owner-icon">${meta.icon}</span>
          <strong>${meta.text}</strong>
          ${ownership?.owner && mode !== 'agent' && html`<span class="sub"> · ${ownership.owner}</span>`}
          ${ownership?.since && html`<span class="sub muted"> · since ${timeAgo(ownership.since)}</span>`}
        </div>
        <div class="filters">
          ${ownership?.sequence_active && html`<${Badge} kind="info">sequence active<//>`}
          ${mode !== 'agent' && html`<${Badge} kind=${meta.kind}>The agent drafts but will not send<//>`}
        </div>
      </div>

      ${ownership?.reason && html`<div class="sub muted">Reason: ${ownership.reason}</div>`}
      ${ownership?.auto_resume_at &&
      html`<div class="sub">Hands back to the agent automatically ${timeAgo(ownership.auto_resume_at)}</div>`}

      <div class="manual-owner-actions">
        ${mode === 'agent'
          ? html`
              <input
                class="input-inline"
                placeholder="why are you taking it? (optional)"
                value=${reason}
                onInput=${(e) => setReason(e.currentTarget.value)}
              />
              <button class="btn btn-sm" disabled=${busy} onClick=${() => onChange({ mode: 'manual', reason })}>
                🙋 I'll handle this
              </button>
              <button class="btn btn-sm btn-ghost" disabled=${busy} onClick=${() => onChange({ mode: 'paused', reason })}>
                ⏸ Pause
              </button>
            `
          : html`
              <input
                class="input-inline"
                placeholder="brief for the agent — what should it know? (optional)"
                value=${brief}
                onInput=${(e) => setBrief(e.currentTarget.value)}
              />
              <button class="btn btn-sm btn-primary" disabled=${busy} onClick=${() => onChange({ mode: 'agent', brief })}>
                🤖 Hand back to the agent
              </button>
              ${mode === 'manual' &&
              html`<button class="btn btn-sm btn-ghost" disabled=${busy} onClick=${() => onChange({ mode: 'paused' })}>
                ⏸ Pause instead
              </button>`}
            `}
      </div>
      ${mode !== 'agent' &&
      html`<div class="sub muted">
        Handing back re-arms outreach where the agent left off — the sequence and its step counter were kept, not cancelled.
      </div>`}
    </div>
  `;
}

// ============================================================
// Log a touch
// ============================================================

/**
 * What you LEARNED, as opposed to what was said.
 *
 * Collapsed by default and it must stay that way: the fast path is "I called
 * them, no answer, log it" and every field between the operator and that button
 * is a field that makes the form get skipped. Opened, it captures the handful of
 * facts that actually change what happens next — who can say yes, how to reach
 * them, what they objected to — and the server applies each one to the lead
 * record rather than leaving it as prose.
 *
 * Contact details are fill-if-empty on the server: nothing typed here can
 * overwrite a number we already have. A clash comes back as a conflict for the
 * operator to resolve, never as a silent replacement.
 */
function FindingsFields({ vocab, value, onChange, leadId, onSaved, onToast }) {
  const [saving, setSaving] = useState(false);
  const set = (patch) => onChange({ ...value, ...patch });

  // Findings do not require a conversation to have happened. A mutual contact
  // tells you who really decides; you find their Instagram while looking at
  // something else. Without this button the only way to record that would be to
  // invent a fake touch, which is exactly what operators would do.
  const saveOnly = async () => {
    if (findingsEmpty(value)) {
      onToast({ kind: 'bad', text: 'Nothing to save yet.' });
      return;
    }
    setSaving(true);
    try {
      const res = await api.recordFindings(leadId, value);
      const clashes = res.skipped?.length ?? 0;
      onToast({
        kind: clashes > 0 ? 'warn' : 'good',
        text: clashes > 0
          ? `Saved — ${clashes} detail(s) clashed with what's on file and were left alone.`
          : `Saved${res.applied?.length ? ` — ${res.applied.join('; ')}` : ''}.`,
      });
      onChange({});
      onSaved();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setSaving(false);
    }
  };
  const setDiscovered = (patch) => set({ discovered: { ...(value.discovered ?? {}), ...patch } });

  const toggleObjection = (o) => {
    const cur = value.objections ?? [];
    set({ objections: cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o] });
  };

  return html`
    <div class="findings">
      <div class="findings-grid">
        <label>
          <span class="kv-k">Who did you speak to?</span>
          <input
            type="text"
            placeholder="name"
            value=${value.contact_name ?? ''}
            onInput=${(e) => set({ contact_name: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="kv-k">Their role</span>
          <select value=${value.contact_role ?? ''} onChange=${(e) => set({ contact_role: e.currentTarget.value })}>
            <option value="">—</option>
            ${(vocab?.roles ?? []).map((r) => html`<option key=${r} value=${r}>${r}</option>`)}
          </select>
        </label>
        <label>
          <span class="kv-k">Can they say yes?</span>
          <select
            value=${value.decision_maker === undefined ? '' : String(value.decision_maker)}
            onChange=${(e) =>
              set({ decision_maker: e.currentTarget.value === '' ? undefined : e.currentTarget.value === 'true' })}
          >
            <option value="">—</option>
            <option value="true">yes, decision maker</option>
            <option value="false">no</option>
          </select>
        </label>
        <label>
          <span class="kv-k">Real decision maker</span>
          <input
            type="text"
            placeholder="if it's someone else"
            value=${value.decision_maker_name ?? ''}
            onInput=${(e) => set({ decision_maker_name: e.currentTarget.value })}
          />
        </label>
      </div>

      <div class="findings-grid">
        <label>
          <span class="kv-k">WhatsApp / phone</span>
          <input
            type="text"
            value=${value.discovered?.whatsapp ?? ''}
            onInput=${(e) => setDiscovered({ whatsapp: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="kv-k">Instagram</span>
          <input
            type="text"
            placeholder="@handle"
            value=${value.discovered?.instagram ?? ''}
            onInput=${(e) => setDiscovered({ instagram: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="kv-k">Email</span>
          <input
            type="text"
            value=${value.discovered?.email ?? ''}
            onInput=${(e) => setDiscovered({ email: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="kv-k">Website</span>
          <input
            type="text"
            value=${value.discovered?.website ?? ''}
            onInput=${(e) => setDiscovered({ website: e.currentTarget.value })}
          />
        </label>
      </div>
      <p class="sub muted">
        Contact details only fill blanks — nothing here overwrites something already on file.
      </p>

      <div class="findings-grid">
        <label>
          <span class="kv-k">How they want to be reached</span>
          <input
            type="text"
            placeholder="whatsapp / email / call"
            value=${value.preferred_channel ?? ''}
            onInput=${(e) => set({ preferred_channel: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="kv-k">Best time</span>
          <input
            type="text"
            placeholder="after 6pm, not Tuesdays"
            value=${value.best_time ?? ''}
            onInput=${(e) => set({ best_time: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="kv-k">Language</span>
          <input
            type="text"
            placeholder="Hindi / Gujarati / English"
            value=${value.language ?? ''}
            onInput=${(e) => set({ language: e.currentTarget.value })}
          />
        </label>
        <label class="manual-check">
          <input
            type="checkbox"
            checked=${value.do_not_call === true}
            onInput=${(e) => set({ do_not_call: e.currentTarget.checked })}
          />
          <span>
            Don't phone them
            <span class="sub muted">Stops calls only — other channels are unaffected.</span>
          </span>
        </label>
      </div>

      <div class="findings-grid">
        <label>
          <span class="kv-k">How warm?</span>
          <select value=${value.interest ?? ''} onChange=${(e) => set({ interest: e.currentTarget.value })}>
            <option value="">—</option>
            ${(vocab?.interest ?? []).map((i) => html`<option key=${i} value=${i}>${i}</option>`)}
          </select>
        </label>
        <label>
          <span class="kv-k">Currently using</span>
          <input
            type="text"
            placeholder="their existing vendor"
            value=${value.current_vendor ?? ''}
            onInput=${(e) => set({ current_vendor: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="kv-k">Timeline</span>
          <input
            type="text"
            placeholder="after Diwali"
            value=${value.timeline ?? ''}
            onInput=${(e) => set({ timeline: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="kv-k">Budget</span>
          <input
            type="text"
            value=${value.budget_note ?? ''}
            onInput=${(e) => set({ budget_note: e.currentTarget.value })}
          />
        </label>
      </div>

      <div class="findings-objections">
        <span class="kv-k">Objections</span>
        <div class="chip-row">
          ${(vocab?.objections ?? []).map(
            (o) => html`
              <button
                key=${o}
                type="button"
                class=${(value.objections ?? []).includes(o) ? 'chip chip-on' : 'chip'}
                onClick=${() => toggleObjection(o)}
              >
                ${o.replace(/_/g, ' ')}
              </button>
            `,
          )}
        </div>
        <span class="sub muted">
          Tapped, not typed — the point of an objection is to be countable across every call.
        </span>
      </div>

      <div class="manual-log-row">
        <button class="btn btn-sm" disabled=${saving} onClick=${saveOnly}>
          ${saving ? 'Saving…' : 'Save these on their own'}
        </button>
        <span class="sub muted">
          Use this when you learned something without actually contacting them — no touch is logged.
        </span>
      </div>
    </div>
  `;
}

/** True when the findings block carries nothing worth sending. Mirrors the
 *  server's `isEmptyFindings`; sending an empty object would create a briefing
 *  that says nothing. */
function findingsEmpty(f) {
  if (!f) return true;
  return !Object.entries(f).some(([k, v]) => {
    if (v === undefined || v === '' || v === null) return false;
    if (k === 'discovered') return Object.values(v).some((x) => x && String(x).trim());
    if (Array.isArray(v)) return v.length > 0;
    return true;
  });
}

function LogTouchForm({ leadId, meta, onLogged, onToast }) {
  const [channel, setChannel] = useState('call');
  const [direction, setDirection] = useState('outbound');
  const [body, setBody] = useState('');
  const [outcome, setOutcome] = useState('');
  const [stage, setStage] = useState('');
  const [occurredAt, setOccurredAt] = useState('');
  const [letAgentReply, setLetAgentReply] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [findings, setFindings] = useState({});
  const [showFindings, setShowFindings] = useState(false);
  // Create the next step along with the touch by default. This is the single
  // highest-value default in the panel: the touch is what the operator came to
  // record, and the successor is what they forget, so it has to be opt-OUT.
  const [withNext, setWithNext] = useState(true);
  const [vocab, setVocab] = useState(null);
  // What the server suggested last time, so the confirmation toast can say what
  // it actually created rather than "saved".
  const [lastSuggestion, setLastSuggestion] = useState(null);

  useEffect(() => {
    if (!showFindings || vocab) return;
    api
      .findingsVocab()
      .then(setVocab)
      .catch(() => setVocab({ roles: [], interest: [], objections: [] }));
  }, [showFindings, vocab]);

  const submit = useCallback(async () => {
    if (!body.trim()) {
      onToast({ kind: 'bad', text: 'Write what was said first.' });
      return;
    }
    setBusy(true);
    try {
      const res = await api.logTouch(leadId, {
        channel,
        direction,
        body,
        ...(outcome && { outcome }),
        ...(stage && { set_stage: stage }),
        ...(occurredAt && { occurred_at: new Date(occurredAt).toISOString() }),
        ...(letAgentReply && { let_agent_reply: true }),
        ...(findingsEmpty(findings) ? {} : { findings }),
        // An empty object is deliberate: the server fills every field from its
        // own suggestion, so "yes, whatever you think" costs the client nothing
        // and can never disagree with what the operator was shown.
        ...(withNext ? { next_step: {} } : {}),
      });
      setBody('');
      setOutcome('');
      setStage('');
      setOccurredAt('');
      setLetAgentReply(false);
      setFindings({});
      setShowFindings(false);
      setLastSuggestion(res.suggested_next ?? null);

      const bits = [];
      if (res.draft_id) bits.push('The agent has drafted a reply for approval');
      if (res.next_task_id && res.suggested_next) bits.push(`next: ${res.suggested_next.title}`);
      const conflicts = res.findings?.skipped?.length ?? 0;
      if (conflicts > 0) bits.push(`${conflicts} detail(s) clashed with what's on file — check the channels tab`);
      onToast({
        kind: conflicts > 0 ? 'warn' : 'good',
        text: bits.length > 0 ? `Logged — ${bits.join('; ')}.` : 'Logged to the timeline.',
      });
      onLogged();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  }, [
    leadId,
    channel,
    direction,
    body,
    outcome,
    stage,
    occurredAt,
    letAgentReply,
    findings,
    withNext,
    onLogged,
    onToast,
  ]);

  return html`
    <div class="manual-log">
      <div class="manual-log-row">
        <select value=${direction} onChange=${(e) => setDirection(e.currentTarget.value)}>
          <option value="outbound">I contacted them</option>
          <option value="inbound">They contacted me</option>
        </select>
        <select value=${channel} onChange=${(e) => setChannel(e.currentTarget.value)}>
          ${(meta?.channels ?? ['call']).map((c) => html`<option key=${c} value=${c}>${c.replace('_', ' ')}</option>`)}
        </select>
        <select value=${outcome} onChange=${(e) => setOutcome(e.currentTarget.value)}>
          <option value="">outcome…</option>
          ${(meta?.outcomes ?? []).map((o) => html`<option key=${o} value=${o}>${o.replace(/_/g, ' ')}</option>`)}
        </select>
      </div>

      <textarea
        rows="3"
        placeholder=${direction === 'inbound'
          ? 'Paste what they said, or summarise it…'
          : 'What you said, or a summary of the call…'}
        value=${body}
        onInput=${(e) => setBody(e.currentTarget.value)}
      ></textarea>

      <div class="manual-log-row">
        <button class="btn btn-primary" disabled=${busy} onClick=${submit}>
          ${busy ? 'Saving…' : 'Log it'}
        </button>
        <button class="btn btn-sm btn-ghost" onClick=${() => setShowFindings(!showFindings)}>
          ${showFindings ? 'Hide what I learned' : 'What I learned'}
        </button>
        <button class="btn btn-sm btn-ghost" onClick=${() => setOpen(!open)}>
          ${open ? 'Fewer options' : 'More options'}
        </button>
        <label class="manual-check manual-check-inline">
          <input type="checkbox" checked=${withNext} onInput=${(e) => setWithNext(e.currentTarget.checked)} />
          <span>and set the next step</span>
        </label>
      </div>

      ${lastSuggestion &&
      html`
        <p class="sub muted next-echo">
          Last time: <strong>${lastSuggestion.title}</strong> — ${lastSuggestion.reason}
        </p>
      `}

      ${showFindings &&
      html`<${FindingsFields}
        vocab=${vocab}
        value=${findings}
        onChange=${setFindings}
        leadId=${leadId}
        onSaved=${onLogged}
        onToast=${onToast}
      />`}

      ${open &&
      html`
        <div class="manual-log-more">
          <label>
            <span class="kv-k">When did it happen?</span>
            <input
              type="datetime-local"
              value=${occurredAt}
              max=${toLocalInput()}
              onInput=${(e) => setOccurredAt(e.currentTarget.value)}
            />
            <span class="sub muted">Leave blank for "just now".</span>
          </label>

          <label>
            <span class="kv-k">Move the lead to</span>
            <select value=${stage} onChange=${(e) => setStage(e.currentTarget.value)}>
              <option value="">leave the stage alone</option>
              ${(meta?.settable_stages ?? []).map((s) => html`<option key=${s} value=${s}>${s}</option>`)}
            </select>
            <span class="sub muted">
              Booked demos and wins are set by the flows that own them, so they're not offered here.
            </span>
          </label>

          ${direction === 'inbound' &&
          html`
            <label class="manual-check">
              <input
                type="checkbox"
                checked=${letAgentReply}
                onInput=${(e) => setLetAgentReply(e.currentTarget.checked)}
              />
              <span>
                Let the agent read this and draft a reply
                <span class="sub muted">
                  Runs the normal inbound pipeline. The draft still needs your approval before it sends.
                </span>
              </span>
            </label>
          `}
        </div>
      `}
    </div>
  `;
}

// ============================================================
// Next action
// ============================================================

function NextActionForm({ leadId, suggestion, onCreated, onToast }) {
  const [title, setTitle] = useState('');
  // Opens on whatever the lead's stage suggests, so the common case is zero
  // clicks. Once the operator touches the dropdown their choice sticks — a
  // suggestion that keeps re-asserting itself is just a bug with a rationale.
  const [owner, setOwner] = useState(suggestion?.owner ?? 'operator');
  const [ownerTouched, setOwnerTouched] = useState(false);
  const [kind, setKind] = useState('followup');
  const [dueAt, setDueAt] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!ownerTouched && suggestion?.owner) setOwner(suggestion.owner);
  }, [suggestion?.owner, ownerTouched]);

  const create = useCallback(
    async (dueIso) => {
      if (!title.trim()) {
        onToast({ kind: 'bad', text: 'What is the next step?' });
        return;
      }
      setBusy(true);
      try {
        await api.createTask(leadId, { title, owner, kind, ...(dueIso && { due_at: dueIso }) });
        setTitle('');
        setDueAt('');
        onToast({ kind: 'good', text: owner === 'agent' ? 'Queued for the agent.' : 'On your list.' });
        onCreated();
      } catch (err) {
        onToast({ kind: 'bad', text: err.message });
      } finally {
        setBusy(false);
      }
    },
    [leadId, title, owner, kind, onCreated, onToast],
  );

  return html`
    <div class="manual-next">
      <div class="manual-log-row">
        <select
          value=${owner}
          onChange=${(e) => {
            setOwnerTouched(true);
            setOwner(e.currentTarget.value);
          }}
        >
          <option value="operator">I'll do it</option>
          <option value="agent">Agent does it</option>
        </select>
        <select value=${kind} onChange=${(e) => setKind(e.currentTarget.value)}>
          <option value="followup">follow up</option>
          <option value="call">call</option>
          <option value="meeting">meeting</option>
          <option value="send">send something</option>
          <option value="custom">other</option>
        </select>
        <input
          class="input-grow"
          placeholder="e.g. call Rakesh about the demo"
          value=${title}
          onInput=${(e) => setTitle(e.currentTarget.value)}
        />
      </div>
      <div class="manual-log-row">
        ${WHEN_PRESETS.map(
          ([label, ms]) => html`
            <button key=${label} class="btn btn-sm" disabled=${busy} onClick=${() => create(isoIn(ms))}>
              ${label}
            </button>
          `,
        )}
        <input type="datetime-local" value=${dueAt} onInput=${(e) => setDueAt(e.currentTarget.value)} />
        <button
          class="btn btn-sm"
          disabled=${busy || !dueAt}
          onClick=${() => create(new Date(dueAt).toISOString())}
        >
          Set
        </button>
        <button class="btn btn-sm btn-ghost" disabled=${busy} onClick=${() => create(null)}>No date</button>
      </div>
      ${suggestion?.confident &&
      !ownerTouched &&
      html`<div class="sub muted">
        Suggested for this stage — ${suggestion.reason}.
      </div>`}
      ${owner === 'agent' &&
      html`<div class="sub muted">
        When it comes due, the agent gets the lead back and outreach re-arms automatically.
      </div>`}
    </div>
  `;
}

// ============================================================
// Open tasks + questions on this lead
// ============================================================

/**
 * The escalation strip on a task — what the agent is about to do about it, and the
 * three ways to change its mind.
 *
 * ONLY RENDERED WHEN THERE IS SOMETHING TO SAY. A task nobody has escalated
 * shows nothing at all; the strip appears once the ladder has an opinion, so it
 * reads as an alert rather than as chrome on every row.
 *
 * The deadline shown here is the one the server persisted when it warned, not a
 * recomputed one — `escalation.auto_send_at` comes straight off the task. That
 * matters: the whole promise of the ladder is that the time you were told is the
 * time that fires, and a UI that recalculated it from the config would drift the
 * moment anyone edited the YAML.
 */
function EscalationStrip({ task, run, busy }) {
  const esc = task.escalation;
  const hasDraft = Boolean(task.draft_message_id);

  // Nothing has happened and nothing is armed — say nothing.
  if (!esc && task.auto_send !== 'allow') return null;
  if (!esc && !hasDraft) return null;

  if (esc?.auto_sent_at) {
    return html`
      <div class="esc-strip esc-sent">
        <${Badge} kind="info">The agent sent this for you<//>
        <span class="sub">${timeAgo(esc.auto_sent_at)} — you were warned and the grace window ran out</span>
      </div>
    `;
  }

  if (esc?.blocked_reason) {
    return html`
      <div class="esc-strip esc-blocked">
        <${Badge} kind="warn">yours to send<//>
        <span class="sub">${esc.blocked_reason.replace(/_/g, ' ')}</span>
        ${task.auto_send === 'never' &&
        html`
          <button
            class="btn btn-sm btn-ghost"
            disabled=${busy}
            onClick=${() => run(() => api.setTaskAutoSend(task.id, 'allow'), 'The agent may send this if it goes stale.')}
          >
            Let the agent send it
          </button>
        `}
      </div>
    `;
  }

  const armed = esc?.auto_send_at;
  return html`
    <div class="esc-strip ${armed ? 'esc-armed' : ''}">
      ${armed
        ? html`<${Badge} kind="bad">The agent sends ${timeAgo(armed)}<//>`
        : html`<${Badge} kind="neutral">The agent will send this if you don't<//>`}
      ${esc?.holds > 0 && html`<span class="sub muted">held ${esc.holds}×</span>`}

      ${hasDraft
        ? html`
            <button
              class="btn btn-sm btn-primary"
              disabled=${busy}
              onClick=${() => run(() => api.sendTaskNow(task.id), 'Sent.')}
            >
              Send now
            </button>
          `
        : html`
            <button
              class="btn btn-sm"
              disabled=${busy}
              onClick=${() =>
                run(
                  () => api.prepareTaskDraft(task.id),
                  (r) => (r.generated ? 'Draft written — read it before it goes.' : 'Draft attached.'),
                )}
            >
              Write the message
            </button>
          `}
      <button
        class="btn btn-sm btn-ghost"
        disabled=${busy}
        onClick=${() => run(() => api.holdTask(task.id), (r) => `Held — now due ${timeAgo(r.due_at)}.`)}
      >
        Hold
      </button>
      <button
        class="btn btn-sm btn-ghost"
        disabled=${busy}
        onClick=${() => run(() => api.setTaskAutoSend(task.id, 'never'), 'Yours. The agent will remind you, never send it.')}
      >
        Keep it mine
      </button>
    </div>
  `;
}

export function TaskRow({ task, onAction, onToast, compact, onOpenLead }) {
  const [answer, setAnswer] = useState('');
  const [when, setWhen] = useState('');
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);

  /** Resolves true on success — callers that own extra UI state (the date
   *  picker) need to know whether to close it or leave the operator's input
   *  intact to retry. */
  const run = useCallback(
    async (fn, okText) => {
      setBusy(true);
      try {
        const res = await fn();
        onToast({ kind: 'good', text: typeof okText === 'function' ? okText(res) : okText });
        onAction();
        return true;
      } catch (err) {
        onToast({ kind: 'bad', text: err.message });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [onAction, onToast],
  );

  const isQuestion = task.kind === 'question' && !task.question?.answer;

  return html`
    <div class="task-row ${task.overdue ? 'task-overdue' : ''}">
      ${!isQuestion && html`<${EscalationStrip} task=${task} run=${run} busy=${busy} />`}
      <div class="task-main">
        <div class="task-title">
          <${Badge} kind=${task.owner === 'agent' ? 'info' : task.overdue ? 'bad' : 'neutral'}>
            ${task.owner === 'agent' ? '🤖 agent' : '🙋 you'}
          <//>
          ${!compact &&
          task.business_name &&
          (onOpenLead && task.lead_id
            ? html`<button class="link-btn" onClick=${() => onOpenLead(task.lead_id)}>${task.business_name}</button>`
            : html`<strong>${task.business_name}</strong>`)}
          <span>${task.title}</span>
        </div>
        <div class="sub muted">
          ${task.kind}
          ${task.due_at ? ` · ${task.overdue ? 'overdue ' : 'due '}${timeAgo(task.due_at)}` : ' · no date'}
          ${task.priority === 'high' ? ' · high' : ''}
        </div>
        ${task.detail && html`<div class="sub">${task.detail}</div>`}
      </div>

      ${isQuestion
        ? html`
            <div class="task-answer">
              ${(task.question.options ?? []).map(
                (o) => html`
                  <button
                    key=${o}
                    class="btn btn-sm"
                    disabled=${busy}
                    onClick=${() =>
                      run(() => api.answerQuestion(task.id, o), (r) =>
                        r.agent_resumed ? 'Answered — the agent has the lead back.' : 'Answered.',
                      )}
                  >
                    ${o}
                  </button>
                `,
              )}
              <input
                class="input-grow"
                placeholder="answer the agent…"
                value=${answer}
                onInput=${(e) => setAnswer(e.currentTarget.value)}
                onKeyDown=${(e) => {
                  if (e.key === 'Enter' && answer.trim()) {
                    run(() => api.answerQuestion(task.id, answer), (r) =>
                      r.agent_resumed ? 'Answered — the agent has the lead back.' : 'Answered.',
                    );
                  }
                }}
              />
              <button
                class="btn btn-sm btn-primary"
                disabled=${busy || !answer.trim()}
                onClick=${() =>
                  run(() => api.answerQuestion(task.id, answer), (r) =>
                    r.agent_resumed ? 'Answered — the agent has the lead back.' : 'Answered.',
                  )}
              >
                Answer
              </button>
            </div>
          `
        : html`
            <div class="task-actions">
              <button class="btn btn-sm btn-primary" disabled=${busy} onClick=${() => run(() => api.completeTask(task.id), 'Done.')}>
                Done
              </button>
              <button class="btn btn-sm" disabled=${busy} onClick=${() => run(() => api.snoozeTask(task.id, isoIn(2 * 3600e3)), 'Snoozed 2h.')}>
                +2h
              </button>
              <button
                class="btn btn-sm"
                disabled=${busy}
                onClick=${() => run(() => api.snoozeTask(task.id, isoIn(24 * 3600e3)), 'Snoozed to tomorrow.')}
              >
                +1d
              </button>
              ${/* +2h/+1d cover "not now"; this covers "Tuesday, when they're back
                    from the trade fair" — the case that otherwise pushed the
                    operator into a Telegram command to set a real date. */ ''}
              ${picking
                ? html`
                    <input
                      type="datetime-local"
                      class="task-when"
                      value=${when || toLocalInput(task.due_at)}
                      disabled=${busy}
                      onInput=${(e) => setWhen(e.currentTarget.value)}
                    />
                    <button
                      class="btn btn-sm btn-primary"
                      disabled=${busy || !(when || task.due_at)}
                      onClick=${async () => {
                        const ok = await run(
                          () => api.rescheduleTask(task.id, new Date(when || task.due_at).toISOString()),
                          'Rescheduled.',
                        );
                        if (ok) setPicking(false);
                      }}
                    >
                      Set
                    </button>
                    <button class="btn btn-sm btn-ghost" disabled=${busy} onClick=${() => setPicking(false)}>✕</button>
                  `
                : html`<button class="btn btn-sm" title="Pick a date" disabled=${busy} onClick=${() => setPicking(true)}>
                    📅
                  </button>`}
              ${task.owner === 'operator'
                ? html`<button
                    class="btn btn-sm btn-ghost"
                    disabled=${busy}
                    onClick=${() =>
                      run(() => api.reassignTask(task.id, 'agent'), (r) =>
                        r.outreach_resumed ? 'The agent has it — outreach re-armed.' : 'The agent has it.',
                      )}
                  >
                    → Agent
                  </button>`
                : html`<button
                    class="btn btn-sm btn-ghost"
                    disabled=${busy}
                    onClick=${() => run(() => api.reassignTask(task.id, 'operator'), 'Back on your list.')}
                  >
                    → me
                  </button>`}
              <${ConfirmButton}
                label="✕"
                confirmLabel="cancel?"
                className="btn btn-sm btn-ghost"
                disabled=${busy}
                onConfirm=${() => run(() => api.cancelTask(task.id), 'Cancelled.')}
              />
            </div>
          `}
    </div>
  `;
}

// ============================================================
// Timeline
// ============================================================

const KIND_ICON = {
  message: '💬',
  task: '🔁',
  question: '❓',
  briefing: '🧠',
  control: '🎛',
  turning_point: '📈',
};

function Timeline({ entries, truncated }) {
  if (!entries?.length) return html`<${Empty}>Nothing has happened on this lead yet.<//>`;
  return html`
    <div class="timeline">
      ${entries.map(
        (e) => html`
          <div class="tl-entry tl-${e.actor}" key=${e.id}>
            <div class="tl-gutter">${KIND_ICON[e.kind] ?? '•'}</div>
            <div class="tl-body">
              <div class="tl-head">
                <strong>${e.title}</strong>
                ${e.manual && html`<${Badge} kind="warn">by hand<//>`}
                ${e.status && html`<${Badge} kind="muted">${e.status}<//>`}
                <span class="sub muted">${timeAgo(e.at)}</span>
              </div>
              ${e.body && html`<div class="tl-text">${e.body}</div>`}
            </div>
          </div>
        `,
      )}
      ${truncated && html`<div class="sub muted">Older activity not shown.</div>`}
    </div>
  `;
}

// ============================================================
// The panel
// ============================================================

export function LeadManualPanel({ leadId, onToast }) {
  const [state, setState] = useState({ loading: true, manual: null, timeline: null, error: null });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const [manual, timeline] = await Promise.all([api.leadManual(leadId), api.leadTimeline(leadId, 60)]);
      setState({ loading: false, manual, timeline, error: null });
    } catch (error) {
      setState({ loading: false, manual: null, timeline: null, error });
    }
  }, [leadId]);

  useEffect(() => {
    load();
  }, [load]);

  const changeOwnership = useCallback(
    async (payload) => {
      setBusy(true);
      try {
        const res = await api.setOwnership(leadId, payload);
        onToast({
          kind: 'good',
          text:
            res.mode === 'agent'
              ? res.outreach_resumed
                ? 'The agent has it back — outreach re-armed.'
                : 'The agent has it back.'
              : res.mode === 'manual'
                ? "Yours. The agent will keep drafting but won't send."
                : 'Paused.',
        });
        load();
      } catch (err) {
        onToast({ kind: 'bad', text: err.message });
      } finally {
        setBusy(false);
      }
    },
    [leadId, load, onToast],
  );

  if (state.loading) return html`<${Spinner} label="Loading outreach state…" />`;
  if (state.error) return html`<${ErrorBox} error=${state.error} onRetry=${load} />`;
  if (!state.manual) return null;

  const { ownership, tasks, next_action: nextAction } = state.manual;

  return html`
    <section class="manual-panel">
      <${OwnershipBar} ownership=${ownership} onChange=${changeOwnership} busy=${busy} />

      <h3>How we can reach them</h3>
      <${ChannelBoard} leadId=${leadId} onToast=${onToast} />

      <h3>Log what happened</h3>
      <${LogTouchForm} leadId=${leadId} meta=${state.manual} onLogged=${load} onToast=${onToast} />

      <h3>
        What's next
        ${nextAction && html`<span class="sub"> · ${nextAction.title} ${nextAction.due_at ? timeAgo(nextAction.due_at) : ''}</span>`}
      </h3>
      <${NextActionForm}
        leadId=${leadId}
        suggestion=${state.manual.suggested_owner}
        onCreated=${load}
        onToast=${onToast}
      />

      ${tasks?.length > 0 &&
      html`
        <div class="task-list">
          ${tasks.map((t) => html`<${TaskRow} key=${t.id} task=${t} compact=${true} onAction=${load} onToast=${onToast} />`)}
        </div>
      `}

      <h3>Everything, in order</h3>
      <${Timeline} entries=${state.timeline?.entries} truncated=${state.timeline?.truncated} />
    </section>
  `;
}
