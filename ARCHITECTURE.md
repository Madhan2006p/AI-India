# Architecture

## Overview

```mermaid
flowchart LR
  C[Customer] -->|POST /orders| API[Order API]
  R[Restaurant] -->|READY| API
  P[Payment provider] -->|signed webhook| API
  API -->|order + dispatch job, one transaction| PG[(Postgres)]
  W[Dispatch worker] -->|claim job, SKIP LOCKED| PG
  W -->|nearest online riders| RD[(Redis)]
  D[Rider app] -->|ping every 5 s| L[Location API]
  L -->|GEOADD, ZADD, PUBLISH| RD
  D -->|poll offers, accept| API
  RD -->|pub/sub| T[Tracking hub]
  API -->|status events| RD
  T -->|SSE: status, position, ETA| C
  C -->|POST /support/ask| S[AI support]
  S -->|read-only tools| PG
```

Postgres holds everything that must not be lost. Redis holds only what is rewritten every few seconds.

| Module | Job |
|---|---|
| `src/orders` | Order API, state machine, idempotent creation, ETA |
| `src/payments` | Webhook signature check and idempotent processing |
| `src/riders` | Location pings, nearest-rider search, offline detection |
| `src/dispatch` | The queue worker, rider ranking, offers |
| `src/tracking` | SSE streams fed by Redis pub/sub |
| `src/support` | Support agent, delay classification, ops routes |
| `src/evaluation` | Test hook and demo logins, only with `EVAL_MODE=true` |

## Data model

```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o{ menu_items : "restaurant sells"
  users ||--o{ orders : "customer places"
  riders ||--o{ orders : carries
  orders ||--o{ offers : "is offered through"
  riders ||--o{ offers : receives
  orders ||--o| dispatch_jobs : "waits in"
  orders ||--o{ payment_events : "paid by"
  orders ||--o{ order_events : history
  users { uuid id PK
    text role
    text email UK }
  riders { uuid id PK
    int capacity
    int load "never above capacity" }
  orders { uuid id PK
    text status
    text payment_status
    bigint total_paise
    text idempotency_key "unique per customer" }
  offers { uuid id PK
    text status "one PENDING, one ACCEPTED per order"
    timestamptz expires_at }
  dispatch_jobs { uuid order_id PK
    timestamptz run_at }
  payment_events { text id PK "provider event id" }
```

In Redis: `riders:geo` (GEO set, position), `riders:seen` (sorted set, last ping), `rl:*` (rate limit counters), and the pub/sub
channels `order:<id>` and `rider:<id>`.

## How is double assignment prevented?

Three layers, each enough for its own part.

1. **One dispatcher per order.** An order has one row in `dispatch_jobs`, inserted in the same transaction that makes it
   READY. Workers claim rows with `FOR UPDATE SKIP LOCKED`, so two workers never handle the same order, even on different servers.
2. **One change at a time per order.** Accept, expire, cancel and every status change begin with `SELECT ... FOR UPDATE` on the
   order row (`lockOrder`). Whoever gets the lock second sees what the first did, and is refused.
3. **The database refuses it anyway.** Partial unique indexes allow one PENDING and one ACCEPTED offer per order.

**Capacity** works the same way. `riders.load` counts carried orders plus open offers. Making an offer runs
`UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity`: checking and taking the slot is one atomic step. A
`CHECK (load <= capacity)` backs it up. The slot is held from the offer, not from the accept, so a rider is never offered
something they would then be refused.

**Deadlocks** are avoided by always locking in the order job → order → offer → rider, and never two riders in one transaction.
That is why expiring an offer and making the next one are separate steps in `runOneJob`.

## What happens when a rider accepts after the timeout?

They get `409 OFFER_EXPIRED` and the order is not touched.

- After the worker has expired the offer, its status is EXPIRED, so the accept fails.
- In the gap before the worker runs, the accept compares `expires_at` with the database clock and fails too. It uses
  `clock_timestamp()`, not `now()`: `now()` is fixed when the transaction starts, so an accept that waited for the lock past the
  deadline would look punctual.
- At the exact moment, both want the order's row lock. One wins, and the other sees the result.

Expiry gives the slot back, and the next nearest rider is asked. The rider who missed it is not asked again for that order for
2 minutes. An accept repeated after success (say the response was lost) returns success again.

## How do location writes scale?

