import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startApp } from './helpers.ts';

const t = await startApp('payments', 2);
const { signWebhook } = await import('../src/payments/routes.ts');
const { restaurants: [kitchen], customers: [alice] } = await t.actors({ restaurants: 1, customers: 1 });

const statusOf = async (id: string) => (await t.call('GET', `/api/orders/${id}`, { as: alice })).body;
const eventFor = (order: { id: string; total: number }, id: string = randomUUID()) =>
  ({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });

test('a valid payment accepts the order', async () => {
  const { body: order } = await t.place(alice, kitchen);
  assert.equal(order.status, 'PLACED');
  assert.equal((await t.setStatus(kitchen, order.id, 'READY')).status, 409);
  assert.equal((await t.pay(order)).status, 200);
  const paid = await statusOf(order.id);
  assert.equal(paid.status, 'ACCEPTED');
  assert.equal(paid.payment_status, 'PAID');
  assert.equal((await t.setStatus(kitchen, order.id, 'ACCEPTED')).status, 200, 'restaurant confirming is harmless');
});

test('forged, altered and replayed webhooks are rejected', async () => {
  const { body: order } = await t.place(alice, kitchen);
  const event = eventFor(order);
  const raw = JSON.stringify(event);
  const now = Math.floor(Date.now() / 1000);
  const good = signWebhook(raw, now);
  const bad = {
    'wrong secret': signWebhook(raw, now, 'whsec_guess'),
    'signature of another body': signWebhook('{}', now),
    'time changed after signing': good.replace(`t=${now}`, `t=${now + 1}`),
    'signed 10 minutes ago': signWebhook(raw, now - 600),
    'signed in the future': signWebhook(raw, now + 600),
    'no v1': `t=${now}`, 'empty v1': `t=${now},v1=`, garbage: 'hello', empty: '',
  };
  for (const [name, header] of Object.entries(bad)) assert.equal((await t.sendEvent(event, header)).status, 401, name);
  assert.equal((await t.call('POST', '/api/payments/webhook', { body: event })).status, 401, 'no header');
  assert.equal((await statusOf(order.id)).status, 'PLACED');
});

test('the same event 20 times at once is applied once', async () => {
  const { body: order } = await t.place(alice, kitchen);
  const event = eventFor(order);
  const all = await Promise.all(Array.from({ length: 20 }, () => t.sendEvent(event)));
  assert.ok(all.every((r) => r.status === 200));
  assert.equal(all.filter((r) => !r.body.duplicate).length, 1);
  const { rows } = await t.pool.query(`SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'ACCEPTED'`, [order.id]);
  assert.equal(rows.length, 1);
});

test('wrong amount and unknown order change nothing, and the event can be corrected', async () => {
  const { body: order } = await t.place(alice, kitchen);
  const event = eventFor(order);
  assert.equal((await t.sendEvent({ ...event, data: { ...event.data, amount: 1 } })).status, 422);
  assert.equal((await t.sendEvent({ ...event, data: { ...event.data, order_id: randomUUID() } })).status, 404);
  assert.equal((await statusOf(order.id)).status, 'PLACED');
  assert.equal((await t.sendEvent(event)).body.duplicate, false);
});

test('paying after cancelling keeps it cancelled and marks a refund', async () => {
  const { body: order } = await t.place(alice, kitchen);
  await t.setStatus(alice, order.id, 'CANCELLED');
  assert.equal((await t.pay(order)).status, 200);
  const after = await statusOf(order.id);
  assert.equal(after.status, 'CANCELLED');
  assert.equal(after.payment_status, 'REFUND_DUE');
});
