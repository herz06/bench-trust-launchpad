# bench-trust-launchpad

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
│   │   └── …/page.tsx          # Home, trade, token, profile, leaderboard
│   ├── dev/                    # The dev pages (`next dev` only)
│   │   └── layout.dev.tsx      # Their root layout and light/dark switch
│   ├── api/                    # Route handlers
│   ├── components/
│   │   ├── site/               # The real pages' components
│   │   ├── theme-toggle.tsx    # Light/dark switch of the dev pages
│   │   └── token-chart.tsx     # A token's chart (Birdeye's widget)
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

**When CI runs** (`.github/workflows/ci.yml`; since 2026-11-13, to save Actions minutes, which ran out that month):

- The checks run on pull requests. A newer push to the same pull request cancels the run before it.
- A pull request that changes only `docs/`, `CLAUDE.md` or `.agents/` runs nothing. The exception is `docs/creator-withdrawal-model.md`: a unit test reads its deposit disclosure.
- The "Program" job builds the program and runs its LiteSVM tests only for sources not built and tested before. Those sources are identified by a hash of `anchor/` and the toolchain script. For sources seen before, it reuses the build kept from then and runs only the end-to-end tests.
- A merge into `main` runs only that job, and only to keep that build and the toolchain and Cargo caches fresh for pull requests. GitHub shares caches between pull requests only when a run on `main` saved them. When the program changed, that run builds it and runs its LiteSVM tests too.
- "Run workflow" in GitHub's Actions tab runs every check, on any branch, `main` included.

**The program's dependencies and a verifiable build** (step 10, part 6): CI's `program-lints` job runs `cargo audit`, which fails on any advisory not reviewed in `anchor/.cargo/audit.toml`, and clippy on the programs' own code with warnings as errors. `.github/workflows/verifiable-build.yml` builds the program with solana-verify in a pinned Docker image (started by hand before a deploy, `gh workflow run verifiable-build.yml --ref <branch>`; until 2026-11-20 also on every pull request that changed `anchor/`), records the build's hash in the run's summary, keeps the file for the deploy, and runs the program's tests against it. Locally, `cargo audit` from `anchor/` with cargo-audit 0.23.0 installed.

**Against the live mainnet programs, weekly** (`.github/workflows/live-programs.yml`, Mondays and whenever started by hand in GitHub's Actions tab): `bun scripts/ci/live-programs.ts` checks that mainnet's DAMM v2 and DLMM Pro are still the builds in `anchor/programs/bench/tests/fixtures/` (`cp_amm.so`, `dlmm_pro.so`) and that Token-2022 hasn't been deployed again since the slot it records. It exits 1 when one changed and 2 when the endpoint couldn't be read. Only when something changed, or when started by hand with "tests", the end-to-end tests run against the live programs on two Surfpools that fork mainnet: DAMM v2's (the close and launch, the pull, trades and a member's cost) and DLMM Pro's (`tests/dlmm-e2e/`). A failure is GitHub's usual failure mail. Locally, the same against the public endpoint:

```bash
~/.bun/bin/bun scripts/ci/live-programs.ts
NO_DNA=1 surfpool start --network mainnet --ci --no-deploy --airdrop-amount 0   # then the DAMM v2 e2e files with their *_E2E_RPC set
# DLMM Pro: a second one with --port 8897 --ws-port 8898 --disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj, then DLMM_E2E_RPC=http://127.0.0.1:8897
```

`anchor/programs/cpi_probe` is a test-only program, built with the others and never deployed: it passes one instruction on through CPI, so the tests can show that the pull, the pull-key changes and deposits refuse to be called by another program (`anchor/programs/bench/tests/top_level.rs`). `anchor/programs/damm_stand_in` is another: it stands in for DAMM v2 at DAMM v2's address and takes more than Bench offered it, one rule at a time, so the tests can show Bench refusing (`anchor/programs/bench/tests/damm_stand_in.rs`). `anchor/programs/dlmm_stand_in` does the same for DLMM Pro: it takes too much, pays too little, ends a pull's sale off the floor or moves the pool during a fee claim (`anchor/programs/bench/tests/dlmm_stand_in.rs`).

The tests read the program from `anchor/target/deploy/bench.so` when they run, so a rebuilt program needs no rebuilt tests. `BENCH_PROGRAM_SO=<path>` runs them against another build. `DLMM_PRO_SO=<path>` runs them against another build of DLMM Pro than the fixture, a dump of devnet's for one (the recorded vectors' test then fails on purpose: it names the fixture's hash).

`anchor/programs/bench/tests/substitution.rs` sends each of the program's 37 instructions with one thing wrong at a time:

- each account swapped for another token's, a fresh wallet, a look-alike under another program, the System program, or another account of the same instruction;
- each signer unsigned or replaced, each writable account read-only;
- the data cut short, longer, or with another discriminator.

Who refused each try, and with which error, is recorded in `anchor/programs/bench/tests/fixtures/substitutions.txt`, which a run must match. After a deliberate change, `BENCH_WRITE_SUBSTITUTIONS=1 cargo test --test substitution` writes it anew; read its diff before committing it. `BENCH_SUBSTITUTION_ONLY=<instruction>` runs one instruction's cases alone against their part of the file, for trying a single change; the whole test is the one that counts.

**Property tests of the pure code** (`anchor/programs/bench/src/properties.rs`, and the ends of `fee_schedule.rs`, `instructions/payout.rs` and `instructions/settings.rs`; proptest, dev only): the wide math, the launch liquidity, the template checks against `app/lib/launch-template.ts`'s formula, the fee split, the payout share, the precompiles' layout, the WebAuthn check and the challenges. In `cargo test` each runs from a fixed seed; for a longer run:

```bash
PROPTEST_CASES=100000 PROPTEST_RNG_SEED=random cargo test -p bench --lib
```

**Random sequences of actions** (`anchor/programs/bench/tests/sequences.rs`): two tokens, their owners, depositors, traders, an outside liquidity provider and an attacker, and a seeded sequence of everything they can do, with the program's invariants checked after every step. `cargo test` runs 3 sequences of 60 steps; a failure names its seed, which replays it exactly. For a longer run:

