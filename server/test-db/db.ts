import { randomUUID } from 'node:crypto';
import pg from 'pg';

export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:localdb@127.0.0.1:5432/nakama';

export function newPool(max = 10): pg.Pool {
  return new pg.Pool({ connectionString: DATABASE_URL, max });
}

export type Db = pg.Pool | pg.PoolClient;

export async function one<T = Record<string, unknown>>(
  db: Db,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  const res = await db.query(sql, params);
  if (res.rows.length !== 1) throw new Error(`expected 1 row, got ${res.rows.length}: ${sql}`);
  return res.rows[0] as T;
}

/** A Nakama user plus its game account. */
export async function makeUser(db: Db): Promise<string> {
  const id = randomUUID();
  await db.query('INSERT INTO public.users (id, username) VALUES ($1, $2)', [
    id,
    `test_${id.slice(0, 12)}`,
  ]);
  await db.query(`INSERT INTO game.accounts (user_id, auth_provider) VALUES ($1, 'test')`, [id]);
  return id;
}

export async function makeSeason(db: Db, status = 'draft'): Promise<string> {
  const row = await one<{ id: string }>(
    db,
    'INSERT INTO game.seasons (name, status) VALUES ($1, $2) RETURNING id',
    [`Test Season ${randomUUID().slice(0, 8)}`, status],
  );
  return row.id;
}

export function tierFor(n: number): string {
  if (n <= 10) return 'mythic';
  if (n <= 20) return 'legendary';
  if (n <= 50) return 'epic';
  return 'rare';
}

export async function makeKeyCard(
  db: Db,
  season: string,
  number: number,
  cap: number,
  slotCost = 1,
): Promise<string> {
  const row = await one<{ id: string }>(
    db,
    `INSERT INTO game.card_defs (season_id, number, tier, kind, name, cap, deck_slot_cost)
     VALUES ($1, $2, $3, 'key', $4, $5, $6) RETURNING id`,
    [
      season,
      number,
      tierFor(number),
      `Test Card ${String(number).padStart(3, '0')}`,
      cap,
      slotCost,
    ],
  );
  return row.id;
}

export async function makeCommon(db: Db, season: string, kind = 'consumable', slotCost = 1) {
  const row = await one<{ id: string }>(
    db,
    `INSERT INTO game.card_defs (season_id, tier, kind, name, deck_slot_cost)
     VALUES ($1, 'common', $2, $3, $4) RETURNING id`,
    [season, kind, `Test Common ${randomUUID().slice(0, 6)}`, slotCost],
  );
  return row.id;
}

export async function grantKey(db: Db, user: string, card: string) {
  return one<{ instance_id: string; available: number; distinct_owned: number }>(
    db,
    `SELECT * FROM game.grant_key_card($1, $2, 'admin', 'test', NULL, NULL)`,
    [user, card],
  );
}

export async function supply(db: Db, card: string) {
  return one<{ cap: number; issued: number; burned: number; topups: number }>(
    db,
    'SELECT cap, issued, burned, topups FROM game.supply WHERE card_def_id = $1',
    [card],
  );
}

/** Resolves to the GI error code a statement raised, or null if it succeeded. */
export async function giError(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return msg.startsWith('GI:') ? msg : `non-GI error: ${msg}`;
  }
}
