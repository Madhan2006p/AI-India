import type { User } from '../auth.ts';
import { pool } from '../db.ts';
import { assertParticipant, describeOrder, findOrder, type OrderRow } from '../orders/model.ts';
import { isOnline, lastSeen } from '../riders/locations.ts';
import { classifyDelay } from './delay.ts';

/** The only way support reads data. Each tool applies the caller's own access rights. */

export async function getOrderStatus(user: User, orderId: string) {
  const order = await findOrder(orderId);
  assertParticipant(order, user);
  const view = await describeOrder(order);
  return {
    order_id: order.id, status: order.status, payment_status: order.payment_status,
    items: order.items.map((i) => `${i.qty} x ${i.name}`), total: view.total,
    rider_assigned: order.rider_id !== null,
    eta_minutes: view.eta_seconds === null || order.status === 'DELIVERED' ? null : Math.max(1, Math.ceil(view.eta_seconds / 60)),
    placed_at: order.created_at, delivered_at: order.delivered_at, promised_at: order.promised_at,
    cancel_reason: order.cancel_reason,
  };
}
export type OrderFacts = Awaited<ReturnType<typeof getOrderStatus>>;

export async function delayReportFor(order: OrderRow) {
  const [view, seen, { rows: [offers] }] = await Promise.all([
    describeOrder(order),
    order.rider_id ? lastSeen(order.rider_id) : null,
    pool.query(`SELECT count(*)::int AS missed FROM offers WHERE order_id = $1 AND status IN ('EXPIRED','DECLINED')`, [order.id]),
  ]);
  return classifyDelay(order, { etaSeconds: view.eta_seconds, missedOffers: offers.missed, riderOnline: isOnline(seen) });
}

export async function getDelayReport(user: User, orderId: string) {
  const order = await findOrder(orderId);
  assertParticipant(order, user);
  return { order_id: order.id, status: order.status, ...(await delayReportFor(order)) };
}

export async function listMyOrders(user: User) {
  const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[user.role];
  const { rows } = await pool.query(
    `SELECT id AS order_id, status, created_at AS placed_at FROM orders ${column ? `WHERE ${column} = $1` : ''}
     ORDER BY (status IN ('DELIVERED','CANCELLED')), created_at DESC LIMIT 5`,
    column ? [user.id] : [],
  );
  return rows as { order_id: string; status: string; placed_at: Date }[]; // live orders first
}
