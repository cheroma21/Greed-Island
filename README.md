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
| `deploy/nakama/`     | Nakama configuration (local dev)                                                           |
| `scripts/`           | Dev and CI helper scripts                                                                  |

## Local development

Requirements: Node 22+, Docker. For the iOS app: a Mac with Xcode 16+ and
`brew install xcodegen`.

```sh
npm ci                # install server tooling
npm run dev:up        # build modules, start Postgres/PostGIS, run migrations, start Nakama
npm run smoke         # call the healthcheck RPC: expects {"ok":true,...,"db":"ok"}
npm run dev:logs      # follow Nakama logs
npm run dev:down      # stop (keeps data); dev:reset also wipes the database
```

After changing server code, run `npm run build && docker compose restart nakama`.

Nakama's developer console is at http://127.0.0.1:7351 (dev credentials `admin` /
`password`, set in `deploy/nakama/local.yml`; dev-only values).

### Server checks

```sh
npm run typecheck && npm run lint && npm test && npm run build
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
