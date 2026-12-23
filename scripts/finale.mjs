#!/usr/bin/env node
// Plays a whole finale against the local stack: trigger, announcement, quiz, winner,
// prize claim. With many players it is the load test.
//
//   npm run e2e:finale                        a short run that checks the rules
//   npm run load:finale                       300 players, 100 questions, sped up
//   node scripts/finale.mjs --players 300 --questions 100 --seconds 30 --gap 5
//
// Local only: it moves the clock by editing the database in Docker. Your own running
// season is set aside and put back at the end.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    players: { type: 'string', default: '8' },
    questions: { type: 'string', default: '4' },
    seconds: { type: 'string', default: '2' },
    gap: { type: 'string', default: '3' },
  },
});
const PLAYERS = Math.max(6, Number(opt.players));
const QUESTIONS = Number(opt.questions);
const SECONDS = Number(opt.seconds);
const GAP = Number(opt.gap);

const HOST = 'http://127.0.0.1:7350';
const SERVER_KEY = process.env.NAKAMA_SERVER_KEY ?? 'defaultkey';
const HTTP_KEY = process.env.NAKAMA_HTTP_KEY ?? 'defaulthttpkey';
const ADMIN = { email: 'e2e-admin@example.com', password: 'e2e-only-password-not-secret' };
const BASIC = 'Basic ' + Buffer.from(`${SERVER_KEY}:`).toString('base64');

let step = 0;
const ok = (msg) => console.log(`  ✓ ${++step}. ${msg}`);

function sql(query) {
  return execFileSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'nakama',
      '-qtA',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input: query, encoding: 'utf8' },
  ).trim();
}

