/** Applied by migrate(). Kept in a module, not a .sql file, so that serverless bundlers include it. */
export const schema = `
-- Runs once per version of this text, so every statement must be safe to run on an existing database.
CREATE TABLE IF NOT EXISTS schema_version (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,            -- NULL for eval actors, which only ever use tokens
  password_hash text,
  lat           double precision,       -- restaurant location, or customer's default address
  lng           double precision,
  open_menu     boolean NOT NULL DEFAULT false,  -- eval restaurants accept items not on a menu
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  name          text NOT NULL,
  price_paise   integer NOT NULL CHECK (price_paise > 0),
  UNIQUE (restaurant_id, name)
);

-- load = accepted orders not yet delivered + offers waiting for an answer.
-- The CHECK is the last line of defence: no code path can overfill a rider.
CREATE TABLE IF NOT EXISTS riders (
  id       uuid PRIMARY KEY REFERENCES users(id),
  capacity integer NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  load     integer NOT NULL DEFAULT 0,
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES users(id),
  rider_id        uuid REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_DUE')),
  items           jsonb NOT NULL,
  total_paise     bigint NOT NULL CHECK (total_paise > 0),
  pickup_lat      double precision NOT NULL,
  pickup_lng      double precision NOT NULL,
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  prep_minutes    integer NOT NULL DEFAULT 15,
  promised_at     timestamptz,
  cancel_reason   text,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  UNIQUE (customer_id, idempotency_key),
  CONSTRAINT carried_orders_have_a_rider CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_customer   ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_live ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_live       ON orders (status) WHERE status NOT IN ('DELIVERED','CANCELLED');

CREATE TABLE IF NOT EXISTS offers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders(id),
  rider_id    uuid NOT NULL REFERENCES riders(id),
  status      text NOT NULL DEFAULT 'PENDING'
              CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','DECLINED','CANCELLED')),
  distance_m  integer NOT NULL,
  batched     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  closed_at   timestamptz
);
-- An order can have at most one offer in flight and at most one winner, ever.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer_per_order  ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);

-- The dispatch queue. One row per order: inserted in the same transaction that makes the
-- order READY, so a job can be neither lost nor created for an order that rolled back.
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  order_id uuid PRIMARY KEY REFERENCES orders(id),
  run_at   timestamptz NOT NULL DEFAULT now(),
  misses   integer NOT NULL DEFAULT 0     -- searches that found nobody; widens the radius
);
CREATE INDEX IF NOT EXISTS dispatch_jobs_due ON dispatch_jobs (run_at);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,           -- provider's event id: the idempotency key
  type        text NOT NULL,
  order_id    uuid REFERENCES orders(id),
  payload     jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  type       text NOT NULL,
  actor      text NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);
`;
