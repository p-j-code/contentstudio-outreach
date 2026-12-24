/**
 * Visibility dashboard HTML page. A single self-contained
 * `GET /dashboard` route: inline CSS + vanilla JS,
 * no build step, no framework, no CDN dependency. Client-side JS fetches the
 * `/api/dashboard/*` JSON endpoints (src/dashboard/api.ts) and renders
 * them — the page itself does ZERO Mongo/AI work; every number comes from
 * (and therefore reconciles with) the same functions the Telegram commands
 * use, since that reconciliation is already the API layer's job.
 *
 * Auth: mounts the SAME cookie/header gate exported from api.ts. For backwards
 * compatibility, one `?token=<DASHBOARD_TOKEN>` navigation exchanges the token
 * for an HttpOnly SameSite cookie and redirects to a clean URL before serving
 * HTML. Client-side fetches never read or forward the secret.
 *
 * XSS: every Mongo-sourced string (business_name, channel, strategy name, …)
 * is rendered via `textContent`/DOM APIs client-side, never `innerHTML` — a
 * hostile business_name from a real discovery source can never execute.
 */

import type { Router, Request, Response } from 'express';
import { Router as createRouter } from 'express';
import {
  exchangeDashboardQueryToken,
  requireDashboardToken,
  requireKnownDashboardBrand,
  setDashboardSecurityHeaders,
} from './api.js';

