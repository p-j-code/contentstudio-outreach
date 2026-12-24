/**
 * "My outreach" — the operator's own queue.
 *
 * The approval queue answers "what has the agent written that I need to look at?".
 * This answers the question that had no home at all: "what do *I* owe anyone?"
 *
 * ORDERING IS THE WHOLE DESIGN. Questions first, because the agent is blocked on them
 * and every hour one sits unanswered is an hour a lead goes cold. Then overdue,
 * then today, then the rest. An operator opening this at 9am should be able to
 * work top-down and stop when they run out of time, confident that what they
 * skipped is what mattered least.
 */

import { useCallback, useEffect, useState } from '../vendor/hooks.mjs';
import { html, Badge, Spinner, ErrorBox, Empty } from '../ui.js';
import { api } from '../api.js';
import { TaskRow } from './lead-manual.js';
import { ChannelStats } from './channel-board.js';

const SCOPES = [
  ['mine', 'Mine', { owner: 'operator' }],
  ['agent', "The agent's queue", { owner: 'agent' }],
  ['all', 'Everything', {}],
];

// The channel rollup renders UNDER the queue, never above it: this tab exists to
// be worked top-down, and a stats table at the top is something to read INSTEAD
// of doing the work. (No comment can live inside an htm template — an HTML
// comment there parses as a tag — so the note lives out here.)

/**
 * What the escalation ladder will actually do, stated once at the top of the
 * queue.
 *
 * This banner exists because the ladder's whole legitimacy rests on the operator
 * KNOWING it is armed. A system that sends messages on your behalf and only
 * mentions it in a YAML file is a system you find out about from a customer. The
 * numbers come from the server's live policy, so what is displayed is what will
 * happen — never a hard-coded restatement that can drift from the config.
 */
function EscalationBanner() {
  const [policy, setPolicy] = useState(null);

  useEffect(() => {
    let alive = true;
    api
      .escalationPolicy()
      .then((r) => alive && setPolicy(r.policy))
      .catch(() => alive && setPolicy(null));
    return () => {
      alive = false;
    };
  }, []);

  if (!policy) return null;

  if (!policy.enabled) {
    return html`
      <div class="esc-banner esc-banner-off">
        <${Badge} kind="muted">nothing is sent for you<//>
        <span class="sub">
          The agent will remind you about overdue reachouts but will never send one itself. Turn this on in
          <code>agent.yaml → manual_outreach.escalation</code>.
        </span>
      </div>
    `;
  }

  return html`
    <div class="esc-banner">
      <${Badge} kind="info">The agent sends for you<//>
      <span class="sub">
        A reachout with a prepared message gets a warning ${policy.warn_after_hours}h after it's due, then the agent
        sends it at ${policy.auto_send_after_hours}h — on ${policy.auto_channels.join(', ')} only. Calls, price
        talk and anything you marked yours are never sent. Hold moves the deadline (${policy.max_holds}×).
      </span>
    </div>
  `;
}

function bucket(tasks) {
  const now = Date.now();
  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);

  const questions = [];
  const overdue = [];
  const today = [];
  const later = [];
  const someday = [];

  for (const t of tasks) {
    if (t.kind === 'question' && !t.question?.answer) {
      questions.push(t);
      continue;
    }
    if (!t.due_at) {
      someday.push(t);
      continue;
    }
    const due = new Date(t.due_at).getTime();
    if (due < now) overdue.push(t);
    else if (due <= endOfToday.getTime()) today.push(t);
    else later.push(t);
  }
  return { questions, overdue, today, later, someday };
}

function Group({ title, hint, kind, tasks, onAction, onToast, onOpenLead }) {
  if (!tasks.length) return null;
  return html`
    <div class="task-group">
      <div class="task-group-head">
        <h3>${title}</h3>
        <${Badge} kind=${kind}>${tasks.length}<//>
        ${hint && html`<span class="sub muted">${hint}</span>`}
      </div>
      <div class="task-list">
        ${tasks.map(
          (t) => html`<${TaskRow}
            key=${t.id}
            task=${t}
            onAction=${onAction}
            onToast=${onToast}
            onOpenLead=${onOpenLead}
          />`,
        )}
      </div>
    </div>
  `;
}

