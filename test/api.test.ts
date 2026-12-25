import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp } from './helpers.ts';

const t = await startApp('api', 1);
const { restaurants: [kitchen, otherKitchen], customers: [alice, bob], riders: [rider] } =
  await t.actors({ restaurants: 2, customers: 2, riders: 1 });

test('accounts: register, log in, reject duplicates and self-made admins', async () => {
  const body = { role: 'restaurant', name: 'Udupi', email: 'Udupi@test.local', password: 'long-enough', lat: 12.9, lng: 77.6, menu: [{ name: 'Idli', price: 45.5 }] };
  const made = await t.call('POST', '/api/auth/register', { body });
  assert.equal(made.status, 201);
  assert.equal((await t.call('POST', '/api/auth/register', { body })).status, 409);
  assert.equal((await t.call('POST', '/api/auth/login', { body: { email: 'udupi@test.local', password: 'long-enough' } })).status, 200);
  assert.equal((await t.call('POST', '/api/auth/login', { body: { email: 'udupi@test.local', password: 'wrong' } })).status, 401);
  assert.equal((await t.call('POST', '/api/auth/register', { body: { ...body, role: 'admin', email: 'x@test.local' } })).status, 400);

  // A real restaurant's menu sets the price, whatever the client claims.
  const cheap = await t.place(alice, made.body, { items: [{ name: 'Idli', qty: 2, price: 0.01 }] });
  assert.equal(cheap.body.total, 91);
  assert.equal((await t.place(alice, made.body, { items: [{ name: 'Caviar', qty: 1, price: 1 }] })).status, 400);
});

test('every error has the same shape', async () => {
  const responses = [
    [401, await t.call('GET', '/api/orders')],
    [401, await t.call('GET', '/api/orders', { as: { id: '', token: 'nonsense' } })],
    [403, await t.place(rider, kitchen)],
    [404, await t.call('GET', '/api/orders/not-a-uuid', { as: alice })],
    [404, await t.call('GET', '/api/nope')],
    [400, await t.call('POST', '/api/auth/login', { body: '{broken' })],
    [400, await t.place(alice, kitchen, { items: [] })],
    [400, await t.place(alice, kitchen, { items: [{ name: 'Dosa', qty: -1 }] })],
    [400, await t.call('POST', '/api/orders', { as: alice, body: { restaurant_id: kitchen.id, items: [{ name: 'Dosa', qty: 1 }] } })], // no key
    [400, await t.ping(rider, { lat: 200, lng: 0 })],
    [404, await t.place(alice, alice)],
  ] as const;
  for (const [status, res] of responses) {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(typeof res.body.error.code, 'string');
    assert.equal(typeof res.body.error.message, 'string');
    assert.ok(res.body.error.request_id);
  }
});

test('20 parallel copies of one request create one order', async () => {
  const copies = await Promise.all(Array.from({ length: 20 }, () => t.place(alice, kitchen, {}, 'same-key')));
  assert.equal(new Set(copies.map((r) => r.body.id)).size, 1);
  assert.equal(copies.filter((r) => r.status === 201).length, 1);
  assert.equal(copies[0].body.total, 160);
  assert.equal((await t.place(alice, kitchen, { items: [{ name: 'Tea', qty: 1 }] }, 'same-key')).status, 422);
  assert.equal((await t.place(bob, kitchen, {}, 'same-key')).status, 201, 'keys belong to a customer');
});

test('participants only', async () => {
  const { body: order } = await t.place(alice, kitchen);
  assert.equal((await t.call('GET', `/api/orders/${order.id}`, { as: alice })).status, 200);
  assert.equal((await t.call('GET', `/api/orders/${order.id}`, { as: await t.login() })).status, 200);
  for (const outsider of [bob, otherKitchen, rider]) {
    assert.equal((await t.call('GET', `/api/orders/${order.id}`, { as: outsider })).status, 403);
    assert.equal((await t.setStatus(outsider, order.id, 'CANCELLED')).status, 403);
  }
});

test('every illegal transition is refused, for admin too', async () => {
  const admin = await t.login();
  const legal: Record<string, string[]> = {
    PLACED: ['CANCELLED'], ACCEPTED: ['ACCEPTED', 'READY', 'CANCELLED'], READY: ['CANCELLED'], // PICKED_UP needs a rider first
    PICKED_UP: ['DELIVERED'], DELIVERED: [], CANCELLED: [],
  };
  const { body: order } = await t.place(alice, kitchen);
  for (const [from, allowed] of Object.entries(legal)) {
    await t.pool.query('UPDATE orders SET status = $2, rider_id = $3 WHERE id = $1',
      [order.id, from, ['PICKED_UP', 'DELIVERED'].includes(from) ? rider.id : null]);
    for (const to of Object.keys(legal).filter((s) => !allowed.includes(s))) {
      const res = await t.setStatus(admin, order.id, to);
      assert.equal(res.status, 409, `${from} -> ${to} gave ${res.status}`);
    }
  }
});

test('cancellation rules and refunds', async () => {
  const { body: unpaid } = await t.place(alice, kitchen);
  assert.equal((await t.setStatus(kitchen, unpaid.id, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await t.setStatus(alice, unpaid.id, 'CANCELLED')).body.status, 'CANCELLED');

  const { body: paid } = await t.place(alice, kitchen);
  await t.pay(paid);
  assert.equal((await t.setStatus(alice, paid.id, 'CANCELLED')).body.payment_status, 'REFUND_DUE');

  const ready = await t.readyOrder(alice, kitchen);
  assert.equal((await t.setStatus(alice, ready.id, 'CANCELLED')).body.error.code, 'TOO_LATE_TO_CANCEL');
  assert.equal((await t.setStatus(kitchen, ready.id, 'CANCELLED')).status, 200);
});

test('docs list the contract; auth is rate limited', async () => {
  assert.equal((await t.call('GET', '/docs')).status, 200);
  const { body: spec } = await t.call('GET', '/docs/json');
  for (const path of ['/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location',
    '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/support/ask', '/api/eval/actors']) {
    assert.ok(spec.paths[path], `${path} is missing from the docs`);
  }
  const headers = { 'x-forwarded-for': '10.9.9.9' };
  const tries = await Promise.all(Array.from({ length: 70 }, () =>
    t.call('POST', '/api/auth/login', { headers, body: { email: 'nobody@test.local', password: 'x' } })));
  assert.ok(tries.some((r) => r.status === 429 && r.headers.get('retry-after')));
});
