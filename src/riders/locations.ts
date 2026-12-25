import { config } from '../config.ts';
import type { Point } from '../geo.ts';
import { channels, publish, redis } from '../redis.ts';

/*
 * Live rider state, in Redis only:
 *   riders:geo   GEO set     rider -> position      (nearest-rider search)
 *   riders:seen  sorted set  rider -> last ping ms  (offline detection)
 * Each ping overwrites two in-memory entries and never touches Postgres. Losing
 * this data is harmless, because every online rider rewrites it within 5 seconds.
 */
const GEO = 'riders:geo';
const SEEN = 'riders:seen';

export async function recordPing(riderId: string, at: Point): Promise<void> {
  // Same tick, so auto-pipelining sends all three in one round trip.
  await Promise.all([
    redis.geoadd(GEO, at.lng, at.lat, riderId),
    redis.zadd(SEEN, Date.now(), riderId),
    publish(channels.rider(riderId), { type: 'location', lat: at.lat, lng: at.lng }),
  ]);
}

export async function getLocation(riderId: string): Promise<Point | null> {
  const [pos] = await redis.geopos(GEO, riderId);
  return pos ? { lng: Number(Number(pos[0]).toFixed(6)), lat: Number(Number(pos[1]).toFixed(6)) } : null;
}

export async function lastSeen(riderId: string): Promise<number | null> {
  const score = await redis.zscore(SEEN, riderId);
  return score === null ? null : Number(score);
}

export const isOnline = (seenAt: number | null) => seenAt !== null && Date.now() - seenAt < config.riderOfflineMs;

export interface NearbyRider { id: string; distance_m: number; seen_ago_ms: number }

/** Online riders within the radius, nearest first. */
export async function nearbyRiders(at: Point, radiusM: number, limit: number): Promise<NearbyRider[]> {
  const found = await redis.geosearch(
    GEO, 'FROMLONLAT', at.lng, at.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit, 'WITHDIST',
  ) as [string, string][];
  if (found.length === 0) return [];
  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  const now = Date.now();
  return found
    .map(([id, distance], i) => ({ id, distance_m: Math.round(Number(distance)), seen_ago_ms: now - Number(seen[i] ?? 0) }))
    // The sweep below runs every few seconds; this check makes the 60 second cut-off exact.
    .filter((r) => r.seen_ago_ms < config.riderOfflineMs);
}

// Atomic, so a rider who pings while the sweep runs is not removed.
const SWEEP = `
  local gone = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1000)
  if #gone > 0 then
    redis.call('ZREM', KEYS[1], unpack(gone))
    redis.call('ZREM', KEYS[2], unpack(gone))
  end
  return gone`;

/** Take silent riders out of the search index. Returns who went offline. */
export async function sweepOffline(): Promise<string[]> {
  const gone = await redis.eval(SWEEP, 2, SEEN, GEO, Date.now() - config.riderOfflineMs) as string[];
  await Promise.all(gone.map((id) => publish(channels.rider(id), { type: 'offline' })));
  return gone;
}

export function startOfflineSweep(): () => void {
  const timer = setInterval(() => {
    sweepOffline().catch((err: Error) => console.error('offline sweep failed', err.message));
  }, 5_000);
  return () => clearInterval(timer);
}