export function createDashboardPageRouter(): Router {
  const router = createRouter();
  router.use(setDashboardSecurityHeaders);

  router.get('/', (req: Request, res: Response) => {
    // The query-token compatibility path completes with a 303 redirect after
    // setting the cookie. It never serves a document whose URL contains the
    // secret, preventing subsequent API requests/referrers from propagating it.
    if (exchangeDashboardQueryToken(req, res)) return;

    requireDashboardToken(req, res, () => {
      requireKnownDashboardBrand(req, res, () => {
        // A string body makes Express default Content-Type to text/html.
        res.send(DASHBOARD_HTML);
      });
    });
  });

  return router;
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>ContentStudio Outreach Agent — Dashboard</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px; background: #f4f5f7; color: #1b1e24;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  header { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
  header h1 { font-size: 1.4rem; margin: 0; }
  .sub { color: #666; font-size: 0.85rem; }
  #status { font-size: 0.8rem; color: #666; }
  #status.error { color: #c0392b; font-weight: 600; }
  form#brand-form { display: flex; gap: 6px; align-items: center; }
  form#brand-form input { padding: 4px 8px; border: 1px solid #ccc; border-radius: 4px; font-size: 0.85rem; width: 140px; }
  button { cursor: pointer; border: none; border-radius: 4px; padding: 6px 12px; font-size: 0.85rem; background: #2d5be3; color: #fff; }
  button:hover { background: #1f46bd; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; }
  .card { background: #fff; border-radius: 8px; padding: 16px 18px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
  .card h2 { font-size: 0.95rem; margin: 0 0 12px; color: #333; }
  .card.wide { grid-column: 1 / -1; }
  .muted { color: #999; font-size: 0.85rem; }
  .big { font-size: 1.8rem; font-weight: 700; }
  .kv-row { display: flex; justify-content: space-between; padding: 3px 0; font-size: 0.85rem; border-bottom: 1px solid #f0f0f0; }
  .kv-row:last-child { border-bottom: none; }
  .kv-val { font-weight: 600; }
  .funnel-row { display: grid; grid-template-columns: 140px 1fr 40px; align-items: center; gap: 8px; padding: 2px 0; font-size: 0.78rem; }
  .funnel-label { color: #444; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .funnel-barwrap { background: #eef0f4; border-radius: 3px; height: 10px; overflow: hidden; }
  .funnel-bar { display: block; height: 100%; background: #2d5be3; border-radius: 3px; min-width: 2px; }
  .funnel-count { text-align: right; font-weight: 600; }
  .bar-outer { background: #eef0f4; border-radius: 4px; height: 12px; overflow: hidden; margin: 8px 0; }
  .bar-inner { display: block; height: 100%; background: #e0a72d; border-radius: 4px; }
  .two-col { display: flex; gap: 24px; }
  .two-col > div { flex: 1; }
  .activity-row { display: grid; grid-template-columns: 140px 1fr 120px 140px; gap: 8px; font-size: 0.78rem; padding: 4px 0; border-bottom: 1px solid #f5f5f5; }
  .activity-row:last-child { border-bottom: none; }
  .activity-ts { color: #888; white-space: nowrap; }
  .source-roi-row { display: grid; grid-template-columns: 110px 60px 60px 60px 90px 90px 70px; gap: 8px; font-size: 0.78rem; padding: 4px 0; border-bottom: 1px solid #f5f5f5; }
  .source-roi-row:last-child { border-bottom: none; }
  .source-roi-header { font-weight: 600; color: #666; }
  footer { margin-top: 24px; text-align: center; color: #aaa; font-size: 0.75rem; }
</style>
</head>
<body>
  <header>
    <div>
      <h1>ContentStudio Outreach Agent — Dashboard</h1>
      <div class="sub">Brand: <span id="brand-label">(default)</span> · <span id="status">Loading…</span></div>
    </div>
    <div style="display:flex;gap:12px;align-items:center;">
      <form id="brand-form">
        <input id="brand-input" type="text" placeholder="brand slug" autocomplete="off">
        <button type="submit">Switch</button>
      </form>
      <button id="refresh-btn" type="button">Refresh</button>
    </div>
  </header>

  <div class="grid">
    <div class="card wide">
      <h2>Funnel — pipeline stage</h2>
      <div id="funnel-body"></div>
    </div>

    <div class="card">
      <h2>Today</h2>
      <div class="kv-row"><span>Discovery runs</span><span class="kv-val" id="today-discovery-runs">–</span></div>
      <div class="kv-row"><span>New leads discovered</span><span class="kv-val" id="today-discovery-leads">–</span></div>
      <div class="kv-row"><span>Leads enriched</span><span class="kv-val" id="today-enriched">–</span></div>
      <div class="kv-row"><span>Outbound sends</span><span class="kv-val" id="today-sends">–</span></div>
    </div>

    <div class="card">
      <h2>Demos booked this week</h2>
      <div class="big" id="demos-count">–</div>
    </div>

    <div class="card">
      <h2>Spend vs ceiling (today)</h2>
      <div class="two-col">
        <div><span class="muted">Spent</span><div class="big" id="spend-total">–</div></div>
        <div><span class="muted">Ceiling</span><div class="big" id="spend-ceiling">–</div></div>
      </div>
      <div class="bar-outer"><span class="bar-inner" id="spend-bar" style="width:0%"></span></div>
      <div class="muted"><span id="spend-pct">–</span> of daily ceiling</div>
    </div>

    <div class="card">
      <h2>KB hit-rate / planner share</h2>
      <div class="two-col">
        <div><span class="muted">KB hit-rate</span><div class="big" id="kb-hit-rate">–</div></div>
        <div><span class="muted">Planner share</span><div class="big" id="planner-share">–</div></div>
      </div>
    </div>

    <div class="card">
      <h2>Sequence strategy — top / bottom</h2>
      <div class="two-col">
        <div><span class="muted">Top</span><div id="seq-top"></div></div>
        <div><span class="muted">Bottom</span><div id="seq-bottom"></div></div>
      </div>
    </div>

    <div class="card">
      <h2>Channel breakdown</h2>
      <div id="channels-body"></div>
    </div>

    <div class="card wide">
      <h2>WhatsApp</h2>
      <div class="two-col">
        <div>
          <div class="kv-row"><span>Sends</span><span class="kv-val" id="wa-sends">–</span></div>
          <div class="kv-row"><span>Delivered</span><span class="kv-val" id="wa-delivered">–</span></div>
          <div class="kv-row"><span>Read</span><span class="kv-val" id="wa-read">–</span></div>
          <div class="kv-row"><span>Replies</span><span class="kv-val" id="wa-replies">–</span></div>
          <div class="kv-row"><span>24h-window open</span><span class="kv-val" id="wa-window-open">–</span></div>
          <div class="kv-row"><span>Demos booked</span><span class="kv-val" id="wa-demos">–</span></div>
        </div>
        <div>
          <div class="kv-row"><span>Opt-in rate</span><span class="kv-val" id="wa-optin-rate">–</span></div>
          <div class="kv-row"><span>Opted-in / validated</span><span class="kv-val" id="wa-optin-count">–</span></div>
          <div class="kv-row"><span>Templates approved</span><span class="kv-val" id="wa-templates-approved">–</span></div>
          <div class="kv-row"><span>Templates needing attention</span><span class="kv-val" id="wa-templates-attention">–</span></div>
          <div class="kv-row"><span>WA spend (today)</span><span class="kv-val" id="wa-spend">–</span></div>
          <div class="kv-row"><span>% of today's total spend</span><span class="kv-val" id="wa-spend-pct">–</span></div>
        </div>
      </div>
    </div>

    <div class="card wide">
      <h2>Calls</h2>
      <div class="two-col">
        <div>
          <div class="kv-row"><span>Calls placed</span><span class="kv-val" id="calls-placed">–</span></div>
          <div class="kv-row"><span>Connect rate</span><span class="kv-val" id="calls-connect-rate">–</span></div>
          <div class="kv-row"><span>Booking rate</span><span class="kv-val" id="calls-booking-rate">–</span></div>
          <div class="kv-row"><span>Avg duration</span><span class="kv-val" id="calls-avg-duration">–</span></div>
          <div class="kv-row"><span>DNC hits</span><span class="kv-val" id="calls-dnc-hits">–</span></div>
          <div class="kv-row"><span>Escalations</span><span class="kv-val" id="calls-escalations">–</span></div>
        </div>
        <div>
          <div id="calls-transcripts-body"></div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Eval pass-rate trend</h2>
      <div class="two-col">
        <div><span class="muted">Routing (latest)</span><div class="big" id="eval-routing">–</div></div>
        <div><span class="muted">Copy quality (latest)</span><div class="big" id="eval-copy">–</div></div>
      </div>
      <div class="muted" id="eval-regression-note"></div>
      <div class="muted" id="eval-few-shot-note"></div>
      <div id="eval-trend-body"></div>
    </div>

    <div class="card wide">
      <h2>Close</h2>
      <div class="two-col">
        <div>
          <div class="kv-row"><span>Proposals sent</span><span class="kv-val" id="close-proposals-sent">–</span></div>
          <div class="kv-row"><span>Close rate</span><span class="kv-val" id="close-rate">–</span></div>
          <div class="kv-row"><span>Revenue won</span><span class="kv-val" id="close-revenue">–</span></div>
          <div class="kv-row"><span>No-show rate</span><span class="kv-val" id="close-no-show-rate">–</span></div>
          <div class="kv-row"><span>Avg demo→won</span><span class="kv-val" id="close-avg-demo-to-won">–</span></div>
        </div>
        <div>
          <div class="muted">Win/loss by tier</div>
          <div id="close-tier-body"></div>
          <div class="muted" style="margin-top:8px;">Win/loss by sequence</div>
          <div id="close-sequence-body"></div>
        </div>
      </div>
    </div>

    <div class="card wide">
      <h2>Retention</h2>
      <div class="two-col">
        <div>
          <div class="muted">Lifecycle stages</div>
          <div id="retention-lifecycle-body"></div>
        </div>
        <div>
          <div class="muted">Health distribution</div>
          <div class="kv-row"><span>Healthy</span><span class="kv-val" id="retention-health-healthy">–</span></div>
          <div class="kv-row"><span>At-risk</span><span class="kv-val" id="retention-health-at-risk">–</span></div>
          <div class="kv-row"><span>Churned</span><span class="kv-val" id="retention-health-churned">–</span></div>
          <div class="kv-row"><span>Milestone completion</span><span class="kv-val" id="retention-milestone-completion">–</span></div>
        </div>
      </div>
      <div class="two-col" style="margin-top:16px;">
        <div>
          <div class="muted">At-risk / churn trend (window vs. prior)</div>
          <div class="kv-row"><span>At-risk</span><span class="kv-val" id="retention-trend-at-risk">–</span></div>
          <div class="kv-row"><span>Churned</span><span class="kv-val" id="retention-trend-churned">–</span></div>
        </div>
        <div>
          <div class="muted">Expansion pipeline</div>
          <div class="kv-row"><span>Expansion-ready</span><span class="kv-val" id="retention-expansion-ready">–</span></div>
          <div class="kv-row"><span>Nudges sent</span><span class="kv-val" id="retention-expansion-nudges">–</span></div>
          <div class="kv-row"><span>Converted to proposal</span><span class="kv-val" id="retention-expansion-converted">–</span></div>
        </div>
      </div>
      <div class="two-col" style="margin-top:16px;">
        <div>
          <div class="muted">Won / lost (<span id="retention-wl-counts">–</span>)</div>
        </div>
        <div></div>
      </div>
      <div class="two-col">
        <div>
          <div class="muted">Top winning themes</div>
          <div id="retention-winning-themes-body"></div>
        </div>
        <div>
          <div class="muted">Top losing themes</div>
          <div id="retention-losing-themes-body"></div>
        </div>
      </div>
    </div>

    <div class="card wide">
      <h2>Source ROI</h2>
      <div id="source-roi-body"></div>
    </div>

    <div class="card wide">
      <h2>Recent activity</h2>
      <div id="activity-body"></div>
    </div>
  </div>

  <footer>ContentStudio Outreach Agent — read-only, Mongo-only, zero AI calls.</footer>

<script>
(function () {
  var params = new URLSearchParams(window.location.search);
  var brand = params.get('brand') || '';

  function apiUrl(path) {
    var qs = new URLSearchParams();
    if (brand) qs.set('brand', brand);
    var suffix = qs.toString();
    return '/api/dashboard' + path + (suffix ? '?' + suffix : '');
  }

  function el(tag, opts) {
    var e = document.createElement(tag);
    opts = opts || {};
    if (opts.className) e.className = opts.className;
    if (opts.text !== undefined) e.textContent = opts.text;
    return e;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtPct(n) {
    return (Math.round(n * 10) / 10).toFixed(1) + '%';
  }

  function fmtInr(n) {
    return '\\u20B9' + (Math.round(n * 100) / 100).toFixed(2);
  }

  function setStatus(msg, isError) {
    var s = document.getElementById('status');
    s.textContent = msg;
    s.className = isError ? 'error' : '';
  }

  function fetchJson(path) {
    return fetch(apiUrl(path), { credentials: 'same-origin', referrerPolicy: 'no-referrer' }).then(function (r) {
      if (!r.ok) { throw new Error(path + ' -> HTTP ' + r.status); }
      return r.json();
    }).then(function (body) {
      if (!body.ok) { throw new Error(path + ' -> ' + (body.error || 'error')); }
      return body;
    });
  }

  function renderFunnel(data) {
    var box = document.getElementById('funnel-body');
    clear(box);
    var max = 0;
    data.funnel.forEach(function (r) { if (r.count > max) { max = r.count; } });
    data.funnel.forEach(function (r) {
      var row = el('div', { className: 'funnel-row' });
      var label = el('span', { className: 'funnel-label', text: r.stage });
      var barWrap = el('span', { className: 'funnel-barwrap' });
      var bar = el('span', { className: 'funnel-bar' });
      bar.style.width = (max > 0 ? (r.count / max) * 100 : 0) + '%';
      barWrap.appendChild(bar);
      var count = el('span', { className: 'funnel-count', text: String(r.count) });
      row.appendChild(label);
      row.appendChild(barWrap);
      row.appendChild(count);
      box.appendChild(row);
    });
  }

  function renderToday(data) {
    document.getElementById('today-discovery-runs').textContent = String(data.discovery.runs);
    document.getElementById('today-discovery-leads').textContent = String(data.discovery.new_leads);
    document.getElementById('today-enriched').textContent = String(data.enrichment.leads_enriched);
    document.getElementById('today-sends').textContent = String(data.sends.outbound);
  }

  function renderDemos(data) {
    document.getElementById('demos-count').textContent = String(data.demos);
  }

  function renderSpend(data) {
    document.getElementById('spend-total').textContent = fmtInr(data.total_inr);
    document.getElementById('spend-ceiling').textContent = fmtInr(data.ceiling_inr);
    document.getElementById('spend-pct').textContent = fmtPct(data.pct_of_ceiling);
    document.getElementById('spend-bar').style.width = Math.min(data.pct_of_ceiling, 100) + '%';
  }

  function renderKb(data) {
    document.getElementById('kb-hit-rate').textContent = fmtPct(data.kb_hit_rate_pct);
    document.getElementById('planner-share').textContent = fmtPct(data.planner_share_pct);
  }

  function renderStrategyTile(nodeId, strategy) {
    var box = document.getElementById(nodeId);
    clear(box);
    if (!strategy) {
      box.appendChild(el('div', { className: 'muted', text: 'no data' }));
      return;
    }
    box.appendChild(el('div', { text: strategy.strategy }));
    box.appendChild(el('div', { className: 'muted', text: 'score ' + strategy.composite_score }));
  }

  function renderSequences(data) {
    renderStrategyTile('seq-top', data.top);
    renderStrategyTile('seq-bottom', data.bottom);
  }

  function renderChannels(data) {
    var box = document.getElementById('channels-body');
    clear(box);
    if (data.channels.length === 0) {
      box.appendChild(el('div', { className: 'muted', text: 'No sends in window' }));
      return;
    }
    data.channels.forEach(function (c) {
      var row = el('div', { className: 'kv-row' });
      row.appendChild(el('span', { text: c.channel }));
      var rate = c.count > 0 ? fmtPct(c.delivery_rate_pct) : '–';
      row.appendChild(el('span', {
        className: 'kv-val',
        text: c.count + ' sent / ' + c.delivered + ' delivered / ' + c.read + ' read (' + rate + ')',
      }));
      box.appendChild(row);
    });
  }

  function renderWhatsApp(data) {
    document.getElementById('wa-sends').textContent = String(data.sends);
    document.getElementById('wa-delivered').textContent = String(data.delivered);
    document.getElementById('wa-read').textContent = String(data.read);
    document.getElementById('wa-replies').textContent = String(data.replies);
    document.getElementById('wa-window-open').textContent = String(data.window_open_conversations);
    document.getElementById('wa-demos').textContent = String(data.demos_booked);
    document.getElementById('wa-optin-rate').textContent = fmtPct(data.opt_in.rate_pct);
    document.getElementById('wa-optin-count').textContent = data.opt_in.opted_in + ' / ' + data.opt_in.validated;
    document.getElementById('wa-templates-approved').textContent = String(data.template_health.approved) + ' / ' + String(data.template_health.total);
    document.getElementById('wa-templates-attention').textContent = String(data.template_health.needs_attention);
    document.getElementById('wa-spend').textContent = fmtInr(data.spend.wa_inr);
    document.getElementById('wa-spend-pct').textContent = fmtPct(data.spend.pct_of_total_spend);
  }

  function renderCalls(data) {
    document.getElementById('calls-placed').textContent = String(data.calls_placed);
    document.getElementById('calls-connect-rate').textContent = fmtPct(data.connect_rate * 100);
    document.getElementById('calls-booking-rate').textContent = fmtPct(data.booking_rate * 100);
    document.getElementById('calls-avg-duration').textContent = (Math.round(data.avg_duration_sec * 10) / 10) + 's';
    document.getElementById('calls-dnc-hits').textContent = String(data.dnc_hits);
    document.getElementById('calls-escalations').textContent = String(data.escalations);

    var box = document.getElementById('calls-transcripts-body');
    clear(box);
    if (!data.recent_transcripts || data.recent_transcripts.length === 0) {
      box.appendChild(el('div', { className: 'muted', text: 'No calls in window' }));
      return;
    }
    data.recent_transcripts.forEach(function (t) {
      var row = el('div', { className: 'kv-row' });
      row.appendChild(el('span', { text: t.business_name + ' · ' + (t.outcome || '?') }));
      row.appendChild(el('span', { className: 'kv-val', text: t.call_id.slice(-8) }));
      box.appendChild(row);
    });
  }

  function renderEval(data) {
    var runs = data.runs || [];
    var note = document.getElementById('eval-regression-note');
    var fewShotNote = document.getElementById('eval-few-shot-note');
    var body = document.getElementById('eval-trend-body');
    clear(body);

    if (runs.length === 0) {
      document.getElementById('eval-routing').textContent = '–';
      document.getElementById('eval-copy').textContent = '–';
      note.textContent = 'No eval runs yet — run "npm run eval".';
      fewShotNote.textContent = '';
      return;
    }

    var latest = runs[0];
    document.getElementById('eval-routing').textContent = fmtPct(latest.overall_routing_accuracy);
    document.getElementById('eval-copy').textContent = latest.copy_quality_score + '/100';

    if (latest.seeded_regressions && latest.seeded_regressions.length > 0) {
      var r = latest.seeded_regressions[0];
      var baseline = latest.baseline_copy_quality;
      note.textContent = '⚠ seeded regression: ' + r.fixture_id + ' scored ' + r.overall + '/100' +
        (baseline != null ? ' (baseline ' + baseline + '/100, aggregate ' + latest.copy_quality_score + '/100)' : '');
    } else {
      note.textContent = 'No seeded regressions in latest run.';
    }

    // few-shot on/off gating comparison, when present. A
    // earlier run (or any run without it) leaves this blank, never a
    // fake "0/100 vs 0/100".
    if (latest.few_shot_comparison) {
      var fs = latest.few_shot_comparison;
      var fsOk = fs.with_few_shot_score >= fs.baseline_score;
      fewShotNote.textContent = (fsOk ? '✅' : '⚠') + ' few-shot gate: baseline ' + fs.baseline_score +
        '/100 → with-few-shot ' + fs.with_few_shot_score + '/100';
    } else {
      fewShotNote.textContent = '';
    }

    runs.forEach(function (r) {
      var row = el('div', { className: 'kv-row' });
      var d = new Date(r.created_at);
      var label = d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      var hasRegression = r.seeded_regressions && r.seeded_regressions.length > 0;
      row.appendChild(el('span', { text: label + (hasRegression ? ' ⚠' : '') }));
      row.appendChild(el('span', { className: 'kv-val', text: 'routing ' + Math.round(r.overall_routing_accuracy) + '% · copy ' + r.copy_quality_score }));
      body.appendChild(row);
    });
  }

  function renderClose(data) {
    document.getElementById('close-proposals-sent').textContent = String(data.proposals_sent);
    document.getElementById('close-rate').textContent = fmtPct(data.close_rate * 100);
    document.getElementById('close-revenue').textContent = fmtInr(data.revenue_won_inr);
    document.getElementById('close-no-show-rate').textContent = fmtPct(data.no_show_rate * 100);
    document.getElementById('close-avg-demo-to-won').textContent = (Math.round(data.avg_demo_to_won_days * 10) / 10) + 'd';

    var tierBox = document.getElementById('close-tier-body');
    clear(tierBox);
    if (!data.win_loss_by_tier || data.win_loss_by_tier.length === 0) {
      tierBox.appendChild(el('div', { className: 'muted', text: 'No proposals in window' }));
    } else {
      data.win_loss_by_tier.forEach(function (t) {
        var row = el('div', { className: 'kv-row' });
        row.appendChild(el('span', { text: t.tier }));
        row.appendChild(el('span', { className: 'kv-val', text: t.won + ' won / ' + t.lost + ' lost' }));
        tierBox.appendChild(row);
      });
    }

    var seqBox = document.getElementById('close-sequence-body');
    clear(seqBox);
    if (!data.win_loss_by_sequence || data.win_loss_by_sequence.length === 0) {
      seqBox.appendChild(el('div', { className: 'muted', text: 'No sequences in window' }));
    } else {
      data.win_loss_by_sequence.forEach(function (s) {
        var row = el('div', { className: 'kv-row' });
        row.appendChild(el('span', { text: s.strategy }));
        row.appendChild(el('span', { className: 'kv-val', text: s.won + ' won / ' + s.lost + ' lost' }));
        seqBox.appendChild(row);
      });
    }
  }

  function renderThemeList(nodeId, themes) {
    var box = document.getElementById(nodeId);
    clear(box);
    if (!themes || themes.length === 0) {
      box.appendChild(el('div', { className: 'muted', text: 'No themes in window' }));
      return;
    }
    themes.forEach(function (t) {
      var row = el('div', { className: 'kv-row' });
      row.appendChild(el('span', { text: t.theme }));
      row.appendChild(el('span', { className: 'kv-val', text: String(t.count) }));
      box.appendChild(row);
    });
  }

  function fmtTrend(t) {
    var sign = t.delta > 0 ? '+' : '';
    return t.current + ' (prior ' + t.prior + ', ' + sign + t.delta + ')';
  }

  function renderRetention(data) {
    var lifecycleBox = document.getElementById('retention-lifecycle-body');
    clear(lifecycleBox);
    var max = 0;
    data.lifecycle_stages.forEach(function (r) { if (r.count > max) { max = r.count; } });
    data.lifecycle_stages.forEach(function (r) {
      var row = el('div', { className: 'funnel-row' });
      var label = el('span', { className: 'funnel-label', text: r.stage });
      var barWrap = el('span', { className: 'funnel-barwrap' });
      var bar = el('span', { className: 'funnel-bar' });
      bar.style.width = (max > 0 ? (r.count / max) * 100 : 0) + '%';
      barWrap.appendChild(bar);
      var count = el('span', { className: 'funnel-count', text: String(r.count) });
      row.appendChild(label);
      row.appendChild(barWrap);
      row.appendChild(count);
      lifecycleBox.appendChild(row);
    });

    document.getElementById('retention-health-healthy').textContent = String(data.health_distribution.healthy);
    document.getElementById('retention-health-at-risk').textContent = String(data.health_distribution.at_risk);
    document.getElementById('retention-health-churned').textContent = String(data.health_distribution.churned);
    document.getElementById('retention-milestone-completion').textContent = fmtPct(data.milestone_completion_rate * 100);

    document.getElementById('retention-trend-at-risk').textContent = fmtTrend(data.at_risk_churn_trend.at_risk);
    document.getElementById('retention-trend-churned').textContent = fmtTrend(data.at_risk_churn_trend.churned);

    document.getElementById('retention-expansion-ready').textContent = String(data.expansion_pipeline.expansion_ready);
    document.getElementById('retention-expansion-nudges').textContent = String(data.expansion_pipeline.nudges_sent);
    document.getElementById('retention-expansion-converted').textContent = String(data.expansion_pipeline.converted_to_proposal);

    document.getElementById('retention-wl-counts').textContent =
      data.won_lost_reasons.won_count + ' won / ' + data.won_lost_reasons.lost_count + ' lost';
    renderThemeList('retention-winning-themes-body', data.won_lost_reasons.top_winning_themes);
    renderThemeList('retention-losing-themes-body', data.won_lost_reasons.top_losing_themes);
  }

  function renderSourceRoi(data) {
    var box = document.getElementById('source-roi-body');
    clear(box);
    if (!data.sources || data.sources.length === 0) {
      box.appendChild(el('div', { className: 'muted', text: 'No discovery activity in window' }));
      return;
    }
    var header = el('div', { className: 'source-roi-row source-roi-header' });
    ['Source', 'Leads', 'Demos', 'Won', 'Cost/demo', 'Cost/won', 'Alloc share'].forEach(function (h) {
      header.appendChild(el('span', { text: h }));
    });
    box.appendChild(header);
    data.sources.forEach(function (s) {
      var row = el('div', { className: 'source-roi-row' });
      row.appendChild(el('span', { text: s.source }));
      row.appendChild(el('span', { text: String(s.leads) }));
      row.appendChild(el('span', { text: String(s.demos) }));
      row.appendChild(el('span', { text: String(s.won) }));
      row.appendChild(el('span', { text: s.cost_per_demo == null ? '—' : fmtInr(s.cost_per_demo) }));
      row.appendChild(el('span', { text: s.cost_per_won == null ? '—' : fmtInr(s.cost_per_won) }));
      row.appendChild(el('span', { text: fmtPct(s.allocation_share * 100) }));
      box.appendChild(row);
    });
  }

  function renderActivity(data) {
    var box = document.getElementById('activity-body');
    clear(box);
    if (data.activity.length === 0) {
      box.appendChild(el('div', { className: 'muted', text: 'No recent activity' }));
      return;
    }
    data.activity.forEach(function (a) {
      var row = el('div', { className: 'activity-row' });
      var ts = new Date(a.ts);
      row.appendChild(el('span', { className: 'activity-ts', text: ts.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) }));
      row.appendChild(el('span', { text: a.business_name }));
      row.appendChild(el('span', { text: a.channel + ' / ' + a.direction }));
      row.appendChild(el('span', { text: (a.source || '-') + (a.approval_status ? ' / ' + a.approval_status : '') }));
      box.appendChild(row);
    });
  }

  function load() {
    setStatus('Loading…');
    document.getElementById('brand-label').textContent = brand || '(default)';
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    Promise.all([
      fetchJson('/funnel').then(renderFunnel),
      fetchJson('/today').then(renderToday),
      fetchJson('/demos').then(renderDemos),
      fetchJson('/spend').then(renderSpend),
      fetchJson('/kb-hit-rate').then(renderKb),
      fetchJson('/sequences').then(renderSequences),
      fetchJson('/channels').then(renderChannels),
      fetchJson('/whatsapp').then(renderWhatsApp),
      fetchJson('/calls').then(renderCalls),
      fetchJson('/eval').then(renderEval),
      fetchJson('/close').then(renderClose),
      fetchJson('/retention').then(renderRetention),
      fetchJson('/source-roi').then(renderSourceRoi),
      fetchJson('/activity').then(renderActivity)
    ]).then(function () {
      var t1 = (window.performance && performance.now) ? performance.now() : Date.now();
      setStatus('Updated ' + new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' (' + Math.round(t1 - t0) + 'ms)');
    }).catch(function (err) {
      setStatus('Failed to load: ' + err.message, true);
    });
  }

  document.getElementById('refresh-btn').addEventListener('click', load);
  document.getElementById('brand-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var newBrand = document.getElementById('brand-input').value.trim();
    var qs = new URLSearchParams();
    if (newBrand) { qs.set('brand', newBrand); }
    window.location.href = '/dashboard' + (qs.toString() ? '?' + qs.toString() : '');
  });
  document.getElementById('brand-input').value = brand;

  load();
})();
</script>
</body>
</html>`;
