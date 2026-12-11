# Devnet spike

Scripts that check the devnet checklists in `docs/damm-v2.md` (section 4) and `docs/fee-schedule.md` (section 5) before Bench's program is written (`docs/docs-index.md`, build step 1). This is throwaway verification code, kept separate from the app because Meteora's SDK needs web3.js v1 and Anchor 0.31.

## Run

```bash
cd spike
npm install
npx ts-node scripts/00-setup.ts      # creates the test wallets, checks the DAMM v2 deployment
npx ts-node scripts/01-concentrated-pool.ts
npx ts-node scripts/02-fee-expiration.ts  # waits ~2 min for a short schedule to expire
npx ts-node scripts/03-anchor-lock.ts
npx ts-node scripts/04-price-drop.ts
npx ts-node scripts/05-restart-at-min.ts
npx ts-node scripts/06-launch-one-tx.ts
npx ts-node scripts/07-onlyb-fees.ts
npx ts-node scripts/08-fee-tiers-referral.ts
npx ts-node scripts/09-outside-liquidity.ts  # ~40 transactions
npx ts-node scripts/10-costs-and-pull-tx.ts
BENCH_DAMM_CONFIG=63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu npx ts-node scripts/11-dynamic-config.ts  # devnet config
npx ts-node scripts/12-config-pool.ts  # needs the test program (below)
npx ts-node scripts/13-pull-passkey.ts  # the pull's passkey: needs you for two approvals (PASSKEY=software: none)
npx tsc --noEmit                     # type-check
```

One script runs on mainnet, from the repository root, because Jito exists only there and on testnet (the pull's private submission, `docs/creator-withdrawal-model.md`, Pull without warning 5):

```bash
JITO_TEST_RPC_URL=<a mainnet RPC> node --experimental-transform-types spike/scripts/16-jito-private-path.ts
```

- It touches nothing of Bench's: a test wallet sends 1 lamport to itself, with a Jito tip, as a bundle of one. The wallet is a keypair kept outside the repository (`~/.config/bench/mainnet-jito-test-keypair.json`, or `JITO_TEST_KEYPAIR`), used for nothing else; about 0.001 SOL above the rent minimum covers many runs.
- It uses the app's `@solana/kit`, which builds version 1 transactions; the spike's web3.js can't.
- The RPC endpoint is read from the environment and never printed or saved.

One script looks at another AMM, Meteora DLMM Pro (Notes from 20), and runs on devnet or on a local fork of mainnet, because devnet runs an older build of DLMM Pro than mainnet:

```bash
RPC_URL=<a devnet RPC> npx ts-node scripts/20-dlmm-pro-pull.ts   # about 15 minutes; needs about 15 SOL in `payer`, spends under 1
surfpool start --network mainnet --port 8897 --ws-port 8898 --ci --no-deploy   # in another terminal
RPC_URL=http://127.0.0.1:8897 npx ts-node scripts/20-dlmm-pro-pull.ts   # about 7 minutes, at Bench's real sizes
```

- `SCENARIOS=A,C` runs some of its scenarios; `TICK_SPACING=256` another tick spacing (its results get their own file).
- On the fork it uses keys that exist only while it runs and SOL from the fork's faucet. It refuses mainnet itself and any fork that isn't on this machine.
- It builds every DLMM Pro instruction with Meteora's SDK (`@meteora-ag/dlmm-pro-sdk`), which, like the DAMM v2 SDK, lives in `spike/` only.

- Devnet only: every script checks the genesis hash and refuses any other cluster (script 20 also takes a local fork of mainnet). Set `RPC_URL` to use another devnet endpoint.
- Wallets live in `spike/.keys/<role>-keypair.json` (gitignored). Only `payer` needs SOL: the devnet RPC faucet is closed, so fund it at https://faucet.solana.com or from a CLI wallet (`solana transfer <payer> 6 --url devnet --allow-unfunded-recipient`). About 5 SOL covers the whole run.
- Each script prints a PASS / FAIL / MEASURED / INFO table and writes `results/<script>.json`.
- Stand-ins until the program exists: `owner` plays the program PDA that owns the position, and its token account plays the program vault. `payer` plays `bench_payer`. The presale buy is made by `owner` (the sale vault), and its tokens then move to `holder` (the depositors), so they're never part of a restart.
- The harmless `bigint: Failed to load bindings` warning comes from a dependency; it falls back to pure JS.
- The public devnet RPC rate-limits (`429 Too Many Requests`); web3.js retries on its own. Set `RPC_URL` to a private devnet endpoint for a quieter run.

## The test program (`spike/program/`)

Pools through Bench's devnet DAMM v2 config need a signature from its pool creator authority, the PDA `5NAH9zuXNgyTFxGutqkHb9JmAhPpKsu5RVAcaAk8ejWR` (seed `damm_pool_creator`) of Bench's devnet program ID `5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t`. Only a program at that ID can give it, so a minimal test program, `bench_spike`, is deployed there. It is **not Bench's program**.

- **Instructions:** the `owner` wallet stands in for Bench's vault and position PDAs, and for the member's wallet. Only the spike payer may call them (`NotTestAdmin` otherwise), so nobody else can create pools through Bench's devnet config with this program.
  - `launch_test` creates the pool through the config (the PDA signs with `invoke_signed`), then optionally swaps the presale in and permanently locks an anchor. All three are CPIs. Script 12.
  - `register_pull_key` registers the owner's passkey (P-256 public key) as a pull key, with a proof signed by that passkey. `close_pull_keys` is a test-only reset. Script 13.
  - `pull_test` is `withdraw_all` as one instruction: the on-chain passkey check (secp256r1 precompile + WebAuthn, the clientDataJSON rebuilt from a format code), then fee claim, removal, PartialFill drop, token-only restart, unwrap and the 50/50 fee split. Script 13.
- **CPIs from the IDL:** Anchor 1.1.2's `declare_program!(cp_amm)` generates them from `idls/cp_amm.json`, the SDK's DAMM v2 IDL (cp_amm 0.2.5). DAMM v2's zero-copy accounts need `bytemuck` as a direct dependency. `lib/benchSpike.ts` encodes the instructions for the scripts.
- **Build (WSL):** `cd spike/program && anchor build` gives `target/deploy/bench_spike.so` (312,816 bytes).
- **Deploy (WSL, from the repo root):**

  ```bash
  solana program deploy spike/program/target/deploy/bench_spike.so \
    --program-id anchor/keys/bench-devnet-program-keypair.json \
    --upgrade-authority anchor/keys/bench-devnet-upgrade-authority-keypair.json \
    --keypair spike/.keys/payer-keypair.json --url devnet \
    --with-compute-unit-price 10000 --max-sign-attempts 30
  ```

  With `--use-rpc` the public RPC dropped buffer writes and the deploy failed; the default send path worked. A failed deploy leaves a buffer whose authority is the upgrade authority: `solana program close <BUFFER> --authority anchor/keys/bench-devnet-upgrade-authority-keypair.json --recipient <payer> --url devnet` returns its SOL.

- **Deployed 2026-11-08** (slot 520087326), upgraded the same day with the pull instructions (slot 520152093). Upgrade authority `Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B`, a dedicated devnet key in `anchor/keys/` (gitignored, with a backup outside the repo). The program-data account holds 320,152 bytes; its rent, 1.627 SOL, stays locked there.
- **Upgrading to a larger program:** extend first, by at least 10,240 bytes. The loader refuses smaller extensions, which is why the deploy's automatic extension (2,904 bytes) failed. The CLI only extends with the upgrade authority as fee payer, so that key needs a little SOL: `solana program extend 5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t 10240 --keypair anchor/keys/bench-devnet-upgrade-authority-keypair.json --url devnet`. Then deploy as above with `--no-auto-extend`.
- **Never close it:** a closed program ID can't be reused, and the config's authority is this ID's PDA. Bench's real devnet program later replaces it as an upgrade (same ID, so the config stays valid), signed by the upgrade authority.
- **The passkey page (script 13):** `passkey/page.html`, served by the script on http://localhost:8787 (bound to 127.0.0.1). It creates one ES256 passkey for `localhost`, whose public data goes in `spike/.keys/passkey.json` (gitignored), and approves the challenges the script asks for. Only public keys and signatures go back to the script. Delete the test passkey afterwards in Windows under Settings → Accounts → Passkeys.

## The DLMM Pro test program (`spike/dlmm-program/`)

Script 21 has Meteora DLMM Pro driven by a program instead of a wallet: `bench_dlmm_spike`, at its own address `6hxrECu8UVpLSQGrnRHkN3VSrUjKQAjLC1Gou5fbagyw`. It is **not Bench's program**, but it is laid out like it, so its numbers are the ones Bench's program would meet: `token_state` (a data account per owner) signs every pool call, owns the position and is the only address the pool lets add or remove liquidity; `token_vault` holds the supply, `sale_vault` the SOL, `launch_payer` (no data) pays DLMM Pro's rent at the launch, `pull_wsol` is made and closed inside each pull, `bench_fees` takes Bench's half. The pull carries Bench's passkey check (the DAMM v2 test program's, from a software passkey).

