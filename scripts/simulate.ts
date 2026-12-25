/**
 * Drives a running server the way the city would: customers order and pay, restaurants cook,
 * riders move, ping, accept and deliver. Uses only the public API, then checks the promises.
 *
 *   npm run simulate                                              200 orders, 100 riders, localhost
 *   npm run simulate -- --url https://x.onrender.com --orders 300 --spread 120
 *
 * --spread   seconds over which orders are placed      --speedup  how much faster than life riders move
 * --flaky    share of offers riders ignore, so that timeouts happen
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' }, riders: { type: 'string', default: '100' },
    spread: { type: 'string', default: '40' }, speedup: { type: 'string', default: '60' },
    flaky: { type: 'string', default: '0' }, timeout: { type: 'string', default: '180' },
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
  },
});
const ORDERS = Number(args.orders), RIDERS = Number(args.riders), SPREAD_MS = Number(args.spread) * 1000;
const FLAKY = Number(args.flaky), CAPACITY = 2, METRES_PER_SEC = 5.5 * Number(args.speedup);
const PING_MS = 5000, POLL_MS = 1000;

type Point = { lat: number; lng: number };
type Actor = { id: string; token: string };
const NEAR: Point = { lat: 12.9716, lng: 77.5946 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (km: number): Point => ({ lat: NEAR.lat + (Math.random() - 0.5) * km / 55, lng: NEAR.lng + (Math.random() - 0.5) * km / 55 });

const started = Date.now();
const requestMs: number[] = [];
const dropped: { second: number; code: string }[] = []; // requests that got no HTTP answer at all
const failures = new Map<string, number>();
async function api(method: string, path: string, who?: Actor, body?: unknown, headers: Record<string, string> = {}) {
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const sent = performance.now();
  try {
    const res = await fetch(args.url + path, {
      method, body: raw, signal: AbortSignal.timeout(15_000),
      headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...(raw && { 'content-type': 'application/json' }), ...headers },
    });
    const json = await res.json() as any;
    requestMs.push(performance.now() - sent);
    if (!res.ok) count(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} ${res.status} ${json.error?.code}`);
    return { ok: res.ok, body: json };
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    const code = cause?.code ?? cause?.message ?? (err as Error).name;
    count(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} network: ${code}`);
    dropped.push({ second: Math.round((Date.now() - started) / 1000), code });
    if (dropped.length <= 10) console.log(`  dropped at ${dropped.at(-1)!.second}s: ${method} ${code}`);
    return { ok: false, body: {} as any };
  }
}
const count = (what: string) => failures.set(what, (failures.get(what) ?? 0) + 1);

const made = await api('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 10, customers: 50, near: NEAR, rider_capacity: CAPACITY });
if (!made.ok) throw new Error(`Could not create actors; is EVAL_MODE=true? ${JSON.stringify(made.body)}`);
const { riders, restaurants, customers } = made.body as Record<string, Actor[]>;

interface Tracked { id: string; customer: Actor; readyAt?: number; offeredAt?: number; winners: Set<string>; delivered: boolean }
const orders = new Map<string, Tracked>();
const carrying = new Map<string, Set<string>>(riders.map((r) => [r.id, new Set<string>()]));
const watchers: Awaited<ReturnType<typeof watch>>[] = [];
let overloaded = 0, ignored = 0, running = true;

async function runOrder(i: number) {
  await sleep((i / ORDERS) * SPREAD_MS);
  const customer = customers[i % customers.length], restaurant = restaurants[i % restaurants.length];
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Thali', qty: 1 + (i % 3), price: 120 }], drop: jitter(4) };
  const key = { 'idempotency-key': randomUUID() }; // the same key on a retry, so it cannot order twice
  let placed = await api('POST', '/api/orders', customer, body, key);
  for (let retry = 0; !placed.ok && retry < 3; retry++) placed = await api('POST', '/api/orders', customer, body, key);
  if (!placed.ok) return;
  const order: Tracked = { id: placed.body.id, customer, winners: new Set(), delivered: false };
  orders.set(order.id, order);
  if (i < 10) watchers.push(await watch(order));
  const event = { id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: placed.body.total } };
  // Like a real provider, send the same event again until it is acknowledged.
  for (let attempt = 0; attempt < 5; attempt++) {
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', args.secret).update(`${t}.${JSON.stringify(event)}`).digest('hex');
    if ((await api('POST', '/api/payments/webhook', undefined, event, { 'x-signature': `t=${t},v1=${v1}` })).ok) break;
    await sleep(500 * 2 ** attempt);
  }
  let ready = await api('POST', `/api/orders/${order.id}/status`, restaurant, { status: 'READY' });
  if (!ready.ok) ready = await api('POST', `/api/orders/${order.id}/status`, restaurant, { status: 'READY' });
  if (ready.ok) order.readyAt = Date.now();
}

async function runRider(rider: Actor) {
  let at = jitter(4);
  const mine = carrying.get(rider.id)!;
  const ignoredOffers = new Set<string>();
  await sleep(Math.random() * PING_MS); // riders come online over one ping interval, not in one burst
  let lastPing = 0, lastPoll = 0, lastMove = Date.now();
  let stops: { order_id: string; type: string; lat: number; lng: number }[] = [];

  while (running) {
    const now = Date.now();
    // Move towards the next stop.
    let budget = ((now - lastMove) / 1000) * METRES_PER_SEC;
    lastMove = now;
    while (stops.length > 0 && budget > 0) {
      const stop = stops[0];
      const dLat = (stop.lat - at.lat) * 111_195, dLng = (stop.lng - at.lng) * 108_300;
      const away = Math.hypot(dLat, dLng);
      if (away > budget) {
        at = { lat: at.lat + (stop.lat - at.lat) * (budget / away), lng: at.lng + (stop.lng - at.lng) * (budget / away) };
        break;
      }
      budget -= away;
      at = { lat: stop.lat, lng: stop.lng };
      stops.shift();
      const status = stop.type === 'pickup' ? 'PICKED_UP' : 'DELIVERED';
      const res = await api('POST', `/api/orders/${stop.order_id}/status`, rider, { status });
      if (res.ok && status === 'DELIVERED') {
        mine.delete(stop.order_id);
        orders.get(stop.order_id)!.delivered = true;
      }
    }
    if (now - lastPing >= PING_MS) {
      lastPing = now;
      await api('POST', `/api/riders/${rider.id}/location`, rider, at);
    }
    if (now - lastPoll >= POLL_MS) {
      lastPoll = now;
      const { body } = await api('GET', `/api/riders/${rider.id}/offers`, rider);
      let changed = false;
      for (const offer of body.offers ?? []) {
        const order = orders.get(offer.order_id);
        if (!order || ignoredOffers.has(offer.offer_id)) continue;
        order.offeredAt ??= Date.now();
        if (Math.random() < FLAKY) { ignoredOffers.add(offer.offer_id); ignored++; continue; }
        const res = await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider);
        if (!res.ok) continue;
        order.winners.add(rider.id);
        mine.add(order.id);
        if (mine.size > CAPACITY) overloaded++;
        changed = true;
      }
      if (changed) stops = (await api('GET', `/api/riders/${rider.id}/route`, rider)).body.stops ?? stops;
    }
    await sleep(200);
  }
}

/** Watch one order the way a customer would, and note what arrives. */
async function watch(order: Tracked) {
  const seen = { events: 0, locations: 0, reconnects: 0, statuses: new Set<string>() };
  const abort = new AbortController();
  const finished = () => seen.statuses.has('DELIVERED') || abort.signal.aborted;
  const listen = async () => {
    const res = await fetch(`${args.url}/api/orders/${order.id}/track`, { headers: { authorization: `Bearer ${order.customer.token}` }, signal: abort.signal });
    let buffer = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      const parts = (buffer + chunk).split('\n\n');
      buffer = parts.pop()!;
      for (const part of parts) {
        const event = JSON.parse(part.replace(/^data: /, ''));
        seen.events++;
        if (event.type === 'location') seen.locations++;
        seen.statuses.add(event.status);
      }
    }
  };
  void (async () => { // reconnect like a browser's EventSource
    while (!finished()) {
      await listen().catch(() => {});
      if (!finished()) { seen.reconnects++; await sleep(1000); }
    }
  })();
  return { seen, stop: () => abort.abort() };
}

