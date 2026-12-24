/**
 * The channel board — which doors this lead has, which we've knocked on, and
 * what the agent is about to do about it.
 *
 * WHY IT LOOKS LIKE A TABLE. The operator's real question is comparative:
 * "we've hit WhatsApp four times with nothing back, has anyone tried the DM?"
 * That is a question about channels side by side, so the layout puts one row per
 * channel with touches, replies and silence in aligned columns. A per-channel
 * card stack looks tidier and makes the comparison impossible.
 *
 * THE BLOCKED COLUMN IS THE POINT. "No handle on file" and "they unsubscribed"
 * are both "you can't use this", and treating them the same is how an operator
 * wastes twenty minutes hunting for an email address that exists and is
 * suppressed. Each row states its own reason in words.
 */

import { useCallback, useState } from '../vendor/hooks.mjs';
import { html, Badge, Spinner, ErrorBox, timeAgo, useAsync, ConfirmButton } from '../ui.js';
import { api } from '../api.js';

const CHANNEL_ICON = {
  whatsapp: '💬',
  instagram: '📸',
  email: '✉️',
  call: '📞',
  voice: '🤖',
  sms: '📱',
};

/** Reasons the server sends, in the operator's language. Kept small and local:
 *  these are display strings for a fixed enum, not policy. */
const BLOCKED_TEXT = {
  unsubscribed: 'they unsubscribed',
  hard_bounce: 'mail bounced hard',
  suppressed: 'on the suppression list',
  do_not_call: 'they asked not to be phoned',
  policy_off: 'you turned this channel off',
  needs_inbound_first: 'they must DM you first (Instagram gives no send handle until then)',
};

const POLICY_LABEL = {
  agent: 'Agent sends',
  operator: 'you send',
  off: 'never use',
};

function silence(row) {
  if (row.touches === 0) return html`<span class="sub muted">never tried</span>`;
  if (row.silent_days === null) return html`<span class="sub muted">—</span>`;
  if (row.silent_days === 0) return html`<span class="sub">today</span>`;
  return html`<span class="sub">${row.silent_days}d ago</span>`;
}

