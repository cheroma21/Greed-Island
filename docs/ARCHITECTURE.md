# Architecture

The system design for the game described in [GAME_DESIGN.md](GAME_DESIGN.md).

**Design goals, in priority order:**

1. **The server is the authority.** A cash prize means the phone is never trusted
   with ownership, combat results, challenge answers or quiz answers.
2. **Secrecy.** No card identity, challenge location, solution or quiz content ever
   ships in the app binary or this public repository.
3. **One person can run it.** Expected scale is dozens to a few hundred players. Keep
   the infrastructure cheap and simple, and avoid anything that needs an ops team.
   Avoid dead ends if the game grows.
4. **AI-assisted development.** Prefer plain text code over visual editors, put the
   rules in one place, and give every subsystem a clear interface.

---

## 1. System overview

```
┌──────────────────────────── iOS app (SwiftUI) ────────────────────────────┐
│ Map (Mapbox) │ Battle renderer (SpriteKit) │ Challenge host (WKWebView +   │
│ Inventory: Binder/Deck │ NPC chat │ Finale UI │  native bridge) │ Native     │
│ CoreLocation · CoreBluetooth · NearbyInteraction · App Attest · StoreKit 2 │
└───────────────┬───────────────────────────────────────┬───────────────────┘
                │ Nakama client SDK (HTTPS RPC + WebSocket realtime)
┌───────────────▼───────────────────────────────────────▼───────────────────┐
│                         Nakama game server                                │
│  Built-ins: auth, sessions, realtime sockets, authoritative matches,      │
│  parties, notifications, storage, leaderboards                            │
│  TypeScript runtime modules (this repo):                                  │
│   ledger · cards · battle · challenges · spawns · presence/proximity      │
│   trade · npc · events · finale · shop/iap · anticheat · admin API        │
└───────┬──────────────────┬──────────────────┬──────────────────┬──────────┘
        │                  │                  │                  │
┌───────▼──────┐  ┌────────▼───────┐  ┌───────▼────────┐  ┌──────▼─────────┐
│ Postgres +   │  │ Object storage │  │ NPC service    │  │ 3rd parties    │
│ PostGIS      │  │ (encrypted     │  │ (TS, calls the │  │ APNs, App Store│
│ (all game    │  │ challenge      │  │ Claude API)    │  │ Server API, ID │
│ state)       │  │ bundles)       │  │                │  │ verification,  │
└──────────────┘  └────────────────┘  └────────────────┘  │ SMS (phone)    │
                                                          └────────────────┘
┌───────────────────────────── Web apps (TypeScript) ───────────────────────┐
│ Admin console (Game Master)        │ Partner Portal (rotating codes)       │
└────────────────────────────────────────────────────────────────────────────┘
```

### Technology choices

| Concern | Choice | Why |
|---|---|---|
| Client | Native **SwiftUI** on iOS | Best iOS polish, and direct access to location, Bluetooth, UWB, App Attest and StoreKit |
| Map | **Mapbox Maps SDK** + a custom Mapbox Studio style (MapKit stands in until the Mapbox account exists) | Stylized, game-like Baton Rouge rendering, with avatar and annotation layers |
| Battle visuals | **SpriteKit** scene embedded in SwiftUI | Apple's 2D engine, all code |
| Custom challenges | **WKWebView** running downloaded HTML/JS bundles + a native bridge | Unique mini-games per challenge, delivered without App Store updates, never in the binary |
| Game server | **Nakama** (open source) with **TypeScript runtime modules** | Off-the-shelf realtime, parties, authoritative matches, auth and notifications, with custom logic in TS |
| Database | **Postgres + PostGIS** | Nakama's own store, plus custom geo tables queried from modules |
| Bundle storage | Encrypted in Postgres, delivered inside the session response (Phase 4). Move to private object storage with signed URLs if bundles outgrow 4 MB | Nothing to operate, and access is controlled per request either way |
| NPC AI | Small TS service calling the **Claude API** | Free-form NPC conversation with server-side knowledge sheets |
| Admin + Partner Portal | TypeScript web app (e.g. Next.js), talking to Nakama's admin RPCs | One codebase for both |
| Hosting | One small VM or container host for Nakama + NPC service, managed Postgres | Fits the expected scale. Scale vertically first |

---

## 2. Repository layout

```
/ios/                      Xcode project (SwiftUI app)
  App/                     app entry, navigation, DI
  Features/Map/            Mapbox view, avatar, spawns, heat zones
  Features/Inventory/      Binder, Deck, item detail
  Features/Battle/         SpriteKit scene + battle state view-model
  Features/Challenges/     WKWebView host, bridge, native showpieces (locked)
  Features/Social/         parties, trades, nearby list, friends, block/report
  Features/NPC/            conversation UI
  Features/Finale/         countdown + live quiz
  Features/Shop/           shops, StoreKit 2 skins
  Core/Networking/         Nakama client wrapper, RPC types
  Core/Location/           location pipeline, speed lock, sample batching
  Core/Proximity/          BLE token advertise/scan, sighting buffer (UWB later)
  Core/Integrity/          App Attest key + assertions
/server/
  modules/                 Nakama TypeScript runtime modules (built to one JS bundle)
    ledger/  cards/  battle/  challenges/  spawns/  presence/  trade/
    npc/  events/  finale/  shop/  anticheat/  admin/
  migrations/              SQL migrations for the custom tables
  test/                    unit tests (battle engine, ledger, finale scheduling)
/services/integrity/       App Attest verifier (Node/TS): X.509 chain, nonce, ECDSA assertions
/services/npc/             NPC service (TS)
/web/admin/                Game Master console (Vite + React + TS)
/web/partner/              Partner Portal
/deploy/                   Nakama config, scheduler (timetabled server jobs)
/web/challenge-sdk/        JS library + typings that challenge bundles use to call the
                           native bridge, a mock bridge and the gi-bundle single-file
                           builder. (No real challenges.)
/docs/                     this documentation
```

