import Fastify from 'fastify'; // Vercel finds the entry file by this import, so it must stay here
import { buildApp, serverOptions } from './build-app.ts';
import { ensureAdmin } from './auth.ts';
import { config } from './config.ts';
import { seedDemoLogins } from './evaluation/demo.ts';
import { migrate, pool } from './db.ts';
import { AppError } from './errors.ts';
import { startDispatcher, stopDispatcher } from './dispatch/worker.ts';
import { redis } from './redis.ts';
import { startOfflineSweep } from './riders/locations.ts';
import { hub } from './tracking/hub.ts';
import { closeAllStreams } from './tracking/routes.ts';

async function prepareDatabase(): Promise<void> {
  await migrate();
  await ensureAdmin();
  if (config.evalMode) await seedDemoLogins();
}

const app = Fastify(serverOptions);
if (config.serverless) {
  // Listen first and prepare on the first request. Otherwise an unreachable database would leave
  // every request hanging with no explanation, instead of getting an error it can act on.
  let ready: Promise<void> | undefined;
  app.addHook('onRequest', async (req) => {
    if (req.url === '/health') return; // must be able to report the problem
    ready ??= prepareDatabase();
    await ready.catch((err) => {
      ready = undefined; // try again on the next request
      req.log.error(err);
      throw new AppError(503, 'NOT_READY', 'The database is not reachable; see /health');
    });
  });
} else {
  await prepareDatabase();
}
await buildApp(app);
startDispatcher();
const stopSweep = config.serverless ? () => {} : startOfflineSweep();
const listening = app.listen({ port: config.port, host: '0.0.0.0' });
// Vercel takes over the listening socket itself and may never settle this promise. Waiting for it
// there would stop this module from finishing loading, and every request would hang.
if (!config.serverless) {
  await listening;
  console.log(`Tomato Live on http://localhost:${config.port} (docs at /docs, eval hooks ${config.evalMode ? 'on' : 'off'})`);
}

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  stopSweep();
  closeAllStreams(); // clients reconnect to the next instance
  await stopDispatcher(); // finish the job in hand
  await app.close();
  hub.close();
  redis.disconnect();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
