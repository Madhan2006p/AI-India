import { hashPassword } from '../auth.ts';
import { tx } from '../db.ts';

const PASSWORD = 'tomato-demo'; // published in the README on purpose; only exists with EVAL_MODE=true

/** One login per role, so that anyone can try the API by hand. Safe to run at every boot. */
export async function seedDemoLogins(): Promise<void> {
  const hash = await hashPassword(PASSWORD);
  await tx(async (db) => {
    const { rows } = await db.query<{ id: string; role: string }>(
      `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES
         ('customer',   'Demo customer',   'customer@tomato.test',   $1, 12.9816, 77.6046),
         ('restaurant', 'Demo restaurant', 'restaurant@tomato.test', $1, 12.9716, 77.5946),
         ('rider',      'Demo rider',      'rider@tomato.test',      $1, NULL, NULL),
         ('admin',      'Demo admin',      'admin@tomato.test',      $1, NULL, NULL)
       ON CONFLICT (email) DO NOTHING RETURNING id, role`, [hash],
    );
    const idOf = (role: string) => rows.find((r) => r.role === role)?.id;
    if (idOf('rider')) await db.query('INSERT INTO riders (id) VALUES ($1)', [idOf('rider')]);
    if (idOf('restaurant')) {
      await db.query(
        `INSERT INTO menu_items (restaurant_id, name, price_paise) VALUES ($1,'Masala Dosa',9000), ($1,'Veg Thali',18000), ($1,'Filter Coffee',4000)`,
        [idOf('restaurant')],
      );
    }
  });
}
