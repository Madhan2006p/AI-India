import { randomUUID } from 'node:crypto';
import { after } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';

const BASE_DB = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:5432/postgres';
const BASE_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

export const CENTER = { lat: 12.9716, lng: 77.5946 };
/** A point `m` metres north of `from`. */
export const north = (m: number, from = CENTER) => ({ lat: from.lat + m / 111_195, lng: from.lng });
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until<T>(what: string, check: () => Promise<T | undefined | null | false>, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export interface Actor { id: string; token: string }

/** Boots the real app on a random port with a database and Redis index of its own, so test files run in parallel. */
export async function startApp(name: string, redisDb: number, env: Record<string, string> = {}) {
  const dbName = `tomato_test_${name}`;
  const admin = new pg.Client({ connectionString: BASE_DB });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const dbUrl = new URL(BASE_DB);
  dbUrl.pathname = `/${dbName}`;

  Object.assign(process.env, {
    DATABASE_URL: dbUrl.href, REDIS_URL: `${BASE_REDIS}/${redisDb}`, DATABASE_POOL_SIZE: '15',
    EVAL_MODE: 'true', ANTHROPIC_API_KEY: '', DISPATCH_POLL_MS: '50',
    ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'admin-password', ...env,
  });
  // Imported only now, because config reads the environment when it loads.
  const [{ buildApp, serverOptions }, { ensureAdmin }, { migrate, pool }, dispatcher, { redis }, { hub }, tracking, { signWebhook }] = await Promise.all([
    import('../src/build-app.ts'), import('../src/auth.ts'), import('../src/db.ts'), import('../src/dispatch/worker.ts'),
    import('../src/redis.ts'), import('../src/tracking/hub.ts'), import('../src/tracking/routes.ts'), import('../src/payments/routes.ts'),
  ]);
  await redis.flushdb();
  await migrate();
  await ensureAdmin();
  const app = await buildApp(Fastify(serverOptions));
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  dispatcher.startDispatcher();
  after(async () => {
    tracking.closeAllStreams();
    await dispatcher.stopDispatcher();
    await app.close();
    hub.close();
    redis.disconnect();
    await pool.end();
  });

  async function call(method: string, path: string, opts: { as?: Actor; body?: unknown; headers?: Record<string, string> } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(opts.as ? { authorization: `Bearer ${opts.as.token}` } : {}),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: (text.startsWith('{') ? JSON.parse(text) : text) as any };
  }

  const actors = async (body: object) => (await call('POST', '/api/eval/actors', { body: { near: CENTER, ...body } })).body as
    { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };

  /** Put a restaurant exactly here, so distances in tests are exact. */
  const moveTo = (user: Actor, at: { lat: number; lng: number }) =>
    pool.query('UPDATE users SET lat = $2, lng = $3 WHERE id = $1', [user.id, at.lat, at.lng]);

  const place = (customer: Actor, restaurant: Actor, extra: object = {}, key: string = randomUUID()) =>
    call('POST', '/api/orders', {
      as: customer, headers: { 'idempotency-key': key },
      body: { restaurant_id: restaurant.id, items: [{ name: 'Dosa', qty: 2, price: 80 }], drop: north(2000), ...extra },
    });

  const sendEvent = (event: object, header?: string) => {
    const raw = JSON.stringify(event);
    return call('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': header ?? signWebhook(raw) } });
  };
  const pay = (order: { id: string; total: number }, id: string = randomUUID()) =>
    sendEvent({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });

  const setStatus = (as: Actor, orderId: string, status: string) =>
    call('POST', `/api/orders/${orderId}/status`, { as, body: { status } });

  /** Place, pay and cook an order. Dispatch starts when this returns. */
  async function readyOrder(customer: Actor, restaurant: Actor, extra: object = {}) {
    const { body: order } = await place(customer, restaurant, extra);
    await pay(order);
    const ready = await setStatus(restaurant, order.id, 'READY');
    if (ready.status !== 200) throw new Error(`READY failed: ${JSON.stringify(ready.body)}`);
    return order as { id: string; total: number };
  }

  const ping = (rider: Actor, at: { lat: number; lng: number }) =>
    call('POST', `/api/riders/${rider.id}/location`, { as: rider, body: at });
  const offers = async (rider: Actor) =>
    (await call('GET', `/api/riders/${rider.id}/offers`, { as: rider })).body.offers as { offer_id: string; order_id: string; batched: boolean }[];
  const offerFor = (rider: Actor, orderId: string, ms?: number) =>
    until(`an offer of ${orderId}`, async () => (await offers(rider)).find((o) => o.order_id === orderId), ms);
  const accept = (rider: Actor, offerId: string) =>
    call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { as: rider });

  const login = async () =>
    (await call('POST', '/api/auth/login', { body: { email: 'admin@test.local', password: 'admin-password' } })).body as Actor;

  return { base, pool, call, actors, moveTo, place, pay, sendEvent, setStatus, readyOrder, ping, offers, offerFor, accept, login };
}
