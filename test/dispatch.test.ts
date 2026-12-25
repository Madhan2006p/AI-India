import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { CENTER, north, sleep, startApp, until, type Actor } from './helpers.ts';

const OFFER_MS = 1200;
const t = await startApp('dispatch', 3, { OFFER_TIMEOUT_MS: String(OFFER_MS), RIDER_OFFLINE_MS: '4000' });
const { redis } = await import('../src/redis.ts');
const { restaurants: [kitchen], customers: [alice] } = await t.actors({ restaurants: 1, customers: 1 });
await t.moveTo(kitchen, CENTER);

const riders = async (n: number, capacity = 2) => (await t.actors({ riders: n, rider_capacity: capacity })).riders;
const riderOf = async (id: string) => (await t.call('GET', `/api/orders/${id}`, { as: alice })).body.rider_id as string | null;
const loadOf = async (r: Actor) => (await t.pool.query('SELECT load FROM riders WHERE id = $1', [r.id])).rows[0].load as number;

/** The truth about riders, recomputed from orders and offers instead of trusting the counter. */
async function assertInvariants() {
  const { rows: broken } = await t.pool.query(`
    SELECT r.id, r.load, r.capacity, x.real FROM riders r CROSS JOIN LATERAL (
      SELECT (SELECT count(*) FROM orders WHERE rider_id = r.id AND status IN ('READY','PICKED_UP'))
           + (SELECT count(*) FROM offers WHERE rider_id = r.id AND status = 'PENDING') AS real) x
    WHERE r.load <> x.real OR x.real > r.capacity`);
  assert.deepEqual(broken, []);
  const { rows: doubled } = await t.pool.query(
    `SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`);
  assert.deepEqual(doubled, []);
}

// Start each test with nobody online and nothing waiting.
beforeEach(async () => {
  await t.pool.query('DELETE FROM dispatch_jobs');
  await redis.flushdb();
});

test('the nearest rider gets the offer; far and offline riders do not', async () => {
  const [far, near, away] = await riders(3);
  await Promise.all([t.ping(far, north(1500)), t.ping(near, north(400)), t.ping(away, north(30_000))]);
  const order = await t.readyOrder(alice, kitchen);
  const offer = await t.offerFor(near, order.id);
  assert.deepEqual([(await t.offers(far)).length, (await t.offers(away)).length], [0, 0]);
  assert.equal((await t.accept(far, offer.offer_id)).status, 403, 'someone else\'s offer');
  assert.equal((await t.accept(near, offer.offer_id)).status, 200);
  assert.equal((await t.accept(near, offer.offer_id)).status, 200, 'a retry is safe');
  assert.equal(await riderOf(order.id), near.id);

  assert.equal((await t.setStatus(far, order.id, 'PICKED_UP')).status, 403);
  assert.equal((await t.setStatus(near, order.id, 'PICKED_UP')).status, 200);
  assert.equal((await t.setStatus(near, order.id, 'DELIVERED')).status, 200);
  assert.equal(await loadOf(near), 0);
  await assertInvariants();
});

