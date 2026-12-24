/**
 * Single source of truth for every operator-facing Telegram command: which
 * category it renders under in `/help`, the exact usage block `/help` prints,
 * and (for the curated subset that should autocomplete) the short description
 * `setMyCommands` sends to Telegram.
 *
 * help.ts and bot.ts's setMyCommands previously each
 * hand-maintained their own list, and both drifted from bot.ts's actual
 * `register*Command(tg)` calls (phantom `/account` `/dev` `/pipeline` entries,
 * missing `/outreach` `/traces` `/strategies` `/discovery_rank`). Both now
 * read this array; `tests/unit/command-registration-drift.test.mjs` fails if it and
 * bot.ts's real registrations ever disagree again.
 */

export interface CommandEntry {
  /** Exact trigger Telegraf routes on (no leading slash) — must match a live
   *  `tg.command()` call in some `register*Command` reachable from bot.ts,
   *  unless `pendingPhase` is set. */
  command: string;
  /** Category heading this command's usage block renders under in `/help`. */
  section: string;
  /** Full markdown usage block(s) for this command, as rendered in `/help`. */
  help: string;
  /** Short, plain-text (no Markdown) description for Telegram's `/` command
   *  menu. Omit to keep a command working but out of the autocomplete menu —
   *  mirrors the pre-existing curated-subset behavior of setMyCommands. */
  menuDescription?: string;
  /** Set only for a command documented ahead of its registration landing in a
   *  later phase — exempts it from the "documented ⇒ registered" drift check.
   *  Remove this field (and only then) once that phase lands the command. */
  pendingPhase?: string;
}

/** Rendering order of `/help` sections. A section with no entries is skipped. */
export const SECTION_ORDER: string[] = [
  'State management',
  'Operations',
  'Lead inspection',
  'Sentiment (message-level)',
  'Knowledge base',
  'External docs (product-docs)',
  'Approvals',
  'Drafts (ops/debug)',
  'Discovery',
  'Outreach sequences',
  'Manual outreach (your own reachouts)',
  'Scoring (conversation quality)',
  'Bandit (variant learning)',
  'Eval (offline regression harness)',
  'Calls (voice channel)',
  'Proposals (grounded, price-guarded quotes)',
  'Approval mode overrides',
  'Decisions queue',
  'Conversation traces (training curation)',
  'Help',
];

