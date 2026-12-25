import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { config } from './config.ts';
import { pool, tx } from './db.ts';
import { AppError, forbidden } from './errors.ts';
import { rateLimit } from './rate-limit.ts';
import { latLngProps, secured } from './schemas.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface User { id: string; role: Role }

declare module 'fastify' {
  interface FastifyRequest { user: User }
}

const scryptAsync = promisify(scrypt) as (password: string, salt: string, length: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scryptAsync(password, salt, 32)).toString('hex')}`;
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scryptAsync(password, salt, 32), Buffer.from(hash, 'hex'));
}

export const signToken = (user: User) =>
  jwt.sign({ role: user.role }, config.jwtSecret, { subject: user.id, expiresIn: '24h', algorithm: 'HS256' });

function verifyToken(token: string): User {
  try {
    const claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    return { id: claims.sub!, role: claims.role as Role };
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Token is invalid or expired');
  }
}

/** Route guard. With no roles listed, any signed-in user passes. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest): Promise<void> => {
    const header = req.headers.authorization;
    let token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    // Browsers' EventSource cannot send headers, so the tracking stream alone also takes ?token=
    if (!token && req.routeOptions.url?.endsWith('/track')) token = (req.query as { token?: string }).token;
    if (!token) throw new AppError(401, 'UNAUTHORIZED', 'Send a token as Authorization: Bearer <token>');
    req.user = verifyToken(token);
    if (roles.length > 0 && !roles.includes(req.user.role)) {
      throw forbidden(`This needs role ${roles.join(' or ')}; you are ${req.user.role}`);
    }
  };
}

export async function ensureAdmin(): Promise<void> {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash WHERE users.role = 'admin'`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)],
  );
}

interface RegisterBody {
  role: Exclude<Role, 'admin'>; name: string; email: string; password: string;
  lat?: number; lng?: number; capacity?: number; menu?: { name: string; price: number }[];
}

export function authRoutes(app: FastifyInstance): void {
  const limit = rateLimit('auth', 30, 60, (req) => req.ip);

  app.post<{ Body: RegisterBody }>('/api/auth/register', {
    preHandler: limit,
    schema: {
      tags: ['auth'],
      summary: 'Create a customer, restaurant or rider account',
      description: 'Restaurants must send `lat`, `lng` and a `menu`. Admins cannot self-register.',
      body: {
        type: 'object',
        required: ['role', 'name', 'email', 'password'],
        properties: {
          role: { enum: ['customer', 'restaurant', 'rider'] },
          name: { type: 'string', minLength: 1, maxLength: 100 },
          email: { type: 'string', format: 'email', maxLength: 200 },
          password: { type: 'string', minLength: 8, maxLength: 200 },
          ...latLngProps,
          capacity: { type: 'integer', minimum: 1, maximum: 10, description: 'Riders only; default 2' },
          menu: {
            type: 'array', maxItems: 200,
            items: {
              type: 'object', required: ['name', 'price'],
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 100 },
                price: { type: 'number', minimum: 0.01, maximum: 100000 },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    const b = req.body;
    if (b.role === 'restaurant' && (b.lat === undefined || b.lng === undefined || !b.menu?.length)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'A restaurant needs lat, lng and at least one menu item');
    }
    const passwordHash = await hashPassword(b.password);
    const user = await tx(async (db) => {
      const { rows } = await db.query(
        `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (email) DO NOTHING RETURNING id, role`,
        [b.role, b.name, b.email.toLowerCase(), passwordHash, b.lat ?? null, b.lng ?? null],
      );
      if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      if (b.role === 'rider') {
        await db.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [rows[0].id, b.capacity ?? 2]);
      }
      if (b.role === 'restaurant') {
        await db.query(
          `INSERT INTO menu_items (restaurant_id, name, price_paise)
           SELECT $1, name, round(price * 100) FROM jsonb_to_recordset($2) AS m(name text, price numeric)
           ON CONFLICT DO NOTHING`,
          [rows[0].id, JSON.stringify(b.menu)],
        );
      }
      return rows[0] as User;
    });
    return reply.code(201).send({ ...user, token: signToken(user) });
  });

  app.post<{ Body: { email: string; password: string } }>('/api/auth/login', {
    preHandler: limit,
    schema: {
      tags: ['auth'],
      summary: 'Exchange email and password for a 24 hour JWT',
      body: {
        type: 'object', required: ['email', 'password'],
        properties: { email: { type: 'string', maxLength: 200 }, password: { type: 'string', maxLength: 200 } },
      },
    },
  }, async (req) => {
    const { rows } = await pool.query(
      'SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email.toLowerCase()],
    );
    const user = rows[0];
    if (!user?.password_hash || !(await passwordMatches(req.body.password, user.password_hash))) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is wrong');
    }
    return { id: user.id, role: user.role, token: signToken(user) };
  });

  app.get('/api/restaurants/:id/menu', {
    preHandler: requireRole(),
    schema: { ...secured, tags: ['orders'], summary: 'Menu with prices for a restaurant' },
  }, async (req) => {
    const { rows } = await pool.query(
      'SELECT id, name, price_paise / 100.0 AS price FROM menu_items WHERE restaurant_id::text = $1 ORDER BY name',
      [(req.params as { id: string }).id],
    );
    return { items: rows.map((r) => ({ ...r, price: Number(r.price) })) };
  });
}