**Real challenge bundles, quiz questions, card identities and NPC knowledge sheets
are never committed here.** They are authored in the admin console. Challenge
bundle source lives in a separate **private** repository and is uploaded as built
artifacts. See [§8](#8-secrecy-model).

---

## 3. Data model (Postgres)

Every gameplay table carries `season_id`. Nakama manages its own `users` table; the
tables below are custom, created by migrations and accessed from modules with
`nk.sqlQuery` / `nk.sqlExec`.

### Content (written by Game Masters, secret)

| Table | Key columns |
|---|---|
| `seasons` | id, name, status (draft/live/post_win/archived), started_at, winner_user_id |
| `card_defs` | id, season_id, number (1–100, or null for Commons), tier (mythic/legendary/epic/rare/common), kind (key/spell/weapon/gear/consumable/currency/skin/trade/remote_party), name, art_ref, battle_effect (jsonb), cap (null = unlimited), deck_slot_cost |
| `challenges` | id, season_id, card_def_id, title, delivery (web/native), bundle_ref, bundle_key_id, native_module_id, group_min, group_max, daylight_only, event_id (nullable), verification (jsonb: geofence, anchors), grader (jsonb: answer hashes / rules), status |
| `challenge_steps` | challenge_id, ordinal, geofence (geography), step config. Used for multi-location chains |
| `events` | id, season_id, name, area, starts_at, ends_at, status (scheduled/postponed/cancelled), spawn_pool, spawn_bonus, party_max_size. Live is computed from the window |
| `quiz_questions` | season_id, ordinal (1–99 = the Key card of that number, 100 = the special question), sealed: prompt, choices and right answer, **encrypted** by the server with `CONTENT_KEY` |
| `monster_defs`, `loot_tables` | stats, abilities, tier, loot table refs, weighted entries |
| `habitats`, `lairs` | polygon/point geography, monster pool, respawn rules, time/weather/event modifiers |
| `exclusion_zones` | geography polygons (roads, water, private, safe zones), with a flag for whether each blocks spawns, PvP or both |
| `npcs`, `npc_turns` | point, radius, persona and hints (secret), daily_turn_limit, model, gift, active; and every exchange with its outcome and tokens |
| `shops`, `shop_items`, `shop_trades` | district polygon, greeting, open; price, buyback and daily limit per Common; and a log of every trade with its price |
| `partners` | id, kind (nonprofit/retail), name, point, radius_m, wrapped_secret, slot_minutes, slot_capacity, active, user_id (portal login). Not per season |

| `monster_defs` | id, season_id, name, rank (normal/elite/boss), level, stats, abilities, loot_table_id, xp, currency range, roams, roam_weight, allows_flee, art_ref |
| `loot_tables` | id, season_id, name, rolls, entries [{ cardId, weight, min, max }] |
| `habitats`, `exclusion_zones` | PostGIS multipolygons: spawn pools by area, and areas with no spawns (or no PvP) |
| `lairs` | fixed boss points: monster, respawn_minutes, optional Key card reward |
| `seasons.settings` | per-season overrides of tunables (level cap, Deck slots, spawn density, ranges, timeouts); defaults in `server/src/core/settings.ts` |

### Player state

| Table | Key columns |
|---|---|
| `accounts` | user_id, phone, attestation state, ghost (per account, not per season) |
| `players` | user_id, season_id, level, xp, hp, mp, currency, deck_slots, deck_frozen, flags |
| `card_instances` | id, card_def_id, owner_user_id (null once consumed), zone (binder/deck), acquired_via (challenge/trade/battle/shop/drop/admin/finale), acquired_at, trade_locked_until, consumed_at |
| `stacks` | user_id, card_def_id, zone, qty. Fungible unlimited Commons, so they don't need one row per copy |
| `supply` | card_def_id, cap, issued, burned, topups. **Available = cap + topups − issued + burned** |
| `completions` | user_id, challenge_id, completed_at, party_id, received_card (bool), first_hand (always true) |
| `ledger` | id, ts, season_id, op (grant/burn/transfer/consume/topup/purchase), card_def_id, card_instance_id, qty, from_user, to_user, via, ref_type, ref_id, actor. **Append-only** (a trigger rejects UPDATE/DELETE) |
| `parties`, `party_members`, `party_invites` | party (season, leader), members (one party per player), invitations with an expiry |
| `challenge_assists` | user_id, challenge_id, session_id: a party member rewarded for helping, once per challenge |
| `battles` | id, kind (pve/pvp), user_id (the leader; in PvP the challenger), source (roamer/lair/pvp), source_ref, seed (never sent to clients), state (jsonb: mode, combatants, used and spent cards, contribution), actions (jsonb log), last_events, version, status (active/victory/defeat/fled/expired/draw), result, expires_at, turn_deadline, remote_card |
| `battle_participants` | battle_id, user_id, combatant_id, remote, active. Everyone in a battle; one active battle per player |
| `pvp_challenges` | id, challenger, challenged, status (pending/accepted/declined/cancelled/expired), battle_id, expires_at |
| `remote_ready` | user_id, leader_id, expires_at: a friend's consent to join that leader's next battle remotely |
| `spawn_defeats`, `lair_defeats` | which roaming spawns a player has beaten (hidden for them), and lair wins (for respawn timers) |
| `trades` | id, season_id, a_user, b_user, a_offer, b_offer ({ keys, commons }), a_confirmed, b_confirmed, version, status (open/completed/cancelled/expired), expires_at |
| friends and blocks | Nakama's own `user_edge` (state 0 friends, 1 invite sent, 2 invite received, 3 blocked), managed through Nakama's friend API |
| `reports` | id, reporter, target, reason, note, status (open/resolved), resolution, resolved_by |
| `location_samples` | user_id, ts, point, accuracy, speed, flags (simulated, accessory). Rolling 30-day retention |
| `ble_tokens` | token (8 chars, base36), user_id, issued_at, expires_at |
| `sightings` | observer, observed, seen_at, rssi, distance_m: the latest Bluetooth sighting per ordered pair. A proximity proof is computed from these and the verified locations when needed (§7.2) |
| `finales` | id, season_id (unique), triggered_by, triggered_at, starts_at, state (scheduled/armed/finished), announced_at, delays, question_count, question_seconds, gap_seconds, finished_at, winner_user_id |
| `finale_answers` | finale_id, user_id, ordinal, choice, correct, latency_ms, received_at |
| `prize_claims` | finale_id, user_id, status (pending/paid/void), id_verified, tax_forms, note. Never documents or ID numbers |
| `prize_exclusions` | user_id, reason, created_by: people who may play the finale but not win it |
| `iap_transactions` | user_id, original_transaction_id, product_id, state |
| `anticheat_signals`, `review_queue` | per-user risk signals, and items awaiting Game Master review |
| `admins`, `admin_audit` | Game Master accounts (email), and every admin edit that isn't a ledger row |
| `topup_runs` | one row per season per month, so the monthly top-up runs once |

### Invariants (enforced in the `ledger` module, inside one DB transaction each)

1. A Key card copy (`card_instances` row) has at most one owner at a time.
2. `issued − burned ≤ cap + topups` at all times. Claims lock the `supply` row
   (`SELECT … FOR UPDATE`), so two players can never both get the last copy.
3. Every ownership change writes a `ledger` row in the same transaction. The ledger
   can rebuild ownership on its own, which allows auditing and dispute resolution.
4. A card in the `binder` zone can't be used in battle, traded or stolen. Zone
   changes are rejected while a player's Deck is frozen.

---

## 4. Server modules

All gameplay mutations are Nakama RPCs or authoritative match messages. The client
calls them and renders the results. Every sensitive RPC requires a valid **App
Attest assertion** (§7.1) and a fresh location sample where location matters.

### 4.1 `ledger` + `cards`

- `grantKeyCard(user, cardDef, via, ref)`:
  - Locks the supply row and checks availability.
  - Creates a new copy in the player's Binder (copies are never reused, so each copy's
    history is its own).
  - Writes the ledger row.
  - If the card is now sold out, marks its challenge `unavailable`.
- `consumeKeyCard(instance)`: called by the battle engine. It clears the owner,
  increments `burned`, writes the ledger row and reopens the challenge (event
  challenges reopen only when their event is live).
- `moveZone(user, item, binder|deck)`: checks Deck slots and the frozen flag.
- `tierCounts(user)`: returns the Deck's tier counts for the pre-battle view. It
  never returns card identities to another player.
- **Monthly top-up job:** the scheduler container calls it (Nakama's JS runtime has
  no cron). For each capped card with `available = 0`, it adds `topups += 5`, writes a
  ledger row and reopens the challenge. It runs at most once per season per calendar
  month (America/Chicago), so the scheduler can call it daily.
