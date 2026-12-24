# Game Design Decisions

The rules of the game as settled in the design interview. This file holds the
**mechanics only**. It never holds what a specific card is, where a challenge is,
how a challenge is solved, or any quiz question or answer. That content lives only
in the admin console (see [ARCHITECTURE.md](ARCHITECTURE.md#8-secrecy-model)). This
repository is public.

Working names are placeholders: the game title, "Key cards" and the spell and item
names are all still to be decided. The theme is original and set in Baton Rouge.
The mechanics are inspired by the Greed Island arc, but no names, characters or art
from Hunter x Hunter appear anywhere.

---

## 1. Launch and seasons

- **Launch:** the full game is built, then released quietly to friends and family.
  It grows by word of mouth, with no marketing push. The expected scale is dozens to
  a few hundred players.
- **Pre-launch QA:**
  - A closed technical beta on TestFlight with throwaway test content. It is wiped
    before launch.
  - Every real challenge is walked on site by people who are not eligible for the
    prize.
- **Seasons:** open-ended. A season ends when the owner decides to reset it with
  new content. Every card, challenge and quiz question is scoped to a season.
- **After a winner:** play continues, but no further prize is awarded.

## 2. Players

- 18+ only. One account per person: Sign in with Apple plus a verified phone number.
- Before payout, the winner must pass ID verification and complete tax forms.
  Multi-accounting voids the prize.

## 3. Cards

### Key cards (#001–#100): the 100 needed to win

| Numbers | Tier | Supply |
|---|---|---|
| #001–010 | Mythic | Low cap |
| #011–020 | Legendary | Medium cap |
| #021–050 | Epic | Cap in the thousands |
| #051–100 | Rare | Cap in the thousands |

- Exact cap numbers are admin settings.
- **Sold out:** when every copy of a capped card is claimed, its challenge becomes
  unavailable.
- **Monthly top-up:** each month, every sold-out card gets **5 new copies**, and its
  challenge reopens until they are claimed.
- **Power:** Key cards are the most powerful cards in battle.
- **Used in battle:** a Key card used in battle is **consumed**. It leaves the owner,
  its supply goes back up by one, and its challenge reopens.
- **Rarity and difficulty:** the rarer the card, the harder its challenge.

### Common cards (everything outside the 100)

Unlimited supply. They cover spells, utilities, weapons and gear, health and food,
currency, skins, **trade cards** (spent to trade) and **remote party cards** (add
remote players to one battle).

## 4. Binder and Deck

- **Binder:** void storage. Anything in the Binder can't be used and can't be stolen.
- **Deck:** what you carry on your person. Only Deck items can be used in battle or
  traded, and they can be lost.
- **Every card has a card face:** its name, a picture, its type, what it does in plain
  words, and its rarity. Key cards also show their slot number; Commons have none. The
  frame color shows the type, and Key card frames show the rarity. Frames and art are our
  own. Players browse the Binder and Deck as card pictures, tap one to see it large, and
  swipe through the rest. In the simulator, not in the iPhone app yet.
- **Numbered slots:** the Binder has a slot for each of the 100 Key cards, nine to a page,
  with #100 alone on the last page. An owned card shows in full color. One the player has
  seen but doesn't own is grayed out, and can still be read. One they've never seen is a
  blank slot with only its number. A card counts as seen once the player has owned it,
  been offered it in a trade, or had it played in their battle. The server decides what a
  player has seen, and never sends the app anything about an unseen card.
- **Deck slots:** the Deck has a slot limit that grows with level.
- **Frozen Deck:** the Deck freezes when a battle challenge is issued and stays frozen
  until the battle ends.
- **Pre-battle view:** before accepting a challenge, each player sees the other's
  card count **by tier** (for example, "2 Mythic · 1 Legendary · 4 Epic · 9 Common"),
  never the specific cards.

## 5. Character progression

- Levels and XP, plus gear.
- **Open classes:** Fighter, Mage, Healer and Scout. A class only adds bonuses: a Mage's
  damage spells hit harder, a Fighter's attacks do. **Nothing is exclusive.** Every
  class can use every card, spell, weapon and skill. **Changing class is a big
  decision:** the first choice is free, and each change uses up a re-class item.
  Everyone starts with one, for when they know the game better. After that it is
  expensive to buy (500 coins in the simulator, one a day). It can't be sold or traded,
  so the free one has no cash value. In the engine and simulator, not live yet.
- **No permanent stat bonuses** beyond levels, so late joiners aren't left behind.
- Levels have a low per-season cap.
- In PvP, levels are scaled toward even, so gear and tactics decide fights, not
  grinding time.
- The game is mainly about exploring the city. Combat supports exploration.

## 6. Battles

- Turn-based, party-based JRPG combat:
  - A speed stat sets turn order.
  - Players attack, cast spells, use items and defend.
  - Battles include status effects and an HP/MP-style resource economy.
  - **Damage carries over** from one monster fight to the next, whether the player wins,
    loses or flees. Food and potions restore it on the map or in battle. At zero health a
    player is knocked out and can't fight monsters until they eat or drink. MP refills for
    each fight.
  - PvP duels start both players at full health and don't change their health on the map.
  - Every spell, item and monster has an original name.
- **Opponents:** monsters on the map, or other players.
- **PvP:** players must be physically near each other, and both must consent.
  - Challenging freezes both Decks until the challenge is answered or lapses. The
    challenged player sees only how many cards of each tier the challenger carries.
  - Nobody can flee a duel. A duel that reaches the round limit is a draw.
  - The same two players can't fight again (or re-challenge after a refusal) for a
    while.
  - A turn not taken in time counts as Defend, in any battle with more than one
    person.
- **Losing a PvP battle:** **one random item from the items the loser used in that
  battle** goes to the winner. Equipment carried into the fight counts as used. A
  draw moves nothing.
  - PvP pays no XP, currency or bonus loot, so friends can't farm each other.
  - Stronger cards bring higher risk.
  - Key cards used in the fight were consumed (see §3), so they are never in the
    steal pool.
- **Monster battles:** the Deck freezes for the fight. Losing or fleeing gains
  nothing, and cards used stay spent, but a monster never takes an item. Bosses can't
  be fled from. A beaten monster disappears for that player; a lair can be beaten
  again after its respawn time. Level cap, Deck slot growth and spawn density are
  per-season settings.
- **Party battles:**
  - The leader starts them; members standing there with the leader fight too.
  - Against another party (PvP), every losing member loses one of their own used
    items. Against monsters, nobody loses an item.
  - The party leader, the person who formed the party, receives the Key card reward.
  - Every member who didn't flee gets XP and currency for a win.
- **Bonus loot:** every win (battle or challenge) generates bonus loot.
  - Stronger opponents drop more items, and better ones.
  - Loot is handed out randomly, weighted by contribution: damage dealt, healing done
    and damage prevented all count.

### Tactics (being tried in the simulator)

The battle rules below are in the engine, tested, and playable in the simulator. They are
**not in the live game yet**: the database, admin console and iOS app don't know about
them, so today's server battles play as before. Every choice is a menu tap. Nothing needs
timing or button sequences.

- **Rows:** in the back row, physical hits do half damage both ways. Ranged weapons ignore
  this for the attacker. Changing rows takes a turn.
- **Openings:** a fight can start with the players striking first, being ambushed (rows
  reversed) or being surrounded (no safe back row). Never against a boss.
- **Elements:** fire, frost, storm, water, wind, earth, light, shadow. A monster can be
  weak to, resist, ignore or absorb each one. What a player finds out is remembered.
- **More conditions:** guard, ward, haste, slow, sleep, confusion, rage, blind, dodge,
  mirror (sends a spell back), doom (a countdown), second wind (get up once).
- **Commands:** charge (skip turns for one bigger attack), take (grab an item from a
  monster, kept only on a win), surge (a gauge that fills in fights and carries over).
  Badly hurt fighters have a small chance of one finishing blow per fight.
- **Charms:** a player wears two. They change rules, not numbers: striking back, half-cost
  spells, protection from conditions, covering a friend, swallowing a spell for MP,
  repeating the last spell.
- **Spirits:** found around the city. One travels with a player. It can be called once per
  fight, gives a small bonus while it's there, and teaches its skills as fights are won.
- **Skills:** learned from spirits or by seeing a monster use them. Four can be ready at
  once. They are never spent, stolen or traded. One skill changes with the place: near
  water, in wild areas, or in town.
- **Weapons with a twist:** ranged, double hits, stronger at high or low health, and a
  tarnished weapon that turns great after five wins.
- **Monster behavior:** bracing (don't hit it now), counterattacks, moving weaknesses, a
  last act on defeat, undead that healing hurts, ones that fall when their MP runs out,
  and leaders protected by their group.
- **On the map:** treasure chests (some bite), a **roaming boss** that leaves after a few
  rounds and keeps its wounds, and **three great beasts** across the city with a reward
  for beating all three.
- **Auto-battle:** plays simple turns, and never spends an item or a Key card.
- **Monster items:** one keeps ordinary monsters away for 10 minutes, another draws them in.
  Using one replaces the other. Bosses and lairs ignore both.
- **Duels** use cards, equipment, class, rows and charging only. **Charms, spirits and
  skills don't count.**
- **Battles stay turn-based.** Time never runs while someone chooses, apart from the
  existing turn limit when several people are fighting.

Ideas kept for challenges, not built: groups in different places opening the way for each
other, holding a line against waves, performing a scene from memory, questioning many
people against the clock, and a puzzle where some witnesses lie.

## 7. Parties

- **Size:** 2–6 players. Special events and certain hard challenges require 10.
- **Forming:** parties form **in person only**, proven by device proximity. The
  person who forms the party is its leader and the only one who can invite. If the
  leader leaves, the party breaks up.
- **Group challenges:** the leader starts them, with enough members standing at the
  challenge with them. The leader receives the Key card. Every member there gets
  bonus loot, the first time they help with that challenge. Helping doesn't count as
  completing it: a member can come back and lead it for their own Key card.
- **Remote party card:** adds up to **2 remote players** to **one battle**.
  - A player can use it at most **3 times per day**.
  - Remote players join battles only, never challenges.
  - A friend first offers to join that leader's next battle; nobody is pulled in
    remotely without saying yes.

## 8. Trading

- In person only (proximity verified). Both players spend a trade card.
- Only Deck items can be traded. The swap is all-or-nothing on the server, after both
  players confirm.
- A received Key card can't be traded again for 24 hours.
- Currency **cannot** be traded or transferred between players.

## 9. Map and monsters

- **Moving around the map means physically moving around the city.** The player's
  position always comes from the phone's GPS. There is no tap-to-walk, joystick, fast
  travel or teleport, and no card or item may add one.
  - Turning, tilting and zooming the camera are fine. They never change where the
    player is.
  - The features that work from anywhere are the remote party card (section 7) and the
    finale (section 14). Neither moves the player on the map.
  - The browser simulator's tap-to-walk and travel controls are for testing only.
- Pokémon Go-style play: an avatar moves across a stylized Baton Rouge map.
- **Monster types:**
  - **Roamers** spawn near players.
  - **Habitat types** are tied to real terrain and neighborhoods.
  - **Landmark bosses** require a party (until parties exist, lairs can be fought
    solo).
- **Visibility:** monsters show only within about 200 m.
- **Dynamic spawns:** spawns change with time of day, weather and city events.
- **Exclusions:** nothing spawns on roads, water or private property, or in unsafe
  zones.

### Places

Game Masters choose which real places appear on the map, so it isn't flooded. Landmarks and
well-known spots come first: parks, monuments, museums, plazas, theaters and stadiums. A
place that isn't chosen doesn't show at all. Every place works only when the player is
standing near it.

**Any place can be any building.** The kind doesn't have to match what is really there. It
is picked to keep the map balanced.

| Building | What it does | Share of places |
|---|---|---|
| Tavern | Free food that restores health | About 38% |
| Apothecary | Free healing potions, stronger than food | About 22% |
| Curio Shop (working name) | Buys and sells Common cards | About 18% |
| Blacksmith | Sells and upgrades weapons | About 11% |
| Armory | Sells and upgrades armor | About 11% |

- **Spacing:** places sit at least 80 m apart. They are closer together where people walk
  (downtown, the university, City Park) and farther apart elsewhere. No part of town should
  be without a free stop nearby.
- **Free stops:** taverns and apothecaries have a coin to spin. Each player can spin each
  stop once every **15 minutes**. Items go to the Binder.
- Free food and potions can't be sold to shops, so stops can't be farmed for currency.
- **Upgrades** turn one weapon or armor card into its next version, for currency plus
  materials that monsters drop.
- Only the best weapon and the best armor in the Deck count in a fight.
- **Status:** tried out in the simulator. The server still has district-wide shops, with no
  carried damage, stops, single-building shops or upgrades yet.

## 10. Player visibility and safety

- **Friends and party members** see each other's exact position.
- **Strangers** appear only in a short-range Bluetooth "nearby" list, showing username
  and level. They never appear as a map dot.
- **Heat zones** on the map show general activity.
- **Ghost mode** is always available. A hidden player vanishes from friends' maps and
  from everyone's nearby list, and their phone stops broadcasting over Bluetooth.
  While hidden, a player can't start PvP or trades.
- **Key card counts are never public.**
- **Block and report** are available everywhere. Blocking hides both players from each
  other: nearby lists, friends' maps, parties, trades and battles. Reports go to the
  Game Masters, and the reported player isn't told who sent them.
- **Safe zones:** PvP is disabled at nonprofit partner sites, schools, hospitals and
  places of worship.
- **Speed lock:** no gameplay above roughly 15 mph.
- Some challenges are daylight-only.
- No challenge requires entering a dangerous place, such as a parade route, a road,
  water, or the levee crown at night.

## 11. Challenges

- **All 100 Key challenges are custom and unique.** No reused templates.
- Most challenges are physical and on site, spread across local retailers and
  landmarks.
- **Mini-game styles include:**
  - On-site riddles
  - Multi-location scavenger hunts
  - AR finds
  - Photo matching
  - Rhythm, logic, memory and trivia games
  - Team puzzles with split information
  - Synchronized actions and relays
  - Boss fights
  - Event-specific games
- About **70 solo and 30 group** Key challenges, with group challenges weighted
  toward the higher tiers.
- **Fixed requirements:** requirements never scale with player count. Solo content
  is broad enough to keep anyone busy, and group content drives organic growth.
- **No purchase:** no Key card challenge ever requires a purchase. Partner businesses
  may offer purchase-triggered **Common** rewards.
- **Event challenges:** event-gated challenges exist **only while the event is
  live**. At any other time, those cards can only be gotten by trade or battle.
  - A Game Master schedules every event window by hand.
  - Monthly top-ups for sold-out event cards become claimable at the event's next
    occurrence.
- **Nonprofit challenges:** 5 Key cards are in-kind donation challenges with local
  nonprofits. 3 are defined in admin content, and 2 are still to be decided.
- **Playing a challenge:**
  - A challenge shows up only when the player is standing at it.
  - One challenge at a time, with a time limit set per challenge.
  - Each try has a limited number of attempts. Running out, or giving up, means a wait
    (set per challenge) before trying again.
  - Multi-location challenges need a check-in at every stop, in order.
  - Each challenge can be completed once per player. If its card sells out while the
    player is solving it, the completion still counts and bonus rewards are still
    given, but no card.

## 12. Information: the no-guide rule

- The game never shows a list of cards or a guide to getting them.
- Players learn through other players and through NPCs:
  - **AI NPCs** are pinned to real locations. Each has a strict knowledge sheet
    holding only hints.
    A character may give each player one small gift of Commons, never a Key card. Each
    player gets a limited number of messages per character per day.
  - **Human NPCs** are partner staff.
- No information is for sale. There is no global in-app chat.

## 13. Economy

- **Earning currency:** monsters, challenges and selling items to NPCs.
- **Spending currency:** neighborhood NPC shops (each district stocks different
  items) and skins.
- **Shops deal only in Commons.** They never buy or sell Key cards, and never buy skins.
  A shop can limit how many of an item one player buys per day.
- **Auction house:** the game itself sells rare Commons to the highest bidder, so the
  coins leave the economy and never pass between players. Never Key cards. A bid is held
  when placed and returned in full when outbid. Each bid must beat the last by 10% (at
  least 5 coins). A bid in the last minute adds a minute, up to 10 in all. Bidding is in
  person, at the auction house. In the simulator, not live yet.
- **No betting:** no staked items, no wagers and no slot-style attacks.
- **Real money:** buys **cosmetics only**, through Apple in-app purchase. It never
  buys anything that affects winning.

## 14. The finale

1. A player collects their 99th Key card.
2. Every player gets a notification: "A player has collected the 99th card. A special
   event for all players begins in X hours." The notification doesn't say what the
   event is.
3. **Start time:** the event starts at **8:00 PM America/Chicago**, the next such time
   at least **2 hours** away. For example, a 99th card at 4 PM gives a 4-hour
   countdown, and one at 7:30 PM rolls to tomorrow at 8 PM.
4. Once triggered, the event can't be cancelled, even if the holder loses cards.
5. **Anyone can win.** The quiz has 100 multiple-choice questions, **30 seconds**
   each:
   - Questions 1–99: one question per Key card challenge, the same for every player.
   - Question 100: a special question set by the owner. It is stored only in the
     admin console.
   - Answer choices are shuffled per player.
6. **Winner:** the highest score takes card #100 and the cash prize. If scores tie,
   the fastest total answer time wins, and an unanswered question counts its full time.
7. If the quiz can't start on time (the server is down, or questions are missing), it
   moves to the next evening at 8:00 PM and players are told again.
8. The owner, and testers who have seen real content, can play but can't win.

## 15. Legal guardrails (review with a lawyer before launch)

- Free to play. No purchase is necessary to win, and Key cards are never sold.
- Real-money purchases are cosmetic only.
- Official contest rules, terms of service and a liability waiver.
- 18+ only. Tax reporting applies to the prize.
- Original IP only.

## Still open

- The game title, the Key card term, and names for spells, items and monsters.
- Nonprofit Key cards #4 and #5.
- The prize amount and how it's funded.
- Launch dates.
- Which tactics (§6) go live, and when.
- Class bonus sizes, and how often the auction house opens and what it sells.
- Exact cap numbers, Deck slot counts, the level cap and the cooldown values.