```bash
BENCH_SEQUENCES=500 BENCH_SEQUENCES_STEPS=200 BENCH_SEQUENCES_SEED=random cargo test -p bench --test sequences -- --nocapture
```

`anchor/programs/bench/tests/dlmm_sequences.rs` does the same over both AMMs: two tokens while the admin's switch moves between DAMM v2 and DLMM Pro, every way to send a launch, and each AMM's instructions sent for a token of the other. After every step the owner of a live DLMM Pro token must be able to pull (tried on a copy of the world). `cargo test` runs 3 sequences of 80 steps:

```bash
BENCH_DLMM_SEQUENCES=60 BENCH_DLMM_SEQUENCES_STEPS=160 BENCH_DLMM_SEQUENCES_SEED=random cargo test -p bench --test dlmm_sequences -- --nocapture
```

Which of the program's lines the tests reach (step 10, part 1: 98.9%), from the `anchor/` folder in WSL:

```bash
NO_DNA=1 SBF_TRACE_FILTER="program_id == 5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t" anchor coverage --output target/coverage/bench.lcov
```

It rebuilds the program with its debug information, runs every test with LiteSVM writing register traces, and maps them to source lines. The traces take about 6.5 GB: delete `target/coverage/traces` afterwards, and run `anchor build` again before other tests.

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

- **Passkeys:** `app/lib/pull-keys/client.ts` makes the five changes of a member's pull keys in their browser and hands each to `POST /api/pull-keys/relay` (below). Their state is read from the chain in the browser. Once a replacement has landed, the relay's route mails the member (`app/lib/server/passkey-notice.ts`), also one it didn't see land in its time: it follows that one after the answer. A first passkey needs the finished sign-up and the accepted terms (`not_set_up`).
- **Email and name:** `GET /api/settings`, `POST /api/settings/name`, `/email`, `/email/confirm` and `/email/cancel` (`app/lib/server/account-settings*.ts`), each the signed-in member's own. A new address is confirmed with a code as at sign-up; without Resend's key the code is in the dev outbox (`http://localhost:3002/api/dev/mail`).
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

  The job needs the server's RPC and the database, and no key; it prints counts only. It isn't scheduled yet, like the settle job.

- `npm run leaderboard:devnet` (read-only) works the ranking out three ways and compares them to the lamport: on demand, from what the job stored (run `npm run index-holders -- --run` first), and its own sum from the chain's token accounts and tickets.

## Pull keys (dev page)

`/dev/pull-keys` registers and changes pull keys, the passkeys Bench's program checks before a pull (`docs/connections-and-approvals.md`, Wallet authority). It uses real platform passkeys (Windows Hello). The browser builds each transaction (`app/lib/pull-keys/`) and sends it to `POST /api/pull-keys/relay`, which adds `bench_payer`'s signature. Two kinds of member:

- **Signed in with X:** your browser signs with your Turnkey wallet first (`app/lib/turnkey/`), and the relay takes you from Bench's session. Locally that's the fake Turnkey organization (see Sign in with X below).
- **Dev members** (`dev_<handle>`): the relay signs for their dev wallets on the server.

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
| Register        | 2: create, then the new key's proof                        |
| Add             | 3: create, an approval by a registered key, then the proof |
| Remove          | 1: an approval                                             |
| Cancel recovery | 1: an approval                                             |
| Start recovery  | 2: create, then the proof                                  |

The page remembers which passkeys this browser created for which member (`localStorage`), to narrow the prompts. A passkey made elsewhere still works, because the page finds which registered key signed.

### End-to-end test

`tests/e2e/pull-keys.e2e.test.ts` runs the same five changes as version 1 transactions through the relay's own code. It uses software passkeys and a new random wallet each run, then checks that the program refuses a stale approval and a removed key's approval. It skips unless `PULL_KEYS_E2E_RPC` names a chain:

```bash
# A fresh surfnet: the test loads the program and creates the global settings itself.
PULL_KEYS_E2E_RPC=http://127.0.0.1:8899 PULL_KEYS_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
# A chain that already has the program and settings (a devnet fork, or devnet), paid by a funded bench_payer:
PULL_KEYS_E2E_RPC=<rpc url> PULL_KEYS_E2E_PAYER_KEYPAIR=<bench_payer keypair file> npm run test:e2e
```

The member signs as in production, through `signTurnkeySolanaTransaction` with a stand-in Turnkey holding the test key, and the relay gets no member signer.

CI's "Program" job runs it on a fresh surfnet, after `anchor build` and the LiteSVM tests. It installs the pinned toolchain with `scripts/ci/install-solana-toolchain.sh`, checking each download's SHA-256.

## Sign in with X (Turnkey)

Members sign in with X through Turnkey, as in phase 1, and each sign-in gives their browser a 30-day signing session for their Turnkey wallet (`docs/connections-and-approvals.md`, Wallet authority, item 1):

