import { config } from '../config.ts';
import type { Db } from '../db.ts';
import { distanceM, type Point } from '../geo.ts';
import { dropOf, pickupOf, type OrderRow } from '../orders/model.ts';
import { nearbyRiders, type NearbyRider } from '../riders/locations.ts';

const SAME_PICKUP_M = 300;   // "same place" for collecting two orders
const NEARBY_DROPS_M = 2000; // drops close enough to share a trip
const BATCH_BONUS_M = 300;        // how much farther a rider may be and still win by batching
const BATCH_BONUS_SURGE_M = 1500; // ...when riders are scarce
const QUIET_MS = 12_000;           // two missed pings: perhaps gone, though not offline until 60 s
const QUIET_AFTER_READY_MS = 10_000; // an order this fresh waits for a responsive rider instead
const REOFFER_AFTER_SEC = 120;

export interface Candidate { id: string; distance_m: number; batched: boolean }
export interface Surge { waiting: number; free_slots: number; ratio: number; surging: boolean }

/** Orders waiting for a rider against slots riders have free, around one point. */
export async function measureSurge(db: Db, at: Point, riders: NearbyRider[]): Promise<Surge> {
  const box = config.dispatchRadiusM / 111_000; // degrees; a box is precise enough for a ratio
  const { rows: [r] } = await db.query(
    `SELECT (SELECT count(*)::int FROM orders WHERE status = 'READY' AND rider_id IS NULL
               AND pickup_lat BETWEEN $1::float8 - $3::float8 AND $1::float8 + $3::float8
               AND pickup_lng BETWEEN $2::float8 - $3::float8 AND $2::float8 + $3::float8) AS waiting,
            (SELECT coalesce(sum(capacity - load), 0)::int FROM riders WHERE id = ANY($4::uuid[])) AS free`,
    [at.lat, at.lng, box, riders.map((x) => x.id)],
  );
  const ratio = r.waiting / Math.max(1, r.free);
  return { waiting: r.waiting, free_slots: r.free, ratio: Number(ratio.toFixed(2)), surging: r.waiting > r.free };
}

/**
 * Riders to try for this order, best first. Base rule: nearest online rider with a free slot.
 *  - Batching: a rider about to collect from the same place, going the same way, is treated as closer.
 *  - Quiet riders: an offer to someone whose phone has died costs the customer 30 seconds, so riders
 *    who missed two pings are skipped at first, and come last once the order has waited 10 seconds.
 *  - Surge: when orders outnumber free slots, search the widest radius and favour batching more.
 */
export async function rankRiders(db: Db, order: OrderRow, misses: number): Promise<Candidate[]> {
  const at = pickupOf(order);
  const allowQuiet = Date.now() - order.ready_at!.getTime() > QUIET_AFTER_READY_MS;
  const search = async (radiusM: number, limit: number) =>
    (await nearbyRiders(at, radiusM, limit)).filter((r) => allowQuiet || r.seen_ago_ms <= QUIET_MS);
  const base = Math.min(config.dispatchMaxRadiusM, config.dispatchRadiusM + misses * 1000);

  // The 50 nearest are nearly always enough. If all are full or already asked, look at everyone in range.
  for (const limit of [50, 1000]) {
    let riders = await search(base, limit);
    const surge = await measureSurge(db, at, riders);
    if (surge.surging && base < config.dispatchMaxRadiusM) riders = await search(config.dispatchMaxRadiusM, limit);
    if (riders.length === 0) return [];

    const { rows: free } = await db.query<{ id: string }>(
      `SELECT r.id FROM riders r WHERE r.id = ANY($1::uuid[]) AND r.load < r.capacity
         AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = $2 AND f.rider_id = r.id
                           AND f.closed_at > now() - make_interval(secs => $3))`,
      [riders.map((r) => r.id), order.id, REOFFER_AFTER_SEC],
    );
    if (free.length === 0) continue;
    const freeIds = new Set(free.map((r) => r.id));

    const { rows: collecting } = await db.query<OrderRow>(
      `SELECT * FROM orders WHERE status = 'READY' AND rider_id = ANY($1::uuid[])`, [[...freeIds]],
    );
    const canBatch = new Set(collecting
      .filter((o) => distanceM(pickupOf(o), at) <= SAME_PICKUP_M && distanceM(dropOf(o), dropOf(order)) <= NEARBY_DROPS_M)
      .map((o) => o.rider_id));
    const bonus = surge.surging ? BATCH_BONUS_SURGE_M : BATCH_BONUS_M;

    return riders
      .filter((r) => freeIds.has(r.id))
      .map((r) => ({
        id: r.id, distance_m: r.distance_m, batched: canBatch.has(r.id),
        cost: r.distance_m - (canBatch.has(r.id) ? bonus : 0) + (r.seen_ago_ms > QUIET_MS ? 100_000 : 0),
      }))
      .sort((a, b) => a.cost - b.cost);
  }
  return [];
}
