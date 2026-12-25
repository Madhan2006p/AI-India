export interface Point { lat: number; lng: number }

const ROAD_FACTOR = 1.35;      // streets are longer than the straight line
const SPEED_M_PER_S = 5.5;     // about 20 km/h, a scooter in city traffic
export const HANDOFF_SEC = 60; // parking and handing over, at each stop

export function distanceM(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

export const travelSec = (a: Point, b: Point) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_M_PER_S;

export interface Leg { order_id: string; picked_up: boolean; pickup: Point; drop: Point }
export interface Stop { order_id: string; type: 'pickup' | 'drop'; lat: number; lng: number; eta_seconds: number }

/**
 * Best order in which to visit every pickup and drop, each pickup before its own drop.
 * "Best" is the lowest sum of delivery times, so nobody's food rides around needlessly.
 * Tries every sequence up to 3 orders (90 at most); beyond that goes to the nearest next stop.
 */
export function planRoute(start: Point, legs: Leg[]): Stop[] {
  const exhaustive = legs.length <= 3;
  let best: Stop[] = [];
  let bestCost = Infinity;

  const visit = (at: Point, clock: number, cost: number, todo: Leg[], route: Stop[]): void => {
    if (cost >= bestCost) return;
    if (todo.length === 0) {
      best = route;
      bestCost = cost;
      return;
    }
    let options = todo.map((leg) => ({ leg, to: leg.picked_up ? leg.drop : leg.pickup }));
    if (!exhaustive) {
      options = [options.reduce((a, b) => (distanceM(at, b.to) < distanceM(at, a.to) ? b : a))];
    }
    for (const { leg, to } of options) {
      const arrival = clock + travelSec(at, to);
      const stop: Stop = {
        order_id: leg.order_id, type: leg.picked_up ? 'drop' : 'pickup',
        lat: to.lat, lng: to.lng, eta_seconds: Math.round(arrival),
      };
      const rest = todo.filter((l) => l !== leg);
      if (!leg.picked_up) rest.push({ ...leg, picked_up: true });
      visit(to, arrival + HANDOFF_SEC, cost + (leg.picked_up ? arrival : 0), rest, [...route, stop]);
    }
  };
  visit(start, 0, 0, legs, []);
  return best;
}
