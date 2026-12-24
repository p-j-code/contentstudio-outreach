/**
 * Ops console root — layout, navigation and the toast channel.
 *
 * Navigation is intentionally in-memory rather than URL-routed: this is a
 * single-operator tool behind a session cookie, and deep-linking would leak
 * lead ids into browser history for no operational gain. The brand, which DOES
 * need to survive a reload, stays in the query string.
 */

import { render } from './vendor/preact.mjs';
import { useCallback, useEffect, useState } from './vendor/hooks.mjs';
import { html, Badge } from './ui.js';
import { api, currentBrand, currentOperator, setOperator } from './api.js';
import { InboxView } from './components/inbox.js';
import { LeadList, LeadDetail } from './components/leads.js';
import { ThreadView } from './components/thread.js';
import { ControlView } from './components/control.js';
import { AnalyticsView } from './components/analytics.js';
import { ReviewView } from './components/review.js';
import { GrowthView } from './components/growth.js';
import { InsightsView } from './components/insights.js';
import { ConfigView } from './components/config.js';
import { ManualView } from './components/manual.js';
import { CloseView } from './components/close.js';
import { NewLeadForm } from './components/new-lead.js';

function Toast({ toast, onDismiss }) {
  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(onDismiss, toast.kind === 'bad' ? 8000 : 3500);
    return () => clearTimeout(t);
  }, [toast, onDismiss]);

  if (!toast) return null;
  return html`
    <div class="toast toast-${toast.kind}" onClick=${onDismiss} role="status">
      ${toast.text}
    </div>
  `;
}

