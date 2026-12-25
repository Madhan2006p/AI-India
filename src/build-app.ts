import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { authRoutes } from './auth.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { driveDispatchByRequests } from './dispatch/serverless.ts';
import { docsRoutes } from './docs.ts';
import { registerErrorHandling } from './errors.ts';
import { evalRoutes } from './evaluation/routes.ts';
import { orderRoutes } from './orders/routes.ts';
import { paymentRoutes } from './payments/routes.ts';
import { redis } from './redis.ts';
import { riderRoutes } from './riders/routes.ts';
import { supportRoutes } from './support/routes.ts';
import { trackingRoutes } from './tracking/routes.ts';

export const serverOptions: FastifyServerOptions = {
  logger: { level: process.env.LOG_LEVEL ?? 'warn' },
  trustProxy: true, // hosted behind a load balancer; req.ip is only used for login rate limits
  genReqId: () => randomUUID(),
  bodyLimit: 256 * 1024,
  ajv: { customOptions: { coerceTypes: false, removeAdditional: false, allErrors: false, strict: false } },
};

/** Adds everything to a bare server made with `serverOptions`. */
export async function buildApp(app: FastifyInstance): Promise<FastifyInstance> {
  // Response schemas document the API; plain JSON keeps every field instead of filtering by them.
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));
  registerErrorHandling(app);

  await app.register(cors, { origin: true, exposedHeaders: ['idempotent-replayed', 'retry-after'] });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live', version: '1.0.0',
        description: 'Order dispatch and live tracking.\n\n'
          + 'Errors always look like `{"error": {"code", "message", "details"?, "request_id"}}`. Money is in rupees, times are ISO 8601 UTC.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  if (config.serverless) driveDispatchByRequests(app);

  // Registered as a plugin so that every route is visible to the docs generator above.
  await app.register(async (api) => {
    authRoutes(api);
    orderRoutes(api);
    riderRoutes(api);
    trackingRoutes(api);
    supportRoutes(api);
    if (config.evalMode) evalRoutes(api);
    await api.register(paymentRoutes);

    api.get('/health', { schema: { tags: ['ops'], summary: 'Checks Postgres and Redis' } }, async (_req, reply) => {
      const [db, cache] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);
      const ok = db.status === 'fulfilled' && cache.status === 'fulfilled';
      const why = (r: PromiseSettledResult<unknown>) => // the code only: messages can contain host names
        (r.status === 'rejected' ? String(r.reason?.code ?? r.reason?.name ?? 'error') : undefined);
      return reply.code(ok ? 200 : 503).send({
        ok, postgres: db.status === 'fulfilled', redis: cache.status === 'fulfilled',
        postgres_error: why(db), redis_error: why(cache),
      });
    });
    docsRoutes(api);
  });
  return app;
}
