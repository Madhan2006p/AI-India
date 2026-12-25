import { createHash } from 'node:crypto';
import type { User } from '../auth.ts';
import { pool, tx, type Db } from '../db.ts';
import { AppError, badRequest, notFound } from '../errors.ts';
import { travelSec, type Point } from '../geo.ts';
import { kickDispatcher } from '../dispatch/worker.ts';
import { closePendingOffer, releaseRider } from '../dispatch/offers.ts';
import { channels, publish } from '../redis.ts';
import { assertParticipant, dropOf, isUuid, lockOrder, logEvent, pickupOf, type OrderRow } from './model.ts';
import { assertTransition, type Status } from './state.ts';

export interface OrderInput {
  restaurant_id: string;
  items: { menu_item_id?: string; name?: string; qty: number; price?: number }[];
  drop?: Point;
}

const EVAL_DEFAULT_PRICE_PAISE = 100_00;

/**
 * Create an order exactly once per (customer, Idempotency-Key).
 * The UNIQUE constraint decides the race: of any number of parallel copies one inserts,
 * the rest wait on that insert and then read the row it made.
 */
export async function createOrder(customerId: string, key: string, input: OrderInput) {
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');

  const { rows: users } = await pool.query(
    'SELECT id, role, lat, lng, open_menu FROM users WHERE id = ANY($1::uuid[])',
    [[customerId, input.restaurant_id].filter(isUuid)],
  );
  const customer = users.find((u) => u.id === customerId);
  const restaurant = users.find((u) => u.id === input.restaurant_id && u.role === 'restaurant');
  if (!customer) throw new AppError(401, 'UNAUTHORIZED', 'This account no longer exists');
  if (!restaurant) throw notFound('Restaurant');
  const drop = input.drop ?? (customer.lat === null ? null : { lat: customer.lat, lng: customer.lng });
  if (!drop) throw badRequest('drop {lat, lng} is required: this customer has no saved address');

  const { rows: menu } = await pool.query(
    'SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = $1', [restaurant.id],
  );
  const items = input.items.map((item) => {
    const known = menu.find((m) => m.id === item.menu_item_id || m.name === item.name);
    let paise: number;
    if (known) paise = known.price_paise; // the menu decides the price, whatever the client sent
    else if (restaurant.open_menu) paise = item.price ? Math.round(item.price * 100) : EVAL_DEFAULT_PRICE_PAISE;
    else throw badRequest(`"${item.name ?? item.menu_item_id}" is not on this restaurant's menu`);
    return { name: known?.name ?? item.name ?? item.menu_item_id ?? 'item', qty: item.qty, paise };
  });
  const total = items.reduce((sum, i) => sum + i.paise * i.qty, 0);

  return tx(async (db) => {
    const { rows: [created] } = await db.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total_paise,
                           pickup_lat, pickup_lng, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customerId, restaurant.id, JSON.stringify(items.map(({ paise, ...i }) => ({ ...i, price: paise / 100 }))),
        total, restaurant.lat, restaurant.lng, drop.lat, drop.lng, key, hash],
    );
    if (created) {
      await logEvent(db, created.id, 'PLACED', 'customer');
      return { order: created, replayed: false };
    }
    const { rows: [existing] } = await db.query<OrderRow>(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key],
    );
    if (existing.request_hash !== hash) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different order');
    }
    return { order: existing, replayed: true };
  });
}

/** PLACED -> ACCEPTED. Only the payment webhook calls this, inside its own transaction. */
export async function acceptPaidOrder(db: Db, order: OrderRow): Promise<void> {
  const slackSec = 8 * 60; // finding a rider, handing over, a red light or two
  const promise = order.prep_minutes * 60 + travelSec(pickupOf(order), dropOf(order)) + slackSec;
  await db.query(
    `UPDATE orders SET status = 'ACCEPTED', payment_status = 'PAID', accepted_at = now(),
            promised_at = now() + make_interval(secs => $2) WHERE id = $1`,
    [order.id, promise],
  );
  await logEvent(db, order.id, 'ACCEPTED', 'payment');
}

const STAMP: Record<string, string> = {
  READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export async function changeStatus(orderId: string, to: Status, user: User, reason?: string): Promise<OrderRow> {
  const { order, riderId } = await tx(async (db) => {
    const current = await lockOrder(db, orderId);
    assertParticipant(current, user);

    // Payment already accepts the order, so a restaurant confirming it afterwards is not an error.
    if (to === 'ACCEPTED' && current.status === 'ACCEPTED' && user.role !== 'customer') {
      return { order: current, riderId: null };
    }
    assertTransition(current.status, to, user.role);
    if (to === 'ACCEPTED') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'The order is accepted automatically once its payment succeeds');
    }
    if (to === 'PICKED_UP' && !current.rider_id) {
      throw new AppError(409, 'NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');
    }

    const { rows: [updated] } = await db.query<OrderRow>(
      `UPDATE orders SET status = $2, ${STAMP[to]} = now(), cancel_reason = $3,
              payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_DUE' ELSE payment_status END
       WHERE id = $1 RETURNING *`,
      [orderId, to, to === 'CANCELLED' ? reason ?? `Cancelled by ${user.role}` : null],
    );
    await logEvent(db, orderId, to, user.role, reason ? { reason } : {});

    if (to === 'READY') {
      // Enqueued in this same transaction: READY and its dispatch job commit together or not at all.
      await db.query('INSERT INTO dispatch_jobs (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [orderId]);
    }
    if (to === 'CANCELLED') await closePendingOffer(db, orderId, 'CANCELLED');
    if ((to === 'CANCELLED' || to === 'DELIVERED') && current.rider_id) await releaseRider(db, current.rider_id);
    return { order: updated, riderId: current.rider_id };
  });

  if (to === 'ACCEPTED') return order; // the no-op above: nothing changed, nothing to announce
  if (to === 'READY') kickDispatcher();
  await publish(channels.order(orderId), { type: 'status', status: to });
  if (riderId) await publish(channels.rider(riderId), { type: 'route' }); // co-riding orders get a new ETA
  return order;
}