- **99th-card check:** a database trigger watches every change of owner and schedules the
  finale (§4.9).

### 4.2 `battle`: the turn-based engine

A **pure, deterministic TypeScript library** (`server/src/core/battle/engine.ts`) with
no I/O. Every battle (solo, party, remote friends, PvP) runs over RPCs with the state
stored in `game.battles` (see §4.14 and §4.16), not in a realtime match handler.
Because the engine is pure, it can be tested exhaustively and replayed from
`(seed, actions)`.

- **State:** combatants (stats: HP, MP, ATK, DEF, MAG, RES, SPD, status effects),
  each player's frozen Deck snapshot, turn queue, RNG seed and contribution counters.
- **Turn order:** an initiative queue based on SPD, recomputed after speed buffs and
  debuffs. On their turn, a player submits `attack | cast(card) | use(item) | defend
  | flee`, with a per-turn timeout. Monsters act through a simple utility-scored AI.
- **Card use:**
  - Commons are spent according to their effect.
  - **Key cards** apply their powerful `battle_effect`, then the engine emits a
    `consume` event. `game.commit_battle_multi` consumes it when the battle
    is committed.
  - Every card a participant uses is recorded in `used_items`.
- **PvP normalization:** effective level = blend(own level, opponent's level) to
  shrink the level gap. The blend factor is a tunable setting.
- **Contribution:** damage dealt + healing done + damage prevented, per participant.
- **Tactics (engine only so far):** rows, openings, elements, extra commands, charm traits,
  spirits (`core/spirits.ts`) and monster behaviors are optional fields on
  `CombatantSetup`. Classes (`core/classes.ts`) and auction rules (`core/auction.ts`) are
  pure functions too. A setup without them plays, and draws random numbers, as before, and
  stored battles still load. Going live needs a `charm` card kind, monster traits in the
  database and admin console, per-player tables for class, spirits and skills, auction tables whose bids and refunds
  go through ledger functions, and the iOS
  screens. `parseAction` accepts the new actions, and the engine refuses any that the
  setup doesn't grant.
- **When the battle ends:**
  - **PvE win:** roll loot from the monster's loot table (quantity and quality scale
    with monster tier). Each drop is assigned by contribution-weighted random choice.
  - **Party challenge or boss with a Key card reward:** the card goes to
    `party.leader`.
  - **PvP:** pick one random item from the loser's `used_items`, excluding consumed
    Key cards and Commons used up in the fight, and transfer it to the winner's
    Binder. PvP pays no XP, currency or bonus loot. Duels are one-on-one for now;
    party-vs-party PvP (each losing member loses one item) is not built yet.
  - Everything commits in **one transaction**: transfers, consumes, XP, loot and the
    battle log.
- **Starting a PvP battle:**
  - The challenger sends a request with a fresh proximity proof (§7.2).
  - The server freezes **both** Decks the moment the challenge is issued.
  - The target sees the challenger's tier counts and accepts or declines.
  - Declining or timing out unfreezes both Decks.
  - Safe zones and ghost mode block the challenge.
  - A per-pair cooldown prevents repeated challenges.
- **Remote party card:** when spent, it lets up to 2 non-present friends join that
  single match over the network. The server enforces the limit of 3 uses per user
  per day.

### 4.3 `challenges`

Challenge flow:

```
client: requestChallenge(challengeId, locationSample, attestation, partyId?)
server: eligibility checks
  ├─ inside geofence (PostGIS ST_DWithin on verified location)
  ├─ event window live (if event-gated); daylight rule
  ├─ supply available (not sold out)
  ├─ group size satisfied: all party members present (proximity proofs ≤ N min old)
  ├─ anti-cheat risk below threshold
  └─ not already completed by this user (Key cards)
→ issue session: { sessionId, bundleUrl (signed, 5-min TTL), bundleKey (per-session
  wrapped), expiresAt }
client: download → decrypt in memory → load in WKWebView via custom URL scheme
bundle: plays; calls bridge (camera, AR, motion, timers, step check-ins…)
bundle: submitAnswer(sessionId, payload)  →  server grades (answers never on client)
server: on pass → ledger.grantKeyCard(to leader or solo player) + bonus loot to all
        participants + completions rows for every participant
client: purges bundle from memory/cache
```

- **Web bundles:**
  - A static HTML/JS/asset bundle built in the private challenge repository with
    `/challenge-sdk`.
  - Stored encrypted (AES-GCM). Its key is released only inside an eligible session.
- **The native bridge** gives bundles a narrow, permissioned API:
  - `camera.capture`, `ar.session`, `motion.stream`, `haptics`, `audio`
  - `location.checkIn(step)` (verified server-side)
  - `party.broadcast` / `party.onMessage` (relayed through the Nakama party channel,
    for split-information team puzzles)
  - `timer`, `submit`
  - Bundles get **no network access** except through the bridge.
- **Native showpieces:** a few complex experiences (deep AR, 10-phone sync) are
  written in Swift and ship in the app. They are inert until the server returns a
  session containing their configuration and assets. Their code holds no answers
  and no locations.
- **Multi-step chains:** `challenge_steps` defines ordered geofenced steps. The session
  tracks progress, and each step checks in with a fresh location and attestation.
- **Personal details:** the challenge can record per-completion data in
  `completions`. The quiz uses one shared question per challenge, so this is
  optional.

### 4.4 `spawns`: monsters

- **Grid:** the play area is divided into ~150 m cells (geohash level 7). Roamer
  spawns per cell are **generated deterministically** from
  `hash(season, cell, timeBucket)`, so there's no spawn table to maintain, and every
  client near a cell sees the same monsters.
- **Modifiers:**
  - Habitats (PostGIS polygons) bias which monsters appear.
  - Time of day, current weather (pulled hourly from a weather API by a cron job) and
    live `events` add further modifiers.
- **Lairs and bosses:** fixed points with respawn timers, stored in the DB.
- **Exclusions:** any spawn point inside an `exclusion_zone` is nudged to the nearest
  legal point or dropped.
- **Visibility:** `getNearby(location)` returns only spawns within about 200 m of the
  player's *verified* location. The full spawn map is never exposed, so it can't be
  scraped.

### 4.5 `presence` + social

- **Location stream:** the client batches location samples every 15–30 s in the
  foreground and sends them with `isSimulatedBySoftware` / `isProducedByAccessory`
  flags. The server records them, enforces the speed lock and computes risk
  signals (§7.1).
- **Friends' positions:** friends and party members see each other's verified
  position, unless the player is in ghost mode (polled for now, §4.16).
- **Heat zones:** the server aggregates the last hour's samples into coarse cells
  (about 500 m) with an activity score. Cells with fewer than 3 players are hidden
  to avoid identifying anyone.
- **Nearby strangers:** discovered **only** through BLE (§7.2). The server turns a
  device's observed tokens into `(username, level)` and returns nothing else.
- **Moderation:** blocking hides both players from each other everywhere. Reports land
  in the review queue.

### 4.6 `trade`

