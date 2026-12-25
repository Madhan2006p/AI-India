import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.ts';
import { tx } from '../db.ts';
import { AppError, badRequest } from '../errors.ts';
import { errorSchema } from '../schemas.ts';
import { channels, publish } from '../redis.ts';
import { lockOrder, logEvent } from '../orders/model.ts';
import { acceptPaidOrder } from '../orders/service.ts';

export function signWebhook(rawBody: string, timestamp = Math.floor(Date.now() / 1000), secret = config.webhookSecret): string {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/** Checks the HMAC over the exact bytes received, and that they were signed in the last 5 minutes. */
export function verifySignature(header: string | undefined, rawBody: Buffer): void {
  const parts = new Map((header ?? '').split(',').map((p) => p.trim().split('=', 2) as [string, string]));
  const t = parts.get('t') ?? '';
  const v1 = parts.get('v1') ?? '';
  if (!/^\d{1,12}$/.test(t) || !/^[0-9a-f]{64}$/i.test(v1)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'X-Signature must look like t=<unix seconds>,v1=<hex hmac>');
  }
  const expected = createHmac('sha256', config.webhookSecret).update(`${t}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(v1, 'hex'))) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match');
  }
  if (Math.abs(Date.now() / 1000 - Number(t)) > config.webhookToleranceSec) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Signature timestamp is more than 5 minutes away: possible replay');
  }
}

interface PaymentEvent { id: string; type: string; data: { order_id: string; amount: number } }

function parseEvent(raw: Buffer): PaymentEvent {
  let event: PaymentEvent;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    throw badRequest('Body is not valid JSON');
  }
  const ok = typeof event?.id === 'string' && event.id.length > 0 && event.id.length <= 200 && typeof event.type === 'string';
  if (!ok) throw badRequest('Event needs a string id and type');
  return event;
}

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  // Inside this plugin only, keep the raw bytes: re-serialised JSON would not match the signature.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post('/api/payments/webhook', {
    // The body reaches the handler as bytes, so the schema is documentation only.
    validatorCompiler: () => () => true,
    schema: {
      tags: ['payments'],
      summary: 'Signed events from the payment provider',
      description: '`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. '
        + 'Bad or older-than-5-minutes signatures get 401. A repeated event id gets 200 with `duplicate: true` and changes nothing.',
      headers: { type: 'object', properties: { 'x-signature': { type: 'string' } } },
      body: {
        type: 'object', required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string' }, type: { type: 'string', examples: ['payment.succeeded', 'payment.failed'] },
          data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number', description: 'Rupees; must equal the order total' } } },
        },
      },
      response: { 401: errorSchema, 404: errorSchema, 422: errorSchema },
    },
  }, async (req) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    verifySignature(req.headers['x-signature'] as string | undefined, raw);
    const event = parseEvent(raw);
    if (event.type !== 'payment.succeeded' && event.type !== 'payment.failed') return { received: true, ignored: true };

    const result = await tx(async (db) => {
      const order = await lockOrder(db, event.data?.order_id);
      const { rowCount } = await db.query(
        'INSERT INTO payment_events (id, type, order_id, payload) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [event.id, event.type, order.id, raw.toString('utf8')],
      );
      if (rowCount === 0) return { duplicate: true, order_id: order.id, status: order.status };

      if (event.type === 'payment.failed') {
        if (order.payment_status === 'PENDING') {
          await db.query(`UPDATE orders SET payment_status = 'FAILED' WHERE id = $1`, [order.id]);
          await logEvent(db, order.id, 'PAYMENT_FAILED', 'payment');
        }
        return { duplicate: false, order_id: order.id, status: order.status };
      }

      // Throwing rolls back the payment_events row too, so a corrected event can be sent again.
      if (typeof event.data.amount !== 'number' || Math.round(event.data.amount * 100) !== Number(order.total_paise)) {
        throw new AppError(422, 'AMOUNT_MISMATCH', 'Paid amount does not equal the order total', {
          expected: Number(order.total_paise) / 100, received: event.data.amount,
        });
      }
      if (order.status === 'PLACED') {
        await acceptPaidOrder(db, order);
        return { duplicate: false, order_id: order.id, status: 'ACCEPTED' };
      }
      if (order.status === 'CANCELLED' && order.payment_status !== 'REFUND_DUE') {
        // The money arrived after the cancellation: keep it cancelled and owe a refund.
        await db.query(`UPDATE orders SET payment_status = 'REFUND_DUE' WHERE id = $1`, [order.id]);
        await logEvent(db, order.id, 'PAID_AFTER_CANCEL', 'payment');
      }
      return { duplicate: false, order_id: order.id, status: order.status };
    });
    if (!result.duplicate) await publish(channels.order(result.order_id), { type: 'status', status: result.status });
    return { received: true, ...result };
  });
}
