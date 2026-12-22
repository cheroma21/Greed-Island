import { afterAll, describe, expect, it } from 'vitest';
import { giError, makeSeason, makeUser, newPool, one } from './db';

const db = newPool();
afterAll(() => db.end());
const POINT = 'ST_SetSRID(ST_MakePoint(-91.18, 30.45), 4326)::geography';

async function hosted(capacity: number | null) {
  const season = await makeSeason(db);
  const partner = await one<{ id: string }>(
    db,
    `INSERT INTO game.partners (name, kind, point, wrapped_secret, slot_minutes, slot_capacity)
     VALUES ('Test Partner', 'retail', ${POINT}, 'x', 1440, $1) RETURNING id`,
    [capacity],
  );
  const c = await one<{ id: string }>(
    db,
    `INSERT INTO game.challenges (season_id, title, delivery, point, grader, partner_id)
     VALUES ($1, 'Test Challenge', 'web', ${POINT}, '{"kind":"staff"}', $2) RETURNING id`,
    [season, partner.id],
  );
  const start = async () => {
    const user = await makeUser(db);
    await db.query('SELECT game.ensure_player($1, $2)', [user, season]);
    return giError(
      db.query(
        `SELECT game.open_challenge_session($1, $2, $3, '{}', 30, NULL, ARRAY[$3]::uuid[])`,
        [c.id, season, user],
      ),
    );
  };
  return { partner: partner.id, challenge: c.id, start };
}

describe('partner capacity', () => {
  it('holds when players start at the same moment, and failed tries free a place', async () => {
    const h = await hosted(3);
    const race = await Promise.all(Array.from({ length: 9 }, () => h.start()));
    expect(race.filter((r) => r === null)).toHaveLength(3);
    expect(race.filter((r) => r === 'GI:partner_full')).toHaveLength(6);

    await db.query(
      `UPDATE game.challenge_sessions SET status = 'failed' WHERE id =
         (SELECT id FROM game.challenge_sessions WHERE challenge_id = $1 LIMIT 1)`,
      [h.challenge],
    );
    expect(await h.start()).toBeNull();
    expect(await h.start()).toBe('GI:partner_full');
  });

  it('has no limit unless set, and a paused partner hosts nobody', async () => {
    const h = await hosted(null);
    expect(await h.start()).toBeNull();
    await db.query('UPDATE game.partners SET active = false WHERE id = $1', [h.partner]);
    expect(await h.start()).toBe('GI:partner_paused');
  });
});
