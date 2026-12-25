import type { FastifyInstance } from 'fastify';
import { signToken, type Role, type User } from '../auth.ts';
import { tx, type Db } from '../db.ts';
import type { Point } from '../geo.ts';
import { pointSchema } from '../schemas.ts';

interface ActorsBody { riders?: number; restaurants?: number; customers?: number; near?: Point; rider_capacity?: number }

const BENGALURU: Point = { lat: 12.9716, lng: 77.5946 };

/** A random point within `radiusM`, spread evenly over the area. */
function scatter(center: Point, radiusM: number): Point {
  const r = radiusM * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  return {
    lat: center.lat + (r * Math.cos(angle)) / 111_320,
    lng: center.lng + (r * Math.sin(angle)) / (111_320 * Math.cos((center.lat * Math.PI) / 180)),
  };
}

async function insertUsers(db: Db, role: Role, points: (Point | null)[]): Promise<User[]> {
  if (points.length === 0) return [];
  const { rows } = await db.query<User>(
    `INSERT INTO users (role, name, lat, lng, open_menu)
     SELECT $1::text, 'Eval ' || $1::text || ' ' || n, lat, lng, $1::text = 'restaurant'
     FROM unnest($2::float8[], $3::float8[]) WITH ORDINALITY AS t(lat, lng, n) RETURNING id, role`,
    [role, points.map((p) => p?.lat ?? null), points.map((p) => p?.lng ?? null)],
  );
  return rows;
}

/** Test hook. Registered only when EVAL_MODE=true, because it hands out tokens to anyone. */
export function evalRoutes(app: FastifyInstance): void {
  const count = { type: 'integer', minimum: 0, maximum: 1000, default: 0 };
  app.post<{ Body: ActorsBody }>('/api/eval/actors', {
    schema: {
      tags: ['eval'], summary: 'Create ready-to-use test actors',
      description: 'Restaurants are placed within 1.5 km of `near`, customers within 3 km. Riders are offline until their first ping.',
      body: {
        type: 'object',
        properties: {
          riders: count, restaurants: count, customers: count, near: pointSchema,
          rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
        },
      },
    },
  }, async (req) => {
    const { riders = 0, restaurants = 0, customers = 0, near = BENGALURU, rider_capacity: capacity = 2 } = req.body;
    const kitchens = Array.from({ length: restaurants }, () => scatter(near, 1500));
    const made = await tx(async (db) => {
      const riderUsers = await insertUsers(db, 'rider', Array(riders).fill(null));
      await db.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [riderUsers.map((r) => r.id), capacity]);
      return {
        riders: riderUsers,
        restaurants: await insertUsers(db, 'restaurant', kitchens),
        customers: await insertUsers(db, 'customer', Array.from({ length: customers }, () => scatter(near, 3000))),
      };
    });
    const withToken = (user: User) => ({ id: user.id, token: signToken(user) });
    return {
      riders: made.riders.map((r) => ({ ...withToken(r), capacity })),
      restaurants: made.restaurants.map(withToken),
      customers: made.customers.map(withToken),
    };
  });
}