1. Proximity proof → `openTrade(a, b)`.
2. Both players place Deck items.
3. Each confirms. Any change resets both confirmations.
4. The server, in one transaction:
   - consumes one trade card from each player
   - checks both offers are still owned and in the Deck
   - swaps everything
   - sets `trade_locked_until = now + 24h` on received Key cards
   - writes ledger rows

Currency can't appear in an offer.

### 4.7 `npc`

- **Gate:** the client opens a conversation only inside an NPC's radius, with a verified
  location.
- **Context:** the Nakama module forwards each turn to the NPC service with the
  NPC's persona and **only that NPC's knowledge sheet**. The model can't leak what it
  was never given.
- **Guardrails:**
  - A system prompt says to reveal hints in character, never to list or confirm
    other cards, and never to claim knowledge outside the sheet.
  - An output filter checks each reply against card names and secret terms *not* in
    the sheet, and regenerates or deflects if any appear.
  - A per-player daily turn limit applies to each NPC, plus a global spending
    ceiling.
  - Conversations are logged for Game Master review.
- **Model:** a fast, low-cost Claude model by default, configurable per NPC. Only the
  NPC service holds the API key.
- **Rewards:** NPCs may hand out Commons through a structured action the service
  returns (validated by the module), never by free-text claims.

### 4.8 `events`

- **Event windows:** Game Masters create them in the admin console (geofence, start,
  end). Live is computed from the clock (§4.17).
- **Postponing:** shifts the window, or marks it postponed until the date is known. Pending top-ups for that event's cards wait for
  the next live window.
- **Effect on other modules:** while an event is live, its challenges become
  eligible, spawn modifiers apply, and its geofence can be flagged as a 10-person
  challenge area.

### 4.9 `finale`

**Trigger:** a database trigger on `card_instances`, not a call from game code, so no way
of getting a card can miss it (challenge, lair, trade, PvP, admin grant). It runs at
commit: when the new owner holds 99 distinct Key card numbers (#001–#099) in a live
season, it inserts the season's one `finales` row.

- **Start:** `game.next_finale_start` gives 8:00 PM America/Chicago, the next one at least
  2 hours away, using local date math so daylight saving can't shift it.
- **Announcement:** within a minute, an in-app notification to every player: "A player has
  collected the 99th card. A special event for all players begins in X hours." The holder
  isn't named and the event isn't described; `finale_get` doesn't call it a quiz before it
  starts either. A push to locked phones needs the APNs sender, which isn't built yet.
- **Not reversible:** card losses don't matter, there is no RPC to trigger, move or cancel
  it, and a season with a pending finale can't be archived. Only a win sets `post_win`.

**The quiz runs off the clock.** This replaces the planned authoritative Nakama match: a
match lives in one server's memory, so a restart mid-quiz would have lost the prize event.
Which question is open follows from `starts_at` alone (30 s per question, then a 5 s gap;
100 questions take 58 minutes 20 seconds), and answers go straight to the database.

- **States:** `scheduled` → `armed` → `finished`. `game.finale_advance` moves it, called
  every minute by the scheduler (`admin_finale_tick`) and by any `finale_get` that finds
  it due. Only one caller at a time does the work.
- **Arming**, from 5 minutes before the start: needs all 100 questions and card #100.
  Then the questions are locked and the timings fixed on the row.
- **If it isn't ready** by its start (missing content, or the server was down), or nobody
  eligible answers anything, it moves to the next evening and is announced again. The
  server logs an error for each.
- **`finale_get`:** the open question for this player, with server times. The app calls it
  at each question's start. Choices are shuffled by an HMAC of finale, player and question
  under `CONTENT_KEY`; a plain hash could be worked out from this public code.
- **`finale_answer`** (signed request): one answer per question. The first stands, and a
  retry returns it. Time counts from when the question opened to when the request reached
  the server, with 2 s of allowance for the network. It never says whether it was right.
- **Reconnects:** just ask again. A missed question is wrong.
- **Score:** right answers, then the lowest total time. A question left out counts its
  full 30 s. Exact ties to the millisecond go by user ID.
- **Winning** is one transaction: card #100 through the ledger (`via = 'finale'`), the
  prize claim, the season to `post_win`. Players then see their own score and whether
  they won, not who won.
- **Not eligible for the prize:** `prize_exclusions` lists the owner and testers who have
  seen real content. They can play but are skipped.
- **Prize claim:** a Game Master records that ID and tax forms were checked, then marks it
  paid (final) or void (with a reason). The documents themselves are never stored here.
  The console shows the top scores with anti-cheat signals and reports.
- **iOS** (`Features/Finale/`, `Core/Finale/`):
  - The app asks `finale_get` every minute, and right after each start, question and
    scoring moment. Time left follows `serverTime`, not the phone's clock.
  - The map shows a countdown; tapping it opens the event screen. That screen opens by
    itself at the start, but never over a battle, trade or challenge, which only get a
    "Join now" bar: closing a fight could cost cards.
  - The first tap on a choice is the answer. It is sent again until the server confirms it
    or the question closes. The screen shows "Answer received", never right or wrong.
  - Players see their own result once from the map, if they took part.
  - "Remind me" sets reminders on the phone itself (10 minutes before, and at the start),
    which need no APNs. They follow the start if it moves, but only once the app has been
    opened and has seen the new time.

### 4.10 `shop` + IAP

- **Shops:** each NPC shop sells by district (PostGIS lookup of the player's verified
  location). Purchases are server transactions in currency.
- **Skins:** StoreKit 2 purchases, verified on the server with the **App Store Server
  API** plus App Store Server Notifications V2 (refunds revoke skins). Skin product
  IDs map to cosmetic `card_defs` only. Gameplay items have no IAP product.

### 4.11 `admin` API

Nakama RPCs restricted to Game Master accounts. Every mutation is written to the
ledger or an `admin_audit` table.

---

### 4.12 Phase 1 implementation notes

- **Accounts:** `game.accounts` (one row per Nakama user) is created by after-auth hooks
  for Apple and device login. Device login is refused unless `ALLOW_DEV_AUTH=true`.
- **Phone:** the SMS provider (Twilio Verify, or the console stand-in) owns the code. The
  server stores only an HMAC hash of the number (`PHONE_HASH_KEY`), enforces one account
  per number (unique index), 5 attempts per code, 10-minute expiry, 3 starts per account per
  hour and 5 per number per day. Gameplay RPCs require a verified phone.
- **App Attest:** `attest_challenge` → app `attestKey(keyId, SHA256(challenge))` →
  `attest_register` → integrity service verifies → key stored in `game.app_attest_keys`.
  Sensitive RPCs send `{ body, keyId, assertion }`. The body carries `ts` (±5 min) and a
  `nonce`. The assertion is verified by the integrity service, and the key's counter
  advances by compare-and-set, so a replay is rejected.
- **Location:** `location_report` takes up to 60 samples. Pure logic in
  `server/src/core/location.ts` computes speed (discounting GPS accuracy), applies the
  15 mph speed lock (held 60 s), and records `simulated_location`, `external_accessory`,
  `impossible_travel`, `suspicious_accuracy` and `outside_play_area` signals in
  `game.anticheat_signals`. Signals are never returned to the client.

### 4.13 Phase 2 implementation notes

- **Atomicity:** Nakama's JS runtime has no transaction API, so each ownership change is
  one call to a PL/pgSQL function (`game.grant_key_card`, `grant_stack`,
  `consume_key_card`, `consume_stack`, `move_card`, `move_stack`, `set_deck_frozen`,
  `monthly_topup`), which runs as one statement and so one transaction. Functions raise
  `GI:<code>` errors (`GI:sold_out`, `GI:deck_full`, ...) that `server/src/core/ledger.ts`
  maps to RPC errors. Other database errors reach the client only as `internal error`.
- **Constraints in the schema:** the tier follows the number (CHECK); Key cards need a
  cap and Commons can't have one; card #100 has cap 1 and is granted only with
  `via = 'finale'`; `supply` enforces `issued − burned ≤ cap + topups`; a copy has an
  owner and a zone together or neither; the ledger rejects UPDATE and DELETE. Outside a
  draft season, card number, tier, kind and slot cost are locked and cards can't be
  deleted.
- **Concurrency:** a grant locks the card's `supply` row; every Deck change locks the
  player's `players` row, so concurrent moves can't overfill the Deck.
  `server/test-db/` runs these races against real Postgres.
- **Deck slots:** each Key copy and each Common copy costs its card's `deck_slot_cost`.
  The default is 12 slots per player; growth with level arrives with progression.
- **Seasons:** at most one season is `live` or `post_win` at a time. Status only moves
  forward: draft → live → post_win → archived (draft or live may also be archived).
- **Admin access:** Game Masters sign in with email and password. Email sign-in is
  refused unless the address is in `game.admins`, and it never creates accounts. Admin
  accounts are created with the `admin_create` RPC, callable only with the runtime
  `http_key`. Season and card edits are written to `game.admin_audit`; grants and
  top-ups are in the ledger with the acting admin.
- **Scheduler:** a small container calls `admin_topup` daily with the `http_key`, and
  once at start so a missed month is caught up.
- **Player RPCs:** `inventory_get` returns only the caller's own cards and never supply
  numbers. `inventory_move` takes the attested envelope.

### 4.14 Phase 3 implementation notes

- **Solo battles over RPCs, not a realtime match:** `battle_start`, `battle_action` and
  `battle_get` load the stored state, apply one action with the pure engine and save it
  with an optimistic `version` check (`game.save_battle_turn`). Turn-based solo play
  needs no socket, survives app restarts and keeps everything inspectable in Postgres.
  Party battles and PvP (Phase 5, §4.16) use the same RPCs, with polling.
- **Starting:** the server checks the player's *verified* location (fresh, not
  speed-locked) is within `engageMeters` of the spawn or lair, then builds the player
  from their Deck. `game.start_battle` freezes the Deck in the same transaction and
  compares a Deck fingerprint taken under the player lock, so a card moved between the
  snapshot and the freeze can't enter the fight. One open battle per player.
