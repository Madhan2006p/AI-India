import type { User } from '../auth.ts';
import { pool, type Db } from '../db.ts';
import { forbidden, notFound } from '../errors.ts';
import { HANDOFF_SEC, planRoute, travelSec, type Leg, type Point } from '../geo.ts';
import { getLocation } from '../riders/locations.ts';
import type { Status } from './state.ts';

export interface OrderRow {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  status: Status; payment_status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUND_DUE';
  items: { name: string; qty: number; price: number }[];
  total_paise: string; // bigint arrives from pg as text
  pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number;
  prep_minutes: number; promised_at: Date | null; cancel_reason: string | null;
  idempotency_key: string; request_hash: string;
  created_at: Date; accepted_at: Date | null; ready_at: Date | null; assigned_at: Date | null;
  picked_up_at: Date | null; delivered_at: Date | null; cancelled_at: Date | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

export async function findOrder(id: string, db: Db = pool): Promise<OrderRow> {
  const { rows } = isUuid(id) ? await db.query('SELECT * FROM orders WHERE id = $1', [id]) : { rows: [] };
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

/**
 * Take the order's row lock. Every state change starts here, so changes to one order
 * happen one at a time. Lock order everywhere is order -> offer -> rider, which rules out deadlocks.
 */
export async function lockOrder(db: Db, id: string): Promise<OrderRow> {
  const { rows } = isUuid(id) ? await db.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]) : { rows: [] };
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export function assertParticipant(order: OrderRow, user: User): void {
  const allowed = user.role === 'admin'
    || (user.role === 'customer' && order.customer_id === user.id)
    || (user.role === 'restaurant' && order.restaurant_id === user.id)
    || (user.role === 'rider' && order.rider_id === user.id);
  if (!allowed) throw forbidden('This order is not yours');
}

export async function logEvent(db: Db, orderId: string, type: string, actor: string, data: object = {}): Promise<void> {
  await db.query('INSERT INTO order_events (order_id, type, actor, data) VALUES ($1,$2,$3,$4)', [
    orderId, type, actor, JSON.stringify(data),
  ]);
}

export const pickupOf = (o: OrderRow): Point => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropOf = (o: OrderRow): Point => ({ lat: o.drop_lat, lng: o.drop_lng });

/** Everything a rider is carrying or on the way to collect. */
export async function riderLegs(riderId: string, db: Db = pool): Promise<Leg[]> {
  const { rows } = await db.query<OrderRow>(
    `SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP') ORDER BY assigned_at`, [riderId],
  );
  return rows.map((o) => ({ order_id: o.id, picked_up: o.status === 'PICKED_UP', pickup: pickupOf(o), drop: dropOf(o) }));
}

const FIND_RIDER_SEC = 180;

/** Seconds until the food arrives; null once cancelled. */
export function etaSeconds(order: OrderRow, rider: Point | null, legs: Leg[], now = Date.now()): number | null {
  if (order.status === 'CANCELLED') return null;
  if (order.status === 'DELIVERED') return 0;
  if (order.rider_id && rider) {
    // Uses the rider's real route, so a second order on the same trip is accounted for.
    const stop = planRoute(rider, legs).find((s) => s.order_id === order.id && s.type === 'drop');
    if (stop) return stop.eta_seconds;
  }
  const ride = travelSec(pickupOf(order), dropOf(order));
  if (order.status === 'PICKED_UP') return Math.round(ride);
  if (order.status === 'READY') return Math.round(FIND_RIDER_SEC + HANDOFF_SEC + ride);
  const prep = order.prep_minutes * 60;
  const cooked = order.accepted_at ? (now - order.accepted_at.getTime()) / 1000 : 0;
  // An overdue kitchen still needs a little longer: never promise "now".
  return Math.round(Math.max(120, prep - cooked) + FIND_RIDER_SEC + HANDOFF_SEC + ride);
}

/** The public JSON for an order. */
export function orderView(o: OrderRow, rider: Point | null, legs: Leg[]) {
  const eta = etaSeconds(o, rider, legs);
  return {
    id: o.id, status: o.status, total: Number(o.total_paise) / 100, currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    items: o.items, pickup: pickupOf(o), drop: dropOf(o),
    rider_location: rider,
    eta_seconds: eta,
    eta_at: eta && new Date(Date.now() + eta * 1000).toISOString(),
    promised_at: o.promised_at, cancel_reason: o.cancel_reason,
    created_at: o.created_at, accepted_at: o.accepted_at, ready_at: o.ready_at, assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at,
  };
}

export async function describeOrder(order: OrderRow) {
  const live = order.rider_id && (order.status === 'READY' || order.status === 'PICKED_UP');
  if (!live) return orderView(order, null, []);
  const [rider, legs] = await Promise.all([getLocation(order.rider_id!), riderLegs(order.rider_id!)]);
  return orderView(order, rider, legs);
}