console.log(`${RIDERS} riders, ${ORDERS} orders over ${SPREAD_MS / 1000}s against ${args.url}`);
const riderLoops = riders.map(runRider);
await sleep(PING_MS + 1000); // everyone online first
const placing = Promise.all(Array.from({ length: ORDERS }, (_, i) => runOrder(i)));

const delivered = () => [...orders.values()].filter((o) => o.delivered).length;
const progress = setInterval(() => console.log(
  `  ${Math.round((Date.now() - started) / 1000)}s: placed ${orders.size}, assigned ${[...orders.values()].filter((o) => o.winners.size).length}, delivered ${delivered()}`), 10_000);
await placing;
while (delivered() < ORDERS && Date.now() - started < Number(args.timeout) * 1000) await sleep(300);
running = false;
await Promise.all(riderLoops);
clearInterval(progress);
for (const w of watchers) w.stop();

// Ask the server too, instead of trusting only what the riders were told.
const all = [...orders.values()];
let disagreements = 0;
for (let i = 0; i < all.length; i += 20) {
  await Promise.all(all.slice(i, i + 20).map(async (o) => {
    const { body } = await api('GET', `/api/orders/${o.id}`, o.customer);
    if (o.winners.size > 0 && !o.winners.has(body.rider_id)) disagreements++;
  }));
}
const pct = (list: number[], p: number) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] ?? NaN;
const offerWait = all.filter((o) => o.offeredAt && o.readyAt).map((o) => Math.max(0, o.offeredAt! - o.readyAt!));
const double = all.filter((o) => o.winners.size > 1).length;
const unassigned = all.filter((o) => o.winners.size === 0).length;