- **Instructions:** `set_up` (a test token's state and vault), `register_pull_key`, `launch` (a closed launch pool or a pool through Bench's config, the position, the supply and the trusted sale's buy: in one instruction, or as two stages; it checks that the pool's parameters close it to `token_state` until a swap reaches the top of the range), `pull`, `claim_fees`, and `rescue`, test only, which takes everything out of a test pool (its fees first) and Bench's test fees with it, when a run breaks off and at the end of a devnet run. Only the wallet that set a test token up may launch or rescue it.
- **DLMM Pro's calls** come from Meteora's interface file in SDK 0.1.3 (`idls/dlmm_pro.json`, unchanged; `declare_program!(dlmm_pro)` gives the types and discriminators). Anchor's generated call functions aren't used: they grow each call's account list one push at a time, and a program's heap is a fixed 32 KB that never frees, which the pull's eight calls wouldn't survive. `src/dlmm.rs` builds each call with its account list allocated once, in the file's order, and script 21 holds every call against the instruction the SDK builds for the same step (S1).
- **Build (WSL):** `cd spike/dlmm-program && NO_DNA=1 anchor build --ignore-keys` (Anchor 1.2.2, Solana CLI 4.1.2, as `anchor/`), giving `target/deploy/bench_dlmm_spike.so` (569,880 bytes). Its keypair is `target/deploy/bench_dlmm_spike-keypair.json` (gitignored).
- **On a local fork:** `bun scripts/surfnet-load-program.ts http://127.0.0.1:8897 spike/dlmm-program/target/deploy/bench_dlmm_spike.so 11111111111111111111111111111111 6hxrECu8UVpLSQGrnRHkN3VSrUjKQAjLC1Gou5fbagyw` from the repo root, after starting Surfpool with `--disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj` (the raise of the nesting limit, active on neither mainnet nor devnet) and `--log-bytes-limit 0` (a pull's logs are longer than Surfpool's default 10,000 bytes).
- **On devnet** it is deployed for a run, with the spike `payer` as its upgrade authority, and closed again afterwards (its rent comes back). A closed program's address can't be deployed to again, so a later devnet run needs a new address: a new keypair at `target/deploy/bench_dlmm_spike-keypair.json`, `anchor keys sync` and a build (the script reads the address from the built IDL).

## Results

| Checklist item                                      | Script                     | Status                                               | Evidence                             |
| --------------------------------------------------- | -------------------------- | ---------------------------------------------------- | ------------------------------------ |
| Setup: wallets, DAMM v2 deployment                  | `00-setup.ts`              | Done (all checks pass)                               | `results/00-setup.json`              |
| damm 1, fee 2, fee 3, token order, `sqrt_min_price` | `01-concentrated-pool.ts`  | Done (31 PASS)                                       | `results/01-concentrated-pool.json`  |
| fee 1 (scheduler expiration)                        | `02-fee-expiration.ts`     | Done (7 PASS)                                        | `results/02-fee-expiration.json`     |
| damm 2 (anchor lock)                                | `03-anchor-lock.ts`        | Done (10 PASS); anchor 1e-4 chosen                   | `results/03-anchor-lock.json`        |
| damm 4, fee 4 (price drop, fee reset)               | `04-price-drop.ts`         | Done (8 PASS)                                        | `results/04-price-drop.json`         |
| damm 5 (restart at `P_min`)                         | `05-restart-at-min.ts`     | Done (7 PASS)                                        | `results/05-restart-at-min.json`     |
| damm 3 (launch in one transaction, griefing)        | `06-launch-one-tx.ts`      | Done (5 PASS); CPI version in script 12              | `results/06-launch-one-tx.json`      |
| damm 6 (`OnlyB` fees)                               | `07-onlyb-fees.ts`         | Done (7 PASS)                                        | `results/07-onlyb-fees.json`         |
| fee 5, fee 6 (fee per swap, referral)               | `08-fee-tiers-referral.ts` | Done (4 PASS)                                        | `results/08-fee-tiers-referral.json` |
| damm 7 (outside liquidity)                          | `09-outside-liquidity.ts`  | Done (10 PASS), new drop/reseed rules                | `results/09-outside-liquidity.json`  |
| damm 8 (costs, pull in one transaction)             | `10-costs-and-pull-tx.ts`  | Done (6 PASS)                                        | `results/10-costs-and-pull-tx.json`  |
| damm 9 (dynamic config)                             | `11-dynamic-config.ts`     | Done (4 PASS); pools through the config in script 12 | `results/11-dynamic-config.json`     |
| damm 9, damm 3, token order, fees (config pools)    | `12-config-pool.ts`        | Done (18 PASS), through the test program             | `results/12-config-pool.json`        |
| The pull's passkey (Pull without warning 1)         | `13-pull-passkey.ts`       | Done (29 PASS), with a real passkey                  | `results/13-pull-passkey.json`       |
| damm 10 (Bench's launch, read with Meteora's SDK)   | `15-check-launch.ts`       | Done (39 PASS), three launches on devnet             | `results/15-check-launch.json`       |
| The pull's private path (Pull without warning 5)    | `16-jito-private-path.ts`  | Done (8 PASS), on mainnet with a stand-in            | `results/16-jito-private-path.json`  |
| Not on a checklist: the pull on Meteora DLMM Pro    | `20-dlmm-pro-pull.ts`      | Done (67 PASS on devnet, 66 on a fork of mainnet)    | `results/20-dlmm-pro-pull.json`      |
| Not on a checklist: DLMM Pro from a program         | `21-dlmm-pro-program.ts`   | Done (76 PASS on devnet, 228 on a fork of mainnet)   | `results/21-dlmm-pro-program.json`   |
| Not on a checklist: the SDK's numbers for Bench     | `22-dlmm-vectors.ts`       | Writes two vector files; reaches no chain, no key    | See "The SDK's numbers" below        |
| Not on a checklist: the record against the SDK      | `23-dlmm-recorded.ts`      | Done (1,525 checks; reaches no chain, no key)        | `results/23-dlmm-recorded.json`      |
| Not on a checklist: a local chain against the SDK   | `24-dlmm-surfnet.ts`       | Done (3,849 checks; simulates, sends nothing)        | `results/24-dlmm-surfnet.json`       |

## Notes from setup

- Devnet and mainnet run different DAMM v2 builds: devnet was last deployed 2026-09-23, mainnet 2026-10-15. Devnet builds can also differ by design (for example, compiled-in admin keys). Re-check the key results against mainnet on a mainnet fork before relying on them (`docs/creator-withdrawal-model.md`, Launch reliability 9).
- The SDK (1.5.1) bundles the cp_amm 0.2.5 IDL. The devnet IDL account still says 0.2.0, but IDL accounts are often not updated on deploys.

## Notes from 01 (concentrated pool)

- **`sqrt_min_price` is right:** 900,108,944,359,803,676, both by exact integer math and by the SDK's `getSqrtPriceFromPrice`.
- **Precise at the global maximum:** on-chain liquidity equals the SDK's and an independent formula exactly. Quotes from 0.001 SOL up to u64::MAX lamports follow the doc's curve (`supply·S/(M0+S)`, market cap `M0(1+S/M0)²`) within 1e-11, and a real buy and sell matched their quotes to the unit. Even u64::MAX lamports leaves 57,549 base units in the position, so it can't sell out.
- **Token order:** DAMM v2 keeps A and B as passed. A mint that sorts after WSOL was accepted as token A. Grinding stays useful because the pool PDA is order-independent and the docs want one code path.
- **"Quote amount 0" means 1 lamport:** the position deposits 0 SOL, but the program adds a 1-lamport WSOL minimum to the reserve, so the pool payer needs 1 lamport of WSOL.
- **The pool-creation payer supplies the tokens:** `initialize_customizable_pool` takes token A from the payer's token account and charges the rent to the payer. In Bench's launch, that payer must be a data-less PDA that owns the vault tokens and holds the rent lamports (build step 5).
- **Fees:** the market-cap scheduler works on this pool type with `OnlyB` and stores exactly 15,000,000 / 19 / 22,803 / 600,000 with expiration u32::MAX. Its reference price is the start price. A buy and a sell at the start each paid exactly 1.50% in SOL, split 20% protocol and 80% LP. The pool records protocol 20% and referral 20% of that.
- **Cost:** pool creation is 0.0165 SOL rent (pool 1,112 B, position 408 B, NFT mint 465 B, NFT account and two vaults 165 B each), 106,591 CU and 1,127 bytes as a standalone transaction. That leaves little room for the presale swap in the same transaction (item damm 3, script 06).

