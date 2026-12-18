# Development guide (bench-trust-launchpad)

> Until 2026-11-30 this was the repository's `README.md`. The README is now the public description of Bench (the user, UI round 9: "write a README file that will be public"), so this guide moved here unchanged: how to run, test and build the app and the program, section by section.

Bench's app and its `bench` Anchor program: Next.js, Tailwind CSS and `@solana/kit`. It grew out of the Solana starter template, whose vault program is still in the repo as an example (`anchor/programs/vault`, `app/generated/vault`); the template's page, wallet connection and cluster switch are gone.

## Getting Started

```shell
npx -y create-solana-dapp@latest -t solana-foundation/templates/kit/bench-trust-launchpad
```

```shell
npm install
npm run setup   # Builds the Anchor program and generates the TypeScript client
npm run dev
```

Open [http://localhost:3002](http://localhost:3002): the home page, with "Sign in with X" (locally the fake X login, see Sign in with X below). The app needs a `.env.local` (copy `.env.example`) and the database (see Database).

## What's Included

- **The real pages** (`app/(site)/`): the header with its tabs, sign-in and the account menu, and the pages behind them, which `docs/docs-index.md` (step 9) lists part by part. They have a light and a dark theme (a switch in the header; light until a member switches) and their own root layout and stylesheet (`app/(site)/bench.css`, every color a variable of the two themes).
- **The dev pages** (`app/dev/`, `next dev` only): market data, the pull, pull keys and the fake X login, with a root layout of their own and a light/dark switch. No production build contains them (`npm run check:production-build`).
- **Sign in with X** through Turnkey, and a session the pages read with `useSession()` (`app/lib/session/`).
- **The `bench` program** and its Codama-generated client (`app/generated/bench`), with the routes and browser helpers for each of its instructions (sections below).
- **The starter's SOL vault program**, kept as an example: deposit and withdraw SOL from a personal PDA vault.

## Stack

| Layer          | Technology                       |
| -------------- | -------------------------------- |
| Frontend       | Next.js 16, React 19, TypeScript |
| Styling        | Tailwind CSS v4                  |
| Solana Client  | `@solana/kit`                    |
| Wallets        | Turnkey, signed in with X        |
| Program Client | Codama-generated, `@solana/kit`  |
| Program        | Anchor (Rust)                    |

## Project Structure

```
├── app/
│   ├── (site)/                 # The real pages, with their root layout
│   │   ├── layout.tsx          # Fonts, stylesheets, who is signed in
│   │   ├── bench.css           # The pages' stylesheet (light and dark)
│   │   └── …/page.tsx          # Home, trade, token, profile, leaderboard, map
│   ├── dev/                    # The dev pages (`next dev` only)
│   │   └── layout.dev.tsx      # Their root layout and light/dark switch
│   ├── api/                    # Route handlers
│   ├── components/
│   │   ├── site/               # The real pages' components
│   │   ├── theme-toggle.tsx    # Light/dark switch of the dev pages
│   │   └── token-chart.tsx     # A token's chart (GeckoTerminal's, or Birdeye's)
│   ├── generated/              # Codama-generated clients (bench, vault)
│   ├── lib/
│   │   ├── server/             # Server-only code: relays, readers, jobs
│   │   ├── session/            # Who is signed in, for the browser
│   │   ├── people/             # Who is behind a token, for the browser
│   │   ├── turnkey/            # Sign-in and signing in the browser
│   │   └── …                   # One folder per action (pull, claim-fees, …)
│   └── fonts.ts                # Every font the app loads
├── anchor/                     # Anchor workspace
│   ├── programs/bench/         # Bench's program (Rust)
│   └── programs/vault/         # The starter's vault program (Rust)
├── packages/db/                # Phase 1's database schema and migrations
├── scripts/                    # Jobs and devnet runs
└── codama.json                 # Codama client generation config
```

## Local Development

To test against a local validator instead of devnet:

1. **Start a local validator**

   ```bash
   solana-test-validator
   ```

2. **Deploy the program locally**

   ```bash
   solana config set --url localhost
   cd anchor
   anchor build
   anchor deploy
   cd ..
   npm run codama:js   # Regenerate client with local program ID
   ```

3. **Switch to localnet** by setting `SOLANA_CLUSTER=localnet` in `.env.local` and restarting the dev server.

**Which chain the app runs on** (`SOLANA_CLUSTER`: `localnet`, `devnet` or, since 2026-11-30, `mainnet`; `app/lib/server/env.ts`). The name decides how pulls and large trades leave (through Jito on mainnet), which treasury a trade names and where charts come from, so three rules hold it to the RPC (`docs/connections-and-approvals.md`, §5, Environments):

- Production names its cluster; a dev machine's default is `localnet`.
- Mainnet runs with `NODE_ENV=production` only: no dev mocks, fake Turnkey, fake storage or dev pages there.
- A process checks at start that its RPC is that chain (`checkClusterAtStart` in `app/lib/server/server-keys-start.ts`; the server, the jobs that read or write the chain, and the devnet scripts that sign). A local chain's RPC is on this machine: with `SOLANA_CLUSTER` unset and an RPC elsewhere, nothing starts, so name the cluster. Mainnet's RPC is never on this machine: a local copy of mainnet (a Surfpool that forks it) runs as `localnet`. Devnet's and mainnet's RPC must answer with that chain's genesis hash; a local copy of devnet (an RPC on this machine with `SOLANA_CLUSTER=devnet`) isn't asked. On a dev machine an RPC that doesn't answer is one line in the log; in production, and always on mainnet, the process stops after three tries.

## Deploy Your Own Vault

The included vault program is already deployed to devnet. To deploy your own:

> **Note:** `npm run setup` and `npm run anchor-build` pass `--ignore-keys` to `anchor build` so the program keeps the devnet program ID shipped with this template (`F4jZpgbtTb6RWNWq6v35fUeiAsRJMrDczVPv9U23yXjB`). Anchor 1.x otherwise generates a fresh program keypair on build and rewrites `declare_id!`. The steps below build without that flag on purpose, so Anchor syncs your own program ID before deploying.

### Prerequisites

- [Rust](https://rustup.rs/)
- [Solana CLI](https://solana.com/docs/intro/installation)
- [Anchor](https://www.anchor-lang.com/docs/installation)

The versions are pinned in `anchor/Anchor.toml` (`[toolchain]`): Anchor 1.2.2 (`avm install 1.2.2 && avm use 1.2.2`) and Solana CLI 4.1.2. `anchor build` then compiles SBPF v3 programs with platform-tools v1.57, which devnet and mainnet both run. Deploy with that CLI too (`solana --version`): an older one, such as 3.1.10, refuses the SBPF v3 binary. Running `anchor` outside the `anchor/` folder can switch the active Solana release.

### Steps

1. **Configure Solana CLI for devnet**

   ```bash
   solana config set --url devnet
   ```

2. **Create a wallet (if needed) and fund it**

   ```bash
   solana-keygen new
   solana airdrop 2
   ```

3. **Build and deploy the program**

   ```bash
   cd anchor
   anchor build
   anchor keys sync    # Updates program ID in source
   anchor build        # Rebuild with new ID
   anchor deploy
   cd ..
   ```

4. **Regenerate the client and restart**
   ```bash
   npm run setup   # Rebuilds program and regenerates client
   npm run dev
   ```

## Testing

Tests use [LiteSVM](https://github.com/LiteSVM/litesvm), a fast lightweight Solana VM for testing.

```bash
npm run anchor-build   # Build the program first
npm run anchor-test    # Run tests
```

The tests are in `anchor/programs/bench/tests/` and `anchor/programs/vault/src/tests.rs`, and use each program's ID from `declare_id!`. CI runs them in the "Program" job, together with the pull-key end-to-end test (see Pull keys below).

Since step 12's second release the program's tests run on Meteora DLMM Pro alone (368 of the 371 tests `cargo test` runs; the other 3 are the test programs'). The files that tested DAMM v2's instructions went with them: `launch.rs`, `withdraw_all.rs`, `reseed.rs`, `claim_fees.rs`, `collect_fees.rs`, `damm_stand_in.rs`, `drop_simulation.rs`, `pull_vectors.rs` and `quote_vectors.rs`, after each of their cases that guards code DLMM Pro uses too got a DLMM Pro twin as strict (`docs/docs-index.md`, step 12).

**When CI runs** (`.github/workflows/ci.yml`; since 2026-11-13, to save Actions minutes, which ran out that month):

- The checks run on pull requests. A newer push to the same pull request cancels the run before it.
- A pull request that changes only `docs/`, `CLAUDE.md` or `.agents/` runs nothing. The exception is `docs/creator-withdrawal-model.md`: a unit test reads its deposit disclosure.
- The "Program" job builds the program and runs its LiteSVM tests only for sources not built and tested before. Those sources are identified by a hash of `anchor/` and the toolchain script. For sources seen before, it reuses the build kept from then and runs only the end-to-end tests.
- A merge into `main` runs only that job, and only to keep that build and the toolchain and Cargo caches fresh for pull requests. GitHub shares caches between pull requests only when a run on `main` saved them. When the program changed, that run builds it and runs its LiteSVM tests too.
- "Run workflow" in GitHub's Actions tab runs every check, on any branch, `main` included.

**The program's dependencies and a verifiable build** (step 10, part 6): CI's `program-lints` job runs `cargo audit`, which fails on any advisory not reviewed in `anchor/.cargo/audit.toml`, and clippy on the programs' own code with warnings as errors. `.github/workflows/verifiable-build.yml` builds the program with solana-verify in a pinned Docker image (started by hand before a deploy, `gh workflow run verifiable-build.yml --ref <branch>`; until 2026-11-20 also on every pull request that changed `anchor/`), records the build's hash in the run's summary, keeps the file for the deploy, and runs the program's tests against it. Locally, `cargo audit` from `anchor/` with cargo-audit 0.23.0 installed.

**Against the live mainnet programs, weekly** (`.github/workflows/live-programs.yml`, Mondays and whenever started by hand in GitHub's Actions tab): `bun scripts/ci/live-programs.ts` checks that mainnet's DLMM Pro is still the build in `anchor/programs/bench/tests/fixtures/` (`dlmm_pro.so`) and that Token-2022 hasn't been deployed again since the slot it records. It exits 1 when one changed and 2 when the endpoint couldn't be read. Only when something changed, or when started by hand with "tests", DLMM Pro's end-to-end tests (`tests/dlmm-e2e/`) run against the live programs on a Surfpool that forks mainnet. A failure is GitHub's usual failure mail. Locally, the same against the public endpoint:

```bash
~/.bun/bin/bun scripts/ci/live-programs.ts
NO_DNA=1 surfpool start --network mainnet --ci --no-deploy --airdrop-amount 0 --disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj   # then DLMM_E2E_RPC=http://127.0.0.1:8899
```

`anchor/programs/cpi_probe` is a test-only program, built with the others and never deployed: it passes one instruction on through CPI, so the tests can show that the pull, the pull-key changes and deposits refuse to be called by another program (`anchor/programs/bench/tests/top_level.rs`). `anchor/programs/dlmm_stand_in` is another: it stands in for DLMM Pro at its address and takes too much, pays too little, ends a pull's sale off the floor or moves the pool during a fee claim, one rule at a time, so the tests can show Bench refusing (`anchor/programs/bench/tests/dlmm_stand_in.rs`).

The tests read the program from `anchor/target/deploy/bench.so` when they run, so a rebuilt program needs no rebuilt tests. `BENCH_PROGRAM_SO=<path>` runs them against another build. `DLMM_PRO_SO=<path>` runs them against another build of DLMM Pro than the fixture, a dump of devnet's for one (the recorded vectors' test then fails on purpose: it names the fixture's hash).

`anchor/programs/bench/tests/substitution.rs` sends each of the program's 28 instructions with one thing wrong at a time:

- each account swapped for another token's, a fresh wallet, a look-alike under another program, the System program, or another account of the same instruction;
- each signer unsigned or replaced, each writable account read-only;
- the data cut short, longer, or with another discriminator.

Who refused each try, and with which error, is recorded in `anchor/programs/bench/tests/fixtures/substitutions.txt`, which a run must match. After a deliberate change, `BENCH_WRITE_SUBSTITUTIONS=1 cargo test --test substitution` writes it anew; read its diff before committing it. `BENCH_SUBSTITUTION_ONLY=<instruction>` runs one instruction's cases alone against their part of the file, for trying a single change; the whole test is the one that counts.

**Property tests of the pure code** (`anchor/programs/bench/src/properties.rs`, and the ends of `fee_schedule.rs`, `instructions/payout.rs` and `instructions/dlmm/math.rs`; proptest, dev only): the wide math, the launch liquidity, the template checks against `app/lib/launch-template.ts`'s formula, the fee split, the payout share, the precompiles' layout, the WebAuthn check and the challenges. In `cargo test` each runs from a fixed seed; for a longer run:

```bash
PROPTEST_CASES=100000 PROPTEST_RNG_SEED=random cargo test -p bench --lib
```

**Random sequences of actions** (`anchor/programs/bench/tests/sequences.rs`, on DLMM Pro alone since step 12's second release): two tokens in one world, the trusted sale (deposits, withdrawals, ticket closes, the close, a close that lapses), every way to send the launch's two steps, payouts, buys and sells, claims, collections, pulls, the treasury sweep, and an attacker who may land only `dlmm_create_pool`, `dlmm_launch`, `payout`, `close_ticket`, `dlmm_collect_fees` and `sweep_treasury`, as version 1 transactions. After every step the program's invariants are checked, and the owner's pull is tried on a copy of the world. `cargo test` runs 3 sequences of 80 steps; a failure names its seed, which replays it exactly. For a longer run (40 sequences of 200 steps take about 14 minutes; the first such run, on 2026-11-24, found a pull with nothing left to sell, which the test now knows, and the run after the fix kept every invariant):

```bash
BENCH_SEQUENCES=500 BENCH_SEQUENCES_STEPS=200 BENCH_SEQUENCES_SEED=random cargo test -p bench --test sequences -- --nocapture
```

`BENCH_SEQUENCES_SEED` takes a number or `random`. Until the second release `anchor/programs/bench/tests/dlmm_sequences.rs` ran sequences over both AMMs, with settings of its own (`BENCH_DLMM_SEQUENCES`, `BENCH_DLMM_SEQUENCES_STEPS`, `BENCH_DLMM_SEQUENCES_SEED`); it was merged into `sequences.rs`.

Which of the program's lines the tests reach (step 10, part 1: 98.9%; step 12's second release: 99.5%), from the `anchor/` folder in WSL:

```bash
NO_DNA=1 SBF_TRACE_FILTER="program_id == 5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t" anchor coverage --output target/coverage/bench.lcov
```

It rebuilds the program with its debug information, runs every test with LiteSVM writing register traces, and maps them to source lines. The traces took about 6.5 GB in step 10, and more than 17 GB since step 12's second release, `substitution.rs` writing most of them. With less room, run the test binaries a few at a time with `SBF_TRACE_DIR=target/coverage/traces` and the same `SBF_TRACE_FILTER`, map each batch with `anchor coverage --skip-build --skip-run --output <file>`, and delete the traces in between. Delete `target/coverage/traces` afterwards, and run `anchor build` again before other tests.

## Database

`packages/db` is phase 1's database package (Drizzle, Postgres), copied unchanged from `Bench-games/frontend_demo` at `d2a0b91`, so phase 2 continues the live database and its migration history. Phase 2 adds migrations on top: `0006_permanent_connections` (connections and invites can't be changed or removed), `0007_app_role` (the `bench_app` role the app connects as), `0008_pending_closes` (the owners' signed closes Bench was still sending, when a close ran on a durable nonce; see Close and launch), `0009_token_events` (what Bench's program did on live tokens, and each pull's check; see Market data), `0010_whole_slot_cursors` (no table changed: it put each stored cursor one slot back), `0011_onboarding_and_publishing` (when a member published their profile, and which version of the terms a member accepted; see Market data, "Who is behind a token"), `0012_token_holders` (who holds each live token, as the holders job read it; see Leaderboard) and `0013_drop_pending_closes` (drops 0008's table again: since 2026-11-15 a close runs on a recent blockhash, and nothing about it is kept). The rules are in `docs/connections-and-approvals.md`, Storage. Never edit migrations 0000–0005: a test checks them against phase 1's hashes.

Local Postgres runs in WSL on port **5433**, reachable as `localhost:5433` from WSL and Windows alike (`sudo service postgresql start` if it isn't running). Port 5432 on Windows may be another server, such as phase 1's own local one. Run the database tests in WSL with Bun; they hang under Bun on Windows. The URL must be a superuser's, since the tests create and drop their own databases:

```bash
cd packages/db
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres ~/.bun/bin/bun test src
```

Apply migrations with the database owner's URL: `DATABASE_URL=... bun src/migrate.ts` from `packages/db`. Before migrating a database that must be phase 1's (the live one at go-live), run `DATABASE_URL=... bun src/preflight.ts` there first. It only reads, and stops with an error unless the database recorded phase 1's migrations 0000–0005 exactly (same file hashes and timestamps), plus at most ours on top. It prints counts and migration names, never member data. To add a migration, change `src/schema.ts` and run `DATABASE_URL=... npx drizzle-kit generate --name <name>` there (generating doesn't connect, but the config needs a URL). Every migration that adds a table also grants `bench_app` what the app needs.

## Settings

The Settings page (`/settings`, from the account menu) holds a member's passkeys, their email address and their display name (`docs/README__Bench.md`, Settings; `docs/docs-index.md`, step 9, part 6).

- **Passkeys:** the member's sign-in passkeys (`GET /api/passkeys`; `POST /api/passkeys/options`, `/add`, `/remove`, `/stop`; `app/lib/server/passkey-flows.ts`): an add is approved by a current passkey, a removal never takes the last, and any of them stops a replacement that waits. A first passkey is made only at sign-in (`no_passkey` here). Pull keys: `app/lib/pull-keys/client.ts` registers one of the sign-in passkeys on-chain (`existing`) and makes the other changes of a member's pull keys in their browser, handing each to `POST /api/pull-keys/relay` (below). Their state is read from the chain in the browser. Once a replacement has landed, the relay's route mails the member (`app/lib/server/passkey-notice.ts`), also one it didn't see land in its time: it follows that one after the answer. A first pull key needs the finished sign-up and the accepted terms (`not_set_up`).
- **Email and name:** `GET /api/settings`, `POST /api/settings/name`, `/email`, `/email/confirm` and `/email/cancel` (`app/lib/server/account-settings*.ts`), each the signed-in member's own. A new address is confirmed with a code as at sign-up; without Resend's key the code is in the dev outbox (`http://localhost:3002/api/dev/mail`). An email change is approved with one of the member's passkeys, for exactly the new address (`POST /api/passkeys/options` with `purpose: "email"`), and a confirmed one ends the member's other sessions.
- Passkeys only work where the page's origin is the one in the program's settings (`PASSKEY_ORIGIN`, `http://localhost:3002` locally and on devnet). In a driven Edge a test authenticator stands in for the device (`WebAuthn.addVirtualAuthenticator`).

## My Token (the profile page)

`/profile` is the member's own page (`docs/README__Bench.md`, Profile; `docs/docs-index.md`, step 9, part 7). My Token reads everything a pull is built from in the member's browser when the page opens and every 20 seconds (`app/lib/my-token/load.ts`), and offers the close, the fee claim, publishing and the pull (`app/lib/my-token/screen.ts`).

- **Close and claim:** the browser builds the transaction Bench prepared again and signs only the same bytes (`checkPreparedClose`, `checkPreparedClaim`). The close's fee payer must be the payer the global settings on the chain name (step 10, part 6). The close's routes ask for the finished sign-up and the accepted terms.
- **Publish:** `POST /api/profile/publish` sets `users.profile_published_at` once (`app/lib/server/profile*.ts`); `GET /api/me` says `published`.
- **Holders:** `GET /api/my-token/holders`, the signed-in owner's own: the holders book's holders, each a token number or a wallet, with `via` read from the payouts' transfers out of the sale's payout vault (`app/lib/server/sale-payouts.ts`).
- **The pull:** while it is being confirmed the site starts no request (`app/lib/quiet.ts` pauses every SWR read until the pull has ended; Pull is offered only once the passkey's and the wallet's code are loaded; a veil covers the page while it runs). It starts only from what was read at most 45 seconds earlier, and its first request to Bench is `POST /api/pull/relay`.

## My Portfolio, deposit and withdraw

What a member holds is read by their own browser through the browser's RPC, never through Bench (`docs/docs-index.md`, step 9, part 8).

- **Holdings** (`app/lib/portfolio/holdings.ts`, `app/lib/hooks/use-portfolio.ts`): the wallet's SOL, its token accounts (`getTokenAccountsByOwner`) and its trusted-sale tickets (`getProgramAccounts` by depositor, each read again), every 10 seconds and after a trade, a deposit, a withdrawal, a claim or a pull. They feed the header's balance and portfolio, "You hold" and the profile.
- **Positions** (`app/lib/portfolio/positions.ts`): the live Bench tokens held, at the market's price, and the open deposits.
- **Invested** (`app/lib/portfolio/load-costs.ts`): the average cost of the tokens held now, from the history of their accounts, kept in the browser between visits. Only My Portfolio asks for it.
- **Deposit** shows the wallet's address with a QR code. **Withdraw** (`app/lib/withdraw/`) is one System Program transfer built, simulated, signed through the Turnkey session and sent from the browser like a trade; it goes only to a wallet or to an address nothing lives at yet.
- `npm run portfolio:devnet -- <handle>` holds the page's figures for a generated member against a second opinion worked out from balances alone (read-only).

## Leaderboard

`/leaderboard` ranks every wallet that holds a live Bench token or a deposit in a trusted sale by what that is worth, as My Portfolio counts it (`docs/README__Bench.md`, Leaderboard; `docs/docs-index.md`, step 9, part 9).

- **The ranking** (`app/lib/server/leaderboard.ts`, `leaderboard-runtime.ts`) is worked out on the server from public chain data, at most once a minute while someone looks: the market's live tokens and prices, each live token's holders, and every ticket above 0 (`listDeposits`). A wallet gets its TT number only where Bench confirms it, as in a trade list (`trader-numbers.ts`).
- **The routes** are public and read no session: `GET /api/market/leaderboard?offset=&limit=` (25 rows by default, 100 at most) and `GET /api/market/leaderboard/values`, what every ranked wallet is worth, without the wallets. A row is a wallet with its TT number and figures, never a name: the browser puts names to numbers from the people lists, where the viewer may see who it is.
- **The viewer's own row** is worked out in their browser (`app/lib/market/leaderboard-rows.ts`): their worth as My Portfolio counts it, and their place among the values. No request names their wallet.
- **Holders:** up to `LEADERBOARD_LIVE_TOKENS` live tokens (50 by default; `.env.example`) they are read from the chain through the holders book that a token's page uses. Above that, the ranking takes what the holders job stored:

  ```bash
  npm run index-holders -- --dry-run   # reads every live token's holders and counts them; stores nothing
  npm run index-holders -- --run       # stores them, replacing each token's rows in one transaction
  ```

  The job needs the server's RPC and the database, and no key; it prints counts only. The jobs' process runs it every 10 minutes (The jobs on a schedule, below).

- `npm run leaderboard:devnet` (read-only) works the ranking out three ways and compares them to the lamport: on demand, from what the job stored (run `npm run index-holders -- --run` first), and its own sum from the chain's token accounts and tickets.

## Map

`/map` draws every token and every connection in 3D (`docs/README__Bench.md`, Map; `docs/docs-index.md`, step 49).

- **Founders only until it opens to everyone** (`app/lib/map/access.ts`): the tab shows, and `/map` renders, only for a member whose `/api/me` says `founder` (the X account id is in `FOUNDER_X_USER_IDS`); anyone else gets the site's not-found page. Locally `.env.local` names `fake_herz0g`, so sign in as herz0g to see the map; any other dev member gets 404.
- **The route** `GET /api/me/map` (`app/lib/server/market-map-handlers.ts`, dependencies in `founders-map-runtime.ts`) reads the session first: nobody signed in gets 401, a member who isn't a founder 404, both before the map is read; every answer is `private, no-store`. A founder gets every listed token by number with its address, `live` and `ownerConfirmed`, and every connection as two token numbers, counted up to the 10-minute mark of the public counts (`connectionGraph` in `connections.ts`; 20,000 pairs at most, and `complete` false beyond), from `app/lib/server/market-map.ts`, which reads it at most once a minute while someone asks and holds nothing of any viewer. Nothing under `/api/market/` serves the map: those routes may be kept by anyone.
- **The page** puts it together in the browser with the live tokens' figures (`GET /api/market/tokens`) and the people lists (`app/lib/map/model.ts`), lays it out with d3-force-3d (`app/lib/map/positions.ts`) and draws it with three.js (`app/components/site/map/scene.ts`; the lines with three's `LineSegments2` add-on), which only this page loads. Over the map float the key (`map-legend.tsx`), the view's buttons (`map-controls.tsx`) and a point's card (`hover-card.tsx`), all in `app/components/site/map/`.

## Pull keys (dev page)

`/dev/pull-keys` registers and changes pull keys, the passkeys Bench's program checks before a pull (`docs/connections-and-approvals.md`, Wallet authority). It uses real platform passkeys (Windows Hello). The browser builds each transaction (`app/lib/pull-keys/`) and sends it to `POST /api/pull-keys/relay`, which adds `bench_payer`'s signature. Two kinds of member:

- **Signed in with X:** your browser signs with your Turnkey wallet first (`app/lib/turnkey/`), and the relay takes you from Bench's session. Locally that's the fake Turnkey organization (see Sign in with X below).
- **Dev members** (`dev_<handle>`): the relay signs for their dev wallets on the server.

Since 2026-11-26 a first key and a replacement are one of the signed-in member's sign-in passkeys, and carry Bench's approval of it, from `POST /api/pull-keys/approval` (`docs/connections-and-approvals.md`, Wallet authority, item 2). A dev member has no sign-in passkeys, so the page gives one no first key and no replacement; cancelling works for both kinds. Adding and removing are gone since 2026-11-28: an owner has one pull key, changed only by a replacement. `scripts/close-and-launch-devnet.ts` registers its generated owners' keys with the dev approval key.

The page and `/api/dev/members` exist only in dev builds (`*.dev.tsx` / `*.dev.ts`).

1. **Database:** Postgres in WSL on port 5433, with the local `bench` database migrated (see Database above). Create dev members with `scripts/dev-members.ts`, which seals each one's dev wallet into that database; its header has the exact command.
2. **Local chain:** [Surfpool](https://github.com/solana-foundation/surfpool) in WSL, not `solana-test-validator`. Surfpool is LiteSVM behind the same JSON-RPC on port 8899, with its state in memory. It starts in under a second and uses under 100 MB, where the validator needs gigabytes. Install it once with `curl -sL https://run.surfpool.run/ | bash`. Don't use `cargo install surfpool`: that crate name belongs to an unrelated project. Two gitignored keypairs in `anchor/keys/` are needed: the local admin (the program's local upgrade authority) and `bench_payer`. Create each once with `solana-keygen new --no-bip39-passphrase -o <path>`. From the repository root in WSL:

   ```bash
   surfpool start --offline --no-deploy \
     --airdrop "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)" \
     --airdrop "$(solana-keygen pubkey anchor/keys/bench-local-payer-keypair.json)"
   ```

   `--offline` keeps it from fetching mainnet accounts. In a second WSL terminal, after `anchor build --ignore-keys`, load `bench` at its program ID with the local admin as upgrade authority, then initialize the program's settings with the origin `http://localhost:3002`:

   ```bash
   ~/.bun/bin/bun scripts/surfnet-load-program.ts http://127.0.0.1:8899 anchor/target/deploy/bench.so \
     "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)"
   ~/.bun/bin/bun scripts/init-global.ts http://127.0.0.1:8899 anchor/keys/bench-local-admin-keypair.json http://localhost:3002
   ```

   A restarted surfnet starts empty. Run both commands again, and register the members' pull keys again. Windows reaches the surfnet at `http://localhost:8899`.

3. **`.env.local`** (variable names in `.env.example`):
   - `BENCH_DEV_MOCKS=1`
   - the database URL `postgres://postgres:postgres@localhost:5433/bench`
   - the RPC URL `http://localhost:8899`, or devnet's
   - the path of the `bench_payer` keypair, which is gitignored and never committed
   - RP ID `localhost` and origin `http://localhost:3002`
   - `APP_URL=http://localhost:3002` and `TURNKEY_FAKE=1`, with your fake X account as a founder: `FOUNDER_X_USER_IDS=fake_<handle>` (pull keys are for network members)
4. **Run** `npm run dev` (port 3002) and open `http://localhost:3002/dev/pull-keys`. Open it exactly at the origin the program's settings name: passkey approvals from any other origin are refused on-chain.

Each action asks for the passkey with Windows Hello:

| Action          | Prompts                                                    |
| --------------- | ---------------------------------------------------------- |
| Register        | 1: the sign-in passkey's proof                             |
| Add             | 3: create, an approval by a registered key, then the proof |
| Remove          | 1: an approval                                             |
| Cancel recovery | 1: an approval                                             |
| Start recovery  | 1: the sign-in passkey's proof                             |

The page remembers which passkeys this browser created for which member (`localStorage`), to narrow the prompts. A passkey made elsewhere still works, because the page finds which registered key signed.

### End-to-end test

`tests/e2e/pull-keys.e2e.test.ts` runs the same five changes as version 1 transactions through the relay's own code. It uses software passkeys and a new random wallet each run, then checks that the program refuses a stale approval and a removed key's approval. Bench's approval of the first key and the replacement is signed with an approval key the test names in the program's settings on a surfnet (as their admin, or in the admin's place with Surfpool's cheatcode); elsewhere, `PULL_KEYS_E2E_APPROVAL_KEYPAIR` names the approval key the settings name. It skips unless `PULL_KEYS_E2E_RPC` names a chain:

```bash
# A fresh surfnet: the test loads the program and creates the global settings itself.
PULL_KEYS_E2E_RPC=http://127.0.0.1:8899 PULL_KEYS_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
# A chain that already has the program and settings (a devnet fork, or devnet), paid by a funded bench_payer;
# on devnet, with the approval key its settings name:
PULL_KEYS_E2E_RPC=<rpc url> PULL_KEYS_E2E_PAYER_KEYPAIR=<bench_payer keypair file> \
  PULL_KEYS_E2E_APPROVAL_KEYPAIR=<approval key file> npm run test:e2e
```

The member signs as in production, through `signTurnkeySolanaTransaction` with a stand-in Turnkey holding the test key, and the relay gets no member signer.

CI's "Program" job runs it on a fresh surfnet, after `anchor build` and the LiteSVM tests. It installs the pinned toolchain with `scripts/ci/install-solana-toolchain.sh`, checking each download's SHA-256.

## Sign in with X (Turnkey) and the passkey

Members sign in with X through Turnkey, as in phase 1, and since 2026-11-25 with their passkey too: Bench's server checks it before Turnkey opens the browser's 30-day signing session, which can only sign (`docs/connections-and-approvals.md`, Wallet authority, item 1):

1. The browser makes a new key in IndexedDB (`@turnkey/core`) and goes to X; X returns to `/auth/turnkey/callback`.
2. `POST /api/auth/x` exchanges the code through Turnkey (the OIDC nonce names the browser's key), signs the member in or up, checks Turnkey's record of the wallet and that it holds nothing Bench didn't put there, and answers the next step. No session yet: the step waits in `pending_sign_ins`, named by an HttpOnly cookie, for 10 minutes.
3. The passkey: `POST /api/auth/passkey` (`/api/auth/passkey/create` for a first one) checks it on the server, then registers the browser's key with `oauthLogin` under the signing-only session profile and sets Bench's session. A lost passkey: `/api/auth/recovery/code`, `/confirm` and `/passkey` (a new passkey that works 7 days later, and no session); any current passkey stops it on `/passkey/stop` (`/api/passkey-stop/options`, `/api/passkey-stop`).
4. The browser stores Turnkey's session token and signs with `signWithTurnkey` (`app/lib/turnkey/`). Sign-out ends Bench's session and deletes the key in the browser; the session at Turnkey ends at the next sign-in or its expiry, since its profile allows signing alone (`docs/connections-and-approvals.md`, Wallet authority, item 1).

**Locally: the fake Turnkey organization.** With `BENCH_DEV_MOCKS=1` and `TURNKEY_FAKE=1`, a fake organization (`app/lib/server/fake-turnkey.dev.ts`) stands in for Turnkey, and `/dev/fake-x` stands in for X: pick a handle, and you go on as `fake_<handle>` to the passkey step (the browser's own passkey prompt; in a driven browser, a test authenticator). Its sessions are made under the fake's own signing-only profile: they read, sign and delete their own key, and nothing else. Bench's server and the real `@turnkey/core` in the browser make the same calls as with the real organization: stamps, the nonce rule and session tokens are checked the same way. Every fake wallet's key can be rebuilt by anyone, so use it on localnet and devnet only: mainnet takes none, since it runs with `NODE_ENV=production` alone (`app/lib/server/env.ts`). Session keys live in the dev server's memory: after a restart, sign in again. Production builds contain none of it (`npm run check:production-build`).

**The real organization** is used only at go-live, with the `TURNKEY_*` settings in `.env.example`; production keeps phase 1's X app, Turnkey OAuth 2.0 credential and callback path. Before the first sign-in there, `npm run turnkey:session-profile -- --create` makes the signing-only session profile and prints its id for `TURNKEY_SESSION_PROFILE_ID`; after go-live, `npm run turnkey:drift-sweep` checks every member's Turnkey record, read-only. Check it there with one account before announcing.

## Signing up and the Connections page

After the first sign-in a new member accepts Bench's terms, then chooses a Bench handle and a name and confirms an email address with a six-digit code (`docs/README__Bench.md`, Signing Up). Both steps stand in front of every page until they are done (`app/components/site/sign-up-gates.tsx`); the passkey was made at sign-in, before them.

- `app/lib/onboarding/` holds what the page and the server share: the terms and their version (`terms.ts`: Bench's Terms of Service since 2026-12-01, a short draft until then; `docs/docs-index.md`, step 29), the rules for a handle, a name, an address and a code (`rules.ts`), where the sign-up's dialog stands (`setup.ts`: the code's step shows only what Bench holds), and the page's requests (`client.ts`).
- `app/lib/server/onboarding.ts` writes it with phase 1's own statements: an acceptance per member and version, the handle and the name, a code's hash with its 10 minutes and five tries, and the confirmation. A taken email is only told after the right code. Mails with a code are counted per address and in all (`app/lib/server/code-mail-limit.ts`). Routes: `GET /api/onboarding`, `POST /api/onboarding/terms`, `/profile` and `/confirm`.
- `GET /api/me` says whether the member accepted the terms as they stand (`terms`) and finished signing up (`onboarded`).

The Connections page (`/`, `app/components/site/connections-view.tsx`) is for network members who have finished signing up: the server checks that on every request (`app/lib/server/connections-handlers.ts`).

- `app/lib/server/invites.ts` sends and accepts invites, each in one database transaction with a lock per pair of people, and lists a member's invites and connections. Routes: `GET /api/connections`, `GET /api/connections/search`, `POST /api/connections/invites` and `/accept`.
- An invite goes to the X account that a lookup of the handle gives, by its id (`app/lib/server/x-directory.ts`, twitterapi.io). The browser sends a handle and nothing else.
- After an accept the server opens whichever of the two members' tokens isn't open yet, once the answer is out (`app/lib/server/connections-runtime.ts`), and mails an invited member that an invitation is waiting (`app/lib/server/mailer.ts`, Resend).

**Settings:** `RESEND_API_KEY`, `MAIL_FROM` and `TWITTERAPI_IO_KEY`, required in production (`.env.example`).

**Locally:**

- Without `RESEND_API_KEY` a dev build keeps its mails in memory: read a sign-up's code at `http://localhost:3002/api/dev/mail` (the newest mail first).
- With the fake X login (`TURNKEY_FAKE=1`) every handle is an X account, under the id the fake login signs it in with: invite a handle, sign in as it at `/dev/fake-x`, and the invite is waiting. Its searches wait 700 ms, twitterapi.io's average answer, so the invite field's "Searching X accounts…" shows as on the live site.
- Opening a token after an accept needs what token creation needs (below): `PERMANENT_STORAGE_FAKE=1`, or `METADATA_UPLOADER_KEYPAIR_PATH` for real Arweave. Without either the server logs `[connections] token not opened: not_configured`, and `npm run open-tokens` opens the token later. The same goes for the file a finished sign-up uploads ahead (`app/lib/server/token-files.ts`): without either the server logs `[onboarding] token file not prepared: not_configured`, and the opener uploads the file itself at the first connection.

## Token creation

Each member's token is created at their first connection, with no signature from them (`docs/creator-withdrawal-model.md`, Token creation; `docs/connections-and-approvals.md`, Opening tokens safely). Bench's payer signs and pays, and the metadata JSON goes to Arweave. Locally, the fake Turnkey organization and a fake permanent storage stand in.

1. **Chain:** the local surfnet from Pull keys, plus Metaplex Token Metadata, which an offline surfnet doesn't have, and `bench_payer` in the program's settings. From the repository root in WSL:

   ```bash
   ~/.bun/bin/bun scripts/surfnet-load-program.ts http://127.0.0.1:8899 \
     anchor/programs/bench/tests/fixtures/mpl_token_metadata.so \
     "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)" \
     metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s
   ~/.bun/bin/bun scripts/set-bench-payer.ts http://127.0.0.1:8899 anchor/keys/bench-local-admin-keypair.json \
     anchor/keys/bench-local-payer-keypair.json
   ```

   Bench's payer is set in two steps: the admin names it, and the payer's own key confirms (so only a wallet someone holds a key for can become the payer). The script makes both; `--confirm <bench_payer-keypair.json>` in place of the admin's keypair only confirms, for a payer the admin named elsewhere (on mainnet, through its multisig).

2. **`.env.local`:** as for Pull keys, plus `PERMANENT_STORAGE_FAKE=1`, so token files go to the fake storage instead of the real Arweave. For real Arweave (devnet), set `METADATA_UPLOADER_KEYPAIR_PATH` instead: a dedicated uploader keypair per environment, never `bench_payer`'s, outside git. Uploads run the Turbo SDK in a sandboxed `node` worker and need Node 22.13 or later.
3. **Connect two members.** Dev builds with the fake Turnkey organization only, on a local database, since connections are permanent:

   ```bash
   npm run dev:connect -- alice bob                  # connects fake_alice and fake_bob and opens both tokens
   npm run dev:connect -- --connect-only carol dave  # connects only: the go-live job opens them
   ```

4. **The go-live job**, which is also the catch-up run. Run it on Windows, where Node is: the Turbo worker needs a `node` binary.

   ```bash
   npm run open-tokens -- --dry-run            # every check and one simulated creation; uploads and sends nothing
   npm run open-tokens -- --run --max-sol 0.5  # checks everyone first, then opens the tokens in token-number order
   npm run open-tokens -- --prepare-files      # uploads the files of members without a token ahead; sends nothing on-chain
   ```

   Output is counts only; a failure names the member's internal id. Both scripts read `.env.local`, but variables already set in the environment win, so `SOLANA_RPC_URL=<url> npm run open-tokens -- --dry-run` points them elsewhere.

5. **The token image:** each cluster's image URI and SHA-256 are pinned in `app/lib/server/token-metadata.ts`. `scripts/upload-token-image.ts` uploads it to Arweave once and prints both; its header has the command. It says an upload's URI the moment Turbo has taken the file, then waits up to 15 minutes for arweave.net to serve it, and with `--verify <uri>` it reads an upload back later and uploads nothing. Mainnet's is the final image since 2026-12-01 (`assets/token-image.png`, `https://arweave.net/D9yS4SfXeBqOrHIOYAhveJp3-aE3JC0e8P19AIbDMM8`); devnet and local chains keep the placeholder.

### End-to-end test

`tests/e2e/token-creation.e2e.test.ts` loads `bench` and the Metaplex fixture into a fresh surfnet and sets up the settings and `bench_payer`. Then it opens tokens through the hook and the go-live job, as version 1 transactions, with the fake Turnkey organization and the fake storage. It uses Surfpool's cheatcodes, so it skips unless `TOKEN_E2E_RPC` names a surfnet:

```bash
TOKEN_E2E_RPC=http://127.0.0.1:8899 TOKEN_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
```

CI's "Program" job runs it after the pull-key test, on the same surfnet.

## Trusted sale

Connections deposit SOL into each other's open trusted sales and take it back (`docs/creator-withdrawal-model.md`, Connections and Presale and launch; `docs/connections-and-approvals.md`, Approval flow). Every deposit carries an approval signed with Bench's approval key, which the program checks on-chain.

**The page** is the token's own, `/token/<number>`, until the token is live (`app/components/site/sale-view.tsx`; `docs/docs-index.md`, step 9, part 5):

- The sale's figures and its participants come from `GET /api/market/tokens/<number>` and `…/participants` (Market data, below). A member's own deposit and wallet are read by their own browser from the chain (`app/lib/trusted-sale/ticket.ts`, `app/lib/hooks/use-sale.ts`).
- Who may deposit, why an amount can't be deposited and what a number without a token means are plain functions (`app/lib/trusted-sale/decisions.ts`); what a failed deposit or take-back tells the member is `app/lib/trusted-sale/errors.ts`.
- A deposit needs `APPROVAL_SIGNER_KEYPAIR_PATH` on the server that prepares it (item 1): without it the page's deposit ends with "Deposits and take-backs aren't available right now".

1. **The approval key.**
   - Locally and on devnet, it's a gitignored keypair file: `solana-keygen new --no-bip39-passphrase -o anchor/keys/bench-local-approval-keypair.json`. Production refuses a file; there, the key comes from the key-management service.
   - Set it in the program's settings with the admin keypair, from the repository root in WSL:

     ```bash
     ~/.bun/bin/bun scripts/set-approval-signer.ts http://127.0.0.1:8899 anchor/keys/bench-local-admin-keypair.json \
       "$(solana-keygen pubkey anchor/keys/bench-local-approval-keypair.json)"
     ```

   - Then set `APPROVAL_SIGNER_KEYPAIR_PATH` in `.env.local` to the file's path.
2. **The endpoints:** `POST /api/trusted-sale/prepare` builds the signed-in member's deposit or withdrawal, the member signs it in the browser with their Turnkey session, and `POST /api/trusted-sale/relay` checks it again and sends it. `app/lib/trusted-sale/client.ts` wraps both for the UI (`depositIntoTrustedSale`, `withdrawFromTrustedSale`).
3. **A run on a real cluster** (devnet), for the connected generated members in a local database, through the same prepare and relay code. Run it on Windows, where Node is:

   ```bash
   npm run trusted-sale:devnet -- --fund-from <keypair.json>   # tops up each depositor to 0.05 SOL, then deposits, withdraws and deposits again
   npm run trusted-sale:devnet -- --close-due                  # about 10 minutes later: closes empty tickets, refunding their rent
   ```

### End-to-end test

`tests/e2e/trusted-sale.e2e.test.ts` sets up the approval key and two opened tokens on a surfnet. It goes through the real prepare and relay code with fake-Turnkey members: deposits, a withdrawal, a deposit again right after, the refusals, a withdrawal without Bench, and closing a ticket after time travel. It skips unless `TRUSTED_SALE_E2E_RPC` names a surfnet:

```bash
TRUSTED_SALE_E2E_RPC=http://127.0.0.1:8899 TRUSTED_SALE_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
```

CI's "Program" job runs it after the pull-key and token-creation tests, on the same surfnet.

## Close and launch

Once Bench has opened launches, an owner closes their trusted sale with one signature. The launch follows in two permissionless instructions: `dlmm_create_pool` creates the token's pool on Meteora DLMM Pro through Bench's own config (since 2026-12-10; a launch pool before), closed to everyone but the program, with a guard of 10 tokens in it since step 58, and `dlmm_launch` takes the guard out, puts the price back on the floor where someone moved it, puts the whole supply into the program's position and buys with the presale. The depositors' tokens are then paid out in batches (`docs/creator-withdrawal-model.md`, Presale and launch and Closing the trusted sale; `docs/dlmm-pro.md`, section 2, item 2).

In the app, the close is two endpoints and a browser helper, like a deposit: `POST /api/close-sale/prepare` builds the owner's close on a recent blockhash, the browser signs it (`app/lib/close-sale/client.ts`), and `POST /api/close-sale/relay` checks it again, adds `bench_payer`'s signature and sends it until it lands or its blockhash runs out. If the blockhash runs out first, the browser prepares a fresh close and signs it by itself, three closes at most; after a lost answer it asks again with the same signed close. Nothing about a close is kept (until 2026-11-15 it ran on one of Bench's durable nonce accounts and waited in a table). The relay then launches the token and pays its depositors (`app/lib/server/launcher.ts`); the settle job below finishes whatever that left.

1. **The launch settings.** The admin sets them, one script each, from the repository root, in this order. Each prints the settings afterwards:

   ```bash
   bun scripts/set-dlmm-template.ts <rpc-url> <admin-keypair.json> <M0 in SOL> <tick spacing> [order lamports]   # the template, e.g. 100 32
   bun scripts/set-dlmm-config.ts   <rpc-url> <admin-keypair.json> <config address>     # Bench's DLMM Pro config: DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2 on devnet and mainnet
   bun scripts/set-treasury.ts      <rpc-url> <admin-keypair.json> <treasury address>   # where Bench's share of the fees is forwarded to
   bun scripts/freeze-template.ts   <rpc-url> <admin-keypair.json> --irreversible       # the template can't change anymore
   bun scripts/open-launches.ts     <rpc-url> <admin-keypair.json> --irreversible       # from now on owners can close
   ```

   - Freezing the template and opening launches can't be undone, on any cluster: both scripts refuse to run without `--irreversible`.
   - Launches open only on a frozen template, with the treasury set (the program's rule since 2026-11-27, `TemplateNotFrozen`; `open-launches.ts` says so before it sends anything, since 2026-11-30). Setting the treasury creates the account Bench's half of the fees collects in, and that account must exist before a token can go live. Until 2026-11-30 this list had the last two the other way round, which the program refuses.
   - `set-dlmm-template.ts` sets the whole template, the starting market cap included (Tokens on Meteora DLMM Pro, below), and sends that market cap's exact starting price. Before it sends anything it refuses what the program would refuse: a starting market cap above 97,867.749250274 SOL, or one without a fee step of its own. `set-damm-config.ts`, `set-template.ts` and `set-launch-amm.ts` went with DAMM v2 in step 12's second release.
   - `set-dlmm-config.ts` (since 2026-12-10) names the config every new pool is created through; it is kept in the template's account, so it comes after the template. Before it sends anything it refuses what the program would refuse (`InvalidDlmmConfig`): an account that isn't a dynamic config of DLMM Pro's, one whose pool creator authority isn't the program's PDA, one with a permission or a partner share. It runs after the freeze too, and again for a new config: a pool keeps the config it was created through. Until a config is set, no launch starts (`DlmmConfigNotSet`) and the launcher waits.

   **Where the admin is a Squads multisig** (mainnet: `docs/docs-index.md`, step 23), no key file can sign: its vault signs only through the Squads program. Every admin script takes `--squads <vault address>` in the key file's place (`scripts/lib/squads-export.ts`). It then makes the same reads and refusals with the vault as the admin, simulates the instruction, and prints it as a transaction for the Squads app instead of sending anything: Developers, Transaction Builder, Add instruction, "Import base58 encoded tx", where `transaction.base58` is pasted. The printed JSON also lists each instruction's program, accounts and data (in hex and in base64), to compare with what Squads shows before signing. What is printed is a legacy transaction with the vault as its fee payer and only signer, a signature and a blockhash of zeros: the form `solana-verify export-pda-tx` prints for Squads, which can't be sent as it stands. Beside it stands the transaction's message alone (`message.base58`): what Squads' backup app imports, for when the Squads app can't be reached (Going to mainnet, below).

   ```bash
   bun scripts/init-global.ts         <rpc-url> --squads <vault> <origin>            # initialize_global (the vault must be the upgrade authority), or set_passkey_origin once the settings exist
   bun scripts/set-admin.ts           <rpc-url> --confirm --squads <vault>           # accept_admin, where a key named the vault; `--squads <vault> --name <address>` names a new admin
   bun scripts/set-bench-payer.ts     <rpc-url> --squads <vault> <payer address>     # set_bench_payer: the payer then confirms with its own key (`--confirm <payer-keypair.json>`), which has no Squads mode
   bun scripts/set-approval-signer.ts <rpc-url> --squads <vault> <address>
   bun scripts/set-treasury.ts        <rpc-url> --squads <vault> <treasury address>
   bun scripts/set-dlmm-template.ts   <rpc-url> --squads <vault> <M0 in SOL> <tick spacing> [order lamports] --freeze --irreversible   # the template and its freeze as ONE transaction (the audit's F-10 and F-13); without the two flags, the template alone
   bun scripts/set-dlmm-config.ts     <rpc-url> --squads <vault> <config address>    # set_dlmm_config; nothing printed where the settings name that config already
   bun scripts/freeze-template.ts     <rpc-url> --squads <vault> --irreversible
   bun scripts/open-launches.ts       <rpc-url> --squads <vault> --irreversible
   bun scripts/upgrade-program.ts     <rpc-url> --squads <vault> <buffer> <wallet the SOL comes back to> <the build's SHA-256>   # the loader's upgrade of the program itself (Going to mainnet, item 4); Squads mode only
   ```

   - `set-treasury.ts` and `set-dlmm-template.ts` take lamports from the admin (the fee account's and the settings' rent), so in this mode they refuse while the vault holds too little.
   - The emergency plan's two transactions, `set_passkey_origin` (`init-global.ts`) and `set_approval_signer`, can be printed ahead of time the same way (`docs/connections-and-approvals.md`, §6).

   **Reading the settings back** (`scripts/checks/settings.ts`, read-only; the audit's F-10, F-12, F-13, F-26 and F-28): after the admin, or its multisig, has changed them, and before launches open.

   ```bash
   bun scripts/checks/settings.ts [--mainnet | --local] --admin <address> --payer <address> --approval <address> \
     --treasury <address> --origin <site address> --launches open|closed --frozen yes|no --template "<M0 in SOL> <tick spacing> [order lamports]" \
     --config <address>
   ```

   - The RPC is `SOLANA_RPC_URL` (devnet), or with `--mainnet` `MAINNET_RPC_URL`, from the environment and never an argument; the chain's genesis hash must be the cluster's. `--local` is for a chain on this machine.
   - Neither devnet's form nor mainnet's takes an RPC on this machine (since 2026-12-01). A local copy of a cluster answers with that cluster's genesis hash, so the hash can't tell the copy from the cluster: in the rehearsal of 2026-11-30 the mainnet form passed on a copy of mainnet. A copy is read with `--local`, which prints the genesis hash it answers with and holds the treasury to no pin.
   - Each flag says what a setting should be; one that isn't given isn't compared, and its line says so. Always checked: nobody waiting to confirm as admin or payer, the approval key not the payer, no published test key in any role, the stored treasury the one the app pins for the cluster (`app/lib/server/treasury-pins.ts`), the fee account at its rent minimum, and the treasury's wrapped-SOL account in place. `--template` takes what `set-dlmm-template.ts` takes, and all eleven stored values are compared with what that script works out. `--config` compares the stored DLMM Pro config (since 2026-12-10), and whenever one is stored it is also checked to be one the program takes: DLMM Pro's, a dynamic config of the program's PDA, no permission, no partner share.
   - Exit code 0 only when every check made passed.

2. **A local surfnet** that doesn't fork a cluster has no DLMM Pro. Load its build from the test fixtures, 0.2.0 since step 58 (Tokens on Meteora DLMM Pro, below), then set the template as above.

3. **The settle job** finishes what a close's own follow-up left unfinished: it launches every closed sale, pays out every live token that still has unpaid tickets, and closes empty tickets whose approval has expired. Since step 6 it also forwards Bench's share of the fees (The pull, below), and since step 7 it collects Bench's half of the trading fees first (Claiming fees, below). It reads the server's settings from the environment or `.env.local` (`SOLANA_RPC_URL` and `BENCH_PAYER_KEYPAIR_PATH`; the settings ask for `DATABASE_URL` too, but the job never connects to it) and prints counts only. Run it on Windows, where Node is:

   ```bash
   npm run settle-sales -- --dry-run            # lists what a run would do and simulates each launch; sends nothing
   npm run settle-sales -- --run --max-sol 2    # does it, and stops before it has spent more than 2 SOL, as it counts its own fees and rent
   ```

   - Everything is decided from the chain's state, so it can run next to the app, and again at any time. The jobs' process runs it every minute, one run at a time (The jobs on a schedule, below).
   - Exit code 0 when nothing failed, 1 otherwise, 2 for a usage error.

4. **A run on a real cluster** (devnet), with the generated members in a local database, through the same backend code as the app. Run it on Windows, where Node is:

   ```bash
   npm run close-and-launch:devnet                              # a survey: settings, sales, wallets, connections. Sends nothing
   npm run close-and-launch:devnet -- --deposit dn4:dn3:0.001   # dn4 deposits into dn3's sale, through prepare and relay
   npm run close-and-launch:devnet -- --expect-refusal dn1      # while launches are closed: a close must be refused
   npm run close-and-launch:devnet -- --expect-reopened dn9     # within a day of a lapsed close: a close must be refused, nothing sent
   npm run close-and-launch:devnet -- --launch dn1              # pull key, close, launch, payouts, then the read-back
   npm run close-and-launch:devnet -- --close dn3               # pull key and close only: the settle job launches and pays
   npm run close-and-launch:devnet -- --outsider dn7:dn5        # on DLMM Pro: dn7 tries to create the pool of dn5's token, in simulation only; must be refused
   ```

   - `--deposit` needs `APPROVAL_SIGNER_KEYPAIR_PATH`. A variable set on the command line wins over `.env.local`, so a rehearsal on a surfnet that forks devnet is the same commands with `SOLANA_RPC_URL=http://127.0.0.1:8899` in front.
   - The owner signs their close with their fake-Turnkey wallet, where a browser would sign with its Turnkey session, and the browser's own client (`closeTrustedSale`) hands its requests to the routes' handlers in the script's process. Everything else is the app's: prepare, the relay, the launcher; the client asks again, or prepares and signs a fresh close, by the browser's rules.
   - The owner's pull key is a software passkey derived from their X id, so a later run can approve with it again. Anyone could compute it: generated members only. Since 2026-11-26 its registration carries Bench's approval of the key, which the script signs with the dev approval key (`APPROVAL_SIGNER_KEYPAIR_PATH`): the relay and the program want one, and Bench's own route gives one only for a member's sign-in passkey.
   - `--launch` can be run again: it picks up where an earlier run stopped, and on a finished launch (also one the settle job made) it only reads back.
   - `--launch` takes the launcher's launch (both steps in one transaction, one after the other, or the second alone; it says which) and reads it back against the template in Bench's settings and the token's DLMM record (`scripts/lib/dlmm-devnet-launch.ts`), the events from the program's calls to itself, and Bench's payer's cost to the lamport. Nothing is sent, the close included, until the template is set.
   - A second opinion on what it reads back: Meteora's own SDK, through `spike/scripts/24-dlmm-surfnet.ts` on a surfnet that forks devnet with nothing run on it. In `spike/`: `OWN_STATE=<a name> DLMM_PRO_SO=<devnet's DLMM Pro build> RPC_URL=http://127.0.0.1:8897 npx ts-node scripts/24-dlmm-surfnet.ts`. It holds every call Bench's program made into DLMM Pro, and each pool's history, against the SDK, and writes its counts, without any address, time or URL, to `spike/results/24-dlmm-surfnet-<name>.json` (`docs/docs-index.md`, step 12, On devnet). `spike/scripts/15-check-launch.ts` did this for launches on DAMM v2, and reads only devnet's retired tokens now.

### End-to-end test

`tests/dlmm-e2e/close-and-launch.e2e.test.ts` runs the backend's own code against the real programs (Tokens on Meteora DLMM Pro, below, says how to run it). Among its cases, the ones `tests/e2e/close-and-launch.e2e.test.ts` ran on DAMM v2 until step 12's second release: a close refused before launches open; the close through prepare and the relay, launched and paid out by the launcher; a blockhash that runs out, after which the browser's own code (`closeTrustedSale`, through the routes' handlers) prepares and signs a fresh close, which lands; a sale closed another way while the relay sends its close, launched and paid out by the settle job; floored shares, the dust and nothing paid twice.

Opening launches can't be undone, so on a surfnet where an earlier run opened them the refusal before launches open is skipped.

## Tokens on Meteora DLMM Pro

Bench launches on Meteora DLMM Pro, through Bench's own config since 2026-12-10 (in launch pools from 2026-11-24), and only there (decided 2026-11-24; `docs/dlmm-pro.md`): step 12's second release took Meteora DAMM v2, Bench's first AMM, out of the program and the app (`docs/docs-index.md`, step 12). Each launch record says which AMM its token is on, and the app reads it in one place (`app/lib/amm/venue.ts`). A token launched on DAMM v2 (devnet has 25, mainnet none) is retired: Bench's lists, pages and jobs leave it out, and its owner's page says so in one sentence.

1. **The template** (`set-dlmm-template.ts`, under Close and launch): tick spacing 32 gives the start at 100.017 SOL for `M0` = 100 SOL. The script checks what it can before it sends, and prints the settings before and after.

   - The template holds the starting market cap `M0` itself since step 12's second release, so nothing else has to be kept in step with it.
   - **Bench's config** comes after the template (`set-dlmm-config.ts`, under Close and launch): `DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2`, at the same address on devnet and mainnet, whose only pool creator authority is the program's PDA. A token's pool is the pool of the token and wrapped SOL through it, which only Bench's program can create (`docs/dlmm-pro.md`, section 2, item 2). From 2026-11-24 to 2026-12-10 there was no config: a token's pool was its pair's launch pool.

2. **A local surfnet** gets DLMM Pro's build from the fixtures (0.2.0 since step 58: the build devnet runs since 2026-12-11 and mainnet since 2026-12-18), and Bench's config at its real address, created as Meteora created it (DLMM Pro's own `create_dynamic_config`, signed by a stand-in for Meteora's operator); then the admin sets it as on devnet:

   ```bash
   bun scripts/surfnet-load-dlmm.ts http://127.0.0.1:8899 "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)"
   bun scripts/set-dlmm-config.ts http://127.0.0.1:8899 anchor/keys/bench-local-admin-keypair.json DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2
   ```

3. **The launcher and the settle job** launch on DLMM Pro. A launch is two instructions: both in one transaction where they fit, one after the other where they don't (SOL sent beforehand to the pool's future addresses), and the second alone where anyone's first step landed. Since step 58 the first leaves a guard of 10 tokens in the pool, and the second takes it out and puts the price back on the floor before it launches (`docs/dlmm-pro.md`, section 2, item 2); a launch Meteora's switch holds (DLMM Pro 0.2.0) waits, counted apart, and is no failure (item 9 there). The settle job's dry run says how many launches take two transactions. Bench's payer must hold 0.085 SOL before it takes a close. Two outcomes end a launch with an alarm instead of another try, and make the settle job's run fail: `pool-taken` (the token's one pool address holds a pool that isn't Bench's, which only the program's PDA can create through Bench's config) and `too-many-calls` (the pool's creation alone no longer fits a transaction, which it does with today's builds). While no config is set, a launch that falls due waits, its orders revealed first. A sale whose pool can't be created (either alarm, or any other refusal of the node's) keeps its levels hidden for 12 hours after its close; from then on its orders are revealed too, and only the launch waits (since 2026-12-10; `creator-withdrawal-model.md`, Presale and launch, Bench's backend).

### End-to-end tests

`tests/dlmm-e2e/` runs on the surfnet the other end-to-end tests use, started with mainnet's limit on nested calls (a surfnet raises it by default):

```bash
surfpool start --offline --ci --daemon --no-deploy --airdrop-amount 0 \
  --disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj
DLMM_E2E_RPC=http://127.0.0.1:8899 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e:dlmm
```

From WSL, run the script's own command (`bun test --conditions=react-server ./tests/dlmm-e2e`) with the variables in front: WSL's `npm` may be Windows' and not pass them on, and then every test skips.

Five files, 63 tests. Since step 12's second release they also hold the cases of the DAMM v2 suites of `tests/e2e` that guard code DLMM Pro uses too:

- `close-and-launch.e2e.test.ts`: one transaction; every future address funded below its rent, so two; a stranger's first step and extra index account, finished by the settle job; a stranger's buy from the launch's guard between the two steps, finished by the settle job, with the second step's calls into DLMM Pro, every token and lamport accounted for, and what the buyer paid waiting for the owner (since step 58); a close that lapsed between the steps; payouts; nobody else can create a token's pool (a stranger who signs as the config's authority, one who names Bench's PDA unsigned, a newcomer's and a poor wallet's attempts in simulation, and with the stranger written into the config as its authority their attempt would land; then the address in use); the devnet script's own read-back, held to three of these launches; and the close's own cases (Close and launch, above).
- `pull.e2e.test.ts`: a pull through the relay after a buy, exactly as "trusted with" showed; a second pull at once; lamports sent beforehand to the addresses whose rent Bench's payer lends; dust; a claim exactly as shown; after a pull, the largest sale exactly onto the floor; the settle job's collection and the token's history read back with each event's amounts; a pool DLMM Pro opened; the treasury, an approval sent twice, a stranger's position refused, the claim refusals, collections, the sweep, the pull watch, the index job, and one transaction that collects for two tokens. With `DLMM_E2E_RECORD=app/lib/server/test-fixtures/program-actions/dlmm-e2e.json` it writes the collection, the claim and the pull as the node keeps them, which the event reader's unit tests run on.
- `trade.e2e.test.ts`: buys and sales through the trade box's code, fills exactly as quoted across the floor's tick array's boundary, each held to DLMM Pro's own swap event, the fee's parts, the pool and the wallet, to the lamport; the race that settled which tick arrays a buy names; slippage; a trade made the page's way while someone else's buy lands.
- `market.e2e.test.ts`: a sale's projection against what its launch then does, the snapshot against the pool, the trades list's mark, the holders.
- `portfolio-cost.e2e.test.ts`: what a member's tokens cost, to the lamport, read with the browser's own reader: after the payout, after a buy, after a part sold, after tokens sent in, and a second load that reads only what is newer.

CI's "Program" job runs them as a step of their own, on the same surfnet as `tests/e2e/`. The same files run on a local copy of mainnet, against the live DLMM Pro build: start the surfnet with `--rpc-url` naming a mainnet RPC instead of `--offline` (nothing is sent to mainnet). A build of Bench's program serves one version of DLMM Pro only (`docs/dlmm-pro.md`, section 2, item 6): step 58's runs on a copy of mainnet only once mainnet runs 0.2.0.

## The pull

A token's owner can pull its liquidity: every SOL buyers put in goes to the owner's wallet, the price drops exactly onto the pool's floor and the unsold tokens go back into the position, all in one instruction (`dlmm_withdraw_all`). It needs the owner's passkey, checked on-chain, and nothing may show that a pull is coming before it has landed (`docs/creator-withdrawal-model.md`, Pull and restart and Pull without warning).

In the app, the pull is built in the owner's browser and sent to Bench in one request:

- `app/lib/pull/chain.ts` is what a page keeps loaded: the owner's token, its pool, the pull keys' counter and a recent blockhash, from the browser's RPC. `GET /api/pull/config` has the public values a page needs besides.
- `app/lib/pull/client.ts` (`pullLiquidity`) asks the passkey to approve, builds the version 1 transaction, has the wallet sign it in the browser's Turnkey session, and only then posts it to `POST /api/pull/relay`.
- The relay (`app/lib/server/pull-relay.ts`) accepts only the signed-in member's own pull, simulates it, adds `bench_payer`'s signature and submits it: as a Jito bundle where Jito runs, through the server's RPC on localnet and devnet (`app/lib/server/pull-submitter.ts`). It logs and stores nothing.

1. **The treasury.** Bench's half of the claimed fees collects in an account of the program. The admin names the address it is forwarded to, once per cluster; the script also brings that account up to its rent minimum:

   ```bash
   bun scripts/set-treasury.ts <rpc-url> <admin-keypair.json> <treasury address>
   ```

   The treasury has to be set before launches are opened (see Close and launch). Where launches were opened before that rule, as on devnet, pulls work without a treasury and only the forwarding waits.

2. **The settle job** (`npm run settle-sales`, as in Close and launch) forwards Bench's share to the treasury (`sweep_treasury`) once 1 SOL has collected (0.05 SOL until 2026-12-04). Before that it collects Bench's half from the live tokens' positions (Claiming fees, below). No restart is ever owed, so since step 12's second release it has none to finish.

3. **The dev page.** `/dev/pull` pulls the signed-in member's own token with a real passkey, through the same code. It needs a live token and a registered pull key (`/dev/pull-keys`) for that member, and exists only in dev builds. Open it at the origin the program's settings name.

4. **The private path on mainnet.** Jito runs only on mainnet, so the code a pull is submitted with there is checked with a stand-in: one lamport from a test wallet to itself, with the tip and the marker a pull carries, through the app's own submitter. It costs that wallet the fee and the tip. Run it again before the first real pull:

   ```bash
   JITO_TEST_RPC_URL=<mainnet rpc> node --conditions=react-server --experimental-transform-types --import ./scripts/resolve-ts.mjs scripts/jito-stand-in.ts
   ```

   The RPC URL is read from the environment only and never printed; the wallet is one used for nothing else (`JITO_TEST_KEYPAIR`, by default `~/.config/bench/mainnet-jito-test-keypair.json`).

5. **A run on a real cluster** (devnet), with the generated members in a local database, through the same code as the app:

   ```bash
   npm run pull:devnet                           # a survey: the treasury, the fees, every live token and its pull keys. Sends nothing
   npm run pull:devnet -- --pull dn1             # dn1 pulls: the page's loader, the passkey, the wallet, Bench's relay; then the read-back
   npm run pull:devnet -- --buy dn2:dn1:0.01     # dn2 buys dn1's token on its pool, from their own wallet
   npm run pull:devnet -- --sweep                # forwards Bench's fees to the treasury now, whatever has collected
   npm run pull:devnet -- --inspect <signature>  # a pull made in a browser with a real passkey, read back from its transaction. Sends nothing
   ```

   - The owner approves with the software passkey that `close-and-launch:devnet` registered for them, and signs with their fake-Turnkey wallet. Everything else is the app's: the loader and `pullLiquidity`, the route's handler, the relay with the server's settings.
   - Every token goes through these steps on DLMM Pro (`scripts/lib/dlmm-devnet-pull.ts`): its events are read from the program's calls to itself, never from the log, which devnet cuts at 10 KB; `--gift` sends to the four addresses whose rent Bench's payer lends; `--outside` is a stranger's position, simulated only, which DLMM Pro must refuse (6040: the pool is closed). The DAMM v2 cases went with step 12's second release (someone else's liquidity in the pool, a restart owed). Its other steps: `--sell`, `--send`, `--collect`, `--claim`, `--expect-collect-refusal` (a collection that would bring Bench nothing: Bench sends none, and the program refuses one built anyway, in a simulation) and `--expect-claim-refusal` (a claim Bench must refuse before the owner signs anything).
   - A run can be rehearsed on a surfnet that forks devnet: the same commands with `SOLANA_RPC_URL` and `PUBLIC_SOLANA_RPC_URL` set to it.
   - A second opinion with Meteora's own SDK: script 24 on a surfnet that forks devnet (Close and launch, above) holds each pull's calls into DLMM Pro, and the pool after it, against the SDK too. `spike/scripts/17-check-pull.ts` did this for pulls on DAMM v2, and reads only devnet's retired tokens now.

### End-to-end test

`tests/dlmm-e2e/pull.e2e.test.ts` pulls the way an owner's browser does: the page's loader, a software passkey's approval, the member's fake-Turnkey wallet, and the relay's handler with the app's own wiring for a cluster without Jito (Tokens on Meteora DLMM Pro, above, has its cases and how to run it). Until step 12's second release `tests/e2e/pull.e2e.test.ts` did the same on DAMM v2, with an outsider's position and a restart left owed.

## Claiming fees

Every trade pays the pool's fee, and what isn't Meteora's collects in the token's position: half of it is the owner's, half is Bench's. Each takes their half without a pull and without the other (`docs/creator-withdrawal-model.md`, Requirement 5 and Fees). DLMM Pro pays out all of a position's fees at once, so whoever comes first takes the other's half out too, to where it waits for them:

- **The owner's claim** (`dlmm_claim_fees`) needs their wallet's signature and no passkey. It pays the owner their half and everything else of theirs that waits in the token's SOL vault, and Bench's half goes to the program's fee account.
- **Bench's collection** (`dlmm_collect_fees`) needs no signature but the fee payer's, so anyone can send it. Bench's half goes to the program's fee account, and the owner's half waits in the token's SOL vault for their next claim or pull.

In the app, a claim is two endpoints and a browser helper, like a deposit:

- `app/lib/claim-fees/chain.ts` (`loadClaimable`) is what an owner's page reads from the browser's RPC: the fees the position holds (`app/lib/dlmm/claimable.ts`, the formula of Meteora's DLMM Pro SDK), what waits in the SOL vault, what a claim would pay, and the reason if Bench would refuse one.
- `app/lib/claim-fees/client.ts` (`claimFees`) asks `POST /api/claim-fees/prepare` for the claim and what it would pay, has the wallet sign it in the browser's Turnkey session, and posts it to `POST /api/claim-fees/relay`.
- The relay (`app/lib/server/claim-fees-relay.ts`) builds the claim again for the signed-in member's own wallet and token, takes only a message that is the same byte for byte, simulates it, and only then adds `bench_payer`'s signature and sends it. It logs refusal codes only and stores nothing.
- Bench refuses a claim before the owner signs where the program would refuse it (nothing to pay, a payout that would leave the wallet below its rent minimum, or, since 2026-11-26, a wallet that isn't a plain wallet any more) and where it would pay the owner less than 0.00001 SOL, the fee Bench pays for a claim. The last is Bench's rule only: the program takes any claim that pays the owner something, from any fee payer.
- One claim per member is relayed at a time, and ten in ten minutes. A claim that was sent and not seen to land is answered as "not confirmed": it may still land, so the page should load what is left to claim before the owner claims again.

1. **The settle job** (`npm run settle-sales`, as in Close and launch) collects for Bench. Before it forwards the fees, it reads every live token's position and sends `dlmm_collect_fees` where Bench's half has reached 0.01 SOL. A dry run lists how many tokens that is and counts their fees towards what a run would forward. A token whose fees can't be read is counted and passed over; the forwarding doesn't depend on the collections.

2. **The dev page.** `/dev/pull` also shows the signed-in member what a claim would pay ("Your fees") and claims it, through the same code. Dev builds only.

3. **A run on a real cluster** (devnet), with the generated members in a local database, through the same code as the app:

   ```bash
   npm run pull:devnet                                  # the survey also lists each live token's fees: in the position, Bench's half, what waits for the owner
   npm run pull:devnet -- --collect dn1                 # Bench collects its half of the fees of dn1's token now, whatever the amount
   npm run pull:devnet -- --expect-collect-refusal dn1  # nothing for Bench in the position: Bench sends no collection, and the program refuses one in simulation
   npm run pull:devnet -- --claim dn1                   # dn1 claims: the page's reader, prepare, the wallet, the relay; then the read-back, to the lamport
   npm run pull:devnet -- --expect-claim-refusal dn1    # a claim Bench must refuse before anything is signed, with the reason the page gave
   npm run pull:devnet -- --send dn3:dn4:all            # dn3 sends all their SOL to dn4: an empty wallet, for the claim it can't take
   npm run pull:devnet -- --gift dn6:dn1:0.002          # dn6 sends SOL to the wrapped-SOL address of dn1's token: the next claim's read-back says where it went
   npm run pull:devnet -- --inspect <signature>         # a claim made in a browser, read back from its transaction. Sends nothing
   ```

   - The owner signs with their fake-Turnkey wallet. Everything else is the app's: the page's reader and `claimFees`, the routes' handlers, the relay with the server's settings, and the settle job's own collection.
   - A second opinion on the numbers: script 24 on a surfnet that forks devnet (Close and launch, above) holds each claim's and collection's calls into DLMM Pro against the SDK, and `app/lib/dlmm/claimable.test.ts` holds the app's formula for a position's unclaimed fees to the SDK's (`spike/scripts/22-dlmm-vectors.ts` writes what it is held to). `spike/scripts/18-check-claim.ts` did this on DAMM v2, and reads only devnet's retired tokens now.

The end-to-end test is the pull's (`tests/dlmm-e2e/pull.e2e.test.ts`, above).

## Market data

Bench keeps no candles and stores no trades (`docs/docs-index.md`, steps 8 and 9; `docs/decisions/charts-and-market-data.md`). A live token's numbers are read from the chain, its chart is GeckoTerminal's, its trades are read from the chain when a page asks for them (Trading, below), and what Bench's own program did on it is read into the database.

- **The numbers** (`app/lib/market/numbers.ts`, `app/lib/server/market-chain.ts`): price, market cap and "trusted with" for every live token, from its pool, Bench's position in it and the token's vault, read in one request so all are from the same moment. "Trusted with" is what the owner's pull would take out of the pool for them right now: the SOL of the program's position, less what the pull's own small sale costs (since 2026-11-19; `docs/creator-withdrawal-model.md`, Fees).
- **Dollars first** (`app/lib/server/sol-usd.ts`): every figure is given in dollars and in SOL. The SOL/USD rate comes from CoinGecko's API (`COINGECKO_API_KEY`; Birdeye's until 2026-12-02), asked once a minute at most and only while someone is looking (every 15 seconds until 2026-11-14). Without a key, or once CoinGecko hasn't answered for 10 minutes, the dollar figures are null and the SOL figures stand alone. On mainnet a live token's 24h change, 24h volume and 7-day line come from GeckoTerminal, through CoinGecko's API (`app/lib/server/market-trends.ts`; Birdeye's until 2026-12-02): every hour (every minute in a token's first hour, and every 15 seconds then while there are none; later, every 5 minutes while there are none), and every 4 hours for the line. Without that key they show "—".
- **A trade's dollars** (`app/lib/server/sol-usd-hours.ts`, `app/lib/market/hour-rates.ts`): the token page's trades are shown in dollars at SOL's price in each trade's hour, the SOL in brackets, and so are the owner's pulls among them (since step 46). The server reads SOL's hourly price from CoinGecko's API (`app/lib/server/coingecko-hours.ts`; no answer waits for it) and keeps a year of it in memory; CoinGecko has an hour's price some minutes after the hour, so it is asked for again every 5 minutes until then; the page asks `GET /api/market/sol-usd/hours?at=<hour>,…` for the hours of the trades it shows. A trade whose hour has no price shows SOL alone, except in the last two hours, where today's rate stands in. This runs on every cluster, devnet included: SOL's price is the same everywhere.
- **The routes** `GET /api/market/tokens` and `GET /api/market/tokens/<number>` are public and read-only: they say what the chain shows anyone, and one figure that isn't the chain's, how many people each token's owner is connected with (`connections`; null where Bench can't tell). Both are answered from one snapshot that the server re-reads every 5 seconds at most (the list of every token, with the phase of its sale, every 60), and a sale's figures from one read of every sale's state, every 5 seconds at most; a sale's participants are read again only when its figures change, one sale a second at most. So RPC use doesn't grow with visitors. A token's own route also lists its newest 50 pulls, and before the launch it answers the token's trusted sale instead (`sale`, with `token: null`). No answer names a token's owner, by wallet or otherwise.
- **Who is behind a token** is said by two other routes, and the browser puts their answers together with the tokens by number (`app/lib/people/`), so a person is never sent together with a wallet:
  - `GET /api/market/people` is public and the same for everyone: the profiles that are public, because their owner published them or has pulled the liquidity of their token. `GET /api/me/people` is the signed-in member's own, never cached: themselves, their connections, the members who invited them, and for each live token which of their own connections are connected to its owner.
  - Who may see whom is decided in one place, `app/lib/server/visibility.ts`. That an owner has pulled is read from the chain each time and never stored.
  - Which member owns a live token is worked out in memory and never stored (`app/lib/server/token-directory.ts`): the token's state names its owner's wallet, the wallet's keyed hash finds the member, and the member's own token number must be the token's. Where it isn't, nobody is named for that number and no count is shown; the market routes say so per token (`ownerConfirmed`), and a page puts a person to a number only where they do. Connections are counted up to the last 10-minute mark of the database's clock, so a count doesn't move the moment a connection is made, on whichever server it is read.
  - `app/lib/server/route-sources.test.ts` reads the route files: nothing under `/api/market/` may load the session's code or read a request's cookies, and every route under `/api/me/` must answer `private, no-store`.
- **The chart** (`app/components/token-chart.tsx`, `app/lib/market/geckoterminal-chart.ts`) is GeckoTerminal's own page of the token's pool, the chart alone, in a sandboxed frame that is sent no referrer; with 1-minute candles in a token's first 6 hours, 15-minute ones after. GeckoTerminal follows mainnet only: on localnet and devnet the component shows a note in the chart's place. It shows one right after a launch too, until GeckoTerminal has the pool's first candle, about half a minute (`app/lib/server/first-candles.ts`; for 10 minutes at the most): before that the frame would show GeckoTerminal's "not found" page.
- **Birdeye in its place** is one setting, `MARKET_DATA_SOURCE=birdeye` on the web service (unset or `geckoterminal`: as above; any other word and the server doesn't start). It brings back Birdeye's embedded chart (`app/lib/market/birdeye-chart.ts`) and SOL's hourly price from Birdeye's history (`app/lib/server/birdeye-hours.ts`, with `BIRDEYE_API_KEY`, its requests a second apart through one gate per server), as both were until 2026-12-14. The SOL/USD rate and the 24h figures stay CoinGecko's either way.
- **How soon GeckoTerminal has a new pool** is measured by `npm run check:geckoterminal` (`scripts/checks/geckoterminal-launch.ts`; `-- --minutes <n>` and `--pools <n>`, an hour unless told otherwise). It follows every new DLMM Pro pool on mainnet, a Bench launch among them, and prints how long after its first trade the pool was listed and had its chart page, its first candle and its token's 24h figures. It learns of a pool from GeckoTerminal's list, which can be some 20 seconds behind the candle itself, so its times are the latest, not the soonest. Read-only, with `COINGECKO_API_KEY` from `.env.local`.
- **What Bench's program did** (`app/lib/server/token-events.ts`, `program-actions.ts`, `program-logs.ts`): each live token's pulls, fee claims and collections, read from the chain's finalized history into `token_events` (restarts, which DAMM v2's `reseed` finished, until step 12's second release).
  - Every instruction of Bench's on a live token names the token's launch record and trades don't, so that record's own list of transactions is all that is read: the oldest first, one slot at a time, each slot whole. A slot with more than 16 of them is read as its block, in one request, so nobody can stall the job's reading of a token by filling a slot. If the node doesn't serve that block, the job fetches the slot one by one where it kept all of it.
  - What happened is taken from the instructions that ran, which the node keeps whole and nobody can forge. The amounts are the program's own event's, from the logs.
  - Logs are cut off after 10,000 bytes, and whoever sends a transaction can fill them. So amounts are taken only from logs that are whole and show exactly one event per instruction. Otherwise the row is stored without amounts and waits for a person. A collection is the exception, because anyone can send one: its amounts are then read from the transfers it made.
- **The watch** (`app/lib/server/pull-watch.ts`; `docs/creator-withdrawal-model.md`, Pull without warning 7): for each pull, every transaction that took SOL out of its pool in the pull's own slot, in the 151 blocks before it (as long as its blockhash can have lived) and in the 10 minutes before that. The facts are stored in `pull_checks` and `pull_check_outflows`, and the verdict is worked out from them.
- None of the new tables holds a wallet, a member or a lookup hash (`docs/connections-and-approvals.md`, Storage).

1. **The job** reads the events and checks the pulls. It needs the server's RPC and the database, and no key: it sends nothing.

   ```bash
   npm run index-tokens -- --dry-run   # what a run would read and check; stores nothing
   npm run index-tokens -- --run       # reads every live token's new transactions and checks every pull that has no check yet
   npm run index-tokens -- --report    # the findings that wait for a decision, with their evidence; reads only the database
   ```

   - A run and a dry run print counts, and the mint of a token whose reading needs a person. The report prints signatures and validators' identities, which are public on the chain.
   - The job ends with exit code 1 while something waits for a decision:
     - a finding: a pull whose verdict is `front-run` or `leak suspected`;
     - a pull that still can't be checked an hour after it landed;
     - a transaction stored without its amounts, or one of which it can't be told what Bench's program did in it.
   - A front-run is settled by listing its validator in `app/lib/server/validator-blocklist.ts` (`VALIDATOR_BLOCKLIST`). Everything else, and a front-run where no validator is to be listed, is settled by listing the transaction as reviewed in the same file (`REVIEWED_TRANSACTIONS`). Both lists are edited by hand; `--report` prints each entry ready to paste.
     - A reviewed entry names what it settles (`settles: ["front-run"]`, `"leak suspected"`, `"unchecked"`, `"not read whole"`) and settles nothing else on that transaction.
     - Listing a validator settles the pulls it front-ran up to the day in its `since`. A pull it front-runs after that day is a finding again. A `since` that is no day of the calendar, or a day that hasn't begun by UTC, settles nothing.
   - A run also ends with exit code 1 when a token couldn't be read to the point the chain is at:
     - the launch record counts a pull that isn't stored an hour after it landed;
     - its transactions have waited for more than an hour because a run reads only so many;
     - the node has listed a transaction for an hour without serving it;
     - the node's list of the token's transactions wasn't whole.
   - `--read-limit <n>` with `--run` raises how many requests a run makes for one token's transactions and blocks (1,000 by default), for a token that stays behind.
   - `--check-limit <n>` with `--run` raises how many transactions one pull's check reads (1,000 by default) and, 50 for each, how many entries of the pool's list it looks at, for a pull that stays unchecked as `too-many-transactions`.
   - `--noted` with `--report` also lists the pulls before which SOL left their pool without it amounting to a finding. A run only counts them.
   - The jobs' process runs it every 5 minutes (The jobs on a schedule, below). Between runs, a token's route starts the reading for its own token when the chain counts a pull that isn't stored: one reading at a time, at most every 15 seconds, of 2,000 list entries and 50 requests at most, and of no whole block: a slot with more than 16 of the token's transactions waits for the job.

2. **The dev page.** `/dev/market` lists the live tokens with their numbers, a token's pulls, fees and checks, and embeds GeckoTerminal's and Birdeye's charts for any mainnet token and pool you name. Dev builds only.

3. **A second opinion on the numbers:** on DLMM Pro the price, the market cap and "trusted with" come from `app/lib/dlmm`, whose tests hold them to Meteora's own SDK (`numbers.test.ts`, `recorded.test.ts`; `spike/scripts/22-dlmm-vectors.ts` and `23-dlmm-recorded.ts` hold what they are held to against the SDK). `spike/scripts/19-check-market.ts` compared them with a saved answer of `GET /api/market/tokens` on DAMM v2, and reads only devnet's retired tokens now.

The end-to-end test is the pull's (`tests/dlmm-e2e/pull.e2e.test.ts`, above): it reads back what its pulls, claims and collections left on the chain, with each event's amounts, and runs the pull watch and the index job.

## Trading

A member buys and sells a live token from their own wallet. Their browser reads the pool, quotes the trade, builds it and signs it, and their wallet pays the network fee: no Bench server is in a trade's path (`docs/creator-withdrawal-model.md`, Fees and Who pays transaction fees and rent). Where trades go through Jito (mainnet: `app/lib/server/trade-paths.ts`), a large trade also carries a small tip and goes from the browser straight to Jito first, then after about 3 seconds the normal way too, as the same signed transaction; nothing of it is shown (Fees: Large trades go privately through Jito).

- `app/lib/dlmm/quote.ts`, through `app/lib/amm/trade.ts`, works out from the pool account what a trade fills for (what the trader receives, the fee, the price afterwards), the most that can be sold and the least a trade may bring, the member's slippage below its quote (`minimumOut` in `app/lib/trade/quote.ts`; 2.5% by default, set in the trade box and kept in the browser by `slippage-setting.ts`).
- `app/lib/amm/trade-instructions.ts` builds the trade (`getTradeInstructionsFor`): one `swap` of Meteora's DLMM Pro, the whole amount for at least that minimum or nothing, between the member's token account and their wrapped-SOL account, which the trade creates and closes again (`wrapTradeSwap` in `app/lib/trade/instructions.ts`). A sale of everything closes the token account too. `tradeCosts` says what a trade needs in the wallet besides what it trades with.
- `app/lib/trade/referral.ts` finds the treasury's wrapped-SOL account, which receives the referral share. A trade names it only if it exists; `bun scripts/create-referral-account.ts <rpc-url> <payer-keypair.json>` creates it, once per cluster.
- `app/lib/trade/chain.ts` reads what a trade is worked out from, in one request through the browser's RPC: the pool, the program's records of the token, the member's wallet and accounts, and the referral account. It takes Bench's word for nothing that the chain can say: a number's mint is traded only if the account Bench's program keeps for that number names it, the pool only if the launch record the program wrote for the mint names it, and the token is the member's own if the program's token state of their wallet is this token's. The program is the one the page was built with: `app/lib/trade/config.ts` refuses a config that names another.
- `app/lib/trade/plan.ts` and `refusal.ts` turn what a member typed into the trade it stands for, and say why a trade can't be sent before anything is built: the token's own owner, nothing to sell, more than the pool can pay for, not enough SOL for the amount, the fee and the rent.
- `app/lib/trade/client.ts` makes the trade: it reads the chain once more, runs the same checks on it, and builds the trade for the amount the member saw, for the minimum of the quote they saw or the slippage below what the pool quotes now, whichever is higher; a large trade on a Jito cluster gets its tip here (`protection.ts`). `send.ts` simulates it before anything is signed and sets its two limits from that with headroom, has the wallet sign, sends it and follows it by its signature until it is confirmed, has failed or can't land any more. A send that got no answer is followed all the same: "nothing was traded" is only said where that is known. `errors.ts` puts each outcome into words.
- The page: `app/components/site/trade-box.tsx` on a token's page (`/token/<number>`), with the pop-up that shows a money action on its way (`transaction-popup.tsx`). `GET /api/trade/config` gives a browser the cluster, its RPC and Bench's program, and nothing else.

A token's trades are read from the chain when its page asks, and kept in the server's memory; nothing is stored:

- `app/lib/server/pool-trades.ts` takes them from the swap events of Meteora's DLMM Pro in the pool's finalized transactions, 25 a page, and leaves out Bench's own swaps (a launch's buy, a pull's own sale). What a read may ask of the node is bounded per request and per token, and everything the route asks of the node, the traders' token states included, waits in the server's line for its RPC as one reader.
- `GET /api/market/tokens/<number>/participants` is public: who has deposited into a token's trusted sale while it runs, the largest deposit first, 100 at the most. A participant is the number of the Bench token their wallet owns, otherwise the wallet; never a name (`app/lib/server/sale-book.ts`, `market-participants-handlers.ts`).
- `GET /api/market/tokens/<number>/trades` (`?before=<cursor>` for the page before) is public. A trader is the number of the Bench token their wallet owns, where the chain and Bench's database agree on it (`app/lib/server/trader-numbers.ts`: one read at a time, shared by everyone who asks meanwhile), otherwise the wallet; never a name.

On devnet, `npm run trade:devnet` trades as generated members through the same code. It asks the chain for its genesis block first, and trades on devnet or on a copy of it on this machine and nowhere else. Without arguments it lists the live tokens with a quote each and sends nothing; `-- --run <trader>[:<SOL>]` buys every live token but the trader's own, sells half of what that brought and then the rest, and holds each fill against its quote to the base unit and the lamport; `-- --sell <trader>:<owner>:<tokens|max>` sells; `-- --checks <trader>:<owner>` runs what the page relies on (a trade without the referral account, a minimum the pool can't meet, a referral account that doesn't exist, how long the holders request trails a trade).

### End-to-end test

`tests/dlmm-e2e/trade.e2e.test.ts` trades through the trade box's code against the real Meteora DLMM Pro build, and holds each fill to DLMM Pro's own swap event, the fee's parts, the pool and the wallet, to the lamport (Tokens on Meteora DLMM Pro, above, has its cases and how to run it). Until step 12's second release `tests/e2e/trade.e2e.test.ts` did the same on DAMM v2.

## The jobs on a schedule, and alerts by email

Built 2026-12-01 (`docs/docs-index.md`, step 26).

**The jobs' process.** One process stays up beside the web server and starts each job as a child on its interval, never two runs of one job at once (`scripts/run-jobs.ts`, `scripts/lib/job-runner.ts`):

```bash
npm run jobs                              # all four, until it is stopped
npm run jobs -- --only settle-sales       # only the jobs named, separated by commas
```

| Job | Every | Started as | A run is ended after | Keys it gets |
|---|---|---|---|---|
| `settle-sales` | 1 minute | `--run --max-sol 2` | 30 minutes | `bench_payer` |
| `index-tokens` | 5 minutes | `--run` | 30 minutes | none |
| `index-holders` | 10 minutes | `--run` | 60 minutes | none |
| `open-tokens` | 15 minutes | `--catch-up --max-sol 0.5` | 60 minutes | `bench_payer`, the uploader's, the scripts' Turnkey key |

- A job's next run starts an interval after its last one started, and never before that one has ended. The first runs start 0, 15, 30 and 45 seconds after the process.
- **One run at a time, whoever starts it.** In a run mode each job takes a lock in the database before it does anything (`app/lib/server/job-lock.ts`: a session's advisory lock on a connection of its own). A run that finds it taken prints one line, does nothing and ends with **exit code 3**. That holds against a second jobs' process and against a run by hand. Dry runs and reports take no lock. The lock needs a plain connection to Postgres, not a pooler that hands each statement to another server connection.
- **A run that hangs** is ended after its limit: asked to stop, and made to ten seconds later.
- **Each job gets only its own keys:** the key settings a job doesn't use are blanked in its environment, so the scripts' Turnkey key never reaches the settle job. A run gets its settings from the jobs' process alone, which has read `.env.local` where there is one.
- **Stopping it** (SIGTERM or SIGINT): no new run starts, the runs under way get 20 seconds to end, are then asked to stop, and the process ends with exit code 0 once they have, after sending the alerts that still waited.
- **Exit codes of the jobs:** 0 a run that went through, 1 a run that failed or left something for a person (`index-tokens` while a finding waits, `open-tokens` when an opening failed), 2 a usage error, 3 the lock was taken.
- **On a host** it starts through the key files' script and then as node itself: `sh scripts/start-with-key-files.sh sh scripts/start-jobs.sh` (the same with `--only <names>`). `scripts/start-jobs.sh` is `npm run jobs` without npm. Through `npm run`, a stop signal ends npm and leaves the jobs' process running (seen 2026-12-01, npm 11 on Linux), so it would never stop in order.

**The token catch-up** is `open-tokens`' third mode, made for the schedule (`app/lib/server/open-tokens-job.ts`):

```bash
npm run open-tokens -- --catch-up --max-sol 0.5
```

- It looks only at connected members without a token: one read of the connected members' number records, a hundred to a request, says who they are. A run with nothing to do costs a few requests, however many members there are.
- Every opening is taken from the day's allowance for token openings first (20 SOL a day by default, `PAYER_BUDGET_SOL`), as the site's own openings are, on top of the run's `--max-sol`. Either one reached ends the run without failure; a member whose own amount for the day is used up is passed over until tomorrow.
- A member whose opening fails is passed over and named by internal id, and the others are opened. The run then ends with exit code 1.
- `--run`, the go-live run by hand, is as before: it checks everyone first and stops on any failure.

**Alerts by email** (`app/lib/server/alerts.ts`). What a person has to see is a log line with one of four markers: `[alert]`, `[turnkey-alert]`, `[payer-alert]`, `[mail-alert]`. Every such line is mailed to the addresses in `ALERT_EMAILS`, from the web server (a tap on its console, installed last at its start) and from the jobs' process (which reads what each job prints). A job's run that failed, hung, couldn't be started, or keeps being passed over is the jobs' process's own fixed sentence, marked `[alert]`.

- The lines of ten seconds go out as one mail; the same line is mailed again after six hours at the earliest, with how often it came since; at most twelve mails an hour per process; a mail lists fifty lines and says how many it left out.
- **Never mailed:** a line without a marker (an error's text can quote data), and anything logged beside a marked line. Members' and Turnkey sub-organizations' ids keep their first eight characters in a mail; the log has them in full.
- Sent through the security mail's Resend key (`RESEND_SECURITY_API_KEY`, from `SECURITY_MAIL_FROM`) directly, not through the daily caps counted in the database: an alert goes out while the database is down. A mail nobody took is tried again a minute later, three times, and its own failure is never mailed in turn.
- `ALERT_EMAILS` is required in production, on the web service and on the jobs' service. Without it nothing is tapped and nothing is mailed: leave it unset on a dev machine. A dev build without a Resend key keeps the mails in its outbox and prints each one's subject.
- **Once a week,** Mondays at 08:00 UTC, the jobs' process mails how each job's runs went. A week without that mail is a reason to look.

## The watcher

Built 2026-12-01 (`docs/docs-index.md`, step 26; `docs/connections-and-approvals.md`, Keeping Bench's site from being taken over). A Cloudflare Worker that looks at Bench from outside and mails the multisig's signers. It runs in a Cloudflare account of its own and holds no key of Bench's. **Not deployed, and no part of go-live** (decided 2026-12-01; `docs/docs-index.md`, step 28): it comes once Bench has meaningful traction, and the steps below are for that day.

- **The code:** `app/lib/watch/` (pure modules: `chain.ts`, `domain.ts`, `run.ts`, `turnkey-activity.ts`, `webhook-signature.ts`) and `deploy/watcher/` (`worker.ts`, `wrangler.jsonc`). Nothing it imports may be the server's: `scripts/lib/watcher-worker.test.ts` walks its imports.
- **Try the bundle without deploying:** `npx --yes wrangler@4.159.0 deploy --config deploy/watcher/wrangler.jsonc --dry-run --outdir <a scratch folder>`.
- **What it does:** every minute it reads the program, the settings, the multisig, the pull-key accounts, the domain, the certificate log and the site's build, and mails what changed since its last reading; Mondays at 08:00 UTC it mails what it sees. It also takes a second copy of Turnkey's signed deliveries. `app/lib/watch/run.ts` says what is watched and what can't be seen.

**Deploying it** is done by hand, from a trusted machine, by whoever holds the second Cloudflare account. Never from the site's CI, and never with the site's Cloudflare login:

1. Make the second Cloudflare account, with its own email, a hardware security key as its second factor, and the Workers plan that allows a minute's run its computing.
2. `npx wrangler login`, into that account. Check with `npx wrangler whoami`.
3. `npx wrangler kv namespace create STATE --config deploy/watcher/wrangler.jsonc`, and put the id it prints into `deploy/watcher/wrangler.jsonc` in place of the zeros (that id is no secret; commit it).
4. Set each secret with `npx wrangler secret put <name> --config deploy/watcher/wrangler.jsonc`:
   - `RPC_URL`: a mainnet RPC address with a key made for the watcher alone;
   - `RESEND_API_KEY`: a key of a mail team the site doesn't use;
   - `MAIL_FROM`: the sender, on a domain verified with that team that isn't the site's;
   - `ALERT_EMAILS`: the multisig's signers' addresses, separated by commas;
   - `TURNKEY_PARENT_ORGANIZATION_ID` and `TURNKEY_SESSION_PROFILE_ID`: Bench's own, as the site has them.
5. `npm run deploy:watcher`. It prints the Worker's address.
6. Tell Turnkey the second delivery address: `npm run turnkey:webhook -- --create https://<the Worker's address>/api/turnkey/activity`.
7. The first run keeps what it reads and mails nothing. To see that it reads the right things, wait for the Monday mail, or read its state: `npx wrangler kv key get state --binding STATE --config deploy/watcher/wrangler.jsonc`.

## Going to mainnet: the deploy and the settings, in order

Rehearsed on a local copy of mainnet with the real Squads program, Bench's real multisig account and its real vault address, with stand-in keys (`spike/scripts/25-squads-rehearsal.ts`; `docs/docs-index.md`, step 25). The order below is the one that passed there. Nothing in this section has run on mainnet.

1. **The deploy,** by a key that holds about 6 SOL, with the program's key file, which names the program address and is needed this once:

   ```bash
   solana program deploy <bench.so> --program-id <program-keypair.json> --keypair <deployer.json> \
     --upgrade-authority <deployer.json> --url <rpc-url> --use-rpc
   solana program dump 5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t <file> --url <rpc-url> && sha256sum <file>
   ```

   - `<bench.so>` is the audited build: 1,170,568 bytes, SHA-256 `945a513291a94b5bdd4bcbd04e73a2ed743daa94cad48390490bdd418dc6034f` (`docs/audit.md`). The dump must be that file byte for byte.
   - On the copy it took about 14 seconds and 5.9540024 SOL: 5.94736428 SOL stays with the program as rent and 0.00083312 SOL with its address, and about 0.0058 SOL went in fees, for some 1,160 transactions.
   - **[VERIFY] at go-live:** mainnet's own conditions. A copy shows neither the priority fee the deploy's transactions need there (`--with-compute-unit-price`), nor how long it takes, nor a deploy that stops halfway and is resumed from its buffer. Go-live's own deploy (2026-12-01, read from the chain on 2026-12-18) ran with `--with-compute-unit-price 100000`: 1,224 transactions from 19:08 to 19:15 UTC, each write 960 bytes for 5,267 lamports, none failed. So the first two are known for that day; a deploy resumed from its buffer is still unseen.

2. **The upgrade authority to the vault:**

   ```bash
   solana program set-upgrade-authority 5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t --new-upgrade-authority <vault> \
     --skip-new-upgrade-authority-signer-check --keypair <deployer.json> --url <rpc-url>
   ```

   The vault can't sign the CLI's transaction, hence the flag, and nothing checks the address for it: compare it first with vault 0 of the multisig (the rehearsal's first checks derive it). From then on only the multisig upgrades the program and makes its settings. On the copy the vault also upgraded the program through Squads, to the same build.

3. **The settings, through Squads,** each printed by its script with `--squads <vault>` and imported in the Squads app (Close and launch, the launch settings):
   1. `init-global.ts <site address>`: `initialize_global`, which only the program's upgrade authority can sign, so nobody else can make the settings first;
   2. `set-bench-payer.ts <payer address>`, then the payer's own `--confirm <payer-keypair.json>`;
   3. `set-approval-signer.ts <address>`;
   4. `set-treasury.ts <vault>`, and once, by any payer, `create-referral-account.ts`;
   5. `set-dlmm-template.ts 100 32 --freeze --irreversible`: the template and its freeze as one transaction;
   6. the read-back with `--launches closed`;
   7. `open-launches.ts --irreversible`;
   8. the read-back with `--launches open`.

   - On the copy each executed with two of the three approvals, and one approval alone executed nothing (Squads' `InvalidProposalStatus`).
   - The vault paid 0.00451612 SOL for all of them: the rent of the settings, the template and the fee account. The member who creates and executes a Squads transaction pays about 0.0045 SOL for it, most of it the rent of the transaction's and the proposal's accounts, so each signer needs a little SOL.
   - The largest was the template with its freeze: 582 bytes to create and 68,676 compute units to execute.
   - `set-dlmm-template.ts` prints its template's values first and its Squads document second: the transaction to import is in the second.
   - Since 2026-12-10 the settings also need Bench's config: `set-dlmm-config.ts <config address>` after the template, and `--config` in the read-backs.

4. **A later upgrade of the program, through Squads** (first for steps 57 and 58 together, `docs/docs-index.md`; rehearsed on the copy of step 25, `spike/scripts/25-squads-rehearsal.ts`, and on devnet at mainnet's own sizes on 2026-12-12, step 58):

   ```bash
   solana program write-buffer <bench.so> --keypair <deployer.json> --url <rpc-url> --use-rpc \
     --with-compute-unit-price 100000
   solana program set-buffer-authority <buffer> --new-buffer-authority <vault> --keypair <deployer.json> --url <rpc-url>
   bun scripts/upgrade-program.ts <rpc-url> --squads <vault> <buffer> <wallet the SOL comes back to> <the build's SHA-256>
   ```

   - The first two are the deployer's, any wallet that holds the buffer's rent: it writes the build into a buffer and hands the buffer to the vault. The third prints the upgrade for the Squads app, as the settings' scripts print theirs (`transaction.base58` for "Import base58 encoded tx", `message.base58` for Squads' backup app); it reads no key and sends nothing. It reads the buffer from the chain and hashes it, so nobody dumps and compares the buffer by hand, and it refuses unless the vault is the program's upgrade authority and the buffer's, the buffer holds the build with that SHA-256 byte for byte, the build fits through a multisig (10,240 bytes of growth, below), and the SOL comes back to a wallet that is on the cluster already. Then it says what the upgrade does (the build's size and hash, the program's account before and after, the SOL that comes back and where to) and simulates it before it prints anything to hand on.

   - Before: the build is the one tested and reviewed (its SHA-256), and no sale is halfway through its launch.
   - The app goes live at the merge (Railway deploys `main`); the program only at this upgrade. Step 57's app sends no launch while the settings name no config, and the program before it has none to name, so from the merge until `set-dlmm-config` every launch that falls due waits, and runs at the launcher's next try after (a close stands for 7 days). Its orders don't wait: the app opens the book and reveals every order right after the close, as always, so the fill anyone can send 24 hours after a close takes them all (since 2026-12-10; `creator-withdrawal-model.md`, Presale and launch, Bench's backend). In that time an owner can still close, the depositors of a closed sale can't take their SOL back until it launches or the close lapses, and until the upgrade the program before takes its own first step from anyone for a closed sale: a token started that way sits in a launch pool for good (20 / 40 / 40), and the launcher sends its second step there, as after any first step someone else ran. Once DLMM Pro 0.2.0 is deployed, that is worse: the program before still makes its first step there, but not its second, so the pool stands empty until the upgrade, and anyone can open it to everyone for nothing. That token can then never launch, under either build; its depositors get their SOL back once the close has lapsed (tried in LiteSVM on 2026-12-12: the first step costs whoever sends it 0.011 SOL). So no sale may stand closed from that deployment until the upgrade (the order below, 1 and 3). And the merge comes right before the upgrade, and `set-dlmm-config` right after it, in one sitting; where the upgrade doesn't go through within hours, the app before goes back (the merge reverted) until it does. `set-dlmm-config.ts --squads` prints its transaction only once the upgrade has landed: it simulates first (`printForSquads`), and the program before doesn't have the instruction.
   - The buffer holds the build until the upgrade. Writing it takes its rent first: 3.02 SOL for the build of steps 57 and 58 (1,173,816 bytes), at mainnet's rent of 2,575 lamports a byte (read on 2026-12-12). The upgrade gives that back to the account it names, with what the program's own account holds above its rent (next item): 5.95 SOL in all. So it names one of Bench's own: the vault, or the wallet that paid for the buffer. The script takes that wallet's address and refuses one that isn't a wallet with SOL on the cluster: the loader would pay any address, a mistyped one too.
   - **The deployer's wallet needs 3.03 SOL, so 3.1 goes in, and the SOL comes back to that wallet** (the user, 2026-12-18: "can be the deployer"). Measured on devnet on 2026-12-18 with the two commands and this build, without a priority fee: 3.028816075 SOL in 15 seconds, 3.023001075 of it in the buffer and 0.005815 in fees for 1,162 transactions (one creates the buffer, 1,160 write 1,012 bytes each, one hands it over). With go-live's priority fee (item 1) a write holds 960 bytes and costs 5,267 lamports, so this build takes 1,223 of them and about 0.0065 SOL in fees. After the upgrade the wallet holds about 6.02 SOL: the 5.947343680 that comes back and what is left of the 3.1. Nothing else needs SOL for the upgrade: the signer who proposes it pays about 0.0026 SOL for the Squads transaction and its proposal, an approval 5,000 lamports and the execution 6,000 (devnet, 2026-12-18), and the vault pays nothing. The wallet's two transfers, the SOL in and the SOL out afterwards, take their address from a saved contact or the key file, never from a wallet's history: a look-alike of the address that funded go-live's deployer sent that wallet dust within minutes (2026-12-01).
   - **The program's account takes the build's size at the upgrade (SIMD-0433),** on devnet since slot 528,336,000, on mainnet since slot 480,384,000 (2026-12-11, 23:18 UTC; the feature `EhisBfVtGvEA8bVCVN5VMaYEaX6iTfoUrmcDi8LY7Kxy`). Mainnet's account holds exactly the audited build, 1,170,568 bytes. The build of steps 57 and 58 is 3,248 bytes larger, and the upgrade makes that room by itself, out of the 5.947364280 SOL the account holds: the new size needs 3.023021675.
     - **Tried on devnet on 2026-12-12,** through a Squads vault, with a throwaway program at mainnet's sizes and SOL: the upgrade from the audited build to this one landed with no step before it (`docs/docs-index.md`, step 58).
     - **Through Squads the account can grow by 10,240 bytes in one upgrade, no more:** on mainnet to a build of 1,180,808 bytes. So if the auditors' review changes the program, compare the new build's size with that first. One byte over, the upgrade is refused (`InvalidRealloc`) and nothing changes: the program, the buffer and the approvals stay. A simulation of the upgrade alone doesn't show it, since the limit is on what a program calls, so `upgrade-program.ts` compares the sizes itself and refuses to print an upgrade that long. Then any wallet runs `solana program extend 5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t 10240 --keypair <any wallet> --url <rpc-url>` (the least the loader takes, and never through Squads: the loader lets no program call it), and the same Squads transaction is executed again. Tried as well.
     - An extension by someone else (the loader asks for no authority) doesn't stand in the way: the upgrade takes the extra bytes out again. Tried as well.
   - The upgrade is the loader's `upgrade` instruction (the program's data account, the program, the buffer, the account that gets the buffer's rent, the rent and clock sysvars, and the vault as the upgrade authority), as a vault transaction. On the copy and on devnet it executed through Squads. `scripts/upgrade-program.ts` prints it (since 2026-12-18; the user's pick that day, with the Squads app's own program-upgrade screen as the fallback).
     - **Tried through an app's screens on devnet on 2026-12-18,** at mainnet's sizes and SOL: what the script printed for a throwaway program went into Squads' backup app (Import Transaction, where it reads "BPF Upgradeable Loader · Upgrade" with every account named), was simulated there, approved by two members and executed. The program then held this build byte for byte, the buffer was gone, and the wallet named got the 5.947343680 SOL the script had said (`docs/docs-index.md`, step 58).
     - **[VERIFY]** at the sitting: the Squads app's own import of it. That app runs on mainnet alone and took the same form for a memo on 2026-12-01; its simulation shows the upgrade before anyone initiates it.
   - After: the program dumped and compared with the build, then whatever the new build needs set (step 57: `set-dlmm-config.ts --squads`), and the read-back.
   - If the program before ever has to go back: not while a sale is between its launch's two steps. The program before can't finish a launch that this one began, and the sale waits until this one is back or its close lapses (tried in LiteSVM on 2026-12-12).
   - **Steps 57 and 58 go in one upgrade, before the outside auditors (the user, 2026-12-18; until then: after them, decided 2026-12-11).** Their order: "first upgrade, second upgrade, then let the auditor go over it altogether". The first is this upgrade. The second is the token curve's change, a program upgrade of its own: mainnet's template is frozen for good, so the curve's starting market cap is no setting there anymore, and its shape needs several ranges where the launch adds one. Then the outside auditors review both together. Until they have, mainnet runs launch and pool code they haven't read (`audit.md`, The commit and the build). The code that takes and returns a sale's deposits (`trusted_sale.rs`) is the audited build's, unchanged, and closing stays paused on Bench's pages (item 5), so no sale closes and launches through them in that time. In this order:
     1. `pause-closes` is merged and live since 2026-12-14 (#146). `CLOSES_PAUSED` is set on the live site since 2026-12-16, 07:41 UTC: no sale closes there, so none waited between its launch's steps at Meteora's deployment, and none does at Bench's upgrade. The pause is the site's alone: the program takes any close its owner signs, and one from before the pause stands for 7 days. So the chain is read too: every run of the settle job prints how many closed sales wait to launch (`closed sales: …`; `npm run settle-sales -- --dry-run` sends nothing). None stood closed when the pause was set, at Meteora's deployment, or at the read of 2026-12-18, 11:41 UTC (33 open, 0 closed, 3 live).
     2. Meteora deployed DLMM Pro 0.2.0 on 2026-12-18 at 03:02:43 UTC (slot 482,848,103); it had announced 2026-12-17, 03:00 UTC, and moved that by a day on 2026-12-16. Read the chain, not the clock: mainnet's build, read and hashed on 2026-12-18, is the tested one byte for byte (SHA-256 `f5772ba1320cb9aa633c2f73081d7650656443d1f3773b5ac0e7125e97153a95`, `anchor/programs/bench/tests/fixtures/README.md`). Had it differed, every suite would have run again on mainnet's bytes (`DLMM_PRO_SO=<the dump>`) before anything else, and the same holds for any later build of Meteora's.
     3. From that deployment until Bench's upgrade, mainnet's program (built for the build before 0.2.0) can't make the fee count or the launch's add: the three test tokens can't be claimed from, collected from or pulled, and their trades go on. A sale that is closed in this time can lose its token for good (above), so the chain is read for one until the upgrade, and the time is kept short. The weekly "Live mainnet programs" check holds mainnet's DLMM Pro against `main`'s fixture, so it fails from its next run (Monday 2026-12-21) until the pull request of steps 57 and 58 is merged (expected).
     4. Bench's upgrade, as above, with the pull request into `main` opened once, right before it, carrying steps 57 and 58; then `set-dlmm-config.ts --squads` and the read-back (step 57).
     5. With a test token on mainnet: a collection and a claim. `CLOSES_PAUSED` stays on after it (the user, 2026-12-18: closing "can stay closed until the new curve is implemented"), so that every token launches on the same curve: one launched before the curve's upgrade would keep today's for good. Closing reopens only once the outside auditors are done with both upgrades (the user, 2026-12-18: "once the auditors are done"), so no sale launches through code they haven't read.

The Squads app's own import screen isn't part of that rehearsal, and devnet can't show it: the Squads app (app.squads.so) runs on mainnet only. The user tried it there on 2026-12-01 with a transaction that changes nothing, a memo the vault signs, printed as the scripts print (`docs/docs-index.md`, step 27): the app took `transaction.base58`, and its simulation of the memo, with the vault as its signer, passed. It wasn't initiated, so nothing went to the chain and no signer signed.

**If the Squads app can't be reached,** Squads' open-source backup app signs the same transactions (`Squads-Protocol/public-v4-client`, hosted at backup.app.squads.so; its repository says how to build and serve it oneself). Tried on devnet on 2026-12-01 with a memo and the admin's handover both ways (`docs/docs-index.md`, step 27):

- It reads everything from the RPC URL set on its Settings page, and in the try it asked for nothing but its own files, Google's fonts and that RPC.
- It asks for the multisig account's address, where the Squads app finds a member's squads itself: `89EE357A87e1Z36q5TPuBCDae4HrCkJ6g6kTBivLiHW2` on mainnet. That address is for this screen alone. Funds and authority go to the vault, never to it.
- Its "Import Transaction" takes a transaction's message, not a transaction: `message.base58` of what a script prints. It refuses `transaction.base58` ("Message header is invalid"). The message is the transaction without its first 65 bytes, the signature count and the empty signature.
- It shows a Bench instruction as "Unknown program", with its program, its accounts, and its data in base64, base58 or decimal bytes: the listing's `dataBase64` is the first of these.
- After "Import" the new transaction shows in its list only once the page is loaded again: it isn't imported a second time.
- Its Execute dialog's defaults (a limit of 200,000 compute units) are above what the largest setting took on the copy.

## The public Docs page (bench.markets/docs)

Until go-live the concept paper was public at https://bench.markets/docs as plain files, served by Cloudflare in front of the phase-1 app (`docs/docs-index.md`, step 9, "Changed 2026-11-24: the Docs page is public"): the same paper the app shows at `/docs`, without the app's header and footer. **Since the switch of 2026-12-01 `/docs` is the app's own page:** the Worker's two routes came off (step 30). The build and the Worker's files remain:

```bash
npm run build:docs-site     # next build with DOCS_EXPORT=1, laid out in deploy/docs-site/dist
npm run deploy:docs-site    # the build, then wrangler deploy (needs `npx wrangler@4.159.0 login` once)
```

- The build reads only the two `*.docs.tsx` files of `app/(docs-export)/` (`next.config.ts`), so nothing else of the app is in it; `scripts/build-docs-site.mjs` checks that.
- To look at it before sending it: `npx wrangler@4.159.0 dev --config deploy/docs-site/wrangler.jsonc --port 8790`, then http://localhost:8790/docs.
- `deploy/docs-site/wrangler.jsonc` names the two routes, `_headers` the headers sent with the files, and `worker.js` sends the clip in parts (its tests: `scripts/lib/docs-site-worker.test.ts`).
- To take the page down: `npx wrangler@4.159.0 delete --config deploy/docs-site/wrangler.jsonc`; `/docs` is then the phase-1 app's again.

### The docs as plain text, for agents

The app serves its docs as text for AI agents (`docs/docs-index.md`, step 33): `/docs.md` is this repository's `README.md` followed by the concept paper, and `/llms.txt` is a short index that names it. `/docs` itself answers with `/docs.md`'s text when a request asks for Markdown or comes from an assistant's own fetcher (`app/lib/docs/agent-request.ts`, the rewrites in `next.config.ts`). To see each answer:

```bash
curl -s https://bench.markets/llms.txt
curl -s https://bench.markets/docs.md | head -20
curl -s -H "Accept: text/markdown" https://bench.markets/docs | head -5   # the text
curl -s -A "Claude-User/1.0" https://bench.markets/docs | head -5         # the text
curl -s https://bench.markets/docs | head -c 300                          # the page
```

- Both files are built with the site, so a change to `README.md` or to the paper (`app/components/site/docs/concept-paper.ts`) reaches them with the next deploy, and never between two.
- Another assistant's fetcher gets the text at `/docs` once its name is in `AGENT_FETCHERS`; until then it gets the page, whose first line links the text.
- Keep the rule a rewrite in `next.config.ts`. A rewrite by the proxy can leave the server (step 33).

## Regenerating the Client

If you modify a program, build it and regenerate its TypeScript client:

```bash
npm run anchor-build   # builds both programs and their IDLs
npm run codama:bench   # Bench's client, into app/generated/bench
npm run codama:js      # the vault's client, into app/generated/vault
```

`npm run setup` is the build and the vault's client only. Both use [Codama](https://github.com/codama-idl/codama) to generate a type-safe client from the Anchor IDL.

## Learn More

- [Solana Docs](https://solana.com/docs) — core concepts and guides
- [Anchor Docs](https://www.anchor-lang.com/docs/introduction) — program development framework
- [Deploying Programs](https://solana.com/docs/programs/deploying) — deployment guide
- [@solana/kit](https://github.com/anza-xyz/kit) — Solana JavaScript SDK
- [Codama](https://github.com/codama-idl/codama) — client generation from IDL
