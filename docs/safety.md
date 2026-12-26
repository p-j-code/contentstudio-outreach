# Safety

The agent is built so that a mistake leads to nothing being sent. This page lists the checks, their defaults, and how to turn sending on in stages.

## Defaults

| Setting | Where | Default |
|---|---|---|
| Mock AI | `AI_PROVIDER_MODE` | `mock`, also when the variable is missing |
| Dry run | `DRY_RUN` | `true`; only the exact text `false` turns it off |
| Environment | `AGENT_ENV` | `local` in `.env.example` |
| Telegram | `DISABLE_TELEGRAM_SEND` | `1` in `.env.example`: the bot does not start |
| First messages | `outreach.auto_send` | `false`: a person approves each one |
| Replies | `config/approval_matrix.yaml` | every stage is `review` |
| Approval that times out | `config/approval_matrix.yaml` | escalates to you, never sends |
| Learning to skip approval | `auto_flip_to_auto_after.enabled` | `false` |
| New leads | `engagement_review.review_tiers` | tiers A, B and C all wait for review |
| Channels wired for sending | `outreach.live_adapters` | email only |
| Whitelists | `config/whitelist/` | sample contacts only; the canary list is empty |
| Nightly lead search | `discovery.nightly.enabled` | `false` |
| Reading lead websites | local overlay | off in `local` |

`tests/unit/safe-defaults.test.mjs` checks these values, so a change to one of them fails the test run.

## Checks before every send

A message must pass all of these. Any one of them can stop it.

1. The draft is approved, and no other process is sending it.
2. The lead is not marked do-not-contact.
3. `guardSend()` in `src/engagement/whitelist-guard.ts`:
   1. dry run is off;
   2. nobody has paused sending (`/pause`, or the console);
   3. outside `prod`, the recipient is on the whitelist;
   4. the channel is not in shadow mode, which shows the message to you instead of sending it.
4. The address or number has not opted out, bounced or been reported as spam.
5. The daily limits for the environment, the channel and the sending account are not used up.
6. The channel adapter's own rules, such as opt-in and the 24-hour window on WhatsApp.

## Checks on every draft

These run when the agent has written a reply. If one of them finds something, a person has to approve the draft, even if that kind of reply is set to `auto`.

- A price that is not in the price list, or a discount.
- In a reply written by AI, a claim that is not in your documents.
- A blank that nothing filled in, such as `{{founder_whatsapp}}`. Fill it in before you approve.

## What is sent without its own approval

Once a meeting is booked, the agent sends the confirmation and up to two reminders without asking again. The other checks above still apply. A person books the meeting by tapping a time slot in Telegram. If you turn voice calls on, the voice agent can book one too.

## Opt-outs

An opt-out by reply, unsubscribe link, spam complaint or phone call marks the lead as do-not-contact. It also stores the address or number in a separate suppression list, which applies to every lead with that contact. Emails carry an unsubscribe link signed with `UNSUBSCRIBE_SECRET`.

## Environments

| `AGENT_ENV` | Real APIs | Whitelist | Daily limit |
|---|---|---|---|
| `local` | no, with the default `.env` | yes | not needed: dry run |
| `staging` | yes | yes, your own contacts | 20 |
| `beta` | yes | yes, testers who agreed | 30 |
| `canary` | yes | yes, email only | 5 |
| `prod` | yes | **no** | 200, plus the limit per account |

Outside `local`, the agent refuses to start with mock AI on, because mock data would mix with real leads. `prod` also needs `I_KNOW_THIS_IS_PROD=yes`.

## Turning sending on

1. Put your own details in `config/`, including the sender name, address and prices. The samples are invented.
2. Set up the email domain and the signing secrets in `.env`.
3. Use `AGENT_ENV=staging`, `AI_PROVIDER_MODE=live` and `DRY_RUN=true`. Read the drafts for a while.
4. Add only your own address to `config/whitelist/contacts.staging.yaml`, then set `DRY_RUN=false`.
5. Run `npm run preflight` before each move to the next environment.

## Webhooks and tokens

Webhooks check a signature or shared secret and reject the request when the secret is not set. There are two exceptions. `POST /webhook/test-inbound` is open in `local` and `staging`, and in `beta` and `canary` it exists only if you set `TEST_INBOUND_SECRET`. `GET /admin/queues`, which returns only queue counts, is open in `local`, `staging` and `beta`. Neither exists in `prod`. The dashboard and the console refuse every request until `DASHBOARD_TOKEN` is set.