function CountsStrip({ channel, refreshKey, manual }) {
  const [counts, setCounts] = useState(null);

  useEffect(() => {
    let cancelled = false;
    api
      .counts(channel)
      .then((c) => {
        if (!cancelled) setCounts(c);
      })
      .catch(() => {
        // A counts failure must not take the console down — the strip simply
        // stays empty while the rest of the app keeps working.
        if (!cancelled) setCounts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [channel, refreshKey]);

  if (!counts) return null;
  return html`
    <div class="counts">
      <span><strong>${counts.awaiting}</strong> awaiting</span>
      <span><strong>${counts.queued}</strong> queued</span>
      ${counts.dispatch_failed > 0 && html`<span class="bad"><strong>${counts.dispatch_failed}</strong> failed</span>`}
      <span><strong>${counts.sent_today}</strong> sent today</span>
      ${manual?.overdue > 0 && html`<span class="bad"><strong>${manual.overdue}</strong> you owe</span>`}
    </div>
  `;
}

function OperatorField() {
  const [name, setName] = useState(currentOperator());
  return html`
    <label class="operator" title="Recorded on every action you take. Not a password.">
      <span>Operator</span>
      <input
        value=${name}
        placeholder="your name"
        onInput=${(e) => {
          setName(e.currentTarget.value);
          setOperator(e.currentTarget.value);
        }}
      />
    </label>
  `;
}

function App() {
  const [tab, setTab] = useState('inbox');
  const [channel] = useState('email');
  const [selectedLeadId, setSelectedLeadId] = useState(null);
  const [openThread, setOpenThread] = useState(null); // {conversationId, leadId}
  const [creatingLead, setCreatingLead] = useState(false);
  const [toast, setToast] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [halted, setHalted] = useState(false);
  const [haltReasons, setHaltReasons] = useState([]);
  // Polled next to the halt status for the same reason: an unanswered agent
  // question stalls a lead, and the operator must see that from whichever tab
  // they happen to be working in.
  const [manualCounts, setManualCounts] = useState(null);

  const notify = useCallback((t) => {
    setToast(t);
    setRefreshKey((k) => k + 1);
  }, []);

  // A halt is the single most important thing to know while working the queue —
  // approving drafts that will never leave the process is wasted effort. Polled
  // rather than fetched once, because Telegram or another operator can arm it
  // while this tab is open.
  useEffect(() => {
    let cancelled = false;
    const poll = () =>
      api
        .status()
        .then((s) => {
          if (!cancelled) {
            setHalted(s.halted);
            setHaltReasons(s.halt_reasons ?? []);
          }
        })
        .catch(() => {
          /* a status blip must not disrupt the console */
        });
    const pollManual = () =>
      api
        .manualCounts()
        .then((c) => {
          if (!cancelled) setManualCounts(c);
        })
        .catch(() => {
          /* the strip degrades to empty rather than taking the console down */
        });
    poll();
    pollManual();
    const t = setInterval(() => {
      poll();
      pollManual();
    }, 30000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [refreshKey]);

  const openThreadFromInbox = useCallback((item) => {
    setSelectedLeadId(item.lead_id);
    setOpenThread({ conversationId: item.conversation_id, leadId: item.lead_id });
    setTab('leads');
  }, []);

  const openThreadFromLead = useCallback((thread, leadId) => {
    setOpenThread({ conversationId: thread.conversation_id, leadId });
  }, []);

  const brand = currentBrand();

  return html`
    <div class="app">
      <header class="topbar">
        <div class="brandline">
          <h1>Acme Ops</h1>
          ${brand && html`<${Badge} kind="info">${brand}<//>`}
          <${Badge} kind="muted">${channel}<//>
        </div>
        <${CountsStrip} channel=${channel} refreshKey=${refreshKey} manual=${manualCounts} />
        <div class="topbar-right">
          <${OperatorField} />
          <a class="btn btn-sm btn-ghost" href=${`/dashboard${brand ? `?brand=${encodeURIComponent(brand)}` : ''}`}>
            Full dashboard ↗
          </a>
        </div>
      </header>

      <nav class="tabs">
        <button class="tab ${tab === 'inbox' ? 'tab-on' : ''}" onClick=${() => setTab('inbox')}>
          Approval queue
        </button>
        <button class="tab ${tab === 'manual' ? 'tab-on' : ''}" onClick=${() => setTab('manual')}>
          My outreach
          ${(manualCounts?.overdue ?? 0) + (manualCounts?.questions_open ?? 0) > 0 &&
          html`<span class="tab-badge">${manualCounts.overdue + manualCounts.questions_open}</span>`}
        </button>
        <button class="tab ${tab === 'leads' ? 'tab-on' : ''}" onClick=${() => setTab('leads')}>
          Leads & conversations
        </button>
        <button class="tab ${tab === 'review' ? 'tab-on' : ''}" onClick=${() => setTab('review')}>
          Review queue
        </button>
        <button class="tab ${tab === 'control' ? 'tab-on' : ''}" onClick=${() => setTab('control')}>
          Control
        </button>
        <button class="tab ${tab === 'growth' ? 'tab-on' : ''}" onClick=${() => setTab('growth')}>
          Growth
        </button>
        <button class="tab ${tab === 'close' ? 'tab-on' : ''}" onClick=${() => setTab('close')}>
          Close
        </button>
        <button class="tab ${tab === 'insights' ? 'tab-on' : ''}" onClick=${() => setTab('insights')}>
          Insights
        </button>
        <button class="tab ${tab === 'analytics' ? 'tab-on' : ''}" onClick=${() => setTab('analytics')}>
          Analytics
        </button>
        <button class="tab ${tab === 'config' ? 'tab-on' : ''}" onClick=${() => setTab('config')}>
          Config
        </button>
      </nav>

      ${halted &&
      html`<div class="halt-banner" onClick=${() => setTab('control')}>
        ⏸ Dispatch is HALTED${haltReasons.length ? ` — ${haltReasons.join(', ')}` : ''}. Approvals are recorded but
        nothing will send. Click to open Control.
      </div>`}

      <main class="main">
        ${tab === 'inbox' &&
        html`<${InboxView} channel=${channel} onToast=${notify} onOpenThread=${openThreadFromInbox} />`}

        ${tab === 'review' &&
        html`<${ReviewView}
          onToast=${notify}
          onOpenLead=${(id) => {
            setSelectedLeadId(id);
            setOpenThread(null);
            setTab('leads');
          }}
        />`}

        ${tab === 'manual' &&
        html`<${ManualView}
          onToast=${notify}
          onOpenLead=${(id) => {
            setSelectedLeadId(id);
            setOpenThread(null);
            setTab('leads');
          }}
        />`}

        ${tab === 'growth' && html`<${GrowthView} onToast=${notify} />`}

        ${tab === 'close' && html`<${CloseView} onToast=${notify} />`}

        ${tab === 'insights' && html`<${InsightsView} onToast=${notify} />`}

        ${tab === 'config' && html`<${ConfigView} onToast=${notify} />`}

        ${tab === 'analytics' && html`<${AnalyticsView} />`}

        ${tab === 'control' && html`<${ControlView} onToast=${notify} onChanged=${() => setRefreshKey((k) => k + 1)} />`}

        ${tab === 'leads' &&
        html`
          <div class="split">
            <${LeadList}
              selectedId=${selectedLeadId}
              refreshKey=${refreshKey}
              onNew=${() => {
                setCreatingLead(true);
                setSelectedLeadId(null);
                setOpenThread(null);
              }}
              onSelect=${(id) => {
                setSelectedLeadId(id);
                setOpenThread(null);
                setCreatingLead(false);
              }}
            />
            <div class="split-main">
              ${creatingLead &&
              html`<${NewLeadForm}
                onDone=${(msg, leadId) => {
                  notify({ kind: 'good', text: msg });
                  setCreatingLead(false);
                  if (leadId) setSelectedLeadId(leadId);
                }}
                onError=${(err) => notify({ kind: 'bad', text: err.message })}
                onCancel=${() => setCreatingLead(false)}
              />`}
              ${!creatingLead &&
              !selectedLeadId &&
              html`<div class="empty">Pick a lead to see its record and conversations, or add one with <strong>+ New</strong>.</div>`}
              ${selectedLeadId &&
              !openThread &&
              html`<${LeadDetail}
                leadId=${selectedLeadId}
                onOpenThread=${openThreadFromLead}
                onToast=${notify}
                onRemoved=${() => setSelectedLeadId(null)}
              />`}
              ${openThread &&
              html`
                <div class="thread-wrap">
                  <button class="btn btn-sm btn-ghost back" onClick=${() => setOpenThread(null)}>
                    ← Back to lead
                  </button>
                  <${ThreadView}
                    conversationId=${openThread.conversationId}
                    leadId=${openThread.leadId}
                    onToast=${notify}
                  />
                </div>
              `}
            </div>
          </div>
        `}
      </main>

      <${Toast} toast=${toast} onDismiss=${() => setToast(null)} />
    </div>
  `;
}

render(html`<${App} />`, document.getElementById('root'));