## Notes from 02 (fee expiration)

- **The maximum is u32::MAX:** `scheduler_expiration_duration` is a u32 and the program only checks that it's above 0. A pool with u32::MAX (4,294,967,295 s) was accepted and stores it. With timestamp activation that's 136.1 years: a pool activated 2026-11-08 keeps its schedule until 2162-12-15.
- **Expiry is real:** a pool with a 90-second schedule charged 1.50% 3 s after activation and **0.36% at 107 s, at the start price**. The SDK quote predicted the expired fee exactly.
- **The boundary works:** the SDK's fee math (which mirrors the program's) gives 1.50% at activation + u32::MAX seconds and 0.36% one second later, with no overflow.
- **Rule for the program:** every Bench pool must use expiration u32::MAX and timestamp activation. With slot activation the field would count slots, about 54 years at 400 ms per slot.

## Notes from 03 (anchor lock)

- **Lock and removal are exact:** for every anchor size, `permanent_lock_position` locked exactly the requested liquidity and `remove_all_liquidity` left exactly that slice (position unlocked 0, pool liquidity = the slice). Payouts equalled the SDK's withdraw quote to the unit. A second `remove_all_liquidity` fails with `InsufficientLiquidity` (6023).
- **Every size keeps the price movable:** with only the anchor left, a PartialFill sell from the vault moved the price back to exactly `P_min` for anchors from 1e-2 to 1e-10 of the position. That held at ~3.9x the start price (sweep A, scaled template) and after the smallest possible launch of 0.001 SOL (sweep B, real template).
- **Tiny anchors rely on 0-SOL swaps:** when the anchor holds less than 1 lamport at the pull price (1e-10 in sweep A, 1e-6 in sweep B), the SDK refuses to quote ("Amount out must be greater than 0"), but the program accepts the swap with minimum out 0 and still moves the price to `P_min`. Bench's program builds this swap itself, so it works today; it would break if Meteora added the SDK's check on-chain.
- **What the size costs:** the anchor keeps `share × supply` tokens at `P_min` forever (real template: 1e-4 → 2,100 tokens, 1e-5 → 210, 1e-6 → 21). Its SOL at a pull is `share × position SOL`, and the price drop pays it out to the owner minus the fee. Tokens needed for the drop are ≤ `share × tokens sold`.
- **Suggested size: 1e-4 of the launch liquidity.** Even after a 0.001 SOL launch the anchor then holds ~98 lamports at a pull, so the drop never depends on DAMM accepting a 0-SOL swap. It locks 2,100 tokens (0.01% of supply) for good. **Chosen 2026-11-08** and written into the template in `docs/creator-withdrawal-model.md`; scripts use `ANCHOR_DIVISOR` in `lib/template.ts`.
- **Compute (SDK-built transactions, including ATA setup and unwrap):** lock ~7k CU, remove all ~43–51k CU, price drop ~33–40k CU.

## Notes from 04 (price drop and fee reset)

- **The drop lands exactly on `P_min`:** after a presale that lifted the price to 12.7x the start (tier 1, equivalent to a 634 SOL market cap on the real template), the pull left only the 1e-4 anchor. A `swap2` PartialFill sell offering the whole vault (58,934 tokens; the presale's tokens belong to the depositors and aren't in it) then brought the sqrt price to exactly `sqrt_min_price`.
- **Only the needed tokens leave the vault:** that sell used 15.106043 tokens (computed need 15.106042, so 1 base unit of rounding), and the rest stayed in the vault. The SOL out (0.000126 SOL) goes to the owner, after a 1.44% fee: the tier at the pre-swap price.
- **The fee follows the price both ways:** before the pull a 0.001 SOL buy paid 1.44% (tier 1, as the scheduler predicts). After the drop the same buy paid 1.50% again.
- **ExactIn can't be used for the drop:** with the computed amount it stops just above `P_min` (10,400,443,038 Q64 units, about 2e-8 in price), because token amounts are whole base units. With twice the amount the program rejects the swap: `PriceRangeViolation` (6015, "Trade is over price range").
- **For the program:** sell the vault's tokens with `swap2` PartialFill and minimum out 0. The range's bottom is the price limit; DAMM v2 stops exactly there and takes only what it needs, so no price math is needed. Script 05 checks the restart at `P_min`, including the "hair above" case ExactIn produces.

## Notes from 05 (restart at `P_min`)

- **At `P_min` the restart is token-only:** after a pull and the PartialFill drop, adding the whole vault (131,971 tokens) to the same position needed 0 lamports (SDK quote and on-chain). The price stayed at `P_min`, the position held the restart plus the 1e-4 anchor, and no dust was left. One add: ~43k CU, 836 bytes (SDK-built).
- **The new cycle works:** the restarted pool trades from the start price at 1.50%. The same 0.01 SOL lifts the price 6.4% in cycle 2 vs 4.0% in cycle 1, because the position holds fewer tokens (accepted in the docs).
- **A hair above `P_min` costs ~15–24 lamports per base unit of gap:** the SOL needed is `gap × P_min × (vault tokens / anchor tokens)`. Measured: 1 token of gap → 0.0165 SOL, 0.01 token → 149,753 lamports, 0.0001 token → 1,510, 1 base unit → 29. With the 1e-4 anchor the ratio is at most 10,000, so at most ~24 lamports per base unit.
- **The SDK quote is exact:** for every gap the quoted lamports passed and 1 lamport less failed with `ExceededSlippage` (6002), so the program can compute the SOL it needs exactly. The 1-base-unit case was sent: 29 lamports, price unchanged.
- **When a gap can occur:** never in `withdraw_all` without outside liquidity (PartialFill lands exactly on `P_min`). Only if holders' sells leave the price just above `P_min` before a `reseed` (script 09).
- **Shared flows:** `lib/flows.ts` now holds the launch (with the presale tokens moved to the depositors) and the pull (lock 1e-4 anchor, remove all), used from script 04 on.

## Notes from 06 (launch in one transaction, griefing)

- **The whole launch lands in one transaction:** pool creation, wrapping the presale SOL, the presale swap and the 1e-4 anchor lock (12 instructions, 22 accounts, 3 signatures) landed atomically in one v0 transaction of 1,143 bytes, using one lookup table of shared accounts. It used 138,433 CU (9.9% of the 1.4M limit). The presale bought exactly the curve's amount and the price opened on the curve.
- **Bench's one-instruction version is smaller:** an estimate (one instruction of our program listing the same accounts plus Bench's own, 30 accounts) comes to 887 bytes as v0 with the table, 1,192 bytes with every account inline. With a PDA as the position NFT mint (1 signature), 823 / 1,128 bytes. The limit is 1,232 bytes, and 64 accounts.
- **v1 transactions make the lookup table optional:** v1 (SIMD-0385, live on mainnet since 2026-09-15) allows 4,096 bytes with all accounts inline but no tables, so the 1,192-byte launch fits easily. The docs' plan (one global lookup table) works too. web3.js v1, which the Meteora SDK uses, can't build v1 transactions; `@solana/kit` can.
- **Pre-funding doesn't block creation:** an outsider sent 0.001 SOL to all six future addresses (pool, both vaults, position, NFT account, NFT mint) before creation; the pool was still created. DAMM v2's Anchor `init` tops up pre-funded accounts instead of failing. The pool and vault addresses are predictable as soon as the mint exists; the position, NFT account and NFT mint only if the NFT mint is a PDA.
- **The CPI version:** script 12 ran the launch as one instruction of the test program, with real CPIs and the PDA signing: 983 bytes with the table, 138–154k CU.

## Notes from 07 (`OnlyB` fees)

