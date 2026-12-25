import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CENTER, north, startApp, until, type Actor } from './helpers.ts';

const t = await startApp('tracking', 4);
const { restaurants: [kitchen], customers: [alice, bob], riders: [rider] } = await t.actors({ restaurants: 1, customers: 2, riders: 1 });
await t.moveTo(kitchen, CENTER);

async function track(orderId: string, as: Actor) {
  const res = await fetch(`${t.base}/api/orders/${orderId}/track?token=${as.token}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const events: any[] = [];
  const done = (async () => {
    let buffer = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const parts = buffer.split('\n\n');
      buffer = parts.pop()!;
      for (const part of parts) events.push(JSON.parse(part.replace(/^data: /, '')));
    }
  })();
  const next = (type: string, match: (e: any) => boolean = () => true) =>
    until(`${type} event`, async () => events.find((e) => e.type === type && match(e)));
  return { events, done, next };
}

test('a customer sees every status, the rider moving, and an ETA that falls', async () => {
  const { body: order } = await t.place(alice, kitchen, { drop: north(3000) });
  const stream = await track(order.id, alice);
  assert.equal((await stream.next('snapshot')).status, 'PLACED');
  await t.pay(order);
  await stream.next('status', (e) => e.status === 'ACCEPTED');
  await t.ping(rider, north(-1000));
  await t.setStatus(kitchen, order.id, 'READY');
  await t.accept(rider, (await t.offerFor(rider, order.id)).offer_id);
  const assigned = await stream.next('assigned');
  assert.equal(assigned.rider.id, rider.id);
  assert.ok(assigned.rider_location, 'position is known at once');

  await t.ping(rider, CENTER);
  await t.setStatus(rider, order.id, 'PICKED_UP');
  await stream.next('status', (e) => e.status === 'PICKED_UP');
  const etas: number[] = [];
  for (const m of [500, 1500, 2500, 2990]) {
    const at = north(m);
    await t.ping(rider, at);
    etas.push((await stream.next('location', (e) => Math.abs(e.rider_location.lat - at.lat) < 1e-5)).eta_seconds);
  }
  assert.deepEqual(etas, [...etas].sort((a, b) => b - a));
  assert.ok(etas[0] > 300 && etas[0] < 1200, `2.5 km to go: ${etas[0]}s`);
  assert.ok(etas[3] < 10);

  await t.setStatus(rider, order.id, 'DELIVERED');
  await stream.done; // the server ends the stream
  assert.equal(stream.events.at(-1).status, 'DELIVERED');
  assert.deepEqual([...new Set(stream.events.map((e) => e.status))], ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
});

test('only participants may track', async () => {
  const { body: order } = await t.place(alice, kitchen);
  assert.equal((await t.call('GET', `/api/orders/${order.id}/track`)).status, 401);
  assert.equal((await t.call('GET', `/api/orders/${order.id}/track`, { as: bob })).status, 403);
  // ?token= is for the stream alone
  assert.equal((await t.call('GET', `/api/orders/${order.id}?token=${alice.token}`)).status, 401);
});
