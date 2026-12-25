const env = process.env;
const production = env.NODE_ENV === 'production' || env.VERCEL === '1';

function required(name: string, devDefault: string): string {
  const value = env[name];
  if (value) return value;
  // A guessable secret in production would let anyone mint tokens or sign payments.
  if (production) throw new Error(`${name} must be set in production`);
  return devDefault;
}

function num(name: string, fallback: number): number {
  const value = env[name] ? Number(env[name]) : fallback;
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return value;
}

export const config = {
  port: num('PORT', 3000),
  /** No process between requests: see dispatch/serverless.ts */
  serverless: env.VERCEL === '1' || env.SERVERLESS === 'true',
  databaseUrl: required('DATABASE_URL', 'postgres://tomato:tomato@127.0.0.1:5432/tomato'),
  databaseSsl: env.DATABASE_SSL === 'true',
  databasePoolSize: num('DATABASE_POOL_SIZE', env.VERCEL === '1' ? 8 : 20),
  redisUrl: required('REDIS_URL', 'redis://127.0.0.1:6379'),
  jwtSecret: required('JWT_SECRET', 'dev-only-secret'),
  webhookSecret: required('PAYMENT_WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
  webhookToleranceSec: 300,
  evalMode: env.EVAL_MODE === 'true',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  anthropicApiKey: env.ANTHROPIC_API_KEY,
  supportModel: env.SUPPORT_MODEL || 'claude-opus-5-6',

  riderOfflineMs: num('RIDER_OFFLINE_MS', 60_000),
  offerTimeoutMs: num('OFFER_TIMEOUT_MS', 30_000),
  dispatchWorkers: num('DISPATCH_WORKERS', 6),
  dispatchPollMs: num('DISPATCH_POLL_MS', 300),
  dispatchRadiusM: num('DISPATCH_RADIUS_M', 5_000),
  dispatchMaxRadiusM: num('DISPATCH_MAX_RADIUS_M', 10_000),
};
