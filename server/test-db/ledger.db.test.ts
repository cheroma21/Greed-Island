import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  giError,
  grantKey,
  makeCommon,
  makeKeyCard,
  makeSeason,
  makeUser,
  newPool,
  one,
  supply,
} from './db';

const db = newPool(30);
let season: string;

beforeAll(async () => {
  season = await makeSeason(db);
});

afterAll(async () => {
  await db.end();
});

describe('card_defs constraints', () => {
  it('ties tier to the number range', async () => {
    const bad = db.query(
      `INSERT INTO game.card_defs (season_id, number, tier, kind, name, cap)
       VALUES ($1, 15, 'mythic', 'key', 'Test Card 015', 10)`,
      [season],
    );
    await expect(bad).rejects.toThrow(/check constraint/);
  });

  it('requires a cap on Key cards and none on Commons', async () => {
    await expect(
      db.query(
        `INSERT INTO game.card_defs (season_id, number, tier, kind, name)
         VALUES ($1, 60, 'rare', 'key', 'Test Card 060')`,
        [season],
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db.query(
        `INSERT INTO game.card_defs (season_id, tier, kind, name, cap)
         VALUES ($1, 'common', 'spell', 'Test Common', 5)`,
        [season],
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it('allows exactly one copy of card #100', async () => {
    const s = await makeSeason(db);
    await expect(makeKeyCard(db, s, 100, 2)).rejects.toThrow(/check constraint/);
    await makeKeyCard(db, s, 100, 1);
  });

  it('creates and syncs the supply row', async () => {
    const card = await makeKeyCard(db, season, 51, 4);
    expect(await supply(db, card)).toEqual({ cap: 4, issued: 0, burned: 0, topups: 0 });
    await db.query('UPDATE game.card_defs SET cap = 6 WHERE id = $1', [card]);
    expect((await supply(db, card)).cap).toBe(6);
  });

  it('rejects a cap below the copies in circulation', async () => {
    const card = await makeKeyCard(db, season, 52, 3);
    const user = await makeUser(db);
    await grantKey(db, user, card);
    await grantKey(db, user, card);
    await expect(
      db.query('UPDATE game.card_defs SET cap = 1 WHERE id = $1', [card]),
    ).rejects.toThrow(/check constraint/);
  });

  it('locks rules once the season leaves draft', async () => {
    const s = await makeSeason(db);
    const card = await makeKeyCard(db, s, 53, 3);
    await db.query(`UPDATE game.seasons SET status = 'archived' WHERE id = $1`, [s]);
    expect(
      await giError(db.query(`UPDATE game.card_defs SET deck_slot_cost = 2 WHERE id = $1`, [card])),
    ).toBe('GI:season_not_draft');
    expect(await giError(db.query('DELETE FROM game.card_defs WHERE id = $1', [card]))).toBe(
      'GI:season_not_draft',
    );
    // Presentation and cap can still change.
    await db.query(`UPDATE game.card_defs SET name = 'Test Card 053b', cap = 5 WHERE id = $1`, [
      card,
    ]);
  });
});

describe('grant_key_card', () => {
  it('puts the copy in the Binder and writes a ledger row', async () => {
    const card = await makeKeyCard(db, season, 54, 2);
    const user = await makeUser(db);
    const res = await grantKey(db, user, card);
    expect(res.available).toBe(1);
    expect(res.distinct_owned).toBe(1);

    const inst = await one<{ zone: string; owner_user_id: string }>(
      db,
      'SELECT zone, owner_user_id FROM game.card_instances WHERE id = $1',
      [res.instance_id],
    );
    expect(inst).toEqual({ zone: 'binder', owner_user_id: user });

    const led = await one<{ op: string; to_user: string; qty: number }>(
      db,
      'SELECT op, to_user, qty FROM game.ledger WHERE card_instance_id = $1',
      [res.instance_id],
    );
    expect(led).toEqual({ op: 'grant', to_user: user, qty: 1 });
  });

  it('stops at the cap', async () => {
    const card = await makeKeyCard(db, season, 55, 1);
    await grantKey(db, await makeUser(db), card);
    expect(await giError(grantKey(db, await makeUser(db), card))).toBe('GI:sold_out');
    expect(await supply(db, card)).toMatchObject({ issued: 1, burned: 0 });
  });

  it('never oversells under concurrent claims', async () => {
    const cap = 3;
    const card = await makeKeyCard(db, season, 56, cap);
    const users = await Promise.all(Array.from({ length: 25 }, () => makeUser(db)));
    const results = await Promise.all(users.map((u) => giError(grantKey(db, u, card))));

    expect(results.filter((r) => r === null)).toHaveLength(cap);
    expect(results.filter((r) => r === 'GI:sold_out')).toHaveLength(users.length - cap);
    expect(await supply(db, card)).toMatchObject({ issued: cap });
    const owned = await one<{ n: number }>(
      db,
      'SELECT count(*)::int AS n FROM game.card_instances WHERE card_def_id = $1 AND owner_user_id IS NOT NULL',
      [card],
    );
    expect(owned.n).toBe(cap);
  });

  it('counts distinct Key numbers #1-99 owned', async () => {
    const s = await makeSeason(db);
    const a = await makeKeyCard(db, s, 1, 5);
    const b = await makeKeyCard(db, s, 99, 5);
    const user = await makeUser(db);
    await grantKey(db, user, a);
    expect((await grantKey(db, user, a)).distinct_owned).toBe(1);
    expect((await grantKey(db, user, b)).distinct_owned).toBe(2);
  });

  it('reserves card #100 for the finale', async () => {
    const s = await makeSeason(db);
    const card = await makeKeyCard(db, s, 100, 1);
    const user = await makeUser(db);
    expect(await giError(grantKey(db, user, card))).toBe('GI:reserved_card');
    await db.query(`SELECT * FROM game.grant_key_card($1, $2, 'finale', 'finale', NULL, NULL)`, [
      user,
      card,
    ]);
  });

  it('refuses Commons', async () => {
    const common = await makeCommon(db, season);
    expect(await giError(grantKey(db, await makeUser(db), common))).toBe('GI:not_key_card');
  });
});

describe('consume_key_card', () => {
  it('requires the copy to be in the Deck, then returns it to the pool', async () => {
    const card = await makeKeyCard(db, season, 57, 1);
    const user = await makeUser(db);
    const { instance_id } = await grantKey(db, user, card);

    expect(
      await giError(
        db.query(`SELECT game.consume_key_card($1, $2, 'battle', 'b1')`, [user, instance_id]),
      ),
    ).toBe('GI:not_in_deck');

    await db.query(`SELECT game.move_card($1, $2, 'deck')`, [user, instance_id]);
    const res = await one<{ avail: number }>(
      db,
      `SELECT game.consume_key_card($1, $2, 'battle', 'b1') AS avail`,
      [user, instance_id],
    );
    expect(res.avail).toBe(1);
    expect(await supply(db, card)).toMatchObject({ issued: 1, burned: 1 });

    const inst = await one<{ owner_user_id: string | null; consumed: boolean }>(
      db,
      'SELECT owner_user_id, consumed_at IS NOT NULL AS consumed FROM game.card_instances WHERE id = $1',
      [instance_id],
    );
    expect(inst).toEqual({ owner_user_id: null, consumed: true });

    // The challenge's copy is claimable again.
    await grantKey(db, await makeUser(db), card);
  });

  it('refuses a copy the caller does not own', async () => {
    const card = await makeKeyCard(db, season, 58, 2);
    const owner = await makeUser(db);
    const { instance_id } = await grantKey(db, owner, card);
    const other = await makeUser(db);
    expect(
      await giError(
        db.query(`SELECT game.consume_key_card($1, $2, 'battle', 'b1')`, [other, instance_id]),
      ),
    ).toBe('GI:not_owner');
  });
});

describe('Binder and Deck', () => {
  it('enforces Deck slots across Key cards and Common copies', async () => {
    const s = await makeSeason(db);
    const key = await makeKeyCard(db, s, 60, 5, 3);
    const potion = await makeCommon(db, s, 'consumable', 1);
    const user = await makeUser(db);
    await db.query(`SELECT game.ensure_player($1, $2)`, [user, s]);
    await db.query('UPDATE game.players SET deck_slots = 5 WHERE user_id = $1 AND season_id = $2', [
      user,
      s,
    ]);

    const { instance_id } = await grantKey(db, user, key);
    await db.query(`SELECT game.grant_stack($1, $2, 10, 'admin', 'test', NULL, NULL)`, [
      user,
      potion,
    ]);

    await db.query(`SELECT game.move_card($1, $2, 'deck')`, [user, instance_id]); // 3 of 5
    expect(
      await giError(db.query(`SELECT game.move_stack($1, $2, $3, 'deck', 3)`, [user, s, potion])),
    ).toBe('GI:deck_full');
    await db.query(`SELECT game.move_stack($1, $2, $3, 'deck', 2)`, [user, s, potion]); // 5 of 5

    const used = await one<{ n: number }>(db, 'SELECT game.deck_used($1, $2) AS n', [user, s]);
    expect(used.n).toBe(5);

    const stacks = await db.query(
      'SELECT zone, qty FROM game.stacks WHERE user_id = $1 AND card_def_id = $2 ORDER BY zone',
      [user, potion],
    );
    expect(stacks.rows).toEqual([
      { zone: 'binder', qty: 8 },
      { zone: 'deck', qty: 2 },
    ]);

    // Moving everything back empties the Deck stack row.
    await db.query(`SELECT game.move_stack($1, $2, $3, 'binder', 2)`, [user, s, potion]);
    const left = await db.query(
      'SELECT zone, qty FROM game.stacks WHERE user_id = $1 AND card_def_id = $2',
      [user, potion],
    );
    expect(left.rows).toEqual([{ zone: 'binder', qty: 10 }]);
  });

  it('rejects zone changes while the Deck is frozen', async () => {
    const card = await makeKeyCard(db, season, 61, 5);
    const user = await makeUser(db);
    const { instance_id } = await grantKey(db, user, card);
    await db.query('SELECT game.set_deck_frozen($1, $2, true)', [user, season]);
    expect(
      await giError(db.query(`SELECT game.move_card($1, $2, 'deck')`, [user, instance_id])),
    ).toBe('GI:deck_frozen');
    await db.query('SELECT game.set_deck_frozen($1, $2, false)', [user, season]);
    await db.query(`SELECT game.move_card($1, $2, 'deck')`, [user, instance_id]);
  });

  it('serializes concurrent moves so the Deck never overfills', async () => {
    const s = await makeSeason(db);
    const potion = await makeCommon(db, s);
    const user = await makeUser(db);
    await db.query(`SELECT game.grant_stack($1, $2, 40, 'admin', 'test', NULL, NULL)`, [
      user,
      potion,
    ]);
    // Default 12 slots; ten concurrent moves of 3 copies each: only 4 fit.
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        giError(db.query(`SELECT game.move_stack($1, $2, $3, 'deck', 3)`, [user, s, potion])),
      ),
    );
    expect(results.filter((r) => r === null)).toHaveLength(4);
    expect(results.filter((r) => r === 'GI:deck_full')).toHaveLength(6);
    const used = await one<{ n: number }>(db, 'SELECT game.deck_used($1, $2) AS n', [user, s]);
    expect(used.n).toBe(12);
  });

  it('consumes Common copies only from the Deck', async () => {
    const s = await makeSeason(db);
    const potion = await makeCommon(db, s);
    const user = await makeUser(db);
    await db.query(`SELECT game.grant_stack($1, $2, 3, 'admin', 'test', NULL, NULL)`, [
      user,
      potion,
    ]);
    const consume = (qty: number) =>
      db.query(`SELECT game.consume_stack($1, $2, $3, $4, 'battle', 'b1')`, [user, s, potion, qty]);
    expect(await giError(consume(1))).toBe('GI:not_enough');
    await db.query(`SELECT game.move_stack($1, $2, $3, 'deck', 2)`, [user, s, potion]);
    await consume(2);
    expect(await giError(consume(1))).toBe('GI:not_enough');
    const led = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM game.ledger WHERE from_user = $1 AND op = 'consume'`,
      [user],
    );
    expect(led.n).toBe(1);
  });
});

describe('ledger', () => {
  it('is append-only', async () => {
    const card = await makeKeyCard(db, season, 62, 1);
    const { instance_id } = await grantKey(db, await makeUser(db), card);
    expect(
      await giError(
        db.query('UPDATE game.ledger SET qty = 2 WHERE card_instance_id = $1', [instance_id]),
      ),
    ).toBe('GI:ledger_append_only');
    expect(
      await giError(db.query('DELETE FROM game.ledger WHERE card_instance_id = $1', [instance_id])),
    ).toBe('GI:ledger_append_only');
  });

  it('can rebuild current Key card ownership on its own', async () => {
    // Every owned copy has exactly one more grant/transfer-in than consume/transfer-out.
    const mismatches = await db.query(`
      WITH flows AS (
        SELECT card_instance_id AS id,
               sum(CASE WHEN to_user IS NOT NULL THEN 1 ELSE 0 END)
             - sum(CASE WHEN from_user IS NOT NULL THEN 1 ELSE 0 END) AS net,
               (array_agg(to_user ORDER BY id DESC) FILTER (WHERE to_user IS NOT NULL))[1] AS last_to
        FROM game.ledger WHERE card_instance_id IS NOT NULL GROUP BY card_instance_id
      )
      SELECT i.id FROM game.card_instances i JOIN flows f ON f.id = i.id
      WHERE (i.owner_user_id IS NULL AND f.net <> 0)
         OR (i.owner_user_id IS NOT NULL AND (f.net <> 1 OR f.last_to <> i.owner_user_id))`);
    expect(mismatches.rows).toEqual([]);
  });
});

describe('monthly_topup', () => {
  it('adds 5 copies to sold-out cards once per month', async () => {
    const s = await makeSeason(db);
    const soldOut = await makeKeyCard(db, s, 70, 1);
    const open = await makeKeyCard(db, s, 71, 2);
    const prize = await makeKeyCard(db, s, 100, 1);
    const user = await makeUser(db);
    await grantKey(db, user, soldOut);
    await grantKey(db, user, open);
    await db.query(`SELECT * FROM game.grant_key_card($1, $2, 'finale', 'finale', NULL, NULL)`, [
      user,
      prize,
    ]);

    const run = (when: string) =>
      one<{ n: number }>(db, 'SELECT game.monthly_topup($1, NULL, $2) AS n', [s, when]);

    expect((await run('2027-03-01T12:00:00-06:00')).n).toBe(1);
    expect(await supply(db, soldOut)).toMatchObject({ topups: 5 });
    expect(await supply(db, open)).toMatchObject({ topups: 0 });
    expect(await supply(db, prize)).toMatchObject({ topups: 0 });

    // Same month again: no-op.
    expect((await run('2027-03-28T12:00:00-05:00')).n).toBe(-1);
    // Next month: nothing is sold out any more.
    expect((await run('2027-04-01T12:00:00-05:00')).n).toBe(0);

    const led = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM game.ledger WHERE card_def_id = $1 AND op = 'topup'`,
      [soldOut],
    );
    expect(led.n).toBe(1);
  });
});
