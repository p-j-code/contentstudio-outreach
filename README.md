# ContentStudio Outreach Agent

The outreach part of ContentStudio, a set of three services for small-business marketing. It keeps a list of leads, drafts first messages and replies, asks a person to approve them, and sends the approved ones. It also records which social post a lead came from.

The other two: the [content factory](https://github.com/p-j-code/contentstudio-factory), which makes the content, and the [social poster](https://github.com/p-j-code/contentstudio-poster), which publishes it.

The sample setup is a made-up company, "Acme", selling software to independent bakeries in Pune. All names, prices, messages and contacts in this repository are invented.

> **It is safe to clone and run.** As shipped it uses canned AI replies, sends nothing, and needs no paid account. See [docs/safety.md](docs/safety.md) before you change that.

## What it does

- **Collects leads** from a CSV file, by hand, or from the Google Places API. A mock source provides sample leads.
- **Scores and enriches them** with tiers (A, B, C, rejected), so you decide who is worth contacting.
- **Drafts messages** in English, Hindi and Hinglish, from templates first and an AI model second.
- **Waits for approval.** Drafts appear as cards in Telegram and in a web console, where you can send, edit, redraft or reject them. Only the confirmation and reminders for a booked meeting skip this step.
- **Handles replies**: works out the intent, drafts an answer, and stops at once when someone opts out.
- **Learns which wording works** by tracking replies per template (a multi-armed bandit).
- **Links leads to posts** using a short `ref:` token that the content factory puts in captions.

## How it fits with the other two services

```mermaid
flowchart LR
    F["Content factory<br>makes posts, adds a ref: token"] -->|folder with _metadata.json and captions| P["Social poster<br>publishes posts"]
    P -->|"signed POST /webhook/content-posted"| O["Outreach agent<br>this repository"]
    L["A person sends a message<br>that contains the ref: token"] --> O
    P -->|"GET /health, GET /admin/queues"| O
```

The three services run on their own. This one works without the other two; you only lose the link between a lead and a post. The exact contract is in [docs/integration.md](docs/integration.md).

## How a reply is handled

```mermaid
flowchart TD
    I[Inbound message] --> S{Opt-out?}
    S -->|yes| X[Suppress the contact everywhere]
    S -->|no| K{Template match?}
    K -->|yes| D[Draft]
    K -->|no| C{Prepared answer?}
    C -->|yes| D
    C -->|no| A[AI planner with facts and docs] --> G[Check claims and prices] --> D
    D --> R[A person approves]
    R --> Q[Send checks: opt-out, limits, whitelist, dry run] --> M[Channel adapter]
```

More detail: [docs/architecture.md](docs/architecture.md).

## Channels

| Channel | State in this repository | What it needs |
|---|---|---|
| Email | The only channel wired for sending. Held by dry run until you change it. | A [Resend](https://resend.com) account and a verified domain |
| WhatsApp | Off | Meta Business account, approved templates, recorded opt-in |
| Instagram | Off | Meta app review; replies only within Meta's time window |
| Voice calls | Off; calls are simulated | Exotel and Vapi accounts, and call-registration rules in India |
| SMS | Demo reminders only; simulated without credentials | Exotel account and Indian DLT registration |

## Run it in mock mode

You need Node.js 22 or later, and Docker (or your own MongoDB and Redis).

```bash
npm ci
cp .env.example .env
docker compose -f docker-compose.dev.yml up -d
npm run build
node dist/scripts/seed-test-data.js   # optional: 13 sample leads
npm start
```

Then:

1. Open <http://localhost:4500/health>. It should say `"ok": true`.
2. To use the web console, set `DASHBOARD_TOKEN` in `.env` to any text, restart, and open `http://localhost:4500/ops?token=<that text>`.
3. To simulate an incoming message:

   ```bash
   curl -X POST http://localhost:4500/webhook/test-inbound \
     -H 'Content-Type: application/json' \
     -d '{"from": "asha@sample-bakery.example", "body": "kitne ka hai?", "channel": "email"}'
   ```

   The draft reply appears in the console, waiting for approval. Approving it logs what would have been sent. The sample WhatsApp accounts draft replies only during their working hours, 10:00 to 21:00 India time.

In mock mode the agent calls no AI provider and sends no message. Mock replies are canned, so they show the flow, not the writing quality.

## Tests

```bash
npm test                # everything
npm run test:unit
npm run test:integration
npm run test:safety     # only the checks that stop an unwanted send
npm run lint
```

The tests start their own MongoDB, downloaded on the first run. A few need Redis at `redis://127.0.0.1:6379`; set `TEST_REDIS_URL` to use another one.

## Use it responsibly

This software can contact people who did not ask to hear from you. Before you turn sending on:

- Check the law where you and your recipients are. Consent, sender identity and opt-out rules for marketing messages differ by country and channel.
- Contact only people you have a good reason to contact, and import only data you are allowed to use.
- Honour opt-outs. The agent records them for you; do not remove those records.
- Follow the terms of each provider, including Google's rules on storing Places data and Meta's messaging policies.
- Keep a person in the approval step.

There are no scrapers for directories or social networks here. The agent can read a lead's own website, which may include a contact email address. That is off in local mode, and it does not check `robots.txt`.

## Limits

- It is a personal project, built for one operator and one server. It has not been shown to win customers.
- Only email has a complete sending setup here. The other channels have code and tests, but they need accounts, approvals and registration that you must arrange.
- Mock mode does not measure AI quality. `npm run eval` runs a small fixed set of sample conversations in mock mode too.
- Prompts, templates and phone checks assume India: Hinglish text, rupee prices and +91 numbers.
- `npm audit` reported no known advisories for the versions in `package-lock.json` on 24 December 2026. That says nothing about advisories published later or about this project's own code, so run it again before you put this on a public server.
- There is no user management. One shared token opens the dashboard and the console, so keep them off the public internet.

## Project layout

| Path | Contents |
|---|---|
| `config/` | Agent settings, templates (`kb/`), approval rules, whitelists, one overlay per environment |
| `src/conversation/` | Reply pipeline, prompts, drafts, approval and dispatch |
| `src/engagement/` | Send guard, limits, account choice, halt switch |
| `src/channels/` | Email, WhatsApp, Instagram, voice and SMS adapters |
| `src/discovery/`, `src/enrichment/` | Lead sources and scoring |
| `src/jobs/` | BullMQ queues, workers and schedules |
| `src/telegram/`, `src/ops/`, `public/ops/` | Telegram bot and web console |
| `src/webhooks/` | Incoming webhooks |
| `tests/` | Unit and integration tests |

## Licence

[MIT](LICENSE). Licences of bundled and installed third-party code are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