- **Ending:** `game.commit_battle` does everything in one transaction: spends the
  cards used (Key cards return to the pool), adds XP, level, Deck slots and currency,
  grants loot and any lair Key card (skipped, not failed, if it sold out), records the
  defeat, unfreezes the Deck and closes the battle.
- **Losing or fleeing a PvE battle:** cards spent stay spent; nothing is gained.
- **Idle battles:** closed as `expired` (same as fleeing) after `battleIdleMinutes`,
  lazily when the player returns and by the scheduler every 5 minutes
  (`admin_battle_expire`).
- **Equipment:** weapons and gear in the Deck give passive bonuses; the best of each
  (by total bonus) is equipped automatically. Card effects are validated when a Game
  Master saves the card, so a bad effect can't break a battle.
- **Spawns:** roaming spawns are generated from `hash(season, cell, bucket)` with
  density, bucket length and visibility from the season settings. Inside a habitat the
  habitat's pool is used; spawns inside exclusion zones are dropped. Day/night uses
  America/Chicago local time. Event modifiers are in §4.17; weather is not built yet.
  `spawns_nearby` returns only what is within `spawnVisibleMeters` of the verified
  location; a beaten spawn disappears for that player.
- **Randomness:** each battle has a secret seed from `nk.secureRandomBytes`; loot is
  rolled from a separate stream of the same seed. Clients never see the seed.
- **Progression:** XP curve `50·(n−1)^1.6`, level cap 20 by default, +1 Deck slot every
  2 levels; XP shrinks when the player out-levels the monster by more than 2.
- **iOS:** monsters and lairs show on the map (refreshed every 20 s); the battle screen
  is SwiftUI for now (SpriteKit art comes with real sprites). A battle left open is
  reopened at launch.
- **Admin console:** Monsters (loot tables, monsters), World (habitats, exclusion zones,
  lairs, as GeoJSON) and Settings pages. Every write is audited.

### 4.15 Phase 4 implementation notes

- **Finding a challenge:** `challenges_here` lists live challenges whose start radius
  contains the player's *verified* location (at most 10), each with `canStart` and a
  player-facing reason when it can't start. Locations are never sent: a challenge only
  appears when the player is standing at it.
- **Starting:** `challenge_start` (attested) re-checks everything in order: open,
  on site, not completed, card not sold out, daylight (NOAA sunrise/sunset at the
  challenge point), group size, bundle ready, no other open session, retry wait.
  One open session per player; it expires after `time_limit_minutes`.
- **Grading** (`server/src/core/grader.ts`), kinds:
  - `answer`: salted SHA-256 of the normalized answer (NFKD, accents stripped,
    lowercase, punctuation to spaces). The console sends plaintext answers once; the
    server hashes them with a fresh salt and never returns them. Optional
    `minSeconds` rejects instant answers without counting an attempt.
  - `score`: a client-reported score with a minimum. Allowed only up to Rare.
  - `sequence`: the server generates a per-session sequence (kept in the session's
    `secret`), sent to the native module to display and graded on the repeat.
  - `steps`: passing means checking in at every chain step.
  - Tiered verification (§7.3): Legendary and Mythic need `answer`; Epic can't use
    `score`. Unknown grader shapes fail closed.
- **Chains:** `challenge_steps` holds ordered check-in points. `challenge_checkin`
  (attested) advances one step when the verified location is within that step's
  radius. Submissions before every step is done don't count as attempts.
- **Brute force:** `max_attempts` per session, then the session fails and
  `retry_minutes` must pass before starting again. Giving up (`challenge_abandon`)
  starts the same wait.
- **Passing:** `game.complete_challenge` does everything in one transaction: grants
  the Key card (skipped, not failed, if it sold out meanwhile; the completion still
  counts), bonus loot, XP, level, Deck slots and currency, records the completion
  (once per player per challenge) and closes the session.
- **Bundles:** a bundle is one self-contained HTML file built with `gi-bundle`
  (`web/challenge-sdk`), which inlines scripts, styles and images and refuses remote
  resources. The admin console encrypts it in the browser (WebCrypto AES-256-GCM,
  fresh key) and uploads ciphertext, nonce, key and plaintext SHA-256. The server
  wraps the key with `CONTENT_KEY` (`nk.aes256Encrypt`) and stores everything in
  Postgres (4 MB limit). The ciphertext and unwrapped key are returned only inside the
  session response, to the session's player. `CONTENT_KEY` must be set outside dev.
