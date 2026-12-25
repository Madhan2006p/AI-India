import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireRole } from '../auth.ts';
import { pool } from '../db.ts';
import { badRequest } from '../errors.ts';
import { byUser, rateLimit } from '../rate-limit.ts';
import { errorSchema, orderSchema, pointSchema, secured } from '../schemas.ts';
import { assertParticipant, describeOrder, findOrder, orderView, type OrderRow } from './model.ts';
import { changeStatus, createOrder, type OrderInput } from './service.ts';
import { STATUSES, type Status } from './state.ts';

/** Accept common spellings (quantity, dropoff, restaurantId...) and reduce them to the documented body. */
async function normalizeOrderBody(req: FastifyRequest): Promise<void> {
  const b = req.body as Record<string, any> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object');
  const drop = b.drop ?? b.dropoff ?? b.drop_location ?? b.delivery_location ?? b.delivery ?? b.location ?? b.address;
  req.body = {
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    items: Array.isArray(b.items)
      ? b.items.map((i: any) => (i && typeof i === 'object' ? {
        menu_item_id: i.menu_item_id ?? i.item_id ?? i.id,
        name: i.name,
        qty: i.qty ?? i.quantity ?? 1,
        price: i.price ?? i.unit_price,
      } : i))
      : b.items,
    // A plain-text address cannot be routed to, so it falls back to the customer's saved location.
    ...(drop && typeof drop === 'object' ? { drop } : {}),
  };
}

export function orderRoutes(app: FastifyInstance): void {
  app.post<{ Body: OrderInput }>('/api/orders', {
    // Validation runs after this, so roles are checked before the body is.
    preValidation: [requireRole('customer'), normalizeOrderBody],
    preHandler: rateLimit('orders', 600, 60, byUser),
    schema: {
      ...secured, tags: ['orders'],
      summary: 'Place an order (idempotent)',
      description: 'Repeating a request with the same `Idempotency-Key` returns the original order with status 200 and '
        + '`Idempotent-Replayed: true`. The same key with a different body is rejected with 422. '
        + 'Prices come from the restaurant\'s menu. Restaurants made by the eval hook have no menu, so there `price` is used.',
      headers: {
        type: 'object', required: ['idempotency-key'],
        properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } },
      },
      body: {
        type: 'object', required: ['restaurant_id', 'items'],
        properties: {
          restaurant_id: { type: 'string' },
          items: {
            type: 'array', minItems: 1, maxItems: 50,
            items: {
              type: 'object',
              anyOf: [{ required: ['name'] }, { required: ['menu_item_id'] }],
              properties: {
                menu_item_id: { type: 'string', maxLength: 100 },
                name: { type: 'string', minLength: 1, maxLength: 100 },
                qty: { type: 'integer', minimum: 1, maximum: 50 },
                price: { type: 'number', minimum: 0.01, maximum: 100000, description: 'Rupees' },
              },
            },
          },
          drop: { ...pointSchema, description: 'Defaults to the customer\'s saved address' },
        },
      },
      response: { 201: orderSchema, 200: orderSchema, 400: errorSchema, 404: errorSchema, 422: errorSchema },
    },
  }, async (req, reply) => {
    const { order, replayed } = await createOrder(req.user.id, req.headers['idempotency-key'] as string, req.body);
    if (replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(replayed ? 200 : 201).send(await describeOrder(order));
  });

  app.get('/api/orders', {
    preHandler: requireRole(),
    schema: { ...secured, tags: ['orders'], summary: 'Your 50 most recent orders (all orders for admin)' },
  }, async (req) => {
    const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[req.user.role];
    const { rows } = await pool.query<OrderRow>(
      `SELECT * FROM orders ${column ? `WHERE ${column} = $1` : ''} ORDER BY created_at DESC LIMIT 50`,
      column ? [req.user.id] : [],
    );
    return { orders: rows.map((o) => orderView(o, null, [])) };
  });

  app.get<{ Params: { id: string } }>('/api/orders/:id', {
    preHandler: requireRole(),
    schema: {
      ...secured, tags: ['orders'], summary: 'One order, with live ETA and rider location',
      response: { 200: orderSchema, 403: errorSchema, 404: errorSchema },
    },
  }, async (req) => {
    const order = await findOrder(req.params.id);
    assertParticipant(order, req.user);
    return describeOrder(order);
  });

  app.post<{ Params: { id: string }; Body: { status: Status; reason?: string } }>('/api/orders/:id/status', {
    preHandler: requireRole(),
    schema: {
      ...secured, tags: ['orders'],
      summary: 'Move an order to its next status',
      description: [
        '| From | To | Who |', '|---|---|---|',
        '| PLACED | ACCEPTED | automatic when payment succeeds |',
        '| ACCEPTED | READY | restaurant |',
        '| READY | PICKED_UP | the assigned rider |',
        '| PICKED_UP | DELIVERED | the assigned rider |',
        '| PLACED, ACCEPTED | CANCELLED | customer, restaurant |',
        '| READY | CANCELLED | restaurant |', '',
        'Admin may do any of these. Everything else returns 409.',
      ].join('\n'),
      body: {
        type: 'object', required: ['status'],
        properties: { status: { type: 'string', enum: [...STATUSES] }, reason: { type: 'string', maxLength: 300 } },
      },
      response: { 200: orderSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema },
    },
  }, async (req) => describeOrder(await changeStatus(req.params.id, req.body.status, req.user, req.body.reason)));
}