export const COMMAND_REGISTRY: CommandEntry[] = [
  {
    command: 'status',
    section: 'State management',
    menuDescription: 'Current pipeline stats and operator status',
    help:
      '`/status` — show current state\n' +
      '`/status focus 3h` — deep work mode\n' +
      '`/status afk till 18:00` — AFK until time\n' +
      '`/status sleep` — sleep until tomorrow 8am\n' +
      '`/status holiday DD-MM [DD-MM]` — holiday range\n' +
      '`/status traveling till DD-MM` — travel mode\n' +
      '`/status back` — clear manual override\n' +
      '`/status learn` — show learned response patterns',
  },
  {
    command: 'pause',
    section: 'Operations',
    menuDescription: 'Pause or resume outbound for a window',
    help: '`/pause` — kill switch (stop all outbound)',
  },
  {
    command: 'resume',
    section: 'Operations',
    help: '`/resume` — un-pause',
  },
  {
    command: 'digest',
    section: 'Operations',
    menuDescription: 'Render this week\'s digest now, on demand',
    help:
      '`/digest` / `/digest weekly` — render + show the current weekly digest now, on demand ' +
      '(same aggregation the Monday cron uses)\n' +
      '`/digest [weekly] <brand>` — same, for a specific brand',
  },
  {
    command: 'cost',
    section: 'Operations',
    menuDescription: "Today's AI spend + cost guardrail status",
    help:
      "`/cost` — today's AI spend + last 7 days + budget %\n" +
      '`/cost history` — last 14 days from daily rollup\n' +
      '`/cost cache` — Anthropic prompt-cache hit rate per task (verifies caching savings)',
  },
  {
    command: 'platform',
    section: 'Operations',
    menuDescription: 'WhatsApp platform health (templates, quality, restrictions)',
    help:
      '`/platform` — WhatsApp platform health: template approvals, number quality, restrictions, tier\n' +
      '`/platform templates` — templates needing attention (rejected/paused) + fix status\n' +
      '`/platform fix <name> [lang]` — AI-draft an improved, compliant version of a rejected template\n' +
      '`/platform submit <name> [lang]` — submit the drafted fix to Meta for re-approval\n' +
      '`/platform reconcile` — force a poll against Meta now\n' +
      '`/platform resume` — resume WhatsApp outbound the monitor auto-paused',
  },
  {
    command: 'lead',
    section: 'Lead inspection',
    menuDescription: 'Add, review, remove, list, or bulk-import leads',
    help:
      '`/lead show <id>` — full lead context (incl. deal weight, sticky account, score history)\n' +
      "`/lead note <id> <text>` — set persona note the planner reads (`clear` to wipe)\n" +
      '`/lead list` · `/lead add` · `/lead review` — manage leads',
  },
  {
    command: 'contact',
    section: 'Lead inspection',
    help:
      '`/contact list <leadId>` · `/contact show <id>` — people at a business\n' +
      '`/contact link <src> <dst>` — merge a provisional lead into a known business',
  },
  {
    command: 'audit',
    section: 'Lead inspection',
    help: '`/audit <lead_id>` — full audit trail: discovery, enrichment, messages, score history',
  },
  {
    command: 'enrich',
    section: 'Lead inspection',
    help: '`/enrich <lead_id>` — manually queue enrichment for one lead',
  },
  {
    command: 'sentiment',
    section: 'Sentiment (message-level)',
    help:
      "`/sentiment <message_id>` — show a message's stored sentiment classification\n" +
      '`/sentiment <message_id> reclassify` — explicitly re-run the classifier (the ONLY path that fires AI)',
  },
  {
    command: 'kb',
    section: 'Knowledge base',
    menuDescription: 'Search the knowledge base',
    help:
      '`/kb list [search]` — list KB intents (optional filter)\n' +
      '`/kb show <intent_key>` — full intent details\n' +
      '`/kb reload` — reload KB from YAML after edits',
  },
  {
    command: 'docs',
    section: 'External docs (product-docs)',
    menuDescription: 'Sync docs portal content',
    help:
      '`/docs status` — last sync, current commit, file count\n' +
      '`/docs sync` — force immediate pull + re-embed\n' +
      '`/docs files [page]` — list ingested files\n' +
      '`/docs find <query>` — search embeddings: a fully-implemented cosine-similarity search over ingested doc chunks, cache-backed',
  },
  {
    command: 'cancel',
    section: 'Approvals',
    menuDescription: 'Cancel the current draft or operation',
    help:
      '✅ Send / ✏️ Edit / 🗑️ Reject — inline buttons on each approval card\n' +
      '`/cancel` — exit an active edit session (after tapping ✏️ Edit)',
  },
  {
    command: 'shadow',
    section: 'Approvals',
    help: '`/shadow sent <draft_id>` — confirm you manually sent a shadow-mode draft (prompted after a 🌑 Shadow Mode card)',
  },
  {
    command: 'draft',
    section: 'Drafts (ops/debug)',
    menuDescription: 'Show or manage current message drafts',
    help:
      '`/draft <id>` — show full draft context\n' +
      '`/draft <id> retry` — re-enqueue a failed dispatch\n' +
      '`/draft list` — recent 10 drafts\n' +
      '`/draft pending` / `failed` / `queued` — filtered lists',
  },
  {
    // NOT `/resume` — that is already the /pause kill-switch counterpart
    // (Operations section above). This is the planner-failure replay.
    command: 'parked',
    section: 'Drafts (ops/debug)',
    menuDescription: 'List/replay inbounds whose planner call failed',
    help:
      '`/parked [page]` — list parked inbounds in your brand scope\n' +
      '`/parked brand <brand> [page]` — list one authorized brand\n' +
      '`/parked <parked_id>` — replay planning for that inbound\n' +
      '`/parked dismiss <parked_id>` — mark one answered manually\n' +
      '  _the replayed draft still goes through normal approval_',
  },
  {
    command: 'discover',
    section: 'Discovery',
    menuDescription: 'Run discovery (mock/gmaps/auto/strategy/hybrid)',
    help:
      '`/discover [source] [geo] [max]` — find new leads\n' +
      '  e.g. `/discover mock Pune 5` or `/discover gmaps "Pune/Viman Nagar" 10`',
  },
  {
    command: 'discovery_rank',
    section: 'Discovery',
    menuDescription: 'Provider leaderboard over a time window',
    help:
      '`/discovery_rank [days]` — head-to-head provider leaderboard (cost/quality/volume/engagement/conversion composite)\n' +
      '`/discovery_rank batch <id_prefix>` — leaderboard scoped to one hybrid batch\n' +
      '`/discovery_rank signals [days]` — signal lift + outcome-mining themes',
  },
  {
    command: 'strategies',
    section: 'Discovery',
    menuDescription: 'List, rank, or get a recommendation for discovery strategies',
    help:
      '`/strategies` / `/strategies list` — configured strategies + the built-in `hybrid_all`\n' +
      '`/strategies rank [days]` — leaderboard across strategies over a window\n' +
      '`/strategies recommend` — what `/discover auto` would pick right now, with reasoning',
  },
  {
    command: 'sources',
    section: 'Discovery',
    help: '`/sources [days] [brand]` — per-source discovery ROI (cost/demo, cost/won) + live budget-allocation share',
  },
  {
    command: 'outreach',
    section: 'Outreach sequences',
    help:
      '`/outreach status [limit] [brand]` — active sequences awaiting action\n' +
      '`/outreach approve <seq_id>` — dispatch the current pending touch\n' +
      '`/outreach reject <seq_id>` — kill the sequence\n' +
      '`/outreach seed [limit]` — manually enqueue `first_touch` jobs for ready leads\n' +
      '`/outreach limits [brand]` — per-channel send capacity left today / this week',
  },
  {
    command: 'sequences',
    section: 'Outreach sequences',
    help:
      '`/sequences list` — configured sequence strategies\n' +
      '`/sequences rank [days]` — cross-score strategies by conversion outcomes',
  },
  {
    command: 'sendtime',
    section: 'Outreach sequences',
    menuDescription: 'Inspect the learned best hours to send cold outreach',
    help:
      '`/sendtime` — is learned send-time placement steering, and on what evidence\n' +
      '`/sendtime hours` — best hours-of-day by reply rate (shrunk, so 1/1 cannot top the list)\n' +
      '`/sendtime grid` — full weekday × hour heatmap\n' +
      '`/sendtime mine` — re-mine the grid now (nightly at 05:20 IST otherwise)',
  },
  {
    command: 'score',
    section: 'Scoring (conversation quality)',
    menuDescription: 'Recompute the 7-dim conversation-quality score for a conversation',
    help:
      '`/score <conv_id>` — compute + persist a 7-dim conversation-quality score (outcome, engagement, sentiment arc, ' +
      'progress velocity, cost efficiency, message quality, friction) for the bandit — distinct from lead-fit scoring, ' +
      'which lives in discovery/enrichment\n' +
      '`/score batch [days]` — batch score recent activity\n' +
      '`/score top` / `/score bottom` — best/worst conversations',
  },
  {
    command: 'bandit',
    section: 'Bandit (variant learning)',
    menuDescription: 'Multi-armed bandit stats for message variants',
    help:
      '`/bandit list` — all arms by mean estimate\n' +
      '`/bandit show <intent_key>` — variants of one intent\n' +
      '`/bandit recent` — recently-used arms\n' +
      'Tap buttons on approval cards as they arrive.',
  },
  {
    command: 'eval',
    section: 'Eval (offline regression harness)',
    menuDescription: 'Latest offline eval: routing accuracy + copy-quality score',
    help:
      '`/eval` — latest `npm run eval` run: routing accuracy + copy-quality score\n' +
      '`/eval <brand>` — latest run for a specific brand',
  },
  {
    command: 'calls',
    section: 'Calls (voice channel)',
    menuDescription: "Voice calls: recent, today's summary, or one call's transcript",
    help:
      '`/calls recent [n] [brand]` — n most recent calls (default 10, max 25)\n' +
      "`/calls today [brand]` — today's connect/booking-rate summary\n" +
      "`/calls <call_id>` — one call's transcript + structured outcome",
  },
  {
    command: 'call',
    section: 'Calls (voice channel)',
    menuDescription: 'Place a voice call for a lead through the full pre-dial compliance gate',
    help:
      '`/call <lead_id>` — place a voice call: runs the full pre-dial compliance gate (DND / call-window / suppression / ' +
      'per-lead cap / guard / daily cap) and dials only if every gate passes — the ONLY voice trigger; blocked gates report why, never dial',
  },
  {
    command: 'propose',
    section: 'Proposals (grounded, price-guarded quotes)',
    help: '`/propose <lead_id>` — generate a tier-recommended pricing proposal, price-guard it, and route to approval (always review — never auto-sends)',
  },
  {
    command: 'paylink',
    section: 'Proposals (grounded, price-guarded quotes)',
    help: '`/paylink <proposal_id>` — create a Razorpay payment link for an approved proposal and route to approval (always review — never auto-sends)',
  },
  {
    command: 'approval',
    section: 'Approval mode overrides',
    help:
      '`/approval status` — per-stage effective mode + override source\n' +
      '`/approval revert <stage>` — drop an auto-flip override back to the matrix default',
  },
  {
    command: 'decisions',
    section: 'Decisions queue',
    help:
      '`/decisions list` — open strategic items (numbered)\n' +
      '`/decisions approve N` / `/decisions dismiss N` — resolve item N',
  },
  {
    command: 'traces',
    section: 'Conversation traces (training curation)',
    help:
      '`/traces stats` — last 30d: edit-kind histogram, decision mix, outcome distribution\n' +
      '`/traces approve <trace_id>` — mark a trace as training-grade\n' +
      '`/traces export` — count of traces ready for training selection\n' +
      '`/traces refresh` — manually trigger `outcome_refresh` now',
  },
  {
    command: 'mytasks',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'What you owe: follow-ups, calls, questions from the agent',
    help:
      '`/mytasks` — everything on YOUR list, soonest first (overdue flagged)\n' +
      '`/mytasks agent` — what the agent is scheduled to do next\n' +
      '`/mytasks all` — both',
  },
  {
    command: 'done',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'Close a task from your list',
    help: '`/done <N|#id> [note]` — close task N from `/mytasks`, optionally with what came of it',
  },
  {
    command: 'snooze',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'Push a task back',
    help:
      '`/snooze <N|#id> <when>` — move a task\n' +
      '`<when>`: `2h` · `tomorrow` · `tomorrow 10:00` · `monday` · `2026-09-01 15:00` (IST)',
  },
  {
    command: 'sendnow',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'Send the message prepared on a task, now',
    help:
      '`/sendnow <N|#id>` — send the draft attached to that task through the normal send path.\n' +
      'Same guards as any approval: suppression, caps, whitelist, shadow mode.',
  },
  {
    command: 'hold',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'Not yet — push back an auto-send deadline',
    help:
      '`/hold <N|#id> [2h|tomorrow|3d]` — push the deadline back and re-arm the warning.\n' +
      'Capped (default 3 holds) — after that the task is yours and the agent will not send it.',
  },
  {
    command: 'never',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'Keep a task yours — the agent must never send it',
    help:
      '`/never <N|#id>` — the agent will keep reminding you but will never send this itself.\n' +
      '`/never <N|#id> undo` — allow it again.',
  },
  {
    command: 'answer',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'Answer a question the agent asked you',
    help:
      '`/answer <N|#id> <your answer>` — answer an agent question.\n' +
      'If it was blocking, this hands the lead back to the agent and re-arms outreach, with your answer in its context.',
  },
  {
    command: 'log',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'Record a call/DM/meeting you did yourself',
    help:
      '`/log <lead> <channel> [outcome] | what happened`\n' +
      '`/log hearthside call interested | spoke to Rakesh, wants a demo next week`\n' +
      '`/log #a1b2c3 whatsapp | in: rate kya hai?` — `in:` marks something THEY said\n' +
      'Channels: whatsapp, instagram, email, call, sms, meeting, walk_in, linkedin, other\n' +
      'Lands on the same timeline as the agent\'s own messages.',
  },
  {
    command: 'manual',
    section: 'Manual outreach (your own reachouts)',
    menuDescription: 'Take a lead over, hand it back, set the next step',
    help:
      '`/manual show <lead>` — who is driving, and what is next\n' +
      '`/manual own <lead> [reason]` — you take it over (the agent drafts, never sends)\n' +
      '`/manual handback <lead> [brief]` — give it back to the agent with context\n' +
      '`/manual pause <lead> [reason]` — nobody chases it\n' +
      '`/manual next <lead> <when> <what>` — set the next step (prefix `agent` to make it the agent\'s)\n' +
      '`/manual toagent <lead>` — hand the next step to the agent\n' +
      '`/manual drop <lead>` — cancel every open task on it\n' +
      '`<lead>` = business name, `#id6`, or full id',
  },
  {
    command: 'help',
    section: 'Help',
    menuDescription: 'Show all commands with usage examples',
    help: '`/help` — this message',
  },
];