- **App host:** the app opens the bundle with CryptoKit, checks the SHA-256 and serves
  it from memory at `gi-bundle://challenge/index.html` in a `WKWebView` with a
  non-persistent data store, a content rule list that blocks every load outside the
  bundle, a Content-Security-Policy allowing only inline code and `data:` assets, and
  no navigation away. The bundle talks to the app only through the `gi` message
  handler (`{ v: 1, op, args }`): `info`, `submit`, `checkIn`, `haptic`, `close`.
  Camera, AR, motion, audio and party messaging are added to the bridge as challenges
  need them.
- **Native showpiece:** `echo`, a watch-and-repeat memory game using the `sequence`
  grader. Native modules are named in `NATIVE_MODULES` (server) with validated config.
- **Not built yet:** staff test sessions from anywhere.
- **Admin console:** a Challenges page with bundle upload and a JSON challenge editor;
  answers go in a separate box and are never shown again. Played challenges can be
  paused but not deleted.

### 4.16 Phase 5 implementation notes

- **Bluetooth tokens:** `proximity_token` hands out an 8-character base36 code valid
  for 90 s and reused for 60 s. The app advertises it as the BLE local name under the
  game's service UUID (`BLE_SERVICE_UUID`) and scans for that UUID, foreground only.
  In ghost mode there is no token, and going ghost deletes the current one.
- **Sightings:** every ~20 s the app sends what it heard to `proximity_report`
  (attested): `{ sightings: [{ token, seenAt, rssi }] }`, at most 50, newest per
  token. A sighting counts only if the token was valid at `seenAt` and belongs to
  someone else. The latest sighting per ordered pair is kept in `game.sightings`.
- **Proof (§7.2):** `togetherProblem(a, b)` returns null or the reason in the player's
  words. Both phones must have seen each other within `proofMaxAgeSeconds` (default
  180), neither may be speed locked or have a location older than that, and the
  verified positions must be within `proximityMeters` (default 50). No proof rows are
  stored: parties, trades and PvP call `requireTogether` at the moment it matters.
  UWB distance is accepted by the API but not used yet; the app sends RSSI only.
- **Nearby list:** `nearby` (and the `proximity_report` reply) returns players seen in
  either direction in the last 2 minutes: username, level, friend flag, and whether
  you are proven together (or why not). Never a position. Ghosts and blocked players
  (either direction) are left out.
- **Friends:** Nakama's built-in friend API and `user_edge`, called by the app over
  Nakama REST. `friends_positions` polls friends' last verified positions (updated
  within 15 min, not ghost) rather than streaming them over realtime; a stream can
  replace it later without changing the rules.
- **Heat zones:** `heat_zones` aggregates the last hour of real (not simulated) samples
  within 5 km of the player into ~500 m cells on request, hides cells with fewer than
  3 distinct players, and returns a level (low/medium/high) instead of a count.
- **Reports:** `report_player` (20 per day per reporter) feeds the console's Reports
  page, where a Game Master resolves each one with a note (audited).
- **Ghost:** `ghost_set`; the value is in `account_get` and survives seasons.
- **Parties:** `party_invite` (needs a proof with the invitee; starts a party with the
  caller as leader if needed), `party_join` (needs a proof with whoever invited),
  `party_decline`, `party_leave` (the leader leaving disbands it), `party_kick`, and
  `party_get` (members, whether each is with you now, open invitations, and the
  leader's running group challenge). Size is capped by `partyMaxSize` (default 6);
  `game.party_join` locks the party row so simultaneous joins can't overfill it.
  Membership lasts until someone leaves; proofs are checked again whenever the party
  does something together. Party members see each other on the map like friends.
- **Group challenges:** only the leader starts one. The party members counted are
  those whose verified location is inside the start area **and** who are proven
  together with the leader; there must be between `group_min` and `group_max` of them,
  leader included. They are stored in the session's `participants`. The leader plays
  on their phone and receives the Key card and completion. On a pass,
  `game.complete_challenge` also gives each participant bonus loot, XP and currency
  (rolled per player), once per challenge (`challenge_assists`), in the same
  transaction. Helping is not completing: a member can come back and lead the
  challenge for their own Key card. Solo challenges ignore parties.
- **Trades:** `trade_open` (proof required; not in ghost mode; the opener needs a
  trade card in their Deck; one open trade per player, enforced under both players'
  locks), `trade_offer` (replaces your side, checked against your Deck now, keeping
  one trade card back; bumps the version and clears both confirmations),
  `trade_confirm` (attested, names the version you saw; when both have confirmed,
  the proof is checked again and `game.execute_trade` runs), `trade_cancel` and
  `trade_get` (your open trade, or a given one in any state). The swap spends one trade
  card each, moves every offered item into the other player's **Binder**, trade-locks
  received Key cards for `tradeLockHours` (default 24), writes `transfer` ledger
  rows, and fails whole if anything left a Deck or a Deck is frozen. An idle trade
  expires after `tradeIdleMinutes` (default 10). Offers have no currency field.
- **Battles with more than one person:** `game.battle_participants` lists everyone in
  a battle (one active battle per player). `game.start_battle_multi` locks every
  player in id order, checks each Deck against its snapshot fingerprint and freezes
  them all; `game.commit_battle_multi` applies every member's result (spent cards,
  XP, currency, loot, Key card), the PvP item transfer, spawn/lair defeats for every
  member and the unfreeze, in one transaction. The old solo functions now call these.
  Players poll `battle_get` (every 2 s while waiting): it returns `version`,
  `turnDeadline` and the last turn's events; with `{ battleId }` it also returns a
  battle that just ended, with the caller's result. With two or more people, the
  awaited player has `battleTurnSeconds` (default 45); after that, the next request
  from anyone plays a Defend for them, so nobody can stall a fight.
- **Party battles:** `battle_start` with `withParty: true`, party leader only. It
  brings the members proven together with the leader whose verified location is
  within `engageMeters`, skipping anyone busy (in a battle or a PvP challenge).
  Victory pays XP and currency to every member who didn't flee (each against their
  own level); loot drops go to them weighted by contribution; a lair's Key card goes
  to the leader (or the first member still in the fight if the leader fled). A
  monster never takes an item.
- **PvP:** `pvp_challenge` (attested; proof required; neither player in ghost mode or
  standing in a `blocks_pvp` zone; the pair not within `pvpCooldownMinutes`, default
  60, of a fight or a declined challenge) freezes both Decks at once.
  `pvp_get` shows the pending challenge with both players' Deck tier counts (never
  cards). `pvp_accept` (attested, the challenged player; all checks run again) starts
  the fight; `pvp_cancel` declines or withdraws, and an unanswered challenge lapses
  after `pvpChallengeMinutes` (default 3). Both lapse and decline unfreeze both Decks.
  The challenger fights on the engine's "players" side and the challenged player on
  the other; `battleView` turns sides and outcome around for whoever looks, so each
  sees "players" as their own side. Levels move `pvpLevelBlendPercent` (default 50)
  of the way toward the opponent's; nobody can flee; the round limit is a draw.
  On a win, one random used item that still exists (equipment counts) moves from the
  loser's Deck to the winner's Binder (`transfer` ledger row, via `pvp`). A draw or a
  timed-out duel moves nothing else.
