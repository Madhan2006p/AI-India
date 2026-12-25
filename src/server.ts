import Fastify from 'fastify'; // Vercel finds the entry file by this import, so it must stay here
import { buildApp, serverOptions } from './build-app.ts';
import { ensureAdmin } from './auth.ts';
import { config } from './config.ts';
import { seedDemoLogins } from './evaluation/demo.ts';
import { migrate, pool } from './db.ts';
import { startDispatcher, stopDispatcher } from './dispatch/worker.ts';
import { redis } from './redis.ts';
import { startOfflineSweep } from './riders/locations.ts';
import { hub } from './tracking/hub.ts';
import { closeAllStreams } from './tracking/routes.ts';

await migrate();
await ensureAdmin();
if (config.evalMode) await seedDemoLogins();
const app = await buildApp(Fastify(serverOptions));
startDispatcher();
const stopSweep = config.serverless ? () => {} : startOfflineSweep();
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`Tomato Live on http://localhost:${config.port} (docs at /docs, eval hooks ${config.evalMode ? 'on' : 'off'})`);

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
