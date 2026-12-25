import { config } from '../config.ts';
import { pool, tx } from '../db.ts';
import { lockOrder, logEvent } from '../orders/model.ts';
import { rankRiders } from './matching.ts';
import { closePendingOffer, reserveRider } from './offers.ts';

/**
 * Take one due job and move it one step. Returns false when nothing is due.
 *
 * SKIP LOCKED hands each job to one worker only, across every instance. The job row stays
 * locked until commit, so if this process dies the job is simply picked up again.
 */
export async function runOneJob(): Promise<boolean> {
  let orderId: string | undefined;
  try {
    return await tx(async (db) => {
      const { rows: [job] } = await db.query(
        `SELECT order_id, misses FROM dispatch_jobs WHERE run_at <= now()
         ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
      );
      if (!job) return false;
      orderId = job.order_id as string;
      const order = await lockOrder(db, orderId);

      if (order.status !== 'READY' || order.rider_id) { // assigned or cancelled: the job is finished
        await db.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [orderId]);
        return true;
      }

      const { rows: [open] } = await db.query(
        `SELECT expires_at <= clock_timestamp() AS late FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId],
      );
      if (open?.late) {
        // Expiring and re-offering are separate transactions, so none ever locks two riders (no deadlock).
        await closePendingOffer(db, orderId, 'EXPIRED');
        await db.query('UPDATE dispatch_jobs SET run_at = now() WHERE order_id = $1', [orderId]);
        return true;
      }
      if (open) {
        await db.query(
          `UPDATE dispatch_jobs SET run_at = (SELECT expires_at FROM offers WHERE order_id = $1 AND status = 'PENDING')
           WHERE order_id = $1`, [orderId],
        );
        return true;
      }

      for (const rider of await rankRiders(db, order, job.misses)) {
        // Another order may have taken the last slot since we looked; then try the next rider.
        if (!(await reserveRider(db, rider.id))) continue;
        const { rows: [offer] } = await db.query(
          `INSERT INTO offers (order_id, rider_id, distance_m, batched, created_at, expires_at)
           VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp() + make_interval(secs => $5)) RETURNING id`,
          [orderId, rider.id, rider.distance_m, rider.batched, config.offerTimeoutMs / 1000],
        );
        // The same job wakes up when the offer runs out.
        await db.query(
          `UPDATE dispatch_jobs SET misses = 0, run_at = (SELECT expires_at FROM offers WHERE id = $2) WHERE order_id = $1`,
          [orderId, offer.id],
        );
        await logEvent(db, orderId, 'OFFERED', 'dispatch', {
          offer_id: offer.id, rider_id: rider.id, distance_m: rider.distance_m, batched: rider.batched,
        });
        return true;
      }

      if (job.misses === 0) await logEvent(db, orderId, 'NO_RIDER_FOUND', 'dispatch');
      await db.query(
        `UPDATE dispatch_jobs SET misses = misses + 1, run_at = now() + make_interval(secs => least(3, 1 + misses * 0.5))
         WHERE order_id = $1`, [orderId],
      );
      return true;
    });
  } catch (err) {
    console.error('dispatch job failed', orderId, err);
    // Everything rolled back. Push the job back a little so one bad job cannot spin.
    if (orderId) {
      await pool.query(`UPDATE dispatch_jobs SET run_at = now() + interval '2 seconds' WHERE order_id = $1`, [orderId])
        .catch(() => {});
    }
    return false;
  }
}

const loops = new Set<Promise<void>>();
let running = false;
let timer: NodeJS.Timeout | undefined;

async function loop(): Promise<void> {
  while (running && await runOneJob()) kickDispatcher(); // found work, so there may be more: add a helper
}

/** Start one more loop, up to the limit. An idle system costs one tiny query per poll. */
export function kickDispatcher(): void {
  if (!running || loops.size >= config.dispatchWorkers) return;
  const work = loop().catch((err) => console.error('dispatch loop failed', err)).finally(() => loops.delete(work));
  loops.add(work);
}

export function startDispatcher(): void {
  running = true;
  if (config.serverless) return; // requests drive it instead
  // The poll catches expired offers, retries, and jobs enqueued by other instances.
  timer = setInterval(kickDispatcher, config.dispatchPollMs);
}

export async function stopDispatcher(): Promise<void> {
  running = false;
  clearInterval(timer);
  await dispatcherIdle();
}

/** Resolves when every loop has run out of due jobs. */
export async function dispatcherIdle(): Promise<void> {
  while (loops.size > 0) await Promise.all(loops);
}