- **Remote party card:** a friend (mutual, not blocked) calls `remote_ready` with the
  leader's id, which lasts `remoteReadyMinutes` (default 10). `remote_get` lists the
  friends ready for you, your remote party cards in the Deck and uses left. The leader
  passes `remote: [userId]` (at most 2) to `battle_start`; `start_battle_multi`
  consumes each offer, spends one card from the Deck and enforces
  `remotePartyPerDay` (default 3) in any 24 hours. Remote friends need no location.

## 5. iOS client

- **Architecture:** SwiftUI + `@Observable` view-models per feature, a thin
  `GameClient` over the Nakama Swift SDK, and async/await throughout. The client keeps
  **no authoritative state**: it caches server snapshots and re-fetches after every
  mutation.
- **Map:**
  - A Mapbox `MapView` with a custom style: stylized Baton Rouge, game palette,
    landmark icons.
  - The avatar is an annotation driven by CoreLocation.
  - Spawns, NPCs, shops and heat zones are separate layers, each refreshed from
    `getNearby`.
- **Battle:**
  - With other people in the fight, the battle screen shows allies, whose turn it is
    and their time left, and polls `battle_get`. The map watches `pvp_get` every 5 s
    and opens any battle the player was pulled into (an accepted challenge, the
    leader's party battle, a friend's battle joined remotely).
  - A `SKScene` hosted in `SpriteView`. The client sends intents and animates the
    server's resolved event stream: damage numbers, status effects, consumes.
  - The client never computes outcomes.
- **Challenge host:**
  - A `WKWebView` with a custom `WKURLSchemeHandler` that serves the decrypted bundle
    from memory.
  - A `WKScriptMessageHandlerWithReply` bridge exposes the permissioned API.
  - Navigation away from the bundle's own scheme is blocked.
- **Location:** When In Use authorization by default, with a Significant Change
  fallback. Location runs only in the foreground in v1: no background tracking.
  - **Speed lock:** above about 15 mph, the UI locks and actions are refused on the
    server.
- **Proximity:** CoreBluetooth advertises and scans for rotating tokens.
  NearbyInteraction (UWB) gives precise distance between supported iPhones during
  trades, PvP and party formation.
- **Integrity:** an App Attest key is generated at first launch and attested once
  with the server. Sensitive RPCs carry an assertion over the request payload.
- **Offline:** read-only. Players can view the Binder and Deck and the cached map.
  Every action requires connectivity.
- **Push:** APNs, through Nakama notifications plus an APNs sender, for the finale
  countdown, trade and party invites, event starts and monthly top-ups.

### 4.17 Phase 6 implementation notes

- **Events:** whether an event is live is computed from its window (`game.event_live`),
  never stored, so nothing has to flip it on time. `postponed` and `cancelled` override
  the window. The next occurrence is the same row with a new window, which keeps its
  challenges linked.
- **What a live event changes:**
  - Challenges with its `event_id` exist only while it is live. They are missing from
    `challenges_here`, not shown as locked. A session already started may finish.
  - `spawn_bonus` extra monsters per cell from `spawn_pool`, inside its area. They have
    their own random stream and ids, so an event never moves the usual spawns.
  - `party_max_size` raises the party limit for a leader standing inside the area.
- **Event cards and top-ups** need no special case: copies are added monthly as usual,
  but can only be claimed while the challenge exists.
- **What players see:** `spawns_nearby` names the live events the player is standing in.
  Upcoming events are never announced by the server.
- **Shops:** `shops_here` and `shop_trade` (attested) use the verified location against
  the shop's district polygon. `game.shop_trade` moves the card and the currency in one
  transaction, writes the ledger row, and records the currency side in `shop_trades`.
  - Commons only. Bought cards arrive in the Binder and sold cards leave it, so shops
    never touch a frozen Deck or an open trade.
  - The player sends the price they saw; a different price is a conflict, not a surprise.
  - Skins can't be sold to a shop: real money must never turn into currency.
  - No shop may buy a card for more than any shop of the season sells it.
- **Partners** aren't per season: a site keeps its login and code across seasons, and its
  challenges carry the season. Active nonprofit sites are PvP safe zones automatically.
- **Staff code:** six digits, new every 60 s, HMAC-SHA-256 of the time step. The server
  computes it and the portal only ever receives the current code, so a lost tablet leaks
  one code, not the secret. The previous code is also accepted, for typing time.
- **Using it:** a challenge with a `partner_id` needs `staffCode` in every submission, on
  top of its grader, and the player must still be within the partner's radius. Grader kind
  `staff` makes the code the whole check (staff confirm a donation) and is allowed for
  every tier. A wrong code uses up an attempt; a missing one doesn't.
- **Capacity:** `game.open_challenge_session` counts running and passed sessions in the
  current slot while holding the partner's row, so simultaneous starts can't exceed the
  cap. Failed, abandoned and timed-out tries give their place back.
- **Portal logins** are Nakama email accounts linked to a partner. They are neither
  players nor Game Masters. Replacing or removing a login deletes the old account, which
  signs its devices out.
- **Characters (NPCs):** `npcs_nearby` lists active ones within the spawn view distance;
  `npc_talk` (attested) needs the player inside the character's radius.
  - The turn is reserved in the database *before* the model is called
    (`game.npc_reserve_turn`), so parallel requests can't slip past the daily limit or the
    season's `npcDailyTokens` ceiling. One message at a time per player. If the service
    fails, the turn is given back.
  - `services/npc` makes one Claude call per reply and gets back structured output: what
    to say, and whether to hand over the gift. It is sent the persona, the hints and the
    last few exchanges, and nothing that identifies the player.
  - The module also sends the names of Key cards and challenges *not* on the sheet. The
    service uses them only to check the reply: a match is redrafted once, then replaced
    with a stock line. The model never sees them.
  - A gift is one Common, at most once per player, granted by `game.npc_finish_turn`. The
    worst a clever player can do is talk their way into it early.
  - The console tests a character from anywhere (logged, counted, grants nothing) and
    shows transcripts. Transcripts are deleted with the account or the character; they
    have no other expiry yet.
- **Running the NPC service:** `NPC_BACKEND=claude` needs `ANTHROPIC_API_KEY` and
  `NPC_MODELS` (allowed model IDs, default first; a character may pick another from the
  list). `NPC_BACKEND=stand-in` writes canned replies and only starts with `GI_ENV=dev`.
  Nakama needs `NPC_URL`, `NPC_TOKEN` and `socket.write_timeout_ms` of 30000, since its
  default would cut off a slow reply.
- **iOS:**
  - Live events show as labels at the top of the map, from `spawns_nearby`.
  - The shop button appears only while `shops_here` returns a shop (polled every 30 s).
    A trade sends the price on screen, and every trade, refused or not, reloads the shop.
  - Characters are map markers (`npcs_nearby`, every 20 s). The chat says it is an AI and
    that staff can read it. Conversations are kept in memory only. `npc_talk` waits up to
    40 s, longer than the server's own limit, and a failed message is given back.
  - Staff code: `echo`, `steps` and `staff` challenges ask for it natively, last, because
    it changes every minute. Web bundles ask for it themselves and pass `staffCode`.
- **Weather modifiers** for spawns are still not built.

---

## 6. Web apps

### Admin console (Game Masters)

- **Seasons:** create, set live, reset.
- **Card editor:** tier, cap, battle effect, art.
- **Challenge editor:** geofence drawing on a map, steps, group size, event link,
  bundle upload (encrypted on upload), grader config, test session from any
  location (staff override, logged).
