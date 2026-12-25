import { Redis } from 'ioredis';
import { config } from './config.ts';

// Auto-pipelining batches commands issued in the same tick into one round trip,
// which is what keeps a burst of location pings cheap.
export const redis = new Redis(config.redisUrl, { enableAutoPipelining: true, commandTimeout: 10_000 });
redis.on('error', (err: Error) => console.error('redis error', err.message));

/** A connection in subscribe mode cannot run other commands, so tracking gets its own. */
export function createSubscriber(): Redis {
  const sub = new Redis(config.redisUrl);
  sub.on('error', (err: Error) => console.error('redis subscriber error', err.message));
  return sub;
}

export const channels = {
  order: (id: string) => `order:${id}`,
  rider: (id: string) => `rider:${id}`,
};

/** Tell trackers something changed. Best effort: the database already holds the truth. */
export async function publish(channel: string, message: object): Promise<void> {
  await redis.publish(channel, JSON.stringify(message)).catch((err: Error) => {
    console.error('publish failed', err.message);
  });
}
