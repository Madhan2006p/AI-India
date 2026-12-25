# Tomato Live

Order dispatch and live tracking for a food delivery city: when food is ready, the nearest free rider is offered the
order within seconds, no order ever goes to two riders, and the customer watches the rider move with a live ETA.

- **API docs:** `/docs` on the running server
- **Design, trade-offs and failure cases:** [ARCHITECTURE.md](ARCHITECTURE.md)

- **Live:** https://ai-india-psi.vercel.app ([API docs](https://ai-india-psi.vercel.app/docs), [health](https://ai-india-psi.vercel.app/health))

Node 24 + TypeScript (run directly, no build step), Fastify, PostgreSQL, Redis, deployed on Vercel.

## Test logins

Created at boot when `EVAL_MODE=true`. The password for all four is `tomato-demo`.

| Role | Email |
|---|---|
| Customer | `customer@tomato.test` |
| Restaurant | `restaurant@tomato.test` |
| Rider | `rider@tomato.test` |
| Admin | `admin@tomato.test` |

`POST /api/auth/login` returns a token to send as `Authorization: Bearer <token>`; in `/docs`, use the Authorize button. For many
actors at once, use `POST /api/eval/actors`.

## Feature status

| | Feature | Status | Where |
|---|---|---|---|
| M1 | Auth, roles, validation, one error format | Done | `src/auth.ts`, `src/errors.ts` |
| M2 | State machine, idempotent creation | Done | `src/orders` |
| M3 | Location store, offline after 60 s | Done | `src/riders/locations.ts` |
| M4 | Dispatch, 30 s offers, safe in parallel | Done | `src/dispatch` |
| M5 | Live tracking with ETA (SSE) | Done | `src/tracking` |
| M6 | Signed, idempotent payment webhook | Done | `src/payments` |
| M7 | AI support and delay classification | Done; wording by Claude needs `ANTHROPIC_API_KEY`, otherwise templates | `src/support` |
| G1 | Race tests | Done | `test/dispatch.test.ts`, `test/serverless.test.ts` |
| G2 | Simulator | Done | `scripts/simulate.ts` |
| Bonus | Batching, surge-aware assignment, rate limiting | Done | `src/dispatch/matching.ts`, `src/rate-limit.ts` |

Not built: a frontend, real refunds, automatic reassignment when a rider disappears after accepting.

## Run it

```bash
docker compose up -d          # Postgres and Redis
cp .env.example .env
npm install
npm run dev                   # http://localhost:3000/docs
```

```bash
npm test                      # needs Postgres and Redis; each test file makes its own database
npm run simulate              # 200 orders, 100 moving riders, against localhost (EVAL_MODE=true)
npm run simulate -- --url https://your-host --orders 300 --spread 120 --flaky 0.1
```

Tests look for Postgres and Redis on the docker-compose ports; override with `TEST_DATABASE_URL` and `TEST_REDIS_URL`.

## Walk through an order

```bash
BASE=http://localhost:3000
curl -s $BASE/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'
```

| Step | Request | As |
|---|---|---|
| Go online | `POST /api/riders/:id/location` `{"lat","lng"}` every 5 s | rider |
| Order | `POST /api/orders` + `Idempotency-Key`, `{"restaurant_id","items":[{"name","qty","price"}],"drop":{"lat","lng"}}` | customer |
| Watch | `GET /api/orders/:id/track` (SSE) | customer |
| Pay | `POST /api/payments/webhook`, signed; the order becomes ACCEPTED | provider |
| Food is ready | `POST /api/orders/:id/status` `{"status":"READY"}`; dispatch starts | restaurant |
| Offer | `GET /api/riders/:id/offers`, then `POST /api/riders/:id/offers/:offerId/accept` within 30 s | rider |
| Deliver | `POST /api/orders/:id/status` `PICKED_UP`, then `DELIVERED` | rider |

## Rules worth knowing

- **Status:** PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. Anything else is 409. Payment success is what accepts an
  order; the restaurant sending ACCEPTED afterwards is a harmless no-op.
- **Cancelling:** customers until the food is ready, restaurants until pickup. Paid orders become `REFUND_DUE`.
- **Errors:** always `{"error": {"code", "message", "details"?, "request_id"}}`.
- **Webhooks:** a bad signature or one over 5 minutes old gets 401. A repeated event id gets 200 with `duplicate: true`, so
  the provider stops retrying, and changes nothing.
- **Tracking:** every SSE message is a full snapshot (`type`, `status`, `rider_location`, `eta_seconds`, ...). Browsers'
  `EventSource` cannot send headers, so this one endpoint also takes `?token=<jwt>`.

## Bonus features

- **Batching:** a rider about to collect from the same place, for a drop within 2 km, is preferred for the second order.
  `GET /api/riders/:id/route` gives the best stop sequence, and customers' ETAs follow it.
- **Surge:** when waiting orders outnumber free rider slots nearby, the search widens from 5 to 10 km and batching is
  favoured more. See `GET /api/ops/surge`.
- **Rate limiting:** shared through Redis, on login, orders, pings and support. Answers 429 with `Retry-After`.

## AI support

`POST /api/support/ask` `{"question", "order_id"?}`. Claude answers through two read-only tools that run with the caller's
own permissions. The `status`, `eta_minutes` and `delay` fields come from the database, not the model. An answer that never
looked up the order, or claims a different status, is replaced by a template filled from the same data; so is every answer
when `ANTHROPIC_API_KEY` is unset. `generated_by` says which one you got. Ops gets late orders grouped by cause at
`GET /api/ops/delays` (admin).

## Deploy to Vercel

1. In Vercel, **Add New → Project** and import this repository. Leave the build settings alone; Fastify is detected from `src/server.ts`.
2. Under **Storage**, add a Postgres (Neon) and a Redis that speaks the Redis protocol (Upstash or Redis Cloud), both in **Singapore**, next to the
   function region in `vercel.json`.
3. Set the environment variables below and redeploy.

| Variable | Value |
|---|---|
| `DATABASE_URL` | Pooled Postgres URL (Neon's integration sets it) |
| `REDIS_URL` | `rediss://...`, the Redis URL and not the REST one |
| `JWT_SECRET` | Long and random: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test`, the public test value from the brief |
| `EVAL_MODE` | `true` |
| `ANTHROPIC_API_KEY` | Optional |

Tables are created on the first request. `/health` says whether Postgres and Redis are reachable, with an error code if not. The `Dockerfile` runs the same app on any always-on host. `EVAL_MODE=true` lets anyone create accounts
and log in as the demo admin, so turn it off for anything real.

## AI usage log

| Tool | Used for |
|---|---|
| Claude Code (Claude Opus 5.6) | Wrote the code, tests, simulator, deployment setup and these documents from the brief |

- **Checked by running it:** the test suite; the simulator at 100 riders and 300 orders; and a copy with the order lock removed, to confirm the
  race tests fail without it.
- **Found by the simulator and fixed:** orders were held for 30 seconds by riders who had just gone silent. Dispatch now skips riders who missed two pings
  while an order is fresh.
- **Found on the live site and fixed:** the app hung at startup on Vercel because the entry file waited for `listen()`, which Vercel takes over. It no longer waits there.
- **Live result:** 100 riders and 300 orders placed in 60 seconds, all delivered, with no double assignment, no rider over capacity and no failed requests.
- **In the product:** `/api/support/ask` uses Claude (`SUPPORT_MODEL`) to phrase answers from tool results.