- **Event scheduler:** windows, postponement.
- **Quiz editor:** one question per Key card, plus Q100. Locked from 5 minutes before the
  finale until it is over.
- **NPC editor:** persona, knowledge sheet, location, limits.
- **Monsters, habitats, lairs and loot tables.**
- **Shops and districts.**
- **Exclusion zones:** imported from OpenStreetMap (roads, water) and edited by hand.
- **Live dashboards:** supply levels, active players, the review queue (anti-cheat
  flags, reports) and the ledger viewer per user.
- **Finale:** status and readiness only (no manual trigger), top scores, the prize claim
  and the list of people who can't win.

### Partner Portal

- A partner signs in and gets a **rotating 6-digit code** (TOTP, 60 s) to show on a
  tablet or phone.
- Players enter the code inside the challenge. The server validates it against the
  partner's secret along with the player's geofence.
- **Capacity limits:** nonprofits can cap completions per time slot so no partner is
  overwhelmed.

---

## 7. Trust and anti-cheat

### 7.1 Location integrity (every challenge, battle and spawn interaction)

- **App Attest:** requests must come from a genuine copy of the app on a real
  device. Jailbroken or modified clients fail attestation.
- **Simulation flags:** `CLLocationSourceInformation.isSimulatedBySoftware` and
  `isProducedByAccessory` are recorded on every sample.
- **Impossible travel:** speed between consecutive samples is checked against a
  plausibility model.
- **Accuracy anomalies:** suspiciously perfect accuracy values, or a sudden jump to a
  geofence centroid, raise a flag.
- **Risk score:** each user gets a rolling score. High risk blocks Key card actions and
  sends the case to the **review queue**. Players are never auto-banned.

### 7.2 Proximity proofs (PvP, trades, party formation, group challenges)

1. The server issues each device a short-lived rotating BLE token (~60 s).
2. Devices advertise their own token and report the tokens they observe, with RSSI
   and, where available, UWB distance (UWB isn't used yet; see §4.16).
3. A proof is valid only when **both** devices reported each other within the same
   window **and** their verified GPS positions fall within about 50 m.
4. Proofs expire after a few minutes. Group challenges need a fresh proof from every
   member.

### 7.3 Tiered challenge verification

- **Rare and Epic:** geofence + attestation + location integrity.
- **Legendary and Mythic:** the same, plus a puzzle input only obtainable on site, and
  partner TOTP codes where a business or nonprofit is involved.
- **Group challenges:** proximity proofs for every participant.

### 7.4 Economy integrity

- **Multi-account detection:** one phone number per account, plus server-side
  analysis of App Attest key and device reuse.
- **Collusion signals:** repeated trades or PvP losses between the same pair,
  one-directional value flow, and new accounts feeding an older one. Flagged cases go
  to review before any finale payout.
- **Audit trail:** the ledger gives a complete history for prize-claim review.

---

## 8. Secrecy model

The no-guide rule is protected by architecture, not obscurity:

| Secret | Where it lives | How it reaches a player |
|---|---|---|
| Card identities and art | DB | Only cards the player owns, and their tier counts |
| Challenge locations | DB (geofences) | Never sent. The client learns about a challenge when it is standing in an eligible spot and asks |
| Challenge content | Encrypted bundles in private storage; source in a private repo | Signed URL + per-session key, only when eligible; purged after |
| Challenge answers | Server grader config (hashed where possible) | Never |
| Quiz questions | DB, encrypted at rest | One at a time, each only while it is open in the live finale |
| NPC knowledge | DB, per NPC | Only that NPC's sheet, only to the model, only inside its radius |
| Spawn map | Derived on the server | Only within about 200 m of a verified location |

The app binary and this public repository contain **only engines, never content**.

---

## 9. Infrastructure and operations

- **Environments:** `dev` (local Docker Compose: Nakama + Postgres/PostGIS + NPC
  service), `beta` (TestFlight, throwaway content) and `prod`.
- **Prod v1:**
  - One container host running Nakama and the NPC service, plus managed Postgres with
    PostGIS and daily backups with point-in-time recovery.
  - Object storage for bundles and art.
  - A CDN for card art and map style assets only. Challenge bundles are never cached
    publicly.
  - **Scaling path:** a bigger instance first. Nakama clusters later if ever needed.
- **Secrets:** environment-injected. These include the Claude API key, App Store
  keys, the APNs key and `CONTENT_KEY` (wraps per-bundle keys and partner secrets, and
  encrypts quiz questions). Losing `CONTENT_KEY` loses all three: back it up.
- **Observability:** Nakama metrics (Prometheus), structured logs, an error tracker on
  the client, and alerts on RPC error rates and finale health.
- **Finale readiness:** `npm run load:finale` plays 300 clients through a full
  100-question finale, about ten times faster than real. It runs against the local stack
  only, before launch and before any expected finale. CI runs a short version.
- **CI:**
  - TypeScript type-check, lint and unit tests for the server modules (mainly the
    battle engine, ledger invariants and finale scheduling).
  - Swift build and tests on a macOS runner.
  - Migrations are applied in CI against an ephemeral Postgres.

---

## 10. Build plan

There is no pilot season. These are build phases toward a single full launch to
friends and family. Content authoring (100 custom challenges, quiz questions, NPCs,
monsters) runs **in parallel from Phase 3 on** and is the long pole.

| Phase | Deliverable |
|---|---|
| 0. Foundations | Monorepo, Docker Compose dev stack, Nakama TS module build, migrations, CI |
| 1. Identity and map | Sign in with Apple + phone verification, App Attest, location pipeline + speed lock, Mapbox stylized map with avatar |
| 2. Cards and ledger | Card defs, supply, ledger invariants, Binder/Deck, admin console skeleton (seasons, cards) |
| 3. Battle (PvE) | Pure battle engine + tests, RPC-driven solo battles with atomic commit, battle screen, monsters/spawns/habitats/exclusions/lairs, loot, progression, per-season settings |
| 4. Challenges | Challenge sessions, encrypted bundles, WKWebView host + bridge, `challenge-sdk`, grader, chains, admin challenge editor, first native showpiece |
| 5. Social | Proximity proofs (BLE + UWB), parties, nearby list, friends' positions, heat zones, ghost mode, block/report, trading, PvP, remote party card |
| 6. World | AI NPC service + editor, events scheduler, Partner Portal + TOTP, shops by district |
| 7. Finale | Trigger + scheduling, live quiz, scoring, prize-claim flow, load test |
| 8. Monetization | StoreKit 2 skins, server verification, refund handling |
| 9. Hardening | Anti-cheat signals + review queue, collusion detection, backups and restore drill, observability |
| 10. QA | Closed technical beta (throwaway content, full systems, mock finale). On-site walkthroughs of every real challenge by prize-ineligible testers |
| 11. Launch | Load real season content, legal docs live, invite friends and family |

## 11. Before launch (non-technical)

- A lawyer reviews the official rules, terms of service and waiver, the
  no-purchase-necessary structure, the prize and tax handling, and the 18+
  restriction.
- Partner agreements with nonprofits and retailers: hosting, staff codes, capacity.
- Mapbox and Claude API account setup, Apple Developer Program enrollment, App Store
  listing using original branding only.
