import type { FastifyReply, FastifyRequest } from 'fastify';
import { redis } from './redis.ts';
import { AppError } from './errors.ts';

/**
 * Fixed-window limiter shared by every instance through Redis.
 * If Redis is down it lets traffic through: an outage should not also block logins.
 */
export function rateLimit(name: string, max: number, windowSec: number, keyOf: (req: FastifyRequest) => string) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const window = Math.floor(Date.now() / 1000 / windowSec);
    const key = `rl:${name}:${keyOf(req)}:${window}`;
    let count: number;
    try {
      [count] = await Promise.all([redis.incr(key), redis.expire(key, windowSec * 2)]);
    } catch {
      return;
    }
    reply.header('x-ratelimit-limit', max).header('x-ratelimit-remaining', Math.max(0, max - count));
    if (count > max) {
      const retryAfter = Math.ceil((window + 1) * windowSec - Date.now() / 1000);
      reply.header('retry-after', retryAfter);
      throw new AppError(429, 'RATE_LIMITED', `Too many requests; retry in ${retryAfter}s`);
    }
  };
}

export const byUser = (req: FastifyRequest) => req.user.id;
