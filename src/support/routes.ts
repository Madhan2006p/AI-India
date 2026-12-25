import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireRole } from '../auth.ts';
import { pool } from '../db.ts';
import { badRequest } from '../errors.ts';
import { byUser, rateLimit } from '../rate-limit.ts';
import { measureSurge } from '../dispatch/matching.ts';
import { config } from '../config.ts';
import { nearbyRiders } from '../riders/locations.ts';
import type { OrderRow } from '../orders/model.ts';
import { errorSchema, secured } from '../schemas.ts';
import { answerQuestion } from './agent.ts';
import { delayReportFor } from './tools.ts';

async function normalizeAskBody(req: FastifyRequest): Promise<void> {
  const b = req.body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw badRequest('Send a JSON object');
  const orderId = b.order_id ?? b.orderId;
  req.body = { question: b.question ?? b.message ?? b.query, ...(orderId ? { order_id: orderId } : {}) };
}

export function supportRoutes(app: FastifyInstance): void {
  app.post<{ Body: { question: string; order_id?: string } }>('/api/support/ask', {
    preValidation: [requireRole(), normalizeAskBody],
    preHandler: rateLimit('support', 60, 60, byUser),
    schema: {
      ...secured, tags: ['support'],
      summary: 'Ask about an order in plain language',
      description: 'Without `order_id`, answers about your newest order in progress. '
        + '`status`, `eta_minutes` and `delay` come straight from the database, and an answer that contradicts them is never sent.',
      body: {
        type: 'object', required: ['question'],
        properties: {
          question: { type: 'string', minLength: 1, maxLength: 1000, examples: ['Where is my order?', 'Why is it late?'] },
          order_id: { type: 'string' },
        },
      },
      response: { 403: errorSchema, 404: errorSchema, 429: errorSchema },
    },
  }, async (req) => answerQuestion(req.user, req.body.question, req.body.order_id));

  app.get('/api/ops/delays', {
    preHandler: requireRole('admin'),
    schema: {
      ...secured, tags: ['ops'], summary: 'Late orders grouped by cause',
      description: 'Covers up to 200 orders that are in progress or were delivered in the last 24 hours.',
    },
  }, async () => {
    const { rows } = await pool.query<OrderRow>(
      `SELECT * FROM orders WHERE status IN ('ACCEPTED','READY','PICKED_UP')
          OR (status = 'DELIVERED' AND delivered_at > now() - interval '24 hours' AND delivered_at > promised_at)
       ORDER BY promised_at LIMIT 200`,
    );
    const orders = [];
    for (const order of rows) { // one at a time: an ops page must not crowd out live traffic
      const report = await delayReportFor(order);
      if (report.late) orders.push({ order_id: order.id, restaurant_id: order.restaurant_id, status: order.status, ...report });
    }
    const by_reason: Record<string, number> = {};
    for (const o of orders) by_reason[o.reason] = (by_reason[o.reason] ?? 0) + 1;
    return { late_orders: orders.length, by_reason, orders };
  });

  app.get<{ Querystring: { lat: string; lng: string } }>('/api/ops/surge', {
    preHandler: requireRole('admin', 'restaurant'),
    schema: {
      ...secured, tags: ['ops'], summary: 'Waiting orders against free rider slots around a point',
      querystring: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'string' }, lng: { type: 'string' } } },
    },
  }, async (req) => {
    const at = { lat: Number(req.query.lat), lng: Number(req.query.lng) };
    if (!(Math.abs(at.lat) <= 85) || !(Math.abs(at.lng) <= 180)) throw badRequest('lat and lng must be numbers in range');
    return measureSurge(pool, at, await nearbyRiders(at, config.dispatchRadiusM, 1000));
  });
}
