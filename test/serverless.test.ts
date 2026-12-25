import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CENTER, north, startApp, until } from './helpers.ts';

// The Vercel setup: no timers, so only incoming requests move the queue.
const t = await startApp('serverless', 7, { SERVERLESS: 'true', OFFER_TIMEOUT_MS: '1200' });

test('dispatch, expiry and the next offer all work with no background timer', async () => {
  const { riders: [first, second], restaurants: [kitchen], customers: [alice] } = await t.actors({ riders: 2, restaurants: 1, customers: 1 });
  await t.moveTo(kitchen, CENTER);
  await Promise.all([t.ping(first, north(100)), t.ping(second, north(900))]);
  const order = await t.readyOrder(alice, kitchen);
  const missed = await t.offerFor(first, order.id);
  const next = await t.offerFor(second, order.id); // polling is what drives the expiry
  assert.equal((await t.accept(first, missed.offer_id)).body.error.code, 'OFFER_EXPIRED');
  assert.equal((await t.accept(second, next.offer_id)).status, 200);
});

test('40 orders for 25 riders, all assigned once', async () => {
  const { riders, restaurants: [kitchen], customers: [alice] } = await t.actors({ riders: 25, restaurants: 1, customers: 1 });
  await t.moveTo(kitchen, CENTER);
  await Promise.all(riders.map((r, i) => t.ping(r, north(i * 40))));
  const ids = (await Promise.all(Array.from({ length: 40 }, () => t.readyOrder(alice, kitchen)))).map((o) => o.id);
  await until('40 assignments', async () => {
    await Promise.all(riders.map(async (r) => { for (const o of await t.offers(r)) await t.accept(r, o.offer_id); }));
    return (await t.pool.query('SELECT 1 FROM orders WHERE id = ANY($1) AND rider_id IS NOT NULL', [ids])).rowCount === 40;
  }, 15_000);
  const { rows } = await t.pool.query('SELECT max(load)::int AS most, sum(load)::int AS total FROM riders WHERE id = ANY($1)', [riders.map((r) => r.id)]);
  assert.ok(rows[0].most <= 2);
});
