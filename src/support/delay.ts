import type { OrderRow } from '../orders/model.ts';
import { dropOf, pickupOf } from '../orders/model.ts';
import { travelSec } from '../geo.ts';

export type DelayReason =
  | 'NOT_LATE' | 'AWAITING_PAYMENT' | 'CANCELLED' | 'KITCHEN_SLOW' | 'NO_RIDER_AVAILABLE'
  | 'RIDERS_NOT_ACCEPTING' | 'RIDER_SLOW_TO_PICKUP' | 'SLOW_DELIVERY' | 'RIDER_OFFLINE' | 'OTHER';

export interface DelayReport {
  late: boolean;
  minutes_late: number;
  reason: DelayReason;
  explanation: string;
  /** Minutes each stage ran over its allowance. */
  overrun_minutes: { kitchen: number; finding_rider: number; pickup: number; delivery: number };
}

const EXPLAIN: Record<DelayReason, string> = {
  NOT_LATE: 'The order is on schedule.',
  AWAITING_PAYMENT: 'The restaurant starts once the payment is confirmed, and that has not happened yet.',
  CANCELLED: 'The order was cancelled.',
  KITCHEN_SLOW: 'The restaurant is taking longer than planned to prepare the food.',
  NO_RIDER_AVAILABLE: 'No delivery rider was free nearby when the food was ready.',
  RIDERS_NOT_ACCEPTING: 'Nearby riders were offered the order but did not take it, so it moved from one to the next.',
  RIDER_SLOW_TO_PICKUP: 'The rider is taking longer than planned to collect the food from the restaurant.',
  SLOW_DELIVERY: 'The ride from the restaurant is taking longer than planned.',
  RIDER_OFFLINE: 'The rider\'s app has stopped sending its location, so progress cannot be confirmed.',
  OTHER: 'The order is behind schedule, but no single stage accounts for it.',
};

/**
 * Why an order is late, computed from its own timestamps. A pure function rather than a model
 * call, so ops numbers are repeatable and support cannot be given an invented reason.
 */
export function classifyDelay(
  o: OrderRow, facts: { etaSeconds: number | null; missedOffers: number; riderOnline: boolean }, now = Date.now(),
): DelayReport {
  const ms = (d: Date | null) => d?.getTime() ?? now; // a stage still running is measured up to now
  const minutes = (value: number) => Math.max(0, Math.round(value / 60_000));

  const ended = o.status === 'DELIVERED' ? ms(o.delivered_at) : now + (facts.etaSeconds ?? 0) * 1000;
  const lateBy = o.promised_at ? ended - o.promised_at.getTime() : 0;

  const over = {
    kitchen: o.accepted_at ? ms(o.ready_at) - ms(o.accepted_at) - o.prep_minutes * 60_000 : 0,
    finding_rider: o.ready_at ? ms(o.assigned_at) - ms(o.ready_at) - 60_000 : 0,
    pickup: o.assigned_at ? ms(o.picked_up_at) - ms(o.assigned_at) - 8 * 60_000 : 0,
    delivery: o.picked_up_at ? ms(o.delivered_at) - ms(o.picked_up_at) - travelSec(pickupOf(o), dropOf(o)) * 1250 : 0,
  };

  let reason: DelayReason;
  if (o.status === 'CANCELLED') reason = 'CANCELLED';
  else if (o.status === 'PLACED') reason = 'AWAITING_PAYMENT';
  else if (lateBy < 60_000) reason = 'NOT_LATE';
  else if ((o.status === 'READY' || o.status === 'PICKED_UP') && o.rider_id && !facts.riderOnline) reason = 'RIDER_OFFLINE';
  else {
    const [stage, worst] = Object.entries(over).reduce((a, b) => (b[1] > a[1] ? b : a));
    reason = worst < 60_000 ? 'OTHER' : ({
      kitchen: 'KITCHEN_SLOW',
      finding_rider: facts.missedOffers > 0 ? 'RIDERS_NOT_ACCEPTING' : 'NO_RIDER_AVAILABLE',
      pickup: 'RIDER_SLOW_TO_PICKUP',
      delivery: 'SLOW_DELIVERY',
    } as const)[stage as keyof typeof over];
  }

  const late = !['CANCELLED', 'AWAITING_PAYMENT', 'NOT_LATE'].includes(reason);
  return {
    late, minutes_late: late ? minutes(lateBy) : 0, reason, explanation: EXPLAIN[reason],
    overrun_minutes: {
      kitchen: minutes(over.kitchen), finding_rider: minutes(over.finding_rider),
      pickup: minutes(over.pickup), delivery: minutes(over.delivery),
    },
  };
}