function ChannelRow({ row, leadId, onChanged, onToast }) {
  const [busy, setBusy] = useState(false);

  const setPolicy = useCallback(
    async (policy) => {
      setBusy(true);
      try {
        await api.setChannelPolicy(leadId, row.channel, policy);
        onToast({ kind: 'good', text: `${row.channel}: ${POLICY_LABEL[policy] ?? 'back to the lead default'}` });
        onChanged();
      } catch (err) {
        onToast({ kind: 'bad', text: err.message });
      } finally {
        setBusy(false);
      }
    },
    [leadId, row.channel, onChanged, onToast],
  );

  const dead = !row.available;
  return html`
    <tr class=${dead ? 'chan-row chan-dead' : 'chan-row'}>
      <td>
        <span class="chan-icon">${CHANNEL_ICON[row.channel] ?? '•'}</span>
        <strong>${row.channel}</strong>
        ${row.channel === 'voice' && html`<span class="sub muted"> AI call</span>`}
        ${row.channel === 'call' && html`<span class="sub muted"> you, by phone</span>`}
      </td>
      <td class="chan-id">
        ${row.identifier
          ? html`<code>${row.identifier}</code>`
          : html`<span class="sub muted">nothing on file</span>`}
      </td>
      <td>
        ${row.blocked_reason
          ? html`<${Badge} kind="bad">${BLOCKED_TEXT[row.blocked_reason] ?? row.blocked_reason}<//>`
          : row.available
            ? html`<${Badge} kind="good">usable<//>`
            : html`<span class="sub muted">—</span>`}
      </td>
      <td class="num">${row.touches}</td>
      <td class="num">
        ${row.replies > 0 ? html`<strong class="chan-replied">${row.replies}</strong>` : row.replies}
      </td>
      <td>${silence(row)}</td>
      <td>
        <select
          disabled=${busy}
          value=${row.policy}
          onChange=${(e) => setPolicy(e.currentTarget.value)}
          title="Who may act on this channel for this lead"
        >
          <option value="agent">Agent sends</option>
          <option value="operator">You send</option>
          <option value="off">Never use</option>
          <option value="inherit">— follow the lead —</option>
        </select>
      </td>
    </tr>
  `;
}

/**
 * What the ladder would do next, and the two controls over it.
 *
 * Rendered even when the answer is "nothing yet", because "why hasn't it moved
 * them to Instagram" is asked far more often than the switch itself happens, and
 * the reason string answers it without anyone reading a log.
 */
function LadderCard({ ladder, leadId, onChanged, onToast }) {
  const [busy, setBusy] = useState(false);
  if (!ladder) return null;

  const act = async (action, reason) => {
    setBusy(true);
    try {
      await api.ladderAction(leadId, action, reason);
      onToast({
        kind: 'good',
        text: action === 'stop' ? 'Ladder stopped on this lead.' : 'Ladder confirmed — the agent can switch channels here.',
      });
      onChanged();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const state = ladder.state ?? {};
  return html`
    <div class="ladder-card">
      <div class="ladder-head">
        <strong>Channel ladder</strong>
        ${state.stopped
          ? html`<${Badge} kind="muted">stopped<//>`
          : state.confirmed
            ? html`<${Badge} kind="good">confirmed — switches on its own<//>`
            : html`<${Badge} kind="warn">asks you before the first switch<//>`}
        ${state.switches > 0 && html`<span class="sub muted">${state.switches} switch(es) so far</span>`}
      </div>

      <div class="ladder-body">
        ${ladder.to
          ? html`
              <div class="ladder-next">
                <span class="ladder-arrow">${state.current_channel ?? '—'} → <strong>${ladder.to}</strong></span>
                <span class="sub">${ladder.reason}</span>
              </div>
            `
          : html`<span class="sub muted">${ladder.reason}</span>`}
      </div>

      <div class="ladder-actions">
        ${!state.confirmed &&
        !state.stopped &&
        html`
          <button class="btn btn-sm" disabled=${busy} onClick=${() => act('confirm')}>
            Let the agent switch channels here
          </button>
        `}
        ${state.stopped
          ? html`
              <button class="btn btn-sm" disabled=${busy} onClick=${() => act('confirm')}>Restart the ladder</button>
            `
          : html`
              <${ConfirmButton}
                className="btn btn-sm btn-ghost"
                label="Stop switching"
                confirmLabel="Stop for good?"
                disabled=${busy}
                onConfirm=${() => act('stop', 'stopped from the console')}
              />
            `}
      </div>
    </div>
  `;
}

/**
 * The per-lead channel board. Self-loading so it can be dropped into the lead
 * panel without the parent having to thread another fetch through.
 */
export function ChannelBoard({ leadId, onToast }) {
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const state = useAsync(() => api.leadChannels(leadId), [leadId, nonce]);

  if (state.loading) return html`<${Spinner} label="Reading channels…" />`;
  if (state.error) return html`<${ErrorBox} error=${state.error} onRetry=${reload} />`;

  const reach = state.data?.reach;
  if (!reach) return null;

  return html`
    <div class="channel-board">
      <div class="chan-summary">
        ${reach.ever_replied
          ? html`<${Badge} kind="good">replied ${timeAgo(reach.channels.find((c) => c.last_reply_at)?.last_reply_at)}<//>`
          : html`<${Badge} kind="muted">never replied on any channel<//>`}
        ${reach.silent_days !== null &&
        html`<span class="sub">last contacted ${reach.silent_days}d ago${reach.active_channel ? ` on ${reach.active_channel}` : ''}</span>`}
        ${reach.preferred_channel &&
        html`<${Badge} kind="good">prefers ${reach.preferred_channel}<//>`}
        ${reach.best_time && html`<span class="sub">best time: ${reach.best_time}</span>`}
      </div>

      <table class="chan-table">
        <thead>
          <tr>
            <th>Channel</th>
            <th>Reach</th>
            <th>Status</th>
            <th class="num">Sent</th>
            <th class="num">Replies</th>
            <th>Last touch</th>
            <th>Who sends</th>
          </tr>
        </thead>
        <tbody>
          ${reach.channels.map(
            (row) =>
              html`<${ChannelRow}
                key=${row.channel}
                row=${row}
                leadId=${leadId}
                onChanged=${reload}
                onToast=${onToast}
              />`,
          )}
        </tbody>
      </table>

      <${LadderCard} ladder=${state.data.ladder} leadId=${leadId} onChanged=${reload} onToast=${onToast} />
    </div>
  `;
}

/**
 * Brand-level per-channel rollup.
 *
 * The `you` / `Agent` split is the column that earns this component's place: a
 * reply rate is interesting, but "who actually did the work" is the number that
 * tells the operator whether the automation is carrying its weight or whether
 * they are still doing everything by hand with extra steps.
 */
export function ChannelStats({ days = 30 }) {
  const [window, setWindow] = useState(days);
  const state = useAsync(() => api.channelStats(window), [window]);

  return html`
    <div class="chan-stats">
      <div class="chan-stats-head">
        <h3>By channel</h3>
        <select value=${window} onChange=${(e) => setWindow(Number(e.currentTarget.value))}>
          <option value="7">last 7 days</option>
          <option value="30">last 30 days</option>
          <option value="90">last 90 days</option>
        </select>
      </div>

      ${state.loading && html`<${Spinner} label="Counting…" />`}
      ${state.error && html`<${ErrorBox} error=${state.error} />`}
      ${state.data &&
      (state.data.channels.length === 0
        ? html`<p class="sub muted">Nothing sent or received in this window.</p>`
        : html`
            <table class="chan-table">
              <thead>
                <tr>
                  <th>Channel</th>
                  <th class="num">Sent</th>
                  <th class="num">Replies</th>
                  <th class="num">Reply rate</th>
                  <th class="num">Leads</th>
                  <th class="num">You</th>
                  <th class="num">Agent</th>
                </tr>
              </thead>
              <tbody>
                ${state.data.channels.map(
                  (c) => html`
                    <tr key=${c.channel}>
                      <td>
                        <span class="chan-icon">${CHANNEL_ICON[c.channel] ?? '•'}</span>
                        <strong>${c.channel}</strong>
                      </td>
                      <td class="num">${c.touches}</td>
                      <td class="num">${c.replies}</td>
                      <td class="num">
                        ${c.reply_rate === null
                          ? html`<span class="sub muted">—</span>`
                          : html`<strong>${c.reply_rate}%</strong>`}
                      </td>
                      <td class="num">${c.leads}</td>
                      <td class="num">${c.manual_touches}</td>
                      <td class="num">${c.agent_touches}</td>
                    </tr>
                  `,
                )}
              </tbody>
            </table>
          `)}
    </div>
  `;
}