console.log(`
Finished in ${Math.round((Date.now() - started) / 1000)}s
  orders placed / delivered     ${orders.size} / ${delivered()}
  never assigned                ${unassigned}
  DOUBLE ASSIGNMENTS            ${double}
  RIDERS OVER CAPACITY          ${overloaded}
  rider/server disagreements    ${disagreements}
  offers ignored on purpose     ${ignored}
  READY to offer seen (ms)      p50 ${pct(offerWait, 0.5)}, p95 ${pct(offerWait, 0.95)}  (riders poll every ${POLL_MS} ms)
  HTTP latency (ms)             p50 ${pct(requestMs, 0.5).toFixed(0)}, p95 ${pct(requestMs, 0.95).toFixed(0)}, p99 ${pct(requestMs, 0.99).toFixed(0)}  (${requestMs.length} requests)
  tracking streams              ${watchers.length}, ${watchers.filter((w) => w.seen.statuses.has('DELIVERED')).length} saw DELIVERED, ${watchers.reduce((n, w) => n + w.seen.reconnects, 0)} reconnects, ${watchers.reduce((n, w) => n + w.seen.events, 0)} events, ${watchers.reduce((n, w) => n + w.seen.locations, 0)} of them locations
  failed requests               ${failures.size === 0 ? 'none' : ''}`);
for (const [what, n] of failures) console.log(`    ${n} x ${what}`);
if (dropped.length) console.log(`  network drops at second       ${[...new Set(dropped.map((d) => d.second))].join(', ')}`);

const ok = double === 0 && overloaded === 0 && disagreements === 0 && delivered() === ORDERS;
console.log(ok ? '\nPASS' : '\nFAIL');
process.exit(ok ? 0 : 1);
