import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireRole } from '../auth.ts';
import { config } from '../config.ts';
import { pool } from '../db.ts';
import { badRequest, forbidden, notFound } from '../errors.ts';
import { planRoute, type Point } from '../geo.ts';
import { acceptOffer, declineOffer, pendingOffers } from '../dispatch/offers.ts';
import { findOrder, describeOrder, isUuid, riderLegs } from '../orders/model.ts';
import { byUser, rateLimit } from '../rate-limit.ts';
import { errorSchema, orderSchema, pointSchema, secured } from '../schemas.ts';
import { getLocation, isOnline, lastSeen, nearbyRiders, recordPing } from './locations.ts';

type RiderParams = { Params: { id: string } };
type OfferParams = { Params: { id: string; offerId: string } };

/** Riders act only as themselves; admins may look at anyone. */
async function ownRiderOnly(req: FastifyRequest): Promise<void> {
  if (req.user.role !== 'admin' && req.user.id !== (req.params as { id: string }).id) {
    throw forbidden('This is another rider\'s account');
  }
}

export function riderRoutes(app: FastifyInstance): void {
  const self = [requireRole('rider'), ownRiderOnly];
  const selfOrAdmin = [requireRole('rider', 'admin'), ownRiderOnly];
  const base = { ...secured, tags: ['riders'] };

  app.post<RiderParams & { Body: Point }>('/api/riders/:id/location', {
    preHandler: [...self, rateLimit('ping', 600, 60, byUser)],
    schema: {
      ...base, summary: 'Location ping, every 5 seconds',
      description: `Riders silent for ${config.riderOfflineMs / 1000} seconds go offline and get no offers.`,
      body: pointSchema, response: { 403: errorSchema },
    },
  }, async (req) => {
    await recordPing(req.user.id, req.body);
    return { ok: true, online: true };
  });

  app.get<RiderParams>('/api/riders/:id/offers', {
    preHandler: selfOrAdmin,
    schema: { ...base, summary: 'Offers waiting for this rider\'s answer' },
  }, async (req) => ({ offers: await pendingOffers(req.params.id) }));

  app.post<OfferParams>('/api/riders/:id/offers/:offerId/accept', {
    preHandler: self,
    schema: {
      ...base, summary: 'Accept an offer within 30 seconds',
      description: 'Accepting twice is safe and returns the same result. After the timeout: 409 `OFFER_EXPIRED`.',
      response: {
        200: { type: 'object', properties: { offer_id: { type: 'string' }, order_id: { type: 'string' }, rider_id: { type: 'string' }, accepted: { type: 'boolean' }, order: orderSchema } },
        404: errorSchema, 409: errorSchema,
      },
    },
  }, async (req) => {
    const orderId = await acceptOffer(req.user.id, req.params.offerId);
    return {
      accepted: true, offer_id: req.params.offerId, order_id: orderId, rider_id: req.user.id,
      order: await describeOrder(await findOrder(orderId)),
    };
  });

  app.post<OfferParams>('/api/riders/:id/offers/:offerId/decline', {
    preHandler: self,
    schema: { ...base, summary: 'Decline an offer, so the next rider gets it at once' },
  }, async (req) => {
    await declineOffer(req.user.id, req.params.offerId);
    return { declined: true, offer_id: req.params.offerId };
  });

  app.get<RiderParams>('/api/riders/:id/route', {
    preHandler: selfOrAdmin,
    schema: { ...base, summary: 'Best stop sequence for everything the rider has on board' },
  }, async (req) => {
    const at = isUuid(req.params.id) ? await getLocation(req.params.id) : null;
    const legs = at ? await riderLegs(req.params.id) : [];
    return { location: at, stops: at ? planRoute(at, legs) : [] };
  });

  app.get<RiderParams>('/api/riders/:id', {
    preHandler: selfOrAdmin,
    schema: { ...base, summary: 'Online state, position and load' },
  }, async (req) => {
    const { rows: [rider] } = isUuid(req.params.id)
      ? await pool.query('SELECT id, capacity, load FROM riders WHERE id = $1', [req.params.id]) : { rows: [] };
    if (!rider) throw notFound('Rider');
    const [location, seen] = await Promise.all([getLocation(rider.id), lastSeen(rider.id)]);
    return { ...rider, online: isOnline(seen), last_seen_at: seen && new Date(seen).toISOString(), location };
  });

  app.get<{ Querystring: Record<string, string> }>('/api/riders/nearby', {
    preHandler: requireRole('admin', 'restaurant'),
    schema: {
      ...base, summary: 'Online riders around a point, nearest first',
      querystring: {
        type: 'object', required: ['lat', 'lng'],
        properties: { lat: { type: 'string' }, lng: { type: 'string' }, radius_m: { type: 'string', default: '5000' } },
      },
    },
  }, async (req) => {
    const lat = Number(req.query.lat), lng = Number(req.query.lng), radius = Number(req.query.radius_m);
    if (!(Math.abs(lat) <= 85) || !(Math.abs(lng) <= 180) || !(radius > 0 && radius <= 50_000)) {
      throw badRequest('lat, lng and radius_m (up to 50000) must be numbers in range');
    }
    return { riders: await nearbyRiders({ lat, lng }, radius, 100) };
  });
}
