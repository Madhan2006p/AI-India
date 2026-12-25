import { waitUntil } from '@vercel/functions';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.ts';
import { sweepOffline } from '../riders/locations.ts';
import { dispatcherIdle, kickDispatcher } from './worker.ts';

const SWEEP_MS = 5_000;

/**
 * Serverless hosts freeze the process between requests, so a timer cannot drive the queue.
 * Requests do it instead: once a response has been sent, waitUntil keeps the instance alive while
 * it runs whatever jobs are due. Riders ping and poll constantly, so a due job waits only for the
 * next of those calls, and with no riders calling there would be nobody to offer an order to.
 * The queue is in Postgres with SKIP LOCKED, so any number of instances may do this at once.
 */
export function driveDispatchByRequests(app: FastifyInstance): void {
  let lastRun = 0;
  let lastSweep = 0;

  app.addHook('onRequest', async (_req, reply) => {
    const responded = new Promise<void>((resolve) => reply.raw.once('close', resolve));
    waitUntil(responded.then(async () => {
      const now = Date.now();
      if (now - lastRun >= config.dispatchPollMs) {
        lastRun = now;
        kickDispatcher();
      }
      if (now - lastSweep >= SWEEP_MS) {
        lastSweep = now;
        await sweepOffline();
      }
      await dispatcherIdle(); // also covers jobs this request started itself, such as READY
    }).catch((err: Error) => console.error('after-response work failed', err.message)));
  });
}