async function call(url, auth, body) {
  const res = await fetch(`${HOST}${url}`, {
    method: 'POST',
    headers: { ...(auth && { Authorization: auth }), 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
const rpc = (token, id, payload) => call(`/v2/rpc/${id}?unwrap`, `Bearer ${token}`, payload);
const serverRpc = (id, payload) => call(`/v2/rpc/${id}?http_key=${HTTP_KEY}&unwrap`, null, payload);
async function must(token, id, payload) {
  const res = await rpc(token, id, payload);
  assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
  return res.body;
}
const envelope = (body) => ({
  body: JSON.stringify({ ts: Date.now(), nonce: randomUUID(), ...body }),
});
/** Runs `fn` over `items`, a few at a time. */
async function each(items, fn, width = 20) {
  const out = [];
  for (let i = 0; i < items.length; i += width) {
    out.push(...(await Promise.all(items.slice(i, i + width).map(fn))));
  }
  return out;
}

const timings = { finale_get: [], finale_answer: [] };
async function timed(token, id, payload) {
  const t0 = performance.now();
  const res = await rpc(token, id, payload);
  timings[id].push(performance.now() - t0);
  return res;
}

console.log(`Finale: ${PLAYERS} players, ${QUESTIONS} questions, ${SECONDS}+${GAP} s each`);

assert.equal((await serverRpc('admin_create', ADMIN)).status, 200);
const admin = (await call('/v2/account/authenticate/email?create=false', BASIC, ADMIN)).body.token;

assert.equal(
  sql(`SELECT count(*) FROM game.finales f JOIN game.seasons s ON s.id = f.season_id
       WHERE f.state <> 'finished' AND s.status = 'live'`),
  '0',
  'the running season has a real finale coming: not touching it',
);
const [parkedId, parkedStatus] = sql(
  `SELECT id, status FROM game.seasons WHERE status IN ('live', 'post_win')`,
).split('|');
let season;

try {
  if (parkedId) sql(`UPDATE game.seasons SET status = 'archived' WHERE id = '${parkedId}'`);
  season = (
    await must(admin, 'admin_season_create', { name: `Finale Test ${randomUUID().slice(0, 6)}` })
  ).season.id;
  sql(`INSERT INTO game.card_defs (season_id, number, tier, kind, name, cap, deck_slot_cost)
       SELECT '${season}', n, CASE WHEN n <= 10 THEN 'mythic' WHEN n <= 20 THEN 'legendary'
         WHEN n <= 50 THEN 'epic' ELSE 'rare' END, 'key', 'Test Card ' || n, 1, 1
       FROM generate_series(1, 100) n`);

  // Obviously fake questions. The right choice is "right <n>" for the test players only.
  const quiz = Array.from({ length: 100 }, (_, i) => ({
    seasonId: season,
    ordinal: i + 1,
    prompt: `Test question ${i + 1}?`,
    choices: [`right ${i + 1}`, 'wrong a', 'wrong b', 'wrong c'],
    correctIndex: 0,
  }));
  assert.equal((await rpc(admin, 'admin_quiz_set', { ...quiz[0], correctIndex: 4 })).status, 400);
  await each(quiz.slice(0, 99), (q) => must(admin, 'admin_quiz_set', q));
  let status = await must(admin, 'admin_finale_get', { seasonId: season });
  assert.deepEqual(status.readiness, {
    missingQuestions: [100],
    prizeCard: true,
    closestPlayer: 0,
  });
  await must(admin, 'admin_quiz_set', quiz[99]);
  const slots = (await must(admin, 'admin_quiz_list', { seasonId: season })).questions;
  assert.equal(slots.length, 100);
  assert.deepEqual(slots[6].question, {
    prompt: 'Test question 7?',
    choices: quiz[6].choices,
    correctIndex: 0,
  });
  assert.equal(
    sql(
      `SELECT count(*) FROM game.quiz_questions WHERE season_id = '${season}' AND sealed ILIKE '%question%'`,
    ),
    '0',
  );
  await must(admin, 'admin_season_set_status', { seasonId: season, status: 'live' });
  ok('the quiz editor takes 100 questions and stores them encrypted');

  const players = await each(Array.from({ length: PLAYERS }), async () => {
    const auth = await call('/v2/account/authenticate/device?create=true', BASIC, {
      id: `finale-${randomUUID()}`,
    });
    const token = auth.body.token;
    return { token, id: (await must(token, 'account_get')).userId };
  });
  const newcomer = players.pop();
  assert.equal((await rpc(newcomer.token, 'finale_get')).status, 400, 'needs a verified phone');
  sql(`UPDATE game.accounts SET phone_verified_at = now(), phone_hash = 'test-' || user_id
       WHERE user_id IN (${players.map((p) => `'${p.id}'`).join(',')})`);
  const [holder, winner, runnerUp, tester, dropout] = players;
  for (const id of [
    'admin_quiz_list',
    'admin_quiz_set',
    'admin_finale_get',
    'admin_claim_set',
    'admin_exclusion_set',
    'admin_finale_tick',
  ]) {
    assert.equal((await rpc(holder.token, id, { seasonId: season })).status, 403, id);
  }
  ok(`${players.length} players signed in; none can reach the quiz or the prize claim`);

  assert.deepEqual(await must(holder.token, 'finale_get'), { state: 'none' });
  const cards = (await must(admin, 'admin_card_list', { seasonId: season })).cards.filter(
    (c) => c.number < 100,
  );
  await each(cards.slice(1), (c) =>
    must(admin, 'admin_grant', { userId: holder.id, cardId: c.id }),
  );
  assert.equal((await must(holder.token, 'finale_get')).state, 'none');
  await must(admin, 'admin_grant', { userId: holder.id, cardId: cards[0].id });
  const seen = await must(dropout.token, 'finale_get');
  assert.equal(seen.state, 'scheduled');
  assert.deepEqual(Object.keys(seen).sort(), ['serverTime', 'startsAt', 'state']);
  const local = new Date(seen.startsAt).toLocaleTimeString('en-US', {
    timeZone: 'America/Chicago',
  });
  assert.equal(local, '8:00:00 PM');
  assert.ok(new Date(seen.startsAt) - new Date(seen.serverTime) > 7_190_000);
  ok('the 99th Key card schedules the finale for 8 PM, without saying what it is');

  assert.equal((await serverRpc('admin_finale_tick')).status, 200);
  let notes = [];
  for (let i = 0; i < 40 && notes.length === 0; i++) {
    await sleep(250);
    const res = await fetch(`${HOST}/v2/notification?limit=10`, {
      headers: { Authorization: `Bearer ${dropout.token}` },
    });
    notes = ((await res.json()).notifications ?? []).filter((n) => n.code === 100);
  }
  assert.equal(notes.length, 1);
  assert.match(
    notes[0].subject,
    /^A player has collected the 99th card\. A special event for all players begins in \d+ hours\.$/,
  );
  assert.ok(!JSON.stringify(notes).includes(holder.id));
  assert.equal((await serverRpc('admin_finale_tick')).body.announced, false);
  for (const s of ['archived', 'post_win']) {
    const res = await rpc(admin, 'admin_season_set_status', { seasonId: season, status: s });
    assert.equal(res.status, 400, s);
  }
  ok('every player is told once, the holder is not named, and nobody can call it off');

  await must(admin, 'admin_exclusion_set', { userId: tester.id, reason: 'Test staff' });
  sql(
    `UPDATE game.finales SET starts_at = now() + interval '3 minutes' WHERE season_id = '${season}'`,
  );
  await serverRpc('admin_finale_tick');
  assert.equal(
    sql(
      `SELECT state, question_count, question_seconds FROM game.finales WHERE season_id = '${season}'`,
    ),
    'armed|100|30',
  );
  const edit = await rpc(admin, 'admin_quiz_set', quiz[0]);
  assert.equal(edit.status, 400);
  assert.match(edit.body.message, /locked/);
  assert.equal((await must(holder.token, 'finale_get')).state, 'scheduled');
  ok('five minutes before the start it arms itself and locks the questions');

  sql(`UPDATE game.finales SET starts_at = date_trunc('second', now()) + interval '4 seconds',
       question_count = ${QUESTIONS}, question_seconds = ${SECONDS}, gap_seconds = ${GAP}
       WHERE season_id = '${season}'`);
  const start = await must(holder.token, 'finale_get');
  const skew = new Date(start.serverTime) - Date.now();
  const until = (ms) => sleep(Math.max(0, ms - skew - Date.now()));
  const opens = (n) => Date.parse(start.startsAt) + (n - 1) * (SECONDS + GAP) * 1000;

  const orders = new Set();
  let errors = 0;
  async function play(p, index) {
    for (let n = 1; n <= QUESTIONS; n++) {
      // Phones don't all wake at the same millisecond; the winner here is quickest.
      const quick = p === winner || p === tester;
      await until(opens(n) + (quick ? 20 : 30 + Math.random() * 250));
      if (p === dropout && n === 2) continue;
      const res = await timed(p.token, 'finale_get');
      const q = res.body.question;
      if (res.status !== 200 || !q || res.body.ordinal !== n) {
        errors++;
        console.error('no question', n, res.status, JSON.stringify(res.body));
        continue;
      }
      assert.equal(q.prompt, `Test question ${n}?`);
      assert.deepEqual([...q.choices].sort(), [...quiz[n - 1].choices].sort());
      assert.deepEqual(Object.keys(q).sort(), ['answered', 'choices', 'prompt']);
      orders.add(
        q.choices
          .map((c) => c.split(' ')[1])
          .join()
          .replace(String(n), 'r'),
      );
      const right = q.choices.indexOf(`right ${n}`);
      const knows = quick || p === runnerUp || (index % 3 > 0 && n > 1);
      if (p === runnerUp) await sleep(400);
      const choice = knows ? right : (right + 1) % 4;
      const sent = await timed(p.token, 'finale_answer', envelope({ ordinal: n, choice }));
      if (sent.status !== 200) {
        errors++;
        console.error('answer refused', n, sent.status, JSON.stringify(sent.body));
        continue;
      }
      assert.deepEqual(
        sent.body,
        { ordinal: n, choice },
        'an answer says nothing about being right',
      );
      if (p === dropout && n === 1) {
        const again = await rpc(
          p.token,
          'finale_answer',
          envelope({ ordinal: 1, choice: (choice + 1) % 4 }),
        );
        assert.deepEqual(again.body, { ordinal: 1, choice }, 'the first answer stands');
        assert.equal((await must(p.token, 'finale_get')).question.answered, choice);
        const early = await rpc(p.token, 'finale_answer', envelope({ ordinal: 2, choice: 0 }));
        assert.equal(early.status, 400);
        assert.equal((await rpc(p.token, 'finale_answer', { ordinal: 1, choice: 0 })).status, 400);
        await until(opens(1) + SECONDS * 1000 + 100);
        assert.equal((await must(p.token, 'finale_get')).question, null, 'closed in the gap');
      }
    }
  }
  await Promise.all(players.map(play));
  assert.equal(errors, 0);
  assert.ok(orders.size > 1, 'choices are shuffled per player');
  ok('everyone got every question when it opened, and one answer each');

  await until(opens(QUESTIONS + 1));
  let end;
  do {
    end = await must(winner.token, 'finale_get');
    if (end.state === 'scoring') await sleep(100);
  } while (end.state === 'scoring');
  assert.deepEqual([end.state, end.won, end.score], ['finished', true, QUESTIONS]);
  const excluded = await must(tester.token, 'finale_get');
  assert.deepEqual([excluded.won, excluded.score], [false, QUESTIONS]);
  assert.equal(
    (await must(winner.token, 'inventory_get')).keyCards.filter((k) => k.number === 100).length,
    1,
  );
  const mine = (await must(admin, 'admin_season_list')).seasons.find((s) => s.id === season);
  assert.equal(mine.status, 'post_win');
  assert.equal(
    (await rpc(winner.token, 'finale_answer', envelope({ ordinal: 1, choice: 0 }))).status,
    400,
  );
  ok('the fastest perfect score that can win gets card #100, and play goes on');

  status = await must(admin, 'admin_finale_get', { seasonId: season });
  assert.deepEqual([status.claim.userId, status.claim.status], [winner.id, 'pending']);
  const ranked = status.standings.filter((r) => r.rank !== null);
  assert.deepEqual([ranked[0].userId, ranked[0].rank], [winner.id, 1]);
  assert.equal(ranked[1].userId, runnerUp.id);
  assert.equal(status.standings.find((r) => r.userId === tester.id).excluded, true);
  const claim = {
    finaleId: status.finale.id,
    status: 'paid',
    idVerified: true,
    taxForms: false,
    note: '',
  };
  assert.equal((await rpc(admin, 'admin_claim_set', claim)).status, 400);
  await must(admin, 'admin_claim_set', { ...claim, taxForms: true });
  assert.equal((await rpc(admin, 'admin_claim_set', { ...claim, status: 'pending' })).status, 400);
  await must(admin, 'admin_exclusion_set', { userId: tester.id, reason: null });
  ok('the prize is paid only after ID and tax checks, then the claim is closed');

  for (const [name, all] of Object.entries(timings)) {
    all.sort((a, b) => a - b);
    const at = (p) => Math.round(all[Math.min(all.length - 1, Math.floor(all.length * p))]);
    console.log(
      `  ${name}: ${all.length} calls, p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, p99 ${at(0.99)} ms, max ${at(1)} ms`,
    );
  }
} finally {
  if (season) {
    sql(`DELETE FROM game.finales WHERE season_id = '${season}' AND state <> 'finished';
         UPDATE game.seasons SET status = 'archived' WHERE id = '${season}'`);
  }
  if (parkedId) sql(`UPDATE game.seasons SET status = '${parkedStatus}' WHERE id = '${parkedId}'`);
}
console.log(`All ${step} checks passed.`);
