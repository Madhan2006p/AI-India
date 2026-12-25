import type { Redis } from 'ioredis';
import { createSubscriber } from '../redis.ts';

type Listener = (message: { type: string; [key: string]: unknown }) => void;

/**
 * Fans Redis messages out to open streams. One Redis connection serves every stream on this
 * instance, and each channel is subscribed once however many people watch it.
 */
class TrackingHub {
  #redis: Redis | undefined;
  #listeners = new Map<string, Set<Listener>>();

  #connection(): Redis {
    if (!this.#redis) {
      this.#redis = createSubscriber();
      this.#redis.on('message', (channel: string, raw: string) => {
        const message = JSON.parse(raw);
        for (const listener of this.#listeners.get(channel) ?? []) listener(message);
      });
    }
    return this.#redis;
  }

  /** Resolves once the subscription is live. Returns the function that ends it. */
  async subscribe(channel: string, listener: Listener): Promise<() => void> {
    let set = this.#listeners.get(channel);
    if (!set) this.#listeners.set(channel, set = new Set());
    set.add(listener);
    await this.#connection().subscribe(channel);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.#listeners.get(channel) === set) {
        this.#listeners.delete(channel);
        if (this.#listeners.size === 0) this.close(); // nobody watching: hold no connection
        else this.#redis?.unsubscribe(channel).catch(() => {});
      }
    };
  }

  close(): void {
    this.#redis?.disconnect();
    this.#redis = undefined;
    this.#listeners.clear();
  }
}

export const hub = new TrackingHub();