test('no answer: the offer expires, moves on, and a late accept is refused', async () => {
  const [first, second] = await riders(2);
  await Promise.all([t.ping(first, north(100)), t.ping(second, north(900))]);
  const order = await t.readyOrder(alice, kitchen);
  const missed = await t.offerFor(first, order.id);
  const next = await t.offerFor(second, order.id, OFFER_MS + 3000);
  const late = await t.accept(first, missed.offer_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  assert.equal((await t.accept(second, next.offer_id)).status, 200);
  assert.equal(await riderOf(order.id), second.id);
  assert.equal(await loadOf(first), 0, 'the slot came back');
  await assertInvariants();
});

test('declining passes the order on at once', async () => {
  const [first, second] = await riders(2);
  await Promise.all([t.ping(first, north(100)), t.ping(second, north(900))]);
  const order = await t.readyOrder(alice, kitchen);
  const offer = await t.offerFor(first, order.id);
  await t.call('POST', `/api/riders/${first.id}/offers/${offer.offer_id}/decline`, { as: first });
  await t.offerFor(second, order.id, 800);
  await assertInvariants();
});

test('silent riders go offline', async () => {
  const [rider] = await riders(1);
  await t.ping(rider, CENTER);
  assert.equal((await t.call('GET', `/api/riders/${rider.id}`, { as: rider })).body.online, true);
  await sleep(4100);
  assert.equal((await t.call('GET', `/api/riders/${rider.id}`, { as: rider })).body.online, false);
  const order = await t.readyOrder(alice, kitchen);
  await sleep(500);
  assert.equal((await t.offers(rider)).length, 0);
  await t.ping(rider, CENTER); // back online: the waiting order finds them
  await t.offerFor(rider, order.id);
});

test('30 parallel accepts of one offer assign once', async () => {
  const [rider] = await riders(1);
  await t.ping(rider, CENTER);
  const order = await t.readyOrder(alice, kitchen);
  const offer = await t.offerFor(rider, order.id);
  await Promise.all(Array.from({ length: 30 }, () => t.accept(rider, offer.offer_id)));
  const { rows } = await t.pool.query(`SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'ASSIGNED'`, [order.id]);
  assert.equal(rows.length, 1);
  assert.equal(await loadOf(rider), 1);
});

test('accepting at the very moment of expiry has exactly one outcome', async () => {
  const pairs = await Promise.all(Array.from({ length: 12 }, async () => {
    const [rider] = await riders(1, 1);
    return rider;
  }));
  await Promise.all(pairs.map((r, i) => t.ping(r, north(50 + i * 20))));
  const orders = await Promise.all(pairs.map(() => t.readyOrder(alice, kitchen)));
  await until('12 offers', async () =>
    (await t.pool.query(`SELECT 1 FROM offers WHERE status = 'PENDING' AND order_id = ANY($1)`, [orders.map((o) => o.id)])).rowCount === 12);
  await Promise.all(pairs.map(async (rider, i) => {
    const { rows: [offer] } = await t.pool.query(
      `SELECT id, order_id, extract(epoch FROM expires_at - clock_timestamp()) * 1000 AS left FROM offers WHERE rider_id = $1 AND status = 'PENDING'`, [rider.id]);
    if (!offer) return;
    await sleep(Math.max(0, Number(offer.left) - 30 + i * 6)); // from just before to just after the deadline
    const res = await t.accept(rider, offer.id);
    const owner = await riderOf(offer.order_id);
    if (res.status === 200) assert.equal(owner, rider.id);
    else assert.notEqual(owner, rider.id);
  }));
  await assertInvariants();
});

test('accept racing a cancellation never leaves a rider on a cancelled order', async () => {
  for (let i = 0; i < 8; i++) {
    const [rider] = await riders(1);
    await redis.flushdb();
    await t.ping(rider, CENTER);
    const order = await t.readyOrder(alice, kitchen);
    const offer = await t.offerFor(rider, order.id);
    const [cancelled] = await Promise.all([t.setStatus(kitchen, order.id, 'CANCELLED'), t.accept(rider, offer.offer_id)]);
    assert.equal(cancelled.status, 200);
    assert.equal(await loadOf(rider), 0);
  }
  await assertInvariants();
});

test('60 orders at once, 20 riders with 2 slots: 40 assigned, 20 wait, then the rest follow', async () => {
  const fleet = await riders(20);
  const positions = new Map(fleet.map((r, i) => [r.id, north(50 * i)]));
  const pingAll = () => Promise.all(fleet.map((r) => t.ping(r, positions.get(r.id)!)));
  await pingAll();
  const timer = setInterval(() => void pingAll(), 1500);
  try {
    const orders = await Promise.all(Array.from({ length: 60 }, () => t.readyOrder(alice, kitchen)));
    const ids = orders.map((o) => o.id);
    const assigned = async () =>
      (await t.pool.query('SELECT count(*)::int AS n FROM orders WHERE id = ANY($1) AND rider_id IS NOT NULL', [ids])).rows[0].n as number;
    const acceptAll = () => Promise.all(fleet.map(async (r) => {
      for (const o of await t.offers(r)) await t.accept(r, o.offer_id);
    }));
    await until('40 assignments', async () => { await acceptAll(); return (await assigned()) >= 40; }, 15_000);
    await acceptAll();
    assert.equal(await assigned(), 40, 'every slot is full, so nobody can take more');
    await assertInvariants();

    // Deliver everything as it is assigned; the waiting 20 must then be picked up.
    await until('all 60 delivered', async () => {
      await acceptAll();
      const { rows } = await t.pool.query(
        `SELECT id, rider_id, status FROM orders WHERE id = ANY($1) AND rider_id IS NOT NULL AND status <> 'DELIVERED'`, [ids]);
      await Promise.all(rows.map(async (o) => {
        const rider = fleet.find((r) => r.id === o.rider_id)!;
        await t.setStatus(rider, o.id, 'PICKED_UP');
        await t.setStatus(rider, o.id, 'DELIVERED');
      }));
      const { rows: [left] } = await t.pool.query(`SELECT count(*)::int AS n FROM orders WHERE id = ANY($1) AND status <> 'DELIVERED'`, [ids]);
      return left.n === 0;
    }, 20_000);
    await assertInvariants();
    const { rows: [sum] } = await t.pool.query('SELECT sum(load)::int AS n FROM riders WHERE id = ANY($1)', [fleet.map((r) => r.id)]);
    assert.equal(sum.n, 0);
  } finally {
    clearInterval(timer);
  }
});

test('batching: a second order going the same way joins the first, and the route covers both', async () => {
  const [first, idle] = await riders(2);
  await Promise.all([t.ping(first, north(100)), t.ping(idle, north(900))]);
  const one = await t.readyOrder(alice, kitchen, { drop: north(2000) });
  await t.accept(first, (await t.offerFor(first, one.id)).offer_id);
  await Promise.all([t.ping(first, north(300)), t.ping(idle, north(150))]); // idle is now a little closer
  const two = await t.readyOrder(alice, kitchen, { drop: north(2300) });
  const offer = await t.offerFor(first, two.id);
  assert.equal(offer.batched, true);
  await t.accept(first, offer.offer_id);
  const { body: route } = await t.call('GET', `/api/riders/${first.id}/route`, { as: first });
  assert.deepEqual(route.stops.map((s: any) => s.type), ['pickup', 'pickup', 'drop', 'drop']);
  assert.deepEqual(route.stops.slice(2).map((s: any) => s.order_id), [one.id, two.id]);
});

test('a rider who missed pings is passed over for a responsive one', async () => {
  const [quiet, live] = await riders(2);
  // Offline is 4 s in this file, so age the ping relative to a matching rule that starts at 12 s.
  const { rankRiders } = await import('../src/dispatch/matching.ts');
  const { config } = await import('../src/config.ts');
  const { pool } = await import('../src/db.ts');
  const order = await t.readyOrder(alice, kitchen);
  const { rows: [row] } = await pool.query('SELECT * FROM orders WHERE id = $1', [order.id]);
  await t.setStatus(kitchen, order.id, 'CANCELLED'); // keep the worker out of it
  await Promise.all([t.ping(quiet, north(100)), t.ping(live, north(1000))]);
  await redis.zadd('riders:seen', Date.now() - 20_000, quiet.id);
  const limit = config.riderOfflineMs;
  config.riderOfflineMs = 60_000;
  try {
    assert.deepEqual((await rankRiders(pool, row, 0)).map((r) => r.id), [live.id]);
    row.ready_at = new Date(Date.now() - 11_000);
    assert.deepEqual((await rankRiders(pool, row, 0)).map((r) => r.id), [live.id, quiet.id]);
  } finally {
    config.riderOfflineMs = limit;
  }
});

test('surge: with orders waiting, the search reaches past the normal radius', async () => {
  const [distant] = await riders(1);
  await t.ping(distant, north(8000)); // outside 5 km, inside 10 km
  const order = await t.readyOrder(alice, kitchen);
  await t.offerFor(distant, order.id, 900);
});
