# Greed Island (working title)

A real-world, location-based collectible card RPG for iOS, played around Baton Rouge.
Players explore the city, clear custom on-site challenges, fight turn-based battles,
and trade to collect 100 Key cards. When one player holds 99, a live citywide finale
decides who wins.

- [Game design decisions](docs/GAME_DESIGN.md)
- [Architecture](docs/ARCHITECTURE.md)

This repository is public and contains engines and documentation only. Card
identities, challenge content and quiz questions are never committed here.

## Repository layout

| Path                 | What                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `server/`            | Nakama TypeScript runtime modules (all authoritative game logic)                           |
| `server/migrations/` | SQL migrations for the `game` schema ([dbmate](https://github.com/amacneil/dbmate) format) |
| `ios/`               | SwiftUI app. The Xcode project is generated from `ios/project.yml` by XcodeGen             |
| `web/admin/`         | Game Master console (Vite + React)                                                         |
| `web/challenge-sdk/` | Bridge library, mock bridge and `gi-bundle` builder for web challenge bundles              |
| `deploy/nakama/`     | Nakama configuration (local dev)                                                           |
| `scripts/`           | Dev and CI helper scripts                                                                  |

## Local development

Requirements: Node 22+, Docker. For the iOS app: a Mac with Xcode 16+ and
`brew install xcodegen`.

```sh
npm ci                # install server tooling
npm run dev:up        # build modules, start Postgres/PostGIS, run migrations, start Nakama
npm run smoke         # call the healthcheck RPC: expects {"ok":true,...,"db":"ok"}
npm run e2e           # sign in, verify a phone, locations, cards, admin, battles, challenges, presence, parties, trades, PvP and party battles (dev mode)
npm run test:db       # ledger, battle and challenge functions against Postgres, incl. concurrency
npm run e2e:finale    # a short finale: trigger, quiz, winner, prize claim
npm run load:finale   # the same with 300 players and 100 questions (about 6 minutes)
npm run e2e:strict    # App Attest end to end with a throwaway CA (restarts the stack)
npm run dev:logs      # follow Nakama logs
npm run dev:down      # stop (keeps data); dev:reset also wipes the database
```

After changing server code, run `npm run build && docker compose restart nakama`.

Nakama's developer console is at http://127.0.0.1:7351 (dev credentials `admin` /
`password`, set in `deploy/nakama/local.yml`; dev-only values).

### Admin console

```sh
# Create a Game Master account (server-to-server, dev http_key):
curl -s -H 'Content-Type: application/json' \
  -d '{"email":"gm@example.com","password":"at-least-12-chars"}' \
  'http://127.0.0.1:7350/v2/rpc/admin_create?http_key=defaulthttpkey&unwrap'
npm run admin:dev     # http://127.0.0.1:5173, proxies /v2 to the local Nakama
```

The console covers seasons, the card editor with live supply, challenges and their
encrypted bundles, monsters and loot tables,
the world (habitats, exclusion zones and lairs as GeoJSON), per-season settings, player
lookup with grants, player reports, the quiz editor, the finale and its prize claim, and the ledger viewer. The `scheduler` container runs the monthly
supply top-up, closes idle battles every 5 minutes and checks the finale every minute.

To see monsters while developing, create a roaming monster (Monsters page) and raise
"Spawns per cell" in Settings; spawns appear around your reported location.

### Web challenge bundles

Real bundles live outside this public repo. Write a page that imports
`@greed-island/challenge-sdk` (see `web/challenge-sdk/example/`, placeholder content), then:

```sh
node web/challenge-sdk/bin/gi-bundle.mjs page.html --mock   # page.dev.html: runs in a desktop browser
node web/challenge-sdk/bin/gi-bundle.mjs page.html          # page.bundle.html: upload this one
```

The `--mock` build grades locally against the `gi-mock` JSON in the page, so keep real
answers out of it. Upload the plain build on the console's Challenges page; it is
encrypted in the browser before it leaves your machine. Set `CONTENT_KEY` (32
characters) on the server outside dev.

### Server checks

```sh
npm run typecheck && npm run lint && npm test && npm run build
npm run test:db       # needs npm run dev:up
```

### Database migrations

```sh
npm run db:new -- add_card_defs   # create server/migrations/<timestamp>_add_card_defs.sql
npm run db:migrate                # apply pending migrations
npm run db:rollback               # roll back the latest migration
```

Custom tables live in the `game` schema, so they never collide with Nakama's own tables.

### iOS app

```sh
cd ios && xcodegen generate && open GreedIsland.xcodeproj
```

The app reads the server address from the `GAME_SERVER_URL` build setting
(default `http://localhost:7350`, which works in the Simulator against `npm run dev:up`).

## Partner Portal

`npm run partner:dev` serves it on http://localhost:5174 against the local stack. Create a
partner and its login on the console's Partners page first.

## AI characters

The local stack answers with canned replies, so it needs no key. To hear real ones, set
`NPC_BACKEND=claude`, `NPC_MODELS` and `ANTHROPIC_API_KEY` in your shell before
`npm run dev:up`, then use the test chat on the console's Npcs page.

## External accounts and their dev stand-ins

Everything runs locally without third-party accounts. Each stand-in is swapped for the
real service by configuration only:

| Service                  | Dev stand-in                                                         | To switch to the real thing                                                                                                                                                                                            |
| ------------------------ | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in with Apple       | "Dev sign-in" button (device-ID login, `ALLOW_DEV_AUTH=true`)        | Apple Developer account: set the bundle ID in `ios/project.yml`, `social.apple.bundle_id` in the Nakama config, and turn `ALLOW_DEV_AUTH` off                                                                          |
| Phone verification (SMS) | `SMS_PROVIDER=console`: nothing is sent, the code is always `000000` | Twilio Verify: `SMS_PROVIDER=twilio` plus `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID`                                                                                                       |
| App Attest               | `ATTEST_MODE=off` (the Simulator can't attest)                       | Apple Developer account: `ATTEST_MODE=strict` in Nakama; `APPLE_TEAM_ID`, `APPLE_BUNDLE_ID`, `APPLE_APP_ATTEST_ROOT_CA_FILE` (Apple's App Attestation Root CA, from Apple's Private PKI page) on the integrity service |
| Map                      | MapKit, inside `ios/GreedIsland/Features/Map/GameMapView.swift` only | Mapbox account: add the Mapbox Maps SDK and replace that file's renderer                                                                                                                                               |

`GI_ENV=prod` refuses to start with any dev stand-in enabled.

## Open items

- **The iOS app hasn't run on a real phone.** CI builds it and runs its unit tests in the
  Simulator. Bluetooth, App Attest and the screens themselves still need trying by hand.
- **The finale's announcement only reaches players who open the app.** Push needs an Apple
  Developer account and an APNs sender. Until then, players who have opened the app can set
  a reminder on their phone.
- **AI characters haven't been tried with a real model.** Tests use canned replies and a
  fake API response. Needs an API key and an `NPC_MODELS` choice.