50,000 orders a day might need 2,000 riders online: 400 pings a second at one every 5 seconds.

- A ping is one Redis round trip carrying `GEOADD`, `ZADD` (last seen) and `PUBLISH`. It overwrites values in memory, so storage is
  bounded by the number of riders, not of pings. Postgres is never touched. The rate limiter adds one more small round trip.
- The JWT identifies the rider, so there is no database read either.
- App servers hold no location state, so more can be added. Beyond one Redis, split the keys by city: `riders:geo:{blr}`. Dispatch
  never searches across cities.
- Losing Redis loses only positions, which are all rewritten within 5 seconds. Orders and assignments are in Postgres.

**Offline:** `nearbyRiders` ignores anyone whose last ping is over 60 seconds old, so the cut-off is exact. A sweep every 5 seconds
removes them from the index with a Lua script; being atomic, it cannot remove a rider who pings at that moment.

## Choosing the rider

Nearest online rider with a free slot, within 5 km (up to 10 km when nobody is found or in a surge). Two adjustments:

- **Batching** counts a rider 300 m closer (1,500 m in a surge) if they are about to collect from the same place, going the same way.
- **Quiet riders**, who have missed two pings, are skipped for an order's first 10 seconds and then come last. The simulator showed why: riders
  who had just closed the app each held an order for 30 seconds.

## Why a queue in Postgres?

With a separate broker, marking the order READY and enqueuing the job are two writes to two systems, and a crash between them loses
an order. Here they are one commit. A worker that dies mid-job rolls back and the job is claimed again. Volume is not a concern: 50,000
orders a day is under 1 a second on average. The HTTP request only inserts the row, then nudges the worker, which runs separately.

At far higher volume, the first step would be partitioning jobs by city, then a broker fed from an outbox table.

## What drives the worker?

- **On a server or container:** loops in the same process, plus a 300 ms poll that catches expiries, retries and jobs from other instances.
- **On Vercel:** functions are frozen between requests, so a timer cannot be relied on. Instead, every request runs whatever jobs are due *after its
  response has been sent*, using `waitUntil` (`src/dispatch/serverless.ts`). Riders ping and poll constantly, so a due job waits at most for the next of those
  calls. If no rider is calling, there is nobody to offer the order to anyway.

Both run the same `runOneJob`. `SKIP LOCKED` makes it safe for any number of instances to do so at once, which is why the move needed no change to
the assignment logic. The trade-off on Vercel is that expiry timing depends on traffic. The 30-second rule itself does not: accept checks the clock.

## Idempotency

- **Orders:** `UNIQUE (customer_id, idempotency_key)` settles the race. Of parallel copies, one inserts and the others read its row. The request's
  hash is stored, so the same key with a different body is a 422, not a silently wrong order.
- **Payments:** the event id is the primary key of `payment_events`, inserted in the same transaction that accepts the order. If the amount is
  wrong everything rolls back, so the provider can send a corrected event.

## ETA

Straight-line distance × 1.35 for real streets, at 20 km/h, plus a minute per handover. Once a rider is assigned, it is the time to this drop
along their planned route, including any other order on board. Before that: remaining cooking time, a rider-finding allowance, and the ride.
A routing service with traffic data would replace `travelSec` in `src/geo.ts`.

## Tracking

Each stream listens to its order's channel and, once assigned, its rider's. It subscribes before reading the first snapshot, so nothing falls in
between. Redis pub/sub does not guarantee delivery, so every message carries the full state and streams re-read the database once a minute.
Each server holds one Redis subscription connection, however many customers are watching.

Vercel ends any function after 300 seconds, so there a stream closes cleanly at 280 and `EventSource` reconnects by itself to a fresh snapshot.

## AI support

The delay cause is computed, not generated: `classifyDelay` finds the stage that overran most from the order's own timestamps. The model only puts
facts into words. It cannot change anything (both tools read), cannot see other people's orders (tools check access), and its answer is checked
against the real status before it is sent. That check is a pattern match for claims such as "has been delivered", not a proof. The structured
fields next to the answer are always from the database.

## Known limits

- A rider who accepts and then disappears keeps the order. Ops can see it as `RIDER_OFFLINE`, but reassigning is manual (cancel).
- Refunds are flagged, not sent.
- JWTs last 24 hours and cannot be revoked early.
- Rate limits on login use the client address reported by the proxy, which a determined client can fake.
