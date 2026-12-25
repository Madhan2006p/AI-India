import { pool, tx, type Db } from '../db.ts';
import { AppError, forbidden, notFound } from '../errors.ts';
import { isUuid, lockOrder, logEvent } from '../orders/model.ts';
import { channels, publish } from '../redis.ts';
import { kickDispatcher } from './worker.ts';

/** Take one slot if the rider has one. The WHERE makes check-and-take a single atomic step. */
export async function reserveRider(db: Db, riderId: string): Promise<boolean> {
  const { rowCount } = await db.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [riderId]);
  return rowCount === 1;
}

export async function releaseRider(db: Db, riderId: string): Promise<void> {
  await db.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
}

/** Close the order's open offer, if any, and give the rider the slot back. Caller holds the order lock. */
export async function closePendingOffer(db: Db, orderId: string, status: 'EXPIRED' | 'DECLINED' | 'CANCELLED'): Promise<void> {
  const { rows: [offer] } = await db.query(
    `UPDATE offers SET status = $2, closed_at = now() WHERE order_id = $1 AND status = 'PENDING' RETURNING id, rider_id`,
    [orderId, status],
  );
  if (!offer) return;
  await releaseRider(db, offer.rider_id);
  await logEvent(db, orderId, `OFFER_${status}`, 'dispatch', { offer_id: offer.id, rider_id: offer.rider_id });
}

export async function pendingOffers(riderId: string) {
  if (!isUuid(riderId)) throw notFound('Rider');
  const { rows } = await pool.query(
    `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, f.batched,
            json_build_object('lat', o.pickup_lat, 'lng', o.pickup_lng) AS pickup,
            json_build_object('lat', o.drop_lat, 'lng', o.drop_lng) AS "drop"
     FROM offers f JOIN orders o ON o.id = f.order_id
     WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
     ORDER BY f.created_at`,
    [riderId],
  );
  return rows;
}

/** Find the offer, then lock its order and re-read the offer now that nothing can change it. */
async function lockOffer(db: Db, riderId: string, offerId: string) {
  if (!isUuid(offerId)) throw notFound('Offer');
  const { rows: [found] } = await db.query('SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
  if (!found) throw notFound('Offer');
  if (found.rider_id !== riderId) throw forbidden('This offer was made to another rider');
  const order = await lockOrder(db, found.order_id);
  // clock_timestamp(), not now(): now() is when the transaction began, before any wait for the lock.
  const { rows: [offer] } = await db.query(
    'SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1', [offerId],
  );
  return { order, offer: offer as { status: string; late: boolean } };
}

/**
 * Accept an offer. Holding the order's row lock, exactly one of these wins:
 * this accept, the worker expiring the offer, or a cancellation. Losers see the result and get a 409.
 */
export async function acceptOffer(riderId: string, offerId: string): Promise<string> {
  const { orderId, repeat } = await tx(async (db) => {
    const { order, offer } = await lockOffer(db, riderId, offerId);
    if (offer.status === 'ACCEPTED') return { orderId: order.id, repeat: true }; // retry after a lost response
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.late)) {
      throw new AppError(409, 'OFFER_EXPIRED', 'The 30 seconds ran out and the order is moving to another rider');
    }
    if (offer.status !== 'PENDING' || order.status !== 'READY' || order.rider_id) {
      throw new AppError(409, 'OFFER_CLOSED', `This offer is no longer open (${offer.status})`);
    }
    // The slot was already reserved when the offer was made, so load does not change here.
    await db.query(`UPDATE offers SET status = 'ACCEPTED', closed_at = now() WHERE id = $1`, [offerId]);
    await db.query('UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1', [order.id, riderId]);
    await logEvent(db, order.id, 'ASSIGNED', 'rider', { offer_id: offerId, rider_id: riderId });
    return { orderId: order.id, repeat: false };
  });
  if (!repeat) {
    await publish(channels.order(orderId), { type: 'assigned' });
    await publish(channels.rider(riderId), { type: 'route' });
  }
  return orderId;
}

export async function declineOffer(riderId: string, offerId: string): Promise<void> {
  const orderId = await tx(async (db) => {
    const { order, offer } = await lockOffer(db, riderId, offerId);
    if (offer.status !== 'PENDING') throw new AppError(409, 'OFFER_CLOSED', `This offer is no longer open (${offer.status})`);
    await closePendingOffer(db, order.id, 'DECLINED');
    return order.id;
  });
  // After the commit: the worker locks job then order, so touching the job while holding the order could deadlock.
  await pool.query('UPDATE dispatch_jobs SET run_at = now() WHERE order_id = $1', [orderId]);
  kickDispatcher();
}
