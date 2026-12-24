# Integration with the other ContentStudio services

- **Content factory**: makes posts and puts a tracking token in captions.
- **Social poster**: publishes the posts and reports them here.
- **Outreach agent**: this service.

The names below are shared between repositories. Changing one side only breaks the link between leads and posts without an error on the other side.

## 1. Published posts: `POST /webhook/content-posted`

The poster calls this after it publishes.

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-ContentStudio-Signature` | `sha256=<hex>`: HMAC-SHA256 of the exact request body, keyed with `CONTENT_POSTED_WEBHOOK_SECRET` |

```json
{
  "delivery_id": "d-001",
  "brand": "acme",
  "content_id": "2026-01-15-bread-storage",
  "cta_token": "bread_storage_01",
  "pillar": "education",
  "format": "reel",
  "account_key": "ig_brand",
  "posts": [
    {
      "platform": "instagram",
      "platform_post_id": "17840000000000001",
      "permalink": "https://www.instagram.com/p/EXAMPLE/",
      "posted_at": "2026-01-15T09:30:00Z"
    }
  ]
}
```

- `200` means that the delivery was queued. A bad or missing signature also gets `200`, but it is ignored and logged, so a stranger learns nothing.
- `503` means that the queue is not available. The poster should try again.
- Each post is stored once per `{brand, content_id, platform}`, so a repeated delivery is harmless.
- While MongoDB is unreachable, deliveries wait in the queue.

## 2. Tracking token: `ref:<cta_token>`

The factory adds a line such as `ref:bread_storage_01` to a caption or a prefilled message. When an incoming message contains it, the lead is linked to that post. The agent looks for `ref`, then `:` or `=`, then letters, digits, `_` or `-`, in upper or lower case.

## 3. Status: `GET /health` and `GET /admin/queues`

- `/health` returns `200` and `{"ok": true, "ts": "..."}` when MongoDB, Redis and the workers are ready, otherwise `503`. It also lists each check.
- `/admin/queues` returns job counts per queue. In `canary` the caller must send `ADMIN_QUEUES_SECRET` in the `x-contentstudio-admin-token` header. In `prod` the route does not exist.

## Shared settings

| Variable here | Set in the poster as |
|---|---|
| `CONTENT_POSTED_WEBHOOK_SECRET` | the same variable and value |
| `ADMIN_QUEUES_SECRET` | the token it sends to `/admin/queues` |
| (this service's address) | `OUTREACH_BASE_URL` and `CONTENT_POSTED_WEBHOOK_URL` |
