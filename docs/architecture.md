# Architecture

The agent is one Node.js process written in TypeScript. It holds the HTTP server, the Telegram bot, the background workers and the scheduler. MongoDB stores the data. Redis holds the job queues and the switch that pauses sending.

```mermaid
flowchart LR
    subgraph Process["Agent process"]
        H["HTTP server<br>webhooks, console, dashboard"]
        T[Telegram bot]
        Q["12 workers"]
        S[Scheduler]
        G["Dispatch and guardSend()"]
    end
    H --> R[("Redis<br>14 queues")]
    S --> R
    R --> Q
    H --> M[(MongoDB)]
    T --> M
    Q --> M
    H --> G
    T --> G
    Q --> G
    G --> C["Channel adapters<br>email, WhatsApp, Instagram, voice, SMS"]
```

## Replying to a message

`src/conversation/orchestrator.ts` runs these steps for each inbound message. It tries the cheapest source of an answer first.

1. Find the contact and lead, or create them, and store the message.
2. Look for a template that matches the text (`kb-matcher.ts`). This is free.
3. Look for an answer the AI prepared during the previous turn (`followup-cache.ts`). This is also free.
4. Look for a template with a similar meaning. This costs one embedding call.
5. Ask the AI planner (`planner.ts`), with the recent conversation and matching passages from the product documents.

An opt-out found at any step stops the pipeline: the contact is suppressed and no reply is drafted.

AI drafts are then checked. `grounding-check.ts` compares factual claims with the known facts, and `price-guard.ts` checks prices. A draft that fails always goes to a person, whatever the approval settings say.

## Approval

`config/approval_matrix.yaml` says whether each kind of message needs approval. As shipped, all of them do. A draft appears in Telegram and in the web console, and a person can send, edit, redraft or reject it. If nobody answers in time, the agent reminds you and keeps the draft waiting.

The confirmation and reminders for a booked meeting are sent without a separate approval. Other features can also send without one, and all of them are off as shipped:

- `auto_flip_to_auto_after` in `config/approval_matrix.yaml` stops asking about a kind of message after enough unedited approvals.
- `manual_outreach.escalation` in `config/agent.yaml` sends an overdue manual message after a warning.
- `outreach.auto_send` in `config/agent.yaml` sends first messages directly.
- `approval: auto` on a step in `config/onboarding/workflow.yaml` sends that onboarding message directly.

## Sending

All messages to leads go through `executeDispatch()` in the orchestrator, which calls `guardSend()`, counts the message against the daily limits and then calls the channel adapter. [safety.md](safety.md) lists every check.

A `DeliveryAttempt` record is written before the provider is called. If the process stops part-way, the agent does not know whether the message left. It marks the outcome as unknown, tells you, and does not send again.

## Finding and scoring leads

Leads come from CSV files, manual entry, the Google Places API or the mock source. The discovery worker removes duplicates. The enrichment worker collects public details and gives each lead a score and a tier. New leads wait for review before any message is drafted.

## Learning

- **Wording:** each outgoing message stores which template variant it used. Replies update a multi-armed bandit (`learning/bandit.ts`) that picks variants.
- **Send time:** a scheduled job works out when leads tend to reply.
- **Examples:** conversations that went well can be used as examples in later prompts.
- **Post-mortems:** a finished conversation can get a short summary of what worked.

These need real conversations before they are useful.

## Queues and workers

| Queue | Work |
|---|---|
| `inbound-messages` | Runs the reply pipeline |
| `outbound-sends` | Sends approved drafts |
| `outreach` | First messages and follow-up sequences |
| `discovery`, `enrichment` | Finds and scores leads |
| `embedding` | Embeds templates and documents for similarity search |
| `analytics` | Scores, cost totals, reminders and learning jobs |
| `maintenance` | Clean-up, timeouts, digests and health checks |
| `platform-events` | Delivery and account events from providers |
| `content-posted` | Records posts reported by the social poster |
| `voice` | Results of voice calls |
| `backup` | Encrypted backups and restore tests |
| `telegram`, `docs-events` | Reserved; no worker reads them |

`GET /health` reports an error if any of the 12 workers is not running. The scheduler adds no repeating jobs when `AGENT_ENV=local`.

## More than one brand

Records carry a `brand`, and queries use `withBrand()` from `src/db/brand-scope.ts`. The sample configuration has one brand, `acme`. A second brand can add its own settings and templates; the tests use one called `globex`.

## Configuration

`config/agent.yaml` holds the base settings, and `config/overlays/agent.<environment>.overlay.yaml` changes them for each environment. Zod checks the result at start-up, and the agent refuses to start if it is invalid. Secrets come only from environment variables.