- **Every fee is in SOL:** across a presale, three buys and two sells, the pool's token-A fee totals (LP, protocol, per-liquidity accumulator) stayed exactly 0 after every trade. Buys paid 1.5000% of the SOL in, sells 1.5000% of the gross SOL out.
- **Split:** Meteora's protocol share came to 19.9999% of all fees (rounding), and the position got the rest: 0.001071902 SOL of LP fees.
- **The claim is SOL only and leaves the liquidity alone:** the position's unclaimed fees were 0 tokens and 0.001071901 SOL (1 lamport of rounding stays in the pool). `claim_position_fee` paid exactly that, as native SOL after the unwrap, with no tokens. Unlocked liquidity, the 1e-4 anchor, the pool's liquidity and the price were all unchanged, and nothing was left to claim. ~38k CU, 815 bytes (SDK-built).
- **The anchor earns too:** the position holds all the liquidity, anchor included, so its fees come with the same claim.
- **For `claim_fees` (Bench's program):** the program splits the claimed SOL 50/50 between owner and Bench. An odd lamport needs a rule (e.g. it goes to Bench). The token-fee fallback in the spec never triggers with `OnlyB`.

## Notes from 08 (fee tiers, referral)

- **Every trade pays its tier, at the pre-swap price:** on the tiny template (1/1000 supply, same price and fees), 7 buys of 0.06 SOL and 3 sells crossed tiers 0–3. Each paid exactly the scheduler's fee for the price before the swap, which matches the doc's table (1.50 / 1.44 / 1.38 / 1.32%). Sells use the tier of the higher pre-swap price.
- **One large swap pays the start fee on all of it:** a single 0.4 SOL buy took the price from 1x to 78.9x (tier 3) and paid 1.50% on the whole amount. The same SOL spread over 7 buys paid 1.423% on average. So the presale swap pays 1.50% on all of its SOL, as the doc expects.
- **Bench as referral gets 4% of every fee:** with Bench's WSOL account as referral, a buy and a sell each split the fee into LP 80%, Meteora 16% and Bench 4% (20% of the protocol fee). It's paid in SOL, straight into Bench's WSOL account, on every swap.
- **The referral account must be WSOL:** a token-A account as referral is rejected (`0x3`, the token program's `MintMismatch`). Bench's trade builder must pass its WSOL account.
- The test pools' SOL (0.41 SOL) went back to the owner afterwards.

## Notes from 09 (outside liquidity)

Rules decided 2026-11-08 and written into `docs/creator-withdrawal-model.md` (Pull and restart 3–4): the price drop sells at most half the vault's unsold tokens; `reseed` finishes with a PartialFill sell of at most 0.1% of the vault, then adds the rest token-only.

- **When the drop stops early:** in the first cycle, only if outside liquidity holds more SOL than M0 (50 SOL on the real template), or M0 / 2 = 25 SOL with the cap, at any price.
- **Case 1 (moderate, 0.01 SOL outside on the tiny template):** the capped drop still reached `P_min`, using 1,328 of the 3,315 tokens allowed. The outsider's SOL went to the owner, and the restart (5,303 tokens, 0 SOL) worked in the same flow.
- **Case 2 (large, 0.07 SOL outside, no cap, the old rule):** the drop sold the whole vault and stopped at 1.68x the start, leaving nothing to restart with. This is why the cap exists.
- **Case 3 (large, 0.04 SOL outside, capped):** the drop stopped at 2.0x with half the vault kept. `reseed` was refused there: reaching `P_min` would take 1,388 vault tokens, far over the 0.1% limit (2.3 tokens), and a token-only add would need SOL. The holder then sold down to 0.23 tokens short of `P_min`. The finishing sell (0.23 tokens) landed exactly on `P_min`, and the token-only restart of 2,309 tokens needed 0 SOL.
- **The outsider loses at the pull:** the pull sent most of its SOL to the owner inside the pull (case 1: all 0.01 SOL; case 3: 0.035 of 0.04 SOL, the rest to the selling holder). The tokens it took on during the crash cost 3.2x (case 1) and 4.5x (case 3) the start price on average, more than buyers pay from the restarted position. At the bottom its holdings were worth 0.0069 of 0.04 SOL (−83%) and 0.0177 of 0.14 SOL (−87%).
- **But it owns a large share of the next cycle:** 27% (case 1), 67% (case 3) and 100% (case 2, no owner position) of the pool's liquidity. It collects that share of new buyers' SOL and LP fees, instead of the owner and Bench. Getting the price back to its entry would take 0.037 / 0.060 SOL of new buys (37 / 60 SOL on the real template). Even then its position only returns to its deposit, and its other tokens are unrealized.
- **The cap is a dial:** a higher cap lets the owner take more outside SOL at the pull but hands more of the next cycle to the outsider; a lower cap does the reverse. 50% is the middle.

## Notes from 10 (costs, the pull in one transaction)

- **Rent is the same on devnet and mainnet:** both run the lower rent rate (an empty account needs 650,240 lamports, a 165-byte token account 1,488,440). The costs below apply to mainnet as measured.
- **Token creation: 0.0163 SOL measured, ~0.0194 SOL with Bench's own accounts.** One transaction created the mint, immutable Metaplex metadata (607 B) and the vault with the full supply, and revoked the mint authority (53k CU, 734 bytes). Of the 0.0163 SOL, **0.01 SOL is Metaplex's protocol fee**, which it keeps in the metadata account above its rent. Rent is 0.0063 SOL and the transaction fee 0.000024 SOL. Bench's token state (200 B assumed), the one-per-number PDA (16 B assumed) and the trusted-sale SOL vault add ~0.003 SOL. That's inside the docs' 0.01–0.02 SOL, but mostly Metaplex's fee rather than rent.
- **Launch: ~0.018 SOL.** Rent of 0.0165 SOL for the pool, position, NFT mint and account and both vaults, 0.0015 SOL for Bench's presale token vault, and ~0.00003 SOL of fees (script 06).
- **`withdraw_all` fits one transaction.** Ten instructions (compute budget, WSOL account, fee claim, remove all, price drop, token-only restart, unwrap, 50/50 fee split, tip stand-in), 20 accounts and 2 signatures landed atomically: 987 bytes as v0 with the shared table, 1,044 inline (v1), 96,445 CU. The owner received exactly the position's SOL + the drop's SOL + half the fees, and Bench the other half. Bench's one-instruction version is estimated at 24 accounts and 2 signatures (bench_payer and the creator's passkey wallet): 783 bytes with the table, 995 inline, so it fits even a legacy transaction.
- **Cost per restart: ~0.000034 SOL** (fee plus a 10,000-lamport tip stand-in; Jito's real tip is chosen at send time). No new accounts. bench_payer pays it.
- **Priority fees scale with the compute limit:** these scripts set a 1.4M CU limit at 10,000 µlamports. Setting the limit near the measured use plus a margin cuts the priority fee to a fraction.
- **Devnet flakes handled:** an account that has never held SOL can't receive a transfer below the rent minimum (the fee split needs Bench's treasury to exist). Lookup-table creation retries with a fresh slot when a lagging RPC node rejects it.

## Notes from 11 (dynamic config)

- **What a dynamic config fixes:** only the pool creator authority (and a permission mask). The pool's range, fees and collect mode are passed at creation, exactly as for the customizable pools tested in 01–10. Config pools live at `["pool", config, max(a,b), min(a,b)]`; customizable pools at `["cpool", max(a,b), min(a,b)]`.
- **Part A (runs now): no pool for a Bench mint can exist before launch.** An outsider with 0.01 SOL and 0 tokens tried to create a SOL-only customizable pool for a Bench mint and was rejected (the token program's `0x1`, insufficient funds). With 1 base unit of the token, the same attempt passes. So DAMM v2 needs at least 1 unit of each token at creation, and before launch every token is in the program. Today this holds even without the dedicated config. The config stays the robust choice: it doesn't depend on that DAMM v2 rule, which an upgrade could change.
- **Part B, against Meteora's devnet config `63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu` (received 2026-11-08):** it's a DAMM v2 dynamic config (index 8901, permission 0) whose authority is exactly Bench's pool-creator PDA `5NAH9zuXNgyTFxGutqkHb9JmAhPpKsu5RVAcaAk8ejWR` (seed `damm_pool_creator` of devnet program `5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t`; the script derives it from the program keypair's public key). A pool creation through it by any other signer is refused (Anchor's `has_one` constraint, 2001). Such a creation is 1,257 bytes as a legacy transaction, over the 1,232 limit, and 1,138 with the shared lookup table, so the launch needs the table or a v1 transaction. The config stores a 0% protocol and referral fee. Script 12 shows its pools still get the standard 20% / 20%, and runs the positive case (our range, scheduler and `OnlyB` through the config) with the test program signing as the PDA.

## Notes from 12 (pools through the config, with the test program)

- **One instruction does the launch:** `launch_test` created the pool through the devnet config (the PDA signing as pool creator), swapped the 0.01 SOL presale in and locked the 1e-4 anchor, all as CPIs. DAMM v2 appears only as inner instructions, and the pool, swap and lock events come from one signature. The presale bought exactly the curve's amount (4,136.185171 tokens) and the price opened on the curve.
- **Size and compute:** with the WSOL wrap and close, 983 bytes as v0 with the shared lookup table (23 accounts, 3 signatures: payer, owner, NFT mint) and 1,164 bytes all inline, so a v1 transaction needs no table. `launch_test` alone: 850 / 1,093 bytes, 22 accounts. 138–154k CU for the instruction in two runs (DAMM v2's PDA searches vary with the addresses). Bench's instruction adds its own accounts, and the owner becomes a PDA that signs without a signature; the estimate from 06 (887 bytes, 30 accounts) still applies.
- **The config accepts our parameters:** range [`P_min`, global maximum], the market-cap scheduler stored exactly (mode 3, 15,000,000 / 19 / 22,803 / 600,000, expiration u32::MAX), `OnlyB` and timestamp activation. The pool lives at `["pool", config, max, min]`, not at the pair's customizable address.
- **No WSOL minimum through the config:** creation took 0 lamports of WSOL (event `total_amount_b` 0; the SOL vault held exactly the presale afterwards), so wrapping only the presale is enough. A customizable pool takes 1 lamport (01). The owner's WSOL account must still exist, as an account of the instruction.
- **Config pools pay the standard fees:** the config account stores 0% protocol and 0% referral, but the pool stores 20% / 20% and charges it. The presale (a CPI swap), a holder's buy and a buy with Bench as referral each paid Meteora exactly 20% of the 1.50% fee, and with the referral Bench's WSOL account got 20% of that. The 20 / 40 / 40 split in `fee-schedule.md` holds for Bench's pools.
- **Token order:** a mint that sorts after WSOL, passed as token A, was accepted and kept as token A. Dynamic configs don't sort either. Grinding stays (one code path, the pool PDA is order-independent).
- **No blocking:** an outsider sent 0.001 SOL to all six future addresses (pool, both vaults, position, NFT account, NFT mint) first; the launch through the config still succeeded.
- **The pull cycle works the same on a config pool:** remove all left exactly the anchor. A PartialFill sell offering half the vault sold 1.24 tokens and landed exactly on `P_min`. The token-only restart needed 0 SOL, and the new cycle traded from the start price at 1.50%. The claim paid 0.00048 SOL of LP fees, in SOL only, exactly the unclaimed amount.
- **The guard holds:** `launch_test` with any other payer fails with `NotTestAdmin` (6000) before any CPI.

## Notes from 13 (the pull's passkey, checked on-chain)

- **A real passkey passes the on-chain check:** a Windows Hello passkey (ES256, synced: flags 0x1d) registered with its proof, then approved a pull. The pull landed as one instruction of the test program: passkey check, fee claim, removal, PartialFill drop to `P_min`, token-only restart, unwrap and fee split. 121k CU for the instruction, 135k for the transaction.
- **The precompile:** Solana's secp256r1 precompile takes the signature as 64 bytes `r‖s` and accepts only low-S; high-S fails with `Custom(2)`. It hashes the message itself. WebAuthn signatures are DER, so the browser converts them and normalizes S.
- **Every bad approval is refused for its own reason:**
  - a proof by another key: `WrongPasskey`
  - an approval for the next pull, for another token, or with a format code that doesn't match what was signed: `WrongPasskeyChallenge`
  - client data from another site: `WrongClientData`
  - expired, or valid for more than 300 s
  - no user verification, or an unregistered key
  - the check missing, not directly before, with two signatures, or with offsets pointing elsewhere
  - high-S, refused by the precompile itself
  - a replay of the real approval
- **Size, and why the program rebuilds clientDataJSON:** the first real pull failed at 1,236 bytes, 4 over the limit. Chrome had added its extra member (`other_keys_can_be_added_here`), which it does on one approval in five (confirmed in Chromium's source).
  - Now the browser sends a 1-byte format code (standard, Chrome's variant, or the raw bytes for anything else), and the program rebuilds clientDataJSON from the challenge and the origin. That also checks the origin.
  - The pull is 1,066 bytes whatever Chrome adds. Bench's `withdraw_all` is estimated at 1,103 of 1,232 bytes, 129 to spare.
  - A format no code covers is sent in full. Short ones fit: a 91-byte raw suffix made the pull 1,162 bytes. Long ones don't, and then the browser asks for the approval again.
- **Still invisible before it lands:** the approval happens on the device, nothing is sent before the pull, and the pull stays one transaction.
- **Cost:** `pull_keys` is 182 bytes, 0.0016 SOL of rent, paid by Bench.

## Notes from 16 (the pull's private path, on mainnet)

Run 2026-11-10 with a stand-in: a 1-lamport transfer of a test wallet to itself, naming a `jitodontfront` account, with the Jito tip in the same transaction.

- **Jito takes version 1 transactions:** `sendBundle` accepted the stand-in (279 bytes) as a bundle of one, and it landed in slot 467681425, whose leader runs Jito. The RPC simulated it too. So the pull stays a version 1 transaction, with every account inline.
- **The same as version 0** (267 bytes) was accepted by `sendBundle` but didn't land before its blockhash expired, and left no trace. The run doesn't show why; the tip auction is the likely reason. It doesn't matter for Bench, which sends version 1.
- **A bundle that can't land leaves nothing:** one moving more than the wallet held was accepted by `sendBundle`, reported `Invalid` afterwards, never appeared on-chain and cost nothing.
- **Tips:** Jito's eight tip accounts are the documented ones. Landed tips that hour were 10,000 lamports at the median and 56,907 at the 95th percentile; the stand-in landed with 20,000 (the script's cap), plus the 5,000-lamport fee.
- **Leaders:** 388 of the next 400 slots had a leader running Jito (67 of 69 leaders), the longest gap being 4 slots. The list of validators running Jito comes from Jito's own API (`kobe.mainnet.jito.network`), matched to the leader schedule through the vote accounts.
- **Not shown by this run:** that a third party can't see a bundle before it lands (Jito says it doesn't leak them; nothing a sender can observe proves it), and which validators to avoid. No published, current sandwiching blocklist was found.

## Notes from 20 (the pull on DLMM Pro)

Not a checklist item, and no decision: DAMM v2 stays (`docs/decisions/amm-options.md`, section 9). This checks what moving new launches to Meteora DLMM Pro would meet. DLMM Pro's only swap takes an input amount and a minimum output, so it can't stop at a price as DAMM v2's PartialFill does. The pull tried here stops its sale with a temporary bid at the floor: claim the fees, remove everything, place the bid, sell, take the bid back, put the leftover tokens back. Every DLMM Pro instruction comes from Meteora's SDK, `@meteora-ag/dlmm-pro-sdk` 0.1.3.

- **Two runs, because the builds differ.** Devnet's DLMM Pro was last deployed on 2026-10-14 (1,830,673 bytes), mainnet's on 2026-11-06 (1,552,505 bytes), and the SDK is pinned to mainnet's release. So the script ran on a local Surfpool fork of mainnet at Bench's sizes (100 SOL template) and on devnet at a thousandth of them (0.1 SOL template, so 1 SOL there stands for 1,000). Both builds did the same in every scenario: 66 checks passed on the fork and 67 on devnet, none failed, and devnet's older build used 6 to 7% more compute units where the two can be compared like for like. Devnet's results (`results/20-dlmm-pro-pull.json`) carry a Solscan link for every transaction; the fork's are in `results/20-dlmm-pro-pull.mainnet-fork.json`. The figures below are the fork's.
- **Compute units move from run to run.** The same pull (A1) used between 220,000 and 231,000 in four runs on the fork, and the pull in B between 231,000 and 249,000. The differences come almost entirely in steps of 1,500, which is what one more try costs a program that derives an address of its own, and how many tries it takes depends on the addresses a run happens to create. So compute figures here are rounded, and a pull's compute limit has to leave room: the widest spread seen for one pull was 18,000.
- **The launch.** A launch pool needs no config and no authority. Its creator only has to hold both tokens, which nobody but Bench does before a launch, and the mint's address needs no special form. With tick spacing 64 the floor is tick -53,504: a starting market cap of 99.70 SOL, 0.30% under the template's 100. Fees in SOL only (`OnlyY`) and Bench's market-cap schedule (1.5% down to 0.36% in 19 steps) are accepted for 2^32 - 1 seconds, as on DAMM v2, and Meteora's cut is the same 20%. The whole supply goes in tokens only at exactly the floor price.
- **The pull is one transaction and lands exactly on the floor (A1).** After 1,000 SOL of buys (118.6 times the floor): a buy order of 0.001 SOL at the floor tick, a sale of 105 tokens into it, and 1,928,042 tokens back, tokens only. The owner's side gained 997.24 SOL (986.2 from the position, 11.04 in fees), and a sale right after is refused (`NotConsumingFullAmountIn`).
  - **Its size:** 10 instructions and 33 calls inside them (43 of the 64 a transaction may make; DAMM v2's pull makes 23), the deepest 3 levels down, 26 accounts, 838 bytes with a lookup table and 1,453 with every account inline, about 220,000 to 230,000 compute units (DAMM v2's about 160,000).
  - **As one instruction of Bench's program (estimate):** 30 accounts and 1,193 bytes, with every call one level deeper, 4 of the 5 allowed. Bench's own calls come on top of the 43.
  - **The buy order is the expensive part:** opening it mints an NFT, and opening, cancelling and closing it make 23 of the 33 inner calls.
- **The floor bid as liquidity instead (A2)** is lighter: 24 calls, 20 accounts, 703 bytes, about 153,000 compute units. But the price lands below the floor, by up to one tick spacing (0.32% here), and the first buy then starts at the floor.
- **A floor bid for the whole half needs no amount worked out (A3).** With a buy order that can take half the unsold tokens (4.58 SOL here, out of the pull's own SOL), the pull sells the half. It lands exactly on the floor whatever is in the way, as long as others take less than the half. It costs the trading fee on what it sells into its own order: 0.026 SOL on this pull.
- **The amount can also be worked out locally, to the unit (B).** The SDK's `quoteExactIn` on one read of the pool gives what the whole pool takes on the way to the floor; what Bench's own range takes of that is arithmetic (`getAmountsFromLiquidity`). With 150 SOL of outside bids under a token holding 10,000 SOL, that gave 15,102 tokens for the outsiders. The sale of 15,207 went through both bids, ended inside the 0.001 SOL floor bid and landed exactly on the floor. The outsiders' SOL went to the owner (149.46 after the fee).
- **Bids over the half stop the sale, and nothing waits (C).** A buy wall of 3,000 SOL at half the price took the whole half: 104,344 tokens for 2,485.74 SOL, which went to the owner. The price stopped at 5,036 times the floor, where the local count said. The floor bid came back untouched, and the tokens went back at once into a new range of the same position, from the next usable tick up (`expandPosition`; 47 calls, about 240,000 to 250,000 compute units). On DAMM v2 this is the case that leaves a restart waiting.
- **Below a new cycle (D).** Holders then sold the bids empty. The market ended at 1,010 times the floor with the cheapest tokens for sale at 5,068 times and nothing in between, so a first buy has to lift the price 402% before it buys a token.
  - **A small buy closes it (D1):** 0.0001 SOL from the stand-in carried the price across in one swap (about 47,000 compute units). Swaps cross empty prices in both directions; the pull's own sale does it on the way down.
  - **Or the tokens move down (D2):** remove, a new range from the first usable tick above the market, add; one transaction of 13 calls, 21 accounts, 999 bytes inline, about 70,000 compute units. The price doesn't move.
  - **The stretch is only empty because the bids were buy orders.** Filled liquidity offers its tokens for sale again on the way up; a filled buy order just holds them.
- **A pull that no longer fits the pool fails whole (E).** A sale larger than the pool can take, or one worked out before a bid was taken back, is refused with `NotConsumingFullAmountIn`. One worked out before a bid was added stops above the floor and is refused at its last step with `ExceededSlippage`. Nothing moves in either case. A program could decide at that point; a wallet's transaction can't.
- **Tick arrays have to be named, and have to exist (E).** A swap is handed the tick arrays it passes (128 usable ticks each). A bid in an array the pull didn't name makes it fail (`NotConsumingFullAmountIn`), and so does naming an array that doesn't exist (Anchor's `AccountOwnedByWrongProgram`). Anyone may create an empty one (`initializeTickArray`). With all 7 arrays between the market and the floor created and named, the pull with the floor bid for the whole half, built once, stayed good while bids were added and taken back, and then landed exactly on the floor.
- **Many small orders in the way cost compute (F).** 100 buy orders of 1,000 lamports on the 100 usable prices below the market cost an outsider 0.157 SOL, nearly all of it rent that comes back. Each one passed costs a swap about 5,500 compute units and the pull about 2,800 (498,000 with them, 222,000 without), so about 430 fit in one pull. At tick spacing 64 there are 719 usable prices between the floor and 100 times above it, and 1,439 up to 10,000 times; at 256 there are 179 and 359. Past what fits, a pull can only sell as far as it gets and put the tokens back there.
- **A pool can be created closed to outsiders (G).** A launch pool takes an access rule when it is created (`PoolExtension.ActivationAccess`, an Open + BondingCurve pair). The rule names one wallet, the stand-in here, as the only one that may add liquidity, place orders and withdraw until a swap takes the price to a target. Everyone may trade: holders bought and sold as in an open pool.
  - **The target can sit at the top of the range,** 3.9 × 10^21 times the starting price (the SDK's own check allows none higher). Reaching it means buying the range empty: 295,159 SOL for every token in the pool, 6.2 × 10^12 SOL for a fresh launch and 5.7 × 10^11 SOL for the cycle after this pull.
  - **What others can't do:** an outsider's liquidity, an outsider's buy order and a holder's sell order were each refused (`InvalidActivationAccess`), and the outsider's liquidity again after the pull. Nor does liquidity get in under the named wallet's name: anyone can open an empty position for it, because opening takes no signature of the owner's, but paying into that position as anyone else was refused (`InvalidAuthority`), and an order's owner has to sign. Of what was tried, trading is all that others can do in such a pool.
  - **The pull is the simple case.** Every step is allowed for the named wallet. It landed exactly on the floor with the same calls, accounts and bytes as A1 (43, 26, 838) and compute in the same range (about 228,000 here). Nothing else can be in the pool, so the sale is a fixed small amount (105 tokens into a floor bid of 0.001 SOL), nothing is worked out beforehand, and the only tick array it names is the floor's, which holds its own floor bid. What B to F found about bids, tick arrays and small orders doesn't arise.
  - **What it costs:** nobody else can add depth to the pool, and traders can't place limit orders in it.
  - **Read in the SDK's code and docs, not tried:** once a swap takes the price to the target, the pool is marked as reached and anyone may add liquidity and withdraw (it can't be tried: the target is out of reach). And no operator is involved: that role is Meteora's own, created only by a hard-coded admin, and its pool-status switch can turn swaps or adding liquidity off for a whole pool.
- **At tick spacing 256** (fork only, `results/20-dlmm-pro-pull.mainnet-fork.spacing-256.json`): the floor is the same tick, usable prices are 2.59% apart, and the sizes are the same within a few percent. The liquidity floor bid landed 1.26% below the floor. Only two tick arrays lie between the market and the floor there, so scenario E, which needs an empty one for a late bid to land in, was skipped. The closed pool (G) did there what it did at 64.
- **Not looked at here:** the same steps as calls from a program and a dedicated config in place of a launch pool (both in script 21, below), the private path through Jito, what an operator's pool-status switch does to a pull, Token-2022 mints.

## Notes from 21 (DLMM Pro's launch and pull from a program)

Not a checklist item, and no decision: DAMM v2 stays (`docs/decisions/amm-options.md`, section 9). Script 20 did the pull from a wallet; here the test program above makes every DLMM Pro call, laid out like Bench's program, and each transaction is measured as Bench would send it: a version 1 transaction with every account inline, against 4,096 bytes, 64 accounts, 64 calls and calls nested 5 deep (the raise of that limit, SIMD-0268, is active on neither mainnet nor devnet, checked 2026-11-20). Every DLMM Pro call the program made was byte for byte the instruction Meteora's SDK 0.1.3 builds for the same step (S1: 4 at a launch, 2 at a claim, 8 in a pull, 2 in a pull on the floor, in both kinds of pool). Mainnet's build (2026-11-06) on a local fork at Bench's sizes (`results/21-dlmm-pro-program.mainnet-fork.json`); devnet at a thousandth (`results/21-dlmm-pro-program.json`, with a Solscan link for each transaction: the launch, trading with the referral, the claim, four pulls and the two-part launch, as on the local copy, on devnet's older build of 2026-10-14, which took up to 8% more compute units and loads 3.3 MiB of account data instead of 2.8; at its end the run empties its test pools through the program's rescue). The pool created early and the market simulation (E, M) run on the local copy only, which can move its clock forward. Compute units move by a few thousand between runs and by up to 15,000 between tokens (every program address a call derives costs 1,500 units per try, and the tries differ per token), so they are given as ranges.

- **Step 0, from a wallet (local copy):** what each DLMM Pro instruction costs (opening a buy order and opening a position are the heavy ones, 22 calls and about 90,000 compute units each); SOL sent beforehand to the future addresses of a pool, a position or a buy order doesn't stop DLMM Pro from creating them; and closing a buy order closes the order, its NFT and the NFT's account, so all their rent comes back.
- **The launch fits one instruction.** The pool, closed to everyone but `token_state` (the program checks the parameters itself: swaps open to all, everything else only once a swap reaches the top of the range); the position from the floor to the top; the whole supply; the trusted sale's buy: 50 of 64 calls, 4 of 5 levels, 30 accounts, 1,340 bytes, about 290,000 to 315,000 compute units, 11 KB of the program's 32 KB heap (DAMM v2's launch: 38 calls, 991 bytes, about 190,000). It leaves about 0.023 SOL of rent in the accounts that stay. A few base units of rounding stay in the vault (3 here), as DAMM v2's launch allows.
- **Nobody else can create the pool first, nor block it.** A launch pool's creator must own token accounts holding both tokens: an outsider with an empty account was refused (`InvalidTokenOwnerProof`), and so was one naming the program's vault (`ConstraintTokenOwner`), as was a payer that is only approved as the vault's delegate, which is how Bench's launch payer gets the supply today. So the program moves one base unit to an account of its launch payer and back inside the launch. After the launch the pool can't be created again (its address is in use).
- **SOL sent beforehand pushes the one-instruction launch over 64 calls.** With all 13 of its future addresses funded (a few thousandths of a SOL), DLMM Pro creates each of its nine accounts in three calls instead of one, so the launch would take about 68 and fails whole (`MaxInstructionTraceLengthExceeded`). The program's own accounts take one call either way, as Anchor's `init` creates them (`CreateAccountAllowPrefund`, SIMD-0312, active on mainnet and devnet). DAMM v2's launch goes from 38 to 50 calls the same way and stays under. In two transactions it lands: the pool and the position first, closed and empty (a swap into it is refused, `LiquidityIsZero`, and nobody else may add anything), then the supply and the sale's buy together. The first part takes 41 calls, 59 with everything funded beforehand, 53 with a one-time key for the position's NFT, whose three accounts nobody can then know in advance; the second takes 16 either way.
- **The pull fits one transaction, with Bench's own work on top:** the passkey check, the claim and its 50/50 split, everything out of the position, the buy order at the floor, the sale (its size worked out on-chain from the floor price recorded at the launch, half of what the order can take), the order taken back, the tokens back, unwrapping, the payouts, and a stand-in for the Jito tip. 48 to 52 of 64 calls, 4 of 5 levels, 35 of 64 accounts, 2 signatures, 1,555 of 4,096 bytes, about 305,000 to 330,000 compute units, 14 KB of heap, 2.8 MiB of account data (DAMM v2's pull: 23 calls, 1,208 bytes, about 160,000). With its four future addresses funded beforehand (the order's three and its wrapped-SOL account): 56 calls, about 320,000.
- **The pull's two short paths.** With nothing traded since the last pull the price is on the floor already, so the program only claims and pays out: 10 calls, about 70,000 compute units, the position untouched. After a buy too small to fund the buy order (0.0005 SOL here), the position frees less SOL than the order needs, so Bench's payer lends the rest within the pull and gets it back from it (52 calls; devnet cuts that pull's log at its 10 KB limit, so the record reads the loan from the transaction's calls and has no heap figure for it). A pull with no tokens left to sell, once every token is bought, is refused (`NothingToSell`). Bench's own pull skips its sale in that case as well as at the floor; this program skips it only at the floor.
- **Bench's pull budget would need raising.** The app asks for 300,000 compute units and the relay allows 400,000: every full pull here took 305,000 to 330,000. The account data is well within Bench's 8 MiB.
- **Every pull landed exactly on the floor** (the program checks it before it goes on, reading the price's bytes where the SDK decodes them, which the script compares while the price is off the floor), paid the owner every lamport the position and the sale freed except Bench's half of the fees, paid that half to `bench_fees`, put the tokens back from the floor up, left none of the position's SOL in the pool (its SOL reserve held Meteora's uncollected fees and 2 to 6 lamports of rounding), and closed the order, its NFT and their accounts; Bench's payer got all its lent rent back and paid only the fee and the tip. Selling into the program's own order costs Meteora's share of the fee on it: 2,850 to 3,750 lamports per pull at Bench's sizes. Right after a pull nobody can sell into the pool, and the next buy starts at the floor.
- **Fees as on DAMM v2.** The program's claim took exactly what the SDK said the position could claim and split it to the lamport (11 calls, about 61,000 to 67,000 compute units). A trade naming Bench's referral account paid it exactly the swap's host fee: 4% of the fee in a launch pool (20% of Meteora's 20%).
- **Through a config of Bench's** (local copy only: a stand-in for Meteora's operator account was written in, then Meteora's real `create_dynamic_config` made a config for the program's `dlmm_pool_creator` address): the launch takes 45 calls (no proof step), nobody else can create a pool with the config (`InvalidPoolCreatorAuthority`), and claims and pulls work as in a launch pool. With its 12 future addresses funded beforehand the one-instruction launch still lands, at 63 of 64 calls: one to spare, so two transactions (49 and 16 calls) would be the safe choice there too. Meteora's cut there is 10%, so the positions' share is 90% and Bench's referral 2% of the fee. A config doesn't reserve the token pair: once holders have tokens, anyone can create the token's launch pool beside Bench's, open to everyone (anyone can create another DAMM v2 pool for a Bench token today too).
- **The first part can run when the token is created** (E, local copy, its clock moved forward a week): right after set-up, the pool and the position, closed and empty, in 41 calls. A week later nobody had been able to buy in it (`LiquidityIsZero`), add liquidity or place orders (`InvalidActivationAccess`) or create the token's launch pool again, and the close's second part landed in 16 calls, with its two addresses funded beforehand. From then on the token was exactly like one launched in one go at the same moment: the same price and sale tokens, and the next 10 SOL buy got the same tokens for the same fee (1.5%). So the close would send only the small second part.
- **The market simulation** (M, local copy; the chart page "DLMM Pro Market Simulation"): with nobody else adding liquidity, the market cap depends only on the SOL in the pool and the tokens left in it. First cycle: 10 SOL take it from 99.7 to 120 SOL of market cap, 100 SOL to 394, 1,000 SOL to 11,831 and 10,000 SOL to 1.01 million. Two tokens bought the same way matched at every step, and every point lies on the curve the pool's liquidity gives (to 1e-13). A pull puts back only the vault's tokens: 9.18% of the supply after a pull at 1,000 SOL, 0.99% after one at 10,000 SOL, 0.08% after a second pull at 1,000 SOL. Each later cycle is that much thinner: right after a pull at 1,000 SOL a 1 SOL buy raises the market cap by 23% (about 4 times after a pull at 10,000 SOL), and 1,000 SOL take it to 1.2 million SOL. Only buys are simulated: holders who sell back before a pull put tokens back and deepen the next cycle. It is the shape DAMM v2's simulation of 2026-11-19 showed. `scripts/21-sim-data.ts` turns the record into the page's data files.
- **Not looked at:** the private path through Jito, what an operator's pool-status switch does to a pull, Token-2022 mints, and Bench's real program and app.

## The SDK's numbers for Bench's own DLMM Pro code (script 22)

Bench's program and its app don't use Meteora's SDK (it needs web3.js v1 and stays in this folder): each has its own code for DLMM Pro, and that code must reproduce what the SDK works out, to the last digit. `scripts/22-dlmm-vectors.ts` writes those numbers down, from the SDK's own functions:

- `anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json`, for the program: tick prices, tick array indexes, 25 templates, the bytes of the pool Bench creates, the fee bytes, what the pull's temporary order takes, the SOL a position holds at a price, and the liquidity a number of tokens makes.
- `app/lib/dlmm/sdk-parity.vectors.json`, for `app/lib/dlmm`: the same grid, every address, the account layouts, the fee at a price and its split, 42 made-up pool states with 746 trades the SDK quoted on them, the fees of 24 positions, and 11 swap instructions.

It reaches no chain and reads no key. Where the SDK wants a connection it gets one that only hands back the accounts the script made up, and every made-up account is read back with the SDK's own decoders before anything is worked out from it. Both files are the same on every run (every random choice comes from a fixed seed).

```
npx ts-node scripts/22-dlmm-vectors.ts           # writes both files
npx ts-node scripts/22-dlmm-vectors.ts --check   # writes nothing; fails if a committed file isn't what it would write
```

It stops if the installed SDK isn't the pinned 0.2.0-rc.0 (0.1.3 until step 58), or if `anchor/idls/dlmm_pro.json` isn't the SDK's own interface file, byte for byte. When the pin moves: run it, and let the program's and the app's tests say what changed.

## What the real DLMM Pro did, held against the SDK (script 23)

Script 22 asks the SDK about pools it made up. This one asks it about what the real program did. The program's test `anchor/programs/bench/tests/dlmm_vectors.rs` runs Bench's program against mainnet's DLMM Pro build in LiteSVM and writes down launches, trades, fee claims, pulls, and every call Bench's instructions made into DLMM Pro (`tests/fixtures/dlmm.vectors.json`). `scripts/23-dlmm-recorded.ts` holds that record against the SDK:

- every recorded account decodes with the SDK's own decoders, and every address is the one the SDK derives;
- the SDK's quote on the accounts before a trade is what the program did, each part of the fee included (25 trades), and for the 4 refused trades the SDK says why;
- what the SDK says a position can claim is what the pool paid (5 claims);
- a launch's buy is the SDK's quote on the fresh pool (9 launches);
- a pull took what the SDK says the position holds, less Meteora's half of the fee on the pull's own sale (11 pulls);
- each of the 36 recorded calls is the instruction the SDK builds for it, byte for byte: 26 from the record alone, 10 given the call's own amount and tick arrays (a swap's arrays and the last deposit's amount follow from the pool in the middle of the instruction). Since step 58 (DLMM Pro 0.2.0, 2026-12-11) the record holds the launch's guard: its add in the first step, its removal in the second and, after a buy from the guard, the second step's two free moves back to the floor (`swap_partial_fill`, built by the SDK's `swapPartialFill`); all are among the 26. The SDK's `getAmountsFromLiquidity` puts the guard's removal 12 base units below what DLMM Pro paid, so the launch's add counts among the 10.

1,525 checks (on SDK 0.2.0-rc.0). Two differences are known, and it prints them in full: into a pool that holds nothing the tests name two tick arrays where the SDK names none; and Bench names a pool's bitmap extension in every call that takes one, where the SDK's builders for liquidity and orders name it only for a tick array outside the pool's own bitmap (told to name it, the SDK builds the same bytes).

It reaches no chain and reads no key. `app/lib/dlmm/recorded.test.ts` holds the app's own code against the same record.

```
npx ts-node scripts/23-dlmm-recorded.ts           # writes results/23-dlmm-recorded.json
npx ts-node scripts/23-dlmm-recorded.ts --check   # writes nothing; fails if the committed result isn't what it would write
```

## What Bench's program did on a local chain, held against the SDK (script 24)

Script 23 holds a record made in LiteSVM against the SDK. This one reads a chain: the local surfnet the DLMM Pro end-to-end tests (`tests/dlmm-e2e/`) ran on, with mainnet's DLMM Pro build (the program tests' fixture, held to it byte for byte), after Bench's own code launched, traded, claimed and pulled there. `scripts/24-dlmm-surfnet.ts` reads it as it is when it runs:

- every call Bench's five DLMM Pro instructions made into DLMM Pro, in every transaction of Bench's program: in the order script 23 expects, its arguments read with the SDK's interface, every address the SDK derives in its place and every other one Bench's own or the token's, and the SDK's own instruction for it byte for byte (126 built from the chain alone, 32 given the call's own tick arrays or the amount only the instruction's run decides);
- what a pull should call depends on where the pool stood before it, and the chain keeps no old accounts. So each pool's history is replayed from DLMM Pro's own events: every swap begins where the last one ended, every claim, deposit and removal happens at the pool's price, and the history ends where the pool is now. The 9 pulls were 6 full ones, 2 on the floor and 1 with less than twice the order in the position, each with exactly the calls the program's rule gives; and the owner's claim of a pool that reads as opened made no call in DLMM Pro, as the program's rule has it;
- every pool in Bench's records decodes with the SDK's decoders as a pool Bench creates: the addresses the SDK derives, the access rule, the fee schedule, one range from the floor to the top, a launch pool with no partner;
- on each pool as it is now, three buys (0.001, 0.1 and 2 SOL) and three sales (1%, half and all of a holder's tokens) were simulated as a wallet of the tests sends them, with the SDK's own swap. Where the SDK's quote takes the whole amount, the swap did exactly what it quoted: what the trader paid and got, each part of the fee, the pool's price, tick and liquidity afterwards, and Meteora's part of the fee a launch pool's fifth (102 trades). Where it doesn't, DLMM Pro refused for the SDK's reason (24: sales on or just above the floor, `NotConsumingFullAmountIn`; every trade in a pool whose position holds nothing, `LiquidityIsZero`).

3,849 checks on the chain as one run of the tests left it on 2026-11-24, in launch pools (188 transactions of Bench's program, 21 pools; on 2026-11-21, after several runs through a config, it was 10,534 checks over 531 transactions and 58 pools). Two differences are known, and it prints them in full: script 23's bitmap extension, and the pool whose access rule a test marked as reached by hand, which no swap in its history came near. A pool can also stand on the floor's price with its tick one below the floor's (a sale back to exactly the floor's price leaves it there); everything here handles it.

**Devnet's own state, 2026-11-24** (`OWN_STATE=devnet-2026-11-24`, `results/24-dlmm-surfnet-devnet-2026-11-24.json`): a surfnet that forks a cluster, with nothing run on it, answers with the cluster's accounts and transactions, so the same checks hold what Bench's program did on the cluster itself. After the first two DLMM Pro launches through Bench's program on devnet (`docs/docs-index.md`, step 12): 370 transactions of Bench's program, 2 pools, 2 first steps and 2 launches, a collection, a claim and 4 pulls (2 full ones, 1 on the floor, 1 with less than twice the order in the position), 12 trades simulated (9 landed, 3 refused for the SDK's reason): 673 checks, none failed, no known difference among them.

It sends nothing and reads no key: it refuses any address but `http://127.0.0.1:<port>`, and its trades are simulations. Its result holds counts only, the same on every run over the same chain; the chain changes with every test run, so there is no `--check`.

```
RPC_URL=http://127.0.0.1:8897 npx ts-node scripts/24-dlmm-surfnet.ts   # writes results/24-dlmm-surfnet.json
```

## The go-live's deploy and settings through Squads, on a copy of mainnet (script 25)

On mainnet the admin, the upgrade authority and the treasury are the vault of Bench's Squads multisig, which no key file signs for. Script 25 rehearses go-live's order on a local copy of mainnet with the real Squads v4 program, the real multisig account and the real vault address. Only the keys are stand-ins, made by the script and gone when it ends: the multisig's three members (written into the copy's account with `surfnet_setAccount`), a deployer, a payer and an approval key. Any address but this machine's, and any chain that doesn't answer with mainnet's genesis hash, is refused.

- the audited build deployed with the real `solana program deploy`, read back byte for byte, its upgrade authority handed to the vault;
- every setting from the transaction its admin script prints with `--squads <vault>`, read the way the Squads app's import reads it, and run as a vault transaction with two of three approvals; one approval alone must execute nothing;
- the settings' read-back before launches open and after, and its mainnet form refusing the copy;
- the admin's handover and the emergency plan's two transactions, each there and back, and an upgrade of the program signed by the vault.

29 checks on 2026-12-01 (`results/25-squads-rehearsal.json`), none failed. The vault paid 0.00451612 SOL for all settings; a Squads transaction cost the member who creates and executes it about 0.0045 SOL; the largest was 582 bytes to create and 68,676 compute units to execute. The DLMM Pro end-to-end suite then ran on the same copy, 62 of 62: tokens' whole lives on mainnet's own DLMM Pro, with the template frozen and launches opened through Squads (its worlds take the admin over on the copy and set their own payer and approval key).

```bash
surfpool start --network mainnet --port 8897 --ws-port 8898 --ci --daemon --no-deploy \
  --disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj        # a copy of mainnet, with mainnet's limit on nested calls
RPC_URL=http://127.0.0.1:8897 npx ts-node scripts/25-squads-rehearsal.ts   # writes results/25-squads-rehearsal.json
# then, from the repository root, the tokens' lives on the same copy:
DLMM_E2E_RPC=http://127.0.0.1:8897 bun test --conditions=react-server ./tests/dlmm-e2e
```

It needs a fresh copy each time (Bench's program address must be empty, as on mainnet), `solana` and `bun` on the PATH, the build at `anchor/target/deploy/bench.so` and the program's key file. Not shown by it: the Squads app's own import screen and the real signers, the real server keys, and mainnet's own conditions for the deploy.

## The same printed transactions on devnet (script 26)

Script 26 makes a Squads multisig on devnet (2 of 3, its members' keys in `.keys/`) and hands the admin role of Bench's devnet settings to its vault and back: the admin names the vault, the vault confirms through Squads, names the old admin again through Squads, and the old admin confirms. When it ends, devnet's admin is the key it was and nobody is waiting; if a run stops while the vault is the admin, the next run hands the role back.

8 checks on 2026-12-01 (`results/26-squads-devnet-handover.json`), none failed: multisig `3sTzUxXgMvtduqQHs1NayBHG7eWnxKTT2w6f9MRzuyuM`, vault `EG8z3YcJEGQY9jeSEnsJshLkFT3Pcr9wJtaD5AUApQUh`.

```bash
RPC_URL=<devnet's RPC> npx ts-node scripts/26-squads-devnet-handover.ts   # writes results/26-squads-devnet-handover.json
```

## Docs marked as verified

Items confirmed by these scripts are marked in `docs/` with the date and the script: `damm-v2.md` §4 items 1–9 (anchor 1e-4 chosen in item 2; items 3 and 9 through the test program); `fee-schedule.md` §5 items 1–6, the expiration parameter and the referral rule; `creator-withdrawal-model.md` (`sqrt_min_price`, precision at the bound, nobody else can create the pool, pool and presale in one instruction, no blocking the launch, referral, measured token-creation cost, the pull's passkey check and size); `connections-and-approvals.md` (pull-key registration with a proof); `token-order-requirement.md` (A and B as passed, for customizable pools and dynamic configs); `docs-index.md` (Meteora questions 1 for devnet and 2, the referral part of question 4, and the passkey check in build step 1, answered on devnet). Script 16, on mainnet: `creator-withdrawal-model.md` (Pull without warning 5: version 1 transactions through Jito, no trace of a bundle that doesn't land) and `docs-index.md` (build step 6).
