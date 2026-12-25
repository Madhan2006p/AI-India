import type { Role } from '../auth.ts';
import { AppError, forbidden } from '../errors.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/** The whole state machine: from -> to -> who may do it. Anything absent is illegal. */
const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED:    { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED:  { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY:     { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] }, // food is cooked: too late for the customer
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export const isTerminal = (status: Status) => status === 'DELIVERED' || status === 'CANCELLED';

export function assertTransition(from: Status, to: Status, role: Role): void {
  const roles = TRANSITIONS[from][to];
  if (!roles) {
    throw new AppError(409, 'ILLEGAL_TRANSITION', `An order cannot go from ${from} to ${to}`, {
      from, to, allowed: Object.keys(TRANSITIONS[from]),
    });
  }
  if (roles.includes(role)) return;
  if (to === 'CANCELLED' && role === 'customer') {
    throw new AppError(409, 'TOO_LATE_TO_CANCEL', 'The food is ready, so the order can no longer be cancelled', { from, to });
  }
  throw forbidden(`Only ${roles.join(' or ')} can move an order from ${from} to ${to}`);
}