1. The browser makes a new key in IndexedDB (`@turnkey/core`) and goes to X; X returns to `/auth/turnkey/callback`.
2. `POST /api/auth/x` exchanges the code through Turnkey (the OIDC nonce names the browser's key), signs the member in or up, checks Turnkey's record of the wallet, registers the key with `oauthLogin` and sets Bench's session.
3. The browser stores Turnkey's session token and signs with `signWithTurnkey` (`app/lib/turnkey/`).

**Locally: the fake Turnkey organization.** With `BENCH_DEV_MOCKS=1` and `TURNKEY_FAKE=1`, a fake organization (`app/lib/server/fake-turnkey.dev.ts`) stands in for Turnkey, and `/dev/fake-x` stands in for X: pick a handle, and you're signed in as `fake_<handle>`. Bench's server and the real `@turnkey/core` in the browser make the same calls as with the real organization: stamps, the nonce rule and session tokens are checked the same way. Every fake wallet's key can be rebuilt by anyone, so use it on localnet and devnet only. Session keys live in the dev server's memory: after a restart, sign in again. Production builds contain none of it (`npm run check:production-build`).

**The real organization** is used only at go-live, with the `TURNKEY_*` settings in `.env.example`; production keeps phase 1's X app, Turnkey OAuth 2.0 credential and callback path. Check it there with one account before announcing.

## Signing up and the Connections page

After the first sign-in a new member accepts Bench's terms, then chooses a Bench handle and a name and confirms an email address with a six-digit code (`docs/README__Bench.md`, Signing Up). Both steps stand in front of every page until they are done (`app/components/site/sign-up-gates.tsx`); no passkey is asked for.

- `app/lib/onboarding/` holds what the page and the server share: the terms and their version (`terms.ts`, a draft until Bench's real terms are supplied), the rules for a handle, a name, an address and a code (`rules.ts`), where the sign-up's dialog stands (`setup.ts`: the code's step shows only what Bench holds), and the page's requests (`client.ts`).
- `app/lib/server/onboarding.ts` writes it with phase 1's own statements: an acceptance per member and version, the handle and the name, a code's hash with its 10 minutes and five tries, and the confirmation. A taken email is only told after the right code. Mails with a code are counted per address and in all (`app/lib/server/code-mail-limit.ts`). Routes: `GET /api/onboarding`, `POST /api/onboarding/terms`, `/profile` and `/confirm`.
- `GET /api/me` says whether the member accepted the terms as they stand (`terms`) and finished signing up (`onboarded`).

The Connections page (`/`, `app/components/site/connections-view.tsx`) is for network members who have finished signing up: the server checks that on every request (`app/lib/server/connections-handlers.ts`).

- `app/lib/server/invites.ts` sends and accepts invites, each in one database transaction with a lock per pair of people, and lists a member's invites and connections. Routes: `GET /api/connections`, `GET /api/connections/search`, `POST /api/connections/invites` and `/accept`.
- An invite goes to the X account that a lookup of the handle gives, by its id (`app/lib/server/x-directory.ts`, twitterapi.io). The browser sends a handle and nothing else.
- After an accept the server opens whichever of the two members' tokens isn't open yet, once the answer is out (`app/lib/server/connections-runtime.ts`), and mails an invited member that an invitation is waiting (`app/lib/server/mailer.ts`, Resend).

**Settings:** `RESEND_API_KEY`, `MAIL_FROM` and `TWITTERAPI_IO_KEY`, required in production (`.env.example`).

**Locally:**

- Without `RESEND_API_KEY` a dev build keeps its mails in memory: read a sign-up's code at `http://localhost:3002/api/dev/mail` (the newest mail first).
- With the fake X login (`TURNKEY_FAKE=1`) every handle is an X account, under the id the fake login signs it in with: invite a handle, sign in as it at `/dev/fake-x`, and the invite is waiting.
- Opening a token after an accept needs what token creation needs (below): `PERMANENT_STORAGE_FAKE=1`, or `METADATA_UPLOADER_KEYPAIR_PATH` for real Arweave. Without either the server logs `[connections] token not opened: not_configured`, and `npm run open-tokens` opens the token later.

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
   ```

   Output is counts only; a failure names the member's internal id. Both scripts read `.env.local`, but variables already set in the environment win, so `SOLANA_RPC_URL=<url> npm run open-tokens -- --dry-run` points them elsewhere.

5. **The token image:** each cluster's image URI and SHA-256 are pinned in `app/lib/server/token-metadata.ts`. `scripts/upload-token-image.ts` uploads it to Arweave once and prints both; its header has the command. Mainnet refuses to create tokens until the final image is set.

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

Once Bench has opened launches, an owner closes their trusted sale with one signature. A permissionless `launch` then creates the token's Meteora DAMM v2 pool, locks the position's anchor and buys with the presale, all in one instruction, and the depositors' tokens are paid out in batches (`docs/creator-withdrawal-model.md`, Presale and launch and Closing the trusted sale; `docs/damm-v2.md`).

In the app, the close is two endpoints and a browser helper, like a deposit: `POST /api/close-sale/prepare` builds the owner's close on a recent blockhash, the browser signs it (`app/lib/close-sale/client.ts`), and `POST /api/close-sale/relay` checks it again, adds `bench_payer`'s signature and sends it until it lands or its blockhash runs out. If the blockhash runs out first, the browser prepares a fresh close and signs it by itself, three closes at most; after a lost answer it asks again with the same signed close. Nothing about a close is kept (until 2026-11-15 it ran on one of Bench's durable nonce accounts and waited in a table). The relay then launches the token and pays its depositors (`app/lib/server/launcher.ts`); the settle job below finishes whatever that left.

1. **The launch settings.** The admin keypair sets them, one script each, from the repository root. Each prints the settings before and after:

   ```bash
   bun scripts/set-damm-config.ts <rpc-url> <admin-keypair.json> <config address>   # Bench's dedicated DAMM v2 config
   bun scripts/set-template.ts    <rpc-url> <admin-keypair.json> 100                # the starting market cap M0, in SOL
   bun scripts/set-treasury.ts    <rpc-url> <admin-keypair.json> <treasury address> # where Bench's share of the fees is forwarded to
   bun scripts/open-launches.ts   <rpc-url> <admin-keypair.json> --irreversible     # from now on owners can close
   bun scripts/freeze-template.ts <rpc-url> <admin-keypair.json> --irreversible     # before the public mainnet launch
   ```

   - Opening launches and freezing the template can't be undone, on any cluster: both scripts refuse to run without `--irreversible`.
   - Launches open only once the config, the template and the treasury are set. Setting the treasury creates the account Bench's half of the fees collects in, and that account must exist before a token can go live.
   - Devnet's config is `63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu`. The program accepts only a dynamic DAMM v2 config whose pool creator authority is its own PDA.

2. **A local surfnet** that doesn't fork a cluster has neither Meteora's program nor Bench's config. Load both from the test fixtures, then set the config as above:

   ```bash
   bun scripts/surfnet-load-damm.ts http://127.0.0.1:8899 "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)"
   ```

3. **The settle job** finishes what a close's own follow-up left unfinished: it launches every closed sale, pays out every live token that still has unpaid tickets, and closes empty tickets whose approval has expired. Since step 6 it also finishes the restarts that pulls left owed and forwards Bench's share of the fees (The pull, below), and since step 7 it collects Bench's half of the trading fees first (Claiming fees, below). It reads the server's settings from the environment or `.env.local` (`SOLANA_RPC_URL` and `BENCH_PAYER_KEYPAIR_PATH`; the settings ask for `DATABASE_URL` too, but the job never connects to it) and prints counts only. Run it on Windows, where Node is:

   ```bash
   npm run settle-sales -- --dry-run            # lists what a run would do and simulates each launch; sends nothing
   npm run settle-sales -- --run --max-sol 0.5  # does it, and stops before bench_payer has spent more than 0.5 SOL
   ```

   - Everything is decided from the chain's state, so it can run next to the app, and again at any time. It isn't scheduled yet.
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
   - The owner's pull key is a software passkey derived from their X id, so a later run can approve with it again. Anyone could compute it: generated members only.
   - `--launch` can be run again: it picks up where an earlier run stopped, and on a finished launch (also one the settle job made) it only reads back.
   - While new launches go to DLMM Pro, `--launch` takes the launcher's DLMM Pro launch (both steps in one transaction, one after the other, or the second alone; it says which) and reads it back against the DLMM Pro template in Bench's settings and the token's DLMM record (`scripts/lib/dlmm-devnet-launch.ts`), the events from the program's calls to itself, and Bench's payer's cost to the lamport. Nothing is sent, the close included, until the DLMM Pro settings are ready for today's starting market cap.
   - A second opinion on what it reads back: `spike/scripts/15-check-launch.ts <mint>` checks a launched token with Meteora's own SDK. Run it in `spike/` with `RPC_URL` set to devnet's RPC: Bench's Helius RPC from `.env.local`, the public one, or a local chain. Its results file and its messages name a provider's RPC by its domain alone, never by its URL, so the key stays out of them (since 2026-11-19; `spike/lib/env.ts`: `rpcLabel`).

### End-to-end test

`tests/e2e/close-and-launch.e2e.test.ts` loads Meteora DAMM v2 and Bench's config from the fixtures into the surfnet, lets connections deposit into three owners' sales, and checks that a close is refused until the admin has set the config and the template and opened launches. Then it runs the backend's own code against the real programs:

- The first owner closes through prepare and the relay; the launcher launches, reads the launch back and pays the depositors. The test reads back the pool, the position, the tokens bought, the opening price and every depositor's share itself.
- The second owner's first close never reaches the cluster and its blockhash is reported as run out (a stand-in for the RPC's looks at it; the real run-out is in the unit tests): the browser's own code (`closeTrustedSale`, through the routes' handlers) prepares and signs a fresh one, which lands, and the relay's own follow-up launches and pays out.
- The third owner's sale is closed another way while the relay sends their close: it answers "closed" all the same, and the settle job launches the sale and pays it out.

It skips unless `CLOSE_LAUNCH_E2E_RPC` names a surfnet:

```bash
CLOSE_LAUNCH_E2E_RPC=http://127.0.0.1:8899 CLOSE_LAUNCH_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
```

Opening launches can't be undone, so on a surfnet where an earlier run opened them the refusal before the switch is skipped. CI's "Program" job runs it with the other end-to-end tests, on the same surfnet.

## Tokens on Meteora DLMM Pro

Bench launches on Meteora DLMM Pro, in launch pools (decided 2026-11-24; `docs/dlmm-pro.md`). DAMM v2 is still in the program and the app until the release that takes it out (`docs/docs-index.md`, step 12): a setting of the admin says where new launches go, DAMM v2 until it is set. Each launch record says which AMM its token is on, and the app reads it in one place (`app/lib/amm/venue.ts`). Devnet's tokens so far are all on DAMM v2.

1. **The settings,** one script each, from the repository root; each checks what it can before it sends, and prints the settings before and after:

   ```bash
   bun scripts/set-dlmm-template.ts <rpc-url> <admin-keypair.json> 32 [order lamports]     # tick spacing 32: the start at 100.017 SOL for M0 = 100 SOL
   bun scripts/set-launch-amm.ts    <rpc-url> <admin-keypair.json> <damm|dlmm>             # where new launches go
   ```

   - The template is worked out from the starting market cap `M0` the settings hold; after a new `M0` it is set again. While launches go to DLMM Pro a new `M0` stops every launch until then: `set-template.ts` says so.
   - The switch takes DLMM Pro only once the template is set for today's `M0`. There is no config to set: a token's pool is the launch pool of the token and wrapped SOL, which DLMM Pro creates only for someone who holds some of both, and before a launch only Bench's program does.

2. **A local surfnet** gets mainnet's DLMM Pro build from the fixtures:

   ```bash
   bun scripts/surfnet-load-dlmm.ts http://127.0.0.1:8899 "$(solana-keygen pubkey anchor/keys/bench-local-admin-keypair.json)"
   ```

3. **The launcher and the settle job** launch on the AMM the settings name. On DLMM Pro a launch is two instructions: both in one transaction where they fit, one after the other where they don't (SOL sent beforehand to the pool's future addresses), and the second alone where anyone's first step landed. The settle job's dry run says how many launches take two transactions. While launches go to DLMM Pro, Bench's payer must hold 0.085 SOL before it takes a close. Two outcomes end a launch with an alarm instead of another try, and make the settle job's run fail: `pool-taken` (the token's one pool address holds a pool that isn't Bench's, which Meteora's rule rules out today) and `too-many-calls` (the pool's creation alone no longer fits a transaction, which it does with today's builds).

### End-to-end tests

`tests/dlmm-e2e/` runs on a surfnet of its own: where new launches go is one setting for the whole chain, and the DAMM v2 suites need it on DAMM v2. Start it with mainnet's limit on nested calls (a surfnet raises it by default):

```bash
surfpool start --offline --ci --daemon --no-deploy --airdrop-amount 0 \
  --port 8897 --ws-port 8898 --disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj
DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e:dlmm
```

From WSL, run the script's own command (`bun test --conditions=react-server ./tests/dlmm-e2e`) with the variables in front: WSL's `npm` may be Windows' and not pass them on, and then every test skips.

- `close-and-launch.e2e.test.ts`: the switch; one transaction; every future address funded below its rent, so two; a stranger's first step and extra index account, finished by the settle job; a close that lapsed between the steps; the switch moved back to DAMM v2 between them; payouts; nobody else can create a token's pool (a stranger's attempts with an empty token account, the program's vault and another token, then the address in use); and the devnet script's own read-back, held to three of these launches.
- `pull.e2e.test.ts`: a pull through the relay after a buy, exactly as "trusted with" showed; a second pull at once; lamports sent beforehand to the addresses whose rent Bench's payer lends; dust; a claim exactly as shown; after a pull, the largest sale exactly onto the floor; the settle job's collection and the token's history read back with each event's amounts; a pool DLMM Pro opened. With `DLMM_E2E_RECORD=app/lib/server/test-fixtures/program-actions/dlmm-e2e.json` it writes the collection, the claim and the pull as the node keeps them, which the event reader's unit tests run on.
- `trade.e2e.test.ts`: buys and sales through the trade box's code, fills exactly as quoted across the floor's tick array's boundary; the race that settled which tick arrays a buy names; slippage; a trade made the page's way while someone else's buy lands.
- `market.e2e.test.ts`: a sale's projection against what its launch then does, the snapshot against the pool, the trades list's mark, the holders.

CI's "Program" job runs them as a step of their own on a second surfnet, also when the DAMM v2 suites failed. The same files run on a local copy of mainnet, against the live DLMM Pro build: start the surfnet with `--rpc-url` naming a mainnet RPC instead of `--offline` (nothing is sent to mainnet).

## The pull

A token's owner can pull its liquidity: every SOL buyers put in goes to the owner's wallet, the price drops to the pool's minimum and the position restarts with the unsold tokens, all in one instruction (`withdraw_all`). It needs the owner's passkey, checked on-chain, and nothing may show that a pull is coming before it has landed (`docs/creator-withdrawal-model.md`, Pull and restart and Pull without warning).

In the app, the pull is built in the owner's browser and sent to Bench in one request:

- `app/lib/pull/chain.ts` is what a page keeps loaded: the owner's token, its pool, the pull keys' counter and a recent blockhash, from the browser's RPC. `GET /api/pull/config` has the public values a page needs besides.
- `app/lib/pull/client.ts` (`pullLiquidity`) asks the passkey to approve, builds the version 1 transaction, has the wallet sign it in the browser's Turnkey session, and only then posts it to `POST /api/pull/relay`.
- The relay (`app/lib/server/pull-relay.ts`) accepts only the signed-in member's own pull, simulates it, adds `bench_payer`'s signature and submits it: as a Jito bundle where Jito runs, through the server's RPC on localnet and devnet (`app/lib/server/pull-submitter.ts`). It logs and stores nothing.

1. **The treasury.** Bench's half of the claimed fees collects in an account of the program. The admin names the address it is forwarded to, once per cluster; the script also brings that account up to its rent minimum:

   ```bash
   bun scripts/set-treasury.ts <rpc-url> <admin-keypair.json> <treasury address>
   ```

   The treasury has to be set before launches are opened (see Close and launch). Where launches were opened before that rule, as on devnet, pulls work without a treasury and only the forwarding waits.

2. **The settle job** (`npm run settle-sales`, as in Close and launch) does two more things:
   - **Restarts.** A pull whose price drop met someone else's liquidity leaves the restart owed, and the owner can't pull again until it is done. The job simulates `reseed` for each such token and sends it once holders have sold the price back to the pool's minimum; until then it counts the restart as waiting.
   - **Fees.** It forwards Bench's share to the treasury (`sweep_treasury`) once 0.05 SOL has collected. Before that it collects Bench's half from the live tokens' positions (Claiming fees, below).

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
   - A DLMM Pro token goes through every step the same way (`scripts/lib/dlmm-devnet-pull.ts`): its events are read from the program's calls to itself, never from the log, which devnet cuts at 10 KB; `--gift` sends to the four addresses whose rent Bench's payer lends; `--outside` is a stranger's position, simulated only, which DLMM Pro must refuse (6040: the pool is closed); `--sell …:near-minimum` and `--expect-refusal` don't exist there (no restart is ever owed). `npm run trade:devnet` trades it through the same AMM switch.
   - `--sell` and `--outside` make the case of someone else's liquidity in the pool; `--expect-refusal` shows that no pull is taken while a restart is owed. With devnet's template (100 SOL since 2026-11-19) that case needs about 122 SOL, twice the 61 it took at 50 SOL. It can be rehearsed on a surfnet that forks devnet (the same commands with `SOLANA_RPC_URL` and `PUBLIC_SOLANA_RPC_URL` set to it); on devnet it ran once with a token launched under a 0.5 SOL template (TT 15).
   - A second opinion on what it reads back: `spike/scripts/17-check-pull.ts <mint>` checks a pulled token with Meteora's own SDK. Run it in `spike/` with `RPC_URL` set to devnet's RPC: Bench's Helius RPC from `.env.local`, the public one, or a local chain. Its results file and its messages name a provider's RPC by its domain alone, never by its URL, so the key stays out of them (since 2026-11-19; `spike/lib/env.ts`: `rpcLabel`).

### End-to-end test

`tests/e2e/pull.e2e.test.ts` launches three owners' tokens on a surfnet against the real Meteora DAMM v2 program, then pulls the way an owner's browser does: the page's loader, a software passkey's approval, the member's fake-Turnkey wallet, and the relay's handler with the app's own wiring for a cluster without Jito.

- The first owner pulls after a holder bought: the SOL arrives in their wallet, the price is exactly the pool's minimum and the position is restarted. The same signed pull sent again is refused, and a second pull after another buy lands.
- The second owner's pool also holds an outsider's position: the price drop stops above the minimum, the restart stays owed and Bench refuses another pull. The settle job forwards the fees to the treasury, leaves the restart alone until holders have sold the price down, then finishes it. The owner's next pull pays out what the restart's own sell made.
- The fees without a pull (Claiming fees, below). While the second owner's restart is owed, Bench collects its half of what the position's anchor earned and the owner claims theirs through prepare and the relay. The third owner never pulls: Bench refuses the claims that can't pay before anything is signed, a claim pays the owner exactly what their page showed, and the settle job collects Bench's half, forwards it to the treasury and leaves the owner's half waiting for their next claim.

It skips unless `PULL_E2E_RPC` names a surfnet:

```bash
PULL_E2E_RPC=http://127.0.0.1:8899 PULL_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
```

The buys, the sells and the outsider's position are plain DAMM v2 instructions, put together in `scripts/lib/damm-trades.ts`; the swap itself is the one a member's trade is built from (`app/lib/trade/instructions.ts`, see Trading below). CI's "Program" job runs the test with the other end-to-end tests, on the same surfnet.

## Claiming fees

Every trade pays the pool's fee, and what isn't Meteora's collects in the token's position: half of it is the owner's, half is Bench's. Each takes their half without a pull and without the other (`docs/creator-withdrawal-model.md`, Requirement 5 and Fees). DAMM v2 pays out all of a position's fees at once, so whoever comes first takes the other's half out too, to where it waits for them:

- **The owner's claim** (`claim_fees`) needs their wallet's signature and no passkey. It pays the owner their half and everything else of theirs that waits in the token's SOL vault, and Bench's half goes to the program's fee account.
- **Bench's collection** (`collect_fees`) needs no signature but the fee payer's, so anyone can send it. Bench's half goes to the program's fee account, and the owner's half waits in the token's SOL vault for their next claim or pull.

In the app, a claim is two endpoints and a browser helper, like a deposit:

- `app/lib/claim-fees/chain.ts` (`loadClaimable`) is what an owner's page reads from the browser's RPC: the fees the position holds (`claimable.ts`, the formula of Meteora's SDK), what waits in the SOL vault, what a claim would pay, and the reason if Bench would refuse one.
- `app/lib/claim-fees/client.ts` (`claimFees`) asks `POST /api/claim-fees/prepare` for the claim and what it would pay, has the wallet sign it in the browser's Turnkey session, and posts it to `POST /api/claim-fees/relay`.
- The relay (`app/lib/server/claim-fees-relay.ts`) builds the claim again for the signed-in member's own wallet and token, takes only a message that is the same byte for byte, simulates it, and only then adds `bench_payer`'s signature and sends it. It logs refusal codes only and stores nothing.
- Bench refuses a claim before the owner signs where the program would refuse it (nothing to pay, or a payout that would leave the wallet below its rent minimum) and where it would pay the owner less than 0.00001 SOL, the fee Bench pays for a claim. The last is Bench's rule only: the program takes any claim that pays the owner something, from any fee payer.
- One claim per member is relayed at a time, and ten in ten minutes. A claim that was sent and not seen to land is answered as "not confirmed": it may still land, so the page should load what is left to claim before the owner claims again.

1. **The settle job** (`npm run settle-sales`, as in Close and launch) collects for Bench. Before it forwards the fees, it reads every live token's position and sends `collect_fees` where Bench's half has reached 0.01 SOL. A dry run lists how many tokens that is and counts their fees towards what a run would forward. A token whose fees can't be read is counted and passed over; the forwarding doesn't depend on the collections.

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
   - A second opinion on the numbers: `spike/scripts/18-check-claim.ts <mint>` reads a position's unclaimed fees with Meteora's own SDK and compares them with the app's. Run it in `spike/` with `RPC_URL` set to devnet's RPC: Bench's Helius RPC from `.env.local`, the public one, or a local chain. Its results file and its messages name a provider's RPC by its domain alone, never by its URL, so the key stays out of them (since 2026-11-19; `spike/lib/env.ts`: `rpcLabel`).

The end-to-end test is the pull's (`tests/e2e/pull.e2e.test.ts`, above).

## Market data

Bench keeps no candles and stores no trades (`docs/docs-index.md`, steps 8 and 9; `docs/decisions/charts-and-market-data.md`). A live token's numbers are read from the chain, its chart is Birdeye's, its trades are read from the chain when a page asks for them (Trading, below), and what Bench's own program did on it is read into the database.

- **The numbers** (`app/lib/market/numbers.ts`, `app/lib/server/market-chain.ts`): price, market cap and "trusted with" for every live token, from its pool, Bench's position in it and the token's vault, read in one request so all are from the same moment. "Trusted with" is what the owner's pull would take out of the pool for them right now: the SOL of Bench's unlocked liquidity, plus what the pull's price drop takes from the anchor and any outsiders' liquidity, after the fee (since 2026-11-19; `docs/creator-withdrawal-model.md`, Fees).
- **Dollars first** (`app/lib/server/sol-usd.ts`): every figure is given in dollars and in SOL. The SOL/USD rate comes from Birdeye's API (`BIRDEYE_API_KEY`), asked once a minute at most and only while someone is looking (every 15 seconds until 2026-11-14). On mainnet a live token's 24h change, 24h volume and 7-day line come from Birdeye too (`app/lib/server/market-trends.ts`): every hour, and every 4 hours for the line, through one gate per server that keeps all of Bench's Birdeye requests a second apart. Without a key, or once Birdeye hasn't answered for 10 minutes, the dollar figures are null and the SOL figures stand alone.
- **A trade's dollars** (`app/lib/server/sol-usd-hours.ts`, `app/lib/market/hour-rates.ts`): the token page's trades are shown in dollars at SOL's price in each trade's hour, the SOL in brackets. The server reads SOL's hourly price from Birdeye's history (`type=1H`, through the same gate; no answer waits for it) and keeps a year of it in memory; the page asks `GET /api/market/sol-usd/hours?at=<hour>,…` for the hours of the trades it shows. A trade whose hour has no price shows SOL alone, except in the last two hours, where today's rate stands in. This runs on every cluster, devnet included: SOL's price is the same everywhere.
- **The routes** `GET /api/market/tokens` and `GET /api/market/tokens/<number>` are public and read-only: they say what the chain shows anyone, and one figure that isn't the chain's, how many people each token's owner is connected with (`connections`; null where Bench can't tell). Both are answered from one snapshot that the server re-reads every 5 seconds at most (the list of every token, with the phase of its sale, every 60), and a sale's figures from one read of every sale's state, every 5 seconds at most; a sale's participants are read again only when its figures change, one sale a second at most. So RPC use doesn't grow with visitors. A token's own route also lists its newest 50 pulls, and before the launch it answers the token's trusted sale instead (`sale`, with `token: null`). No answer names a token's owner, by wallet or otherwise.
- **Who is behind a token** is said by two other routes, and the browser puts their answers together with the tokens by number (`app/lib/people/`), so a person is never sent together with a wallet:
  - `GET /api/market/people` is public and the same for everyone: the profiles that are public, because their owner published them or has pulled the liquidity of their token. `GET /api/me/people` is the signed-in member's own, never cached: themselves, their connections, the members who invited them, and for each live token which of their own connections are connected to its owner.
  - Who may see whom is decided in one place, `app/lib/server/visibility.ts`. That an owner has pulled is read from the chain each time and never stored.
  - Which member owns a live token is worked out in memory and never stored (`app/lib/server/token-directory.ts`): the token's state names its owner's wallet, the wallet's keyed hash finds the member, and the member's own token number must be the token's. Where it isn't, nobody is named for that number and no count is shown; the market routes say so per token (`ownerConfirmed`), and a page puts a person to a number only where they do. Connections are counted up to the last 10-minute mark of the database's clock, so a count doesn't move the moment a connection is made, on whichever server it is read.
  - `app/lib/server/route-sources.test.ts` reads the route files: nothing under `/api/market/` may load the session's code or read a request's cookies, and every route under `/api/me/` must answer `private, no-store`.
- **The chart** (`app/components/token-chart.tsx`, `app/lib/market/birdeye-chart.ts`) is Birdeye's embedded widget, pinned to the token's own pool, in a sandboxed frame that is sent no referrer. Birdeye follows mainnet only: on localnet and devnet the component shows a note in the chart's place.
- **What Bench's program did** (`app/lib/server/token-events.ts`, `program-actions.ts`, `program-logs.ts`): each live token's pulls, finished restarts, fee claims and collections, read from the chain's finalized history into `token_events`.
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
     - the node's list of the token's transactions wasn't whole;
     - the stored restarts don't match the launch record.
   - `--read-limit <n>` with `--run` raises how many requests a run makes for one token's transactions and blocks (1,000 by default), for a token that stays behind.
   - `--check-limit <n>` with `--run` raises how many transactions one pull's check reads (1,000 by default) and, 50 for each, how many entries of the pool's list it looks at, for a pull that stays unchecked as `too-many-transactions`.
   - `--noted` with `--report` also lists the pulls before which SOL left their pool without it amounting to a finding. A run only counts them.
   - It isn't scheduled yet, like the settle job. Until it is, a token's route starts the reading for its own token when the chain counts a pull that isn't stored: one reading at a time, at most every 15 seconds, of 2,000 list entries and 50 requests at most, and of no whole block: a slot with more than 16 of the token's transactions waits for the job.

2. **The dev page.** `/dev/market` lists the live tokens with their numbers, a token's pulls, fees and checks, and embeds Birdeye's widget for any mainnet token you name. Dev builds only.

3. **A second opinion on the numbers:** `spike/scripts/19-check-market.ts <mint> … [--expect <saved answer>]` works out the price, the market cap and "trusted with" with Meteora's own SDK, and compares them with a saved answer of `GET /api/market/tokens`. Run it in `spike/` with `RPC_URL` set to devnet's RPC: Bench's Helius RPC from `.env.local`, the public one, or a local chain. Its results file and its messages name a provider's RPC by its domain alone, never by its URL, so the key stays out of them (since 2026-11-19; `spike/lib/env.ts`: `rpcLabel`).

The end-to-end test is the pull's (`tests/e2e/pull.e2e.test.ts`, above): it reads back what its pulls, restart, claims and collections left on the chain, watches every pull, and places a holder's sell just before one to see it found.

## Trading

A member buys and sells a live token from their own wallet. Their browser reads the pool, quotes the trade, builds it and signs it, and their wallet pays the network fee: no Bench server is in a trade's path (`docs/creator-withdrawal-model.md`, Fees and Who pays transaction fees and rent). Where trades go through Jito (none of today's clusters: `app/lib/server/trade-paths.ts`), a large trade also carries a small tip and goes from the browser straight to Jito first, then after about 3 seconds the normal way too, as the same signed transaction; nothing of it is shown (Fees: Large trades go privately through Jito).

- `app/lib/trade/quote.ts` works out from the pool account what a trade fills for (what the trader receives, the fee, the price afterwards), the most that can be sold (`maxSellTokens`) and the least a trade may bring, the member's slippage below its quote (`minimumOut`; 2.5% by default, set in the trade box and kept in the browser by `slippage-setting.ts`).
- `app/lib/trade/instructions.ts` builds the trade (`getTradeInstructions`): one `swap2` of Meteora's DAMM v2, the whole amount for at least that minimum or nothing, between the member's token account and their wrapped-SOL account, which the trade creates and closes again. A sale of everything closes the token account too. `tradeCosts` says what a trade needs in the wallet besides what it trades with.
- `app/lib/trade/referral.ts` finds the treasury's wrapped-SOL account, which receives the referral share. A trade names it only if it exists; `bun scripts/create-referral-account.ts <rpc-url> <payer-keypair.json>` creates it, once per cluster.
- `app/lib/trade/chain.ts` reads what a trade is worked out from, in one request through the browser's RPC: the pool, the program's records of the token, the member's wallet and accounts, and the referral account. It takes Bench's word for nothing that the chain can say: a number's mint is traded only if the account Bench's program keeps for that number names it, the pool only if the launch record the program wrote for the mint names it, and the token is the member's own if the program's token state of their wallet is this token's. The program is the one the page was built with: `app/lib/trade/config.ts` refuses a config that names another.
- `app/lib/trade/plan.ts` and `refusal.ts` turn what a member typed into the trade it stands for, and say why a trade can't be sent before anything is built: the token's own owner, nothing to sell, more than the pool can pay for, not enough SOL for the amount, the fee and the rent.
- `app/lib/trade/client.ts` makes the trade: it reads the chain once more, runs the same checks on it, and builds the trade for the amount the member saw, for the minimum of the quote they saw or the slippage below what the pool quotes now, whichever is higher; a large trade on a Jito cluster gets its tip here (`protection.ts`). `send.ts` simulates it before anything is signed and sets its two limits from that with headroom, has the wallet sign, sends it and follows it by its signature until it is confirmed, has failed or can't land any more. A send that got no answer is followed all the same: "nothing was traded" is only said where that is known. `errors.ts` puts each outcome into words.
- The page: `app/components/site/trade-box.tsx` on a token's page (`/token/<number>`), with the pop-up that shows a money action on its way (`transaction-popup.tsx`). `GET /api/trade/config` gives a browser the cluster, its RPC and Bench's program, and nothing else.

A token's trades are read from the chain when its page asks, and kept in the server's memory; nothing is stored:

- `app/lib/server/pool-trades.ts` takes them from the swap events of Meteora's DAMM v2 in the pool's finalized transactions, 25 a page, and leaves out Bench's own swaps (a launch's buy, a pull's price drop, a restart). What a read may ask of the node is bounded per request and per token, and everything the route asks of the node, the traders' token states included, waits in the server's line for its RPC as one reader.
- `GET /api/market/tokens/<number>/participants` is public: who has deposited into a token's trusted sale while it runs, the largest deposit first, 100 at the most. A participant is the number of the Bench token their wallet owns, otherwise the wallet; never a name (`app/lib/server/sale-book.ts`, `market-participants-handlers.ts`).
- `GET /api/market/tokens/<number>/trades` (`?before=<cursor>` for the page before) is public. A trader is the number of the Bench token their wallet owns, where the chain and Bench's database agree on it (`app/lib/server/trader-numbers.ts`: one read at a time, shared by everyone who asks meanwhile), otherwise the wallet; never a name.

On devnet, `npm run trade:devnet` trades as generated members through the same code. It asks the chain for its genesis block first, and trades on devnet or on a copy of it on this machine and nowhere else. Without arguments it lists the live tokens with a quote each and sends nothing; `-- --run <trader>[:<SOL>]` buys every live token but the trader's own, sells half of what that brought and then the rest, and holds each fill against its quote to the base unit and the lamport; `-- --sell <trader>:<owner>:<tokens|max>` sells; `-- --checks <trader>:<owner>` runs what the page relies on (a trade without the referral account, a minimum the pool can't meet, a referral account that doesn't exist, how long the holders request trails a trade).

### End-to-end test

`tests/e2e/trade.e2e.test.ts` launches two tokens on a surfnet and trades them against the real Meteora DAMM v2 program. Each trade is quoted from the pool account read just before, built with `getTradeInstructions`, signed by the trader alone and sent as a version 1 transaction whose two limits a simulation measured:

- Buys and sells from 0.001 SOL to 100 SOL fill exactly as quoted, a first buy and a buy across a fee step among them. Afterwards the wallet holds what it held, less what it paid or plus what it received, less the 5,000-lamport fee and, the first time, the token account's rent; no wrapped-SOL account is left. A sale of everything returns the token account's rent.
- A trade whose price moved against it by just under the member's slippage since the quote fills. Just over, the program refuses it (`ExceededSlippage`), and only the fee is spent.
- A wallet that holds exactly what `tradeCosts` says can trade, and with one lamport less it can't. What `tradeCosts` leaves out is the wallet's own rent minimum: a fee that would cut into it stops the trade in the simulation. Wrapped SOL the member already held is unwrapped by the trade.
- The referral account receives a fifth of Meteora's fifth of each fee and changes nothing for the trader. A trade that names one which doesn't exist fails (`AccountNotInitialized`).
- After a pull nothing can be sold (`PriceRangeViolation`, and `maxSellTokens` is 0). After the next buy the pool takes exactly what `maxSellTokens` says.
- The token's own owner can trade it like anyone: that they don't is the page's rule, not the program's.
- A sale that brings nothing has no quote and isn't built. Sent without a minimum, the program takes the tokens and pays nothing: that is why every trade carries one.
- One trade goes through the page's own code from the chain check to the confirmation (`makeTrade`), with someone else's buy landing while the wallet signs. It fills as the pool quoted when it ran. Its limits are what the simulation used plus headroom: with the exact figures the node doesn't take it, since the same swap uses more compute units once the pool has moved.

It skips unless `TRADE_E2E_RPC` names a surfnet:

```bash
TRADE_E2E_RPC=http://127.0.0.1:8899 TRADE_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
```

CI's "Program" job runs it with the other end-to-end tests, on the same surfnet.

## The public Docs page (bench.markets/docs)

The concept paper is public at https://bench.markets/docs as plain files, served by Cloudflare in front of the phase-1 app (`docs/docs-index.md`, step 9, "Changed 2026-11-24: the Docs page is public"). It is the same paper the app shows at `/docs`, without the app's header and footer.

```bash
npm run build:docs-site     # next build with DOCS_EXPORT=1, laid out in deploy/docs-site/dist
npm run deploy:docs-site    # the build, then wrangler deploy (needs `npx wrangler@4.159.0 login` once)
```

- The build reads only the two `*.docs.tsx` files of `app/(docs-export)/` (`next.config.ts`), so nothing else of the app is in it; `scripts/build-docs-site.mjs` checks that.
- To look at it before sending it: `npx wrangler@4.159.0 dev --config deploy/docs-site/wrangler.jsonc --port 8790`, then http://localhost:8790/docs.
- `deploy/docs-site/wrangler.jsonc` names the two routes, `_headers` the headers sent with the files, and `worker.js` sends the clip in parts (its tests: `scripts/lib/docs-site-worker.test.ts`).
- To take the page down: `npx wrangler@4.159.0 delete --config deploy/docs-site/wrangler.jsonc`; `/docs` is then the phase-1 app's again.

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
