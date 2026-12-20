# Working in this repo

Read `docs/GAME_DESIGN.md` (rules) and `docs/ARCHITECTURE.md` (system design) before
changing behavior. Keep them in sync with the code when a decision changes.

## Hard rules

- **No secret content in this public repo:** no real card names or identities, challenge
  locations, solutions, quiz questions/answers, or NPC knowledge sheets, not even in
  tests, fixtures or comments. Use obviously fake placeholders.
- **The server is the authority.** Ownership, combat outcomes, grading and quiz scoring
  happen in `server/`. The iOS app renders server results and never decides them.
- Every ownership change goes through the ledger in one DB transaction (ARCHITECTURE §3).
  In practice: call one of the `game.*` PL/pgSQL ledger functions; never write
  `card_instances`, `stacks` or `supply` from TypeScript.

## Nakama module constraints (server/)

- `InitModule` and every function passed to `initializer.register*` must be a top-level
  `function` declaration. No inline closures, arrow functions, or `obj.fn` references:
  Nakama resolves them by name. `build.mjs` checks InitModule is top level.
- No async/await or Node APIs: the runtime is goja (ES2017-level JS, synchronous `nk.*`).
- Put game rules in pure functions under `server/src/core/` with unit tests. Keep the
  Nakama-facing wrappers in `server/src/rpc/` thin.
- Throw errors as `rpcError(Codes.X, message)`.
- `src/types/nakama-runtime.d.ts` is a hand-written subset of the official
  nakama-common types. Add signatures faithfully as you need them.

## Checks before committing

`npm run format:check && npm run typecheck && npm run lint && npm test && npm run build`,
plus `npm run dev:up && npm run smoke && npm run e2e && npm run test:db` when touching
migrations, ledger functions or module registration.
iOS changes are built and tested by CI on macOS (this Linux container can't build Swift).