export function ManualView({ onToast, onOpenLead }) {
  const [scope, setScope] = useState('mine');
  const [state, setState] = useState({ loading: true, tasks: [], counts: null, error: null });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const filter = SCOPES.find(([k]) => k === scope)?.[2] ?? {};
      const [res, counts] = await Promise.all([
        api.manualTasks({ ...filter, status: 'open', limit: 200 }),
        api.manualCounts(),
      ]);
      setState({ loading: false, tasks: res.tasks ?? [], counts, error: null });
    } catch (error) {
      setState({ loading: false, tasks: [], counts: null, error });
    }
  }, [scope]);

  useEffect(() => {
    load();
  }, [load]);

  const groups = bucket(state.tasks);
  const c = state.counts;

  return html`
    <section class="manual-view">
      <header class="section-head">
        <div>
          <h2>My outreach</h2>
          <div class="sub">
            What you owe — follow-ups you set, calls you promised, and anything the agent is waiting on you for.
          </div>
        </div>
        <div class="filters">
          ${SCOPES.map(
            ([key, label]) => html`
              <button
                key=${key}
                class="btn btn-sm ${scope === key ? 'btn-primary' : 'btn-ghost'}"
                onClick=${() => setScope(key)}
              >
                ${label}
              </button>
            `,
          )}
          <button class="btn btn-sm btn-ghost" onClick=${load}>↻</button>
        </div>
      </header>

      ${c &&
      html`
        <div class="counts">
          <span class=${c.overdue > 0 ? 'bad' : ''}><strong>${c.overdue}</strong> overdue</span>
          <span><strong>${c.due_today}</strong> due today</span>
          <span class=${c.questions_open > 0 ? 'bad' : ''}><strong>${c.questions_open}</strong> questions</span>
          <span><strong>${c.agent_owned}</strong> queued for the agent</span>
        </div>
      `}

      <${EscalationBanner} />

      ${state.loading && html`<${Spinner} label="Loading your queue…" />`}
      ${state.error && html`<${ErrorBox} error=${state.error} onRetry=${load} />`}

      ${!state.loading &&
      !state.error &&
      state.tasks.length === 0 &&
      html`<${Empty}>
        Nothing outstanding. Set a next step from any lead's Manual tab, or the agent will add one when it needs you.
      <//>`}

      ${!state.loading &&
      !state.error &&
      html`
        <${Group}
          title="The agent is waiting on you"
          hint="answering unblocks the lead and hands it straight back"
          kind="bad"
          tasks=${groups.questions}
          onAction=${load}
          onToast=${onToast}
          onOpenLead=${onOpenLead}
        />
        <${Group}
          title="Overdue"
          kind="bad"
          tasks=${groups.overdue}
          onAction=${load}
          onToast=${onToast}
          onOpenLead=${onOpenLead}
        />
        <${Group}
          title="Today"
          kind="warn"
          tasks=${groups.today}
          onAction=${load}
          onToast=${onToast}
          onOpenLead=${onOpenLead}
        />
        <${Group}
          title="Coming up"
          kind="info"
          tasks=${groups.later}
          onAction=${load}
          onToast=${onToast}
          onOpenLead=${onOpenLead}
        />
        <${Group}
          title="No date"
          hint="never chased — give one a date to be reminded"
          kind="muted"
          tasks=${groups.someday}
          onAction=${load}
          onToast=${onToast}
          onOpenLead=${onOpenLead}
        />
      `}

      ${onOpenLead &&
      state.tasks.length > 0 &&
      html`<div class="sub muted">Click a business name to open its lead — log a call there, or hand it over.</div>`}

      <${ChannelStats} days=${30} />
    </section>
  `;
}
