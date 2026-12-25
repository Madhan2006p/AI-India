import type { FastifyInstance } from 'fastify';
import { requireRole } from '../auth.ts';
import { config } from '../config.ts';
import type { Leg, Point } from '../geo.ts';
import { assertParticipant, etaSeconds, findOrder, riderLegs, type OrderRow } from '../orders/model.ts';
import { isTerminal, type Status } from '../orders/state.ts';
import { channels } from '../redis.ts';
import { getLocation, isOnline, lastSeen } from '../riders/locations.ts';
import { errorSchema, secured } from '../schemas.ts';
import { hub } from './hub.ts';

const TICK_MS = 10_000;        // ETA refresh while nothing else happens; also keeps proxies from closing the stream
const SERVERLESS_STREAM_MS = 280_000; // Vercel cuts functions off at 300 s; end cleanly and let the client reconnect
const MAX_BUFFERED = 256 * 1024;

const openStreams = new Set<() => void>();
export const closeAllStreams = () => { for (const close of openStreams) close(); };

export function trackingRoutes(app: FastifyInstance): void {
  app.get<{ Params: { id: string } }>('/api/orders/:id/track', {
    preHandler: requireRole(),
    schema: {
      ...secured, tags: ['tracking'],
      summary: 'Live order tracking (Server-Sent Events)',
      description: [
        'Each message is `data: <json>` and carries the full current state, so a reconnecting client misses nothing.',
        '`type` says why it was sent: `snapshot` (on connect), `status`, `assigned`, `location` (each rider ping), `eta`.', '',
        '```json',
        '{"type":"location","order_id":"...","status":"PICKED_UP","rider":{"id":"...","lat":12.97,"lng":77.59,"online":true},'
        + '"rider_location":{"lat":12.97,"lng":77.59},"eta_seconds":412,"eta_minutes":7,"eta_at":"...","at":"..."}',
        '```', '',
        'The stream ends after DELIVERED or CANCELLED. Browsers\' EventSource cannot set headers, so `?token=<jwt>` also works here.',
      ].join('\n'),
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
      response: { 401: errorSchema, 403: errorSchema, 404: errorSchema },
    },
  }, async (req, reply) => {
    let order: OrderRow = await findOrder(req.params.id);
    assertParticipant(order, req.user);

    let rider: Point | null = null;
    let online = false;
    let legs: Leg[] = [];
    let watched: string | null = null;
    let closed = false;
    const unsubscribe: (() => void)[] = [];
    let unsubscribeRider: (() => void) | undefined;

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });

    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearTimeout(lifetime);
      openStreams.delete(close);
      unsubscribeRider?.();
      for (const end of unsubscribe) end();
      raw.end();
    };

    const send = (type: string, status: Status = order.status) => {
      if (closed) return;
      if (raw.writableLength > MAX_BUFFERED) return close(); // reader too slow; it can reconnect to a fresh snapshot
      const eta = etaSeconds({ ...order, status }, rider, legs);
      raw.write(`data: ${JSON.stringify({
        type, order_id: order.id, status,
        rider: order.rider_id && { id: order.rider_id, ...rider, online },
        rider_location: rider,
        eta_seconds: eta,
        eta_minutes: eta === null ? null : Math.ceil(eta / 60),
        eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
        at: new Date().toISOString(),
      })}\n\n`);
    };

    // Handle messages one at a time, in order: some of them need a database read first.
    let queue = Promise.resolve();
    const enqueue = (work: () => Promise<void> | void) => {
      queue = queue.then(() => (closed ? undefined : work())).catch((err) => {
        req.log.error(err);
        close(); // the client reconnects and starts from a snapshot
      });
      return queue;
    };

    const reload = async () => {
      order = await findOrder(order.id);
      const riderId = isTerminal(order.status) ? null : order.rider_id;
      if (riderId && riderId !== watched) {
        unsubscribeRider?.();
        watched = riderId;
        unsubscribeRider = await hub.subscribe(channels.rider(riderId), onRiderMessage);
        if (closed) unsubscribeRider();
      }
      if (riderId) {
        const [at, seen, route] = await Promise.all([getLocation(riderId), lastSeen(riderId), riderLegs(riderId)]);
        rider = at ?? rider;
        online = isOnline(seen);
        legs = route;
      }
    };

    const onRiderMessage = (m: { type: string; [key: string]: unknown }) => void enqueue(async () => {
      if (m.type === 'location') {
        rider = { lat: m.lat as number, lng: m.lng as number };
        online = true;
        send('location');
      } else if (m.type === 'offline') {
        online = false;
        send('eta');
      } else if (m.type === 'route') { // the rider took on or finished another order
        legs = await riderLegs(watched!);
        send('eta');
      }
    });

    let ticks = 0;
    const timer = setInterval(() => void enqueue(async () => {
      if (++ticks % 6 === 0) await reload(); // once a minute, in case a pub/sub message was lost
      send('eta');
      if (isTerminal(order.status)) close();
    }), TICK_MS);
    const lifetime = config.serverless ? setTimeout(close, SERVERLESS_STREAM_MS) : undefined;
    openStreams.add(close);
    raw.on('close', close);
    raw.on('error', close);

    // Subscribe before reading the snapshot, so a change in between is delivered rather than lost.
    await enqueue(async () => {
      unsubscribe.push(await hub.subscribe(channels.order(order.id), (m) => void enqueue(async () => {
        await reload();
        // Report the status this message announced, even if the order has already moved on again.
        const status = (m.status as Status | undefined) ?? order.status;
        send(m.type, status);
        if (isTerminal(status)) close();
      })));
      if (closed) return unsubscribe.forEach((end) => end());
      await reload();
      send('snapshot');
      if (isTerminal(order.status)) close();
    });
  });
}
