> **History, not a build instruction.** How Bench used Meteora DAMM v2, its first AMM, until step 12's second release took DAMM v2 out of the program and the app (`docs-index.md`, step 12). Kept as it was then; Bench launches on DLMM Pro (`dlmm-pro.md`), and how its rules read on DAMM v2 is in `decisions/damm-v2-history.md`.

# Meteora DAMM v2: How Bench Uses It

> **Since 2026-11-20 Meteora DLMM Pro is being built beside DAMM v2** (`dlmm-pro.md`): each token's pool is on one of the two, and this file holds for a token on DAMM v2. Which of them mainnet launches on is decided later.
>
> **Status: DECIDED.** Bench builds on Meteora DAMM v2 (program `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`). Use its native, audited instructions for everything the AMM does; our program only orchestrates them. Items marked **[VERIFY]** must be confirmed on devnet. The rules themselves live in `creator-withdrawal-model.md`; this file maps them to DAMM v2.

---

## 1. What we use

| Need | DAMM v2 feature |
|---|---|
| Only our program can create a token's pool | A **dynamic config** whose pool creator authority is our program's PDA (`initialize_pool_with_dynamic_config`). Meteora creates it on request, one for devnet and one for mainnet. Until it exists, test with a customizable pool (`initialize_customizable_pool`), which takes the same pool settings but has a different address and no creator check |
| The launch curve | One concentrated range from `P_min` (the template's starting price) to DAMM v2's global maximum price. The whole pool is one constant-product range, so there are no bin or tick accounts, and the position can never sell out |
| Token-only launch | A single-sided position (quote amount 0), held as a position NFT by our program's PDA |
| Anchor | `permanent_lock_position` on a tiny slice of our own position. Locked liquidity can't be withdrawn but keeps trading and earning fees, so the pool never empties |
| Pull | `remove_all_liquidity` removes the unlocked liquidity |
| Price drop and presale buy | Native swaps |
| Fees in SOL only | The `OnlyB` collect fee mode |
| Market-cap fee schedule | The native Fee Market Cap Scheduler (`fee-schedule.md`) |
| Claiming fees | `claim_position_fee` |

Anyone can add liquidity to a public DAMM v2 pool. Outside SOL liquidity below the price can slow the price drop after a pull (the drop may use at most half the vault's unsold tokens); the drop then finishes as holders sell, and `reseed` adds the vault's tokens once the price is back near `P_min`. The program never mints extra tokens to force the price down.

## 2. Pull and restart on DAMM v2

The full rules are in `creator-withdrawal-model.md` (Pull and restart). On DAMM v2 they map to:

1. **Launch:** create the pool through the dynamic config with our token-only position, permanently lock the anchor slice, then swap the presale SOL in.
    - **Built 2026-11-10**, as three calls into DAMM v2 from one instruction of Bench's program (`launch`):
        - `initialize_pool_with_dynamic_config`: range from the template's `sqrt_min_price` to the global maximum, price at the minimum, the template's liquidity (the whole supply, no SOL), the market-cap fee schedule, `OnlyB`, timestamp activation.
        - `permanent_lock_position`: the anchor, 1e-4 of the liquidity.
        - `swap2`, exact in: the whole presale.
    - **How the pool creation is fed.** Its `payer` pays the rent of every new account and also signs the token transfers, its `creator` isn't checked and becomes the position NFT's owner, and the position NFT's mint must sign. So:
        - the payer is a program address without data, which holds lamports only inside the launch and is the delegate of the token vault for the supply;
        - the creator is the token state, which therefore owns the position;
        - the NFT's mint is a program address too, signed for by seeds, where the SDK uses a fresh keypair. The position's address then follows from the token's mint.
    - **The limit that matters is the instruction trace:** 64 instructions per transaction, calls into other programs included. The launch runs 38.
2. **Pull (`withdraw_all`):** claim the position's fees, `remove_all_liquidity`, and send all SOL to the owner.
3. **Price drop:** one `swap2` PartialFill from the program vault with the price limit at `P_min`, offering at most half of the vault's tokens. With only the anchor left, very few tokens are needed, and the swap lands exactly on `P_min`.
4. **Restart:** on DAMM v2, token-only liquidity can only be added at `P_min`. If the price drop reached it, add the vault's remaining tokens to the position in the same transaction. Otherwise the permissionless `reseed` does it once holders' sells have brought the price close: a finishing PartialFill sell of at most 0.1% of the vault's tokens lands exactly on `P_min`, then the remaining tokens go in token-only. Until then `withdraw_all` is refused: nothing is unlocked, and `remove_all_liquidity` fails with `InsufficientLiquidity` on a position without unlocked liquidity (measured on devnet 2026-11-08, `spike/scripts/03-anchor-lock.ts`).
    - **Built 2026-11-10**, as calls into DAMM v2 from Bench's `withdraw_all` and `reseed`, all signed by the token state (it owns the position's NFT and the vaults): `claim_position_fee`, `remove_all_liquidity` with no minimums, `swap2` in PartialFill mode with no minimum out, and `add_liquidity` with the liquidity the program computes from the vault's tokens (`floor(tokens × √P_min × √P_max / (√P_max − √P_min))`, the launch's formula) and a SOL limit of 0, which DAMM v2 accepts only at the minimum price. In every test the restart left at most rounding dust in the vault.
    - The price drop pays the pool's fee like any trade: 1.5% of the SOL the anchor holds. That fee accrues to the position and is collected by the next claim or pull.
5. **Fee claims (`claim_fees`, `collect_fees`):** `claim_position_fee` alone, signed by the token state, as in the pull. It pays all of the position's fees at once, SOL into a wrapped-SOL account and tokens (none, with `OnlyB`) into the program's token vault, and it doesn't write the pool. The split and what happens to each half are Bench's (`creator-withdrawal-model.md`, Requirement 5).
    - **Built 2026-11-10**, with the pool passed read-only. Verified in LiteSVM against mainnet's DAMM v2 build (`anchor/programs/bench/tests/claim_fees.rs`, `collect_fees.rs`): what DAMM v2 pays out of the pool's SOL vault is exactly what the two halves receive, and liquidity, price and token balances don't move.
    - **Verified on devnet 2026-11-10** (`npm run pull:devnet`; signatures in `docs-index.md`, step 7): six claims and four collections on four tokens, one of them with an outsider's position in its pool. Each time the pool paid out exactly the unclaimed fees of the program's position, and the price, the pool's liquidity, the position's and the token vault didn't move. The outsider's position kept its own 6,766,220 lamports of fees.
    - **Meteora's SDK computes the same unclaimed fees** (`spike/scripts/18-check-claim.ts`, `getUnClaimLpFee`): before a collection, none after it, and for all five live tokens at the end.

## 3. Custom logic we write

DAMM v2 does the pricing and liquidity math. This logic is ours, and unaudited until our audit:

| Component | Status |
|---|---|
| Token creation: mint, unchangeable metadata, full supply into the vault, mint authority revoked, token state, one-token-per-number PDA | New. Built 2026-11-09 |
| Presale: approvals, tickets, deposit/withdraw | New. Built 2026-11-09 |
| Presale token payout (permissionless batches) | New. Built 2026-11-10 |
| `close_sale`: launch switch, registered pull key, freeze the amount, 7-day lapse | New, small. Built 2026-11-10 |
| Launch switch (`open_launches`, one-way), the template and its freeze, the config's address | New, small. Built 2026-11-10 |
| Pull keys: register, add/remove, 7-day replacement | New, small. Built 2026-11-09 |
| Launch orchestration: pool, position, anchor lock, presale swap | New, CPI glue. Built 2026-11-10 |
| Fees | None: native scheduler. Owner-can't-buy is enforced in the Bench app |
| `claim_fees` (the owner) and `collect_fees` (Bench, without the owner): the 50/50 split of the LP share | New, CPI glue. Built 2026-11-10, verified on devnet 2026-11-10 |
| `withdraw_all` + passkey check (secp256r1) + fee claim + best-effort price drop + restart | New, CPI glue. Built 2026-11-10, verified on devnet 2026-11-10 |
| Permissionless `reseed` | New, small: a finishing PartialFill sell of at most 0.1% of the vault to land on `P_min`, then adds the program's own tokens to the owner's position. Built 2026-11-10 |
| `set_treasury`, `sweep_treasury`: Bench's share of the fees collects in a program account and is forwarded | New, small. Built 2026-11-10 |
| Minting after token creation | None: fixed supply, mint authority revoked at token creation |
| Account validation for every CPI | New. The most common source of Solana exploits, and the main audit focus |

## 4. Devnet checklist (in order)

1. [x] Concentrated pool with `sqrt_min_price` = template start and `sqrt_max_price` = global maximum, quote amount 0, position NFT held by a PDA. Check the math stays precise at that bound. **Verified on devnet 2026-11-08** (`spike/scripts/01-concentrated-pool.ts`). The position deposits 0 SOL; DAMM v2 adds a 1-lamport WSOL minimum to the reserve of a customizable pool. A pool through the dynamic config takes none (`spike/scripts/12-config-pool.ts`).
2. [x] `permanent_lock_position` on a small slice; `remove_all_liquidity` leaves exactly that slice. Tune the anchor size. **Verified on devnet 2026-11-08** (`spike/scripts/03-anchor-lock.ts`); anchor sizes from 1e-2 to 1e-10 all keep the price movable to `P_min` (measurements in `spike/README.md`). **Chosen: 1e-4 of the launch liquidity** (template in `creator-withdrawal-model.md`).
3. [x] Pool creation (with the program-owned token-only position) and the presale swap fit in **one instruction** of our program. If the whole launch doesn't fit in one transaction, split the other steps as described in "Closing the trusted sale". Also confirm that lamports sent to the pool's future addresses can't block pool creation. **Verified on devnet 2026-11-08** (`spike/scripts/06-launch-one-tx.ts`, `spike/scripts/12-config-pool.ts`). As separate instructions, the whole launch (pool, presale swap, anchor lock) landed in one transaction (1,143 bytes v0 with the shared table, 138k CU). As **one instruction** of a test program deployed at Bench's devnet program ID (`spike/program/`, not Bench's program), the pool through the dynamic config, the presale swap and the anchor lock ran as CPIs, with the PDA signing as pool creator: 983 bytes v0 with the shared table including the WSOL wrap and close (23 accounts, 3 signatures; 1,164 bytes inline, so a v1 transaction needs no table) and 138–154k CU for the instruction. Bench's own accounts make its instruction slightly larger (estimate: 887 bytes, 30 accounts). Pre-funding all six future addresses didn't block creation, for a customizable pool or for a pool through the config.
4. [x] The swap-down from the vault after a pull moves the price to (or near) `P_min` when no outside liquidity exists. **Verified on devnet 2026-11-08** (`spike/scripts/04-price-drop.ts`): a `swap2` PartialFill sell lands exactly on `P_min` and takes only the tokens needed. ExactIn can't be used: it stops just above `P_min`, or fails with `PriceRangeViolation` if given surplus. (Seen 2026-11-11 against the same DAMM v2 build, `anchor/programs/bench/tests/quote_vectors.rs`: "just above" is the usual case, not every case. At about 1 price in 43,000 an ExactIn sale of the tokens that reach `P_min` ends exactly on it, and the scripts' estimate of those tokens is then one base unit short. PartialFill stays the way to do it.)
5. [x] Token-only liquidity can be re-added at `P_min`; check how many lamports are needed if rounding leaves the price slightly above. **Verified on devnet 2026-11-08** (`spike/scripts/05-restart-at-min.ts`): 0 SOL at `P_min`. Slightly above, the SDK's deposit quote gives the exact lamports, `gap × P_min × vault/anchor tokens`: at most ~24 lamports per base unit of gap with the 1e-4 anchor.
6. [x] The `OnlyB` mode pays fees in SOL only. **Verified on devnet 2026-11-08** (`spike/scripts/07-onlyb-fees.ts`): token-A fees stayed 0 across buys and sells. `claim_position_fee` paid SOL only (80% of all fees) without touching the liquidity.
7. [x] Outside liquidity: an outside wallet adds SOL liquidity, the swap-down stops early, and `reseed` succeeds once holders' sells bring the price to `P_min`. **Verified on devnet 2026-11-08** (`spike/scripts/09-outside-liquidity.ts`), with the rules decided that day: the drop sells at most half the vault, and `reseed` finishes with a sell of at most 0.1% of the vault. Without the cap, large outside liquidity empties the vault before `P_min`.
8. [x] Measure the real cost per launch and per restart, and confirm `withdraw_all` with the fee claim fits in one transaction. **Verified on devnet 2026-11-08** (`spike/scripts/10-costs-and-pull-tx.ts`): launch ~0.018 SOL (mostly rent), restart ~0.000034 SOL (fees and tip, no new accounts). The whole `withdraw_all` (fee claim, removal, price drop, restart, unwrap, fee split) landed in one transaction of 987 bytes and 96k CU; Bench's one-instruction version is estimated at 783 bytes.
9. [x] Once Meteora has created the dynamic configs: `initialize_pool_with_dynamic_config` accepts our range, fee scheduler and `OnlyB` mode, and only our PDA can create pools with it. **Devnet config received 2026-11-08:** `63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu` (index 8901), authority `5NAH9zuXNgyTFxGutqkHb9JmAhPpKsu5RVAcaAk8ejWR`: the PDA (seed `damm_pool_creator`) of devnet program `5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t`. **Verified on devnet 2026-11-08** (`spike/scripts/11-dynamic-config.ts`, `spike/scripts/12-config-pool.ts`): a dynamic config with that authority, and other signers are refused. Through a test program deployed at the devnet program ID (`spike/program/`), the PDA created pools with our range, the market-cap scheduler (stored exactly, expiration u32::MAX), `OnlyB` and timestamp activation, at `["pool", config, max, min]`. Config pools pay Meteora the standard 20% (referral: 20% of that), although the config account stores 0%. Creation through the config takes no WSOL (customizable pools take a 1-lamport minimum, item 1). A pool creation through it is 1,257 bytes as a legacy transaction, so the launch needs the shared lookup table (1,138 bytes) or a v1 transaction. Mainnet config: later.
10. [x] Bench's own program launches a token through the config: pool, anchor lock and presale buy in one instruction, sent by anyone.
    - **Verified in LiteSVM 2026-11-10** against mainnet's DAMM v2 build and a copy of Bench's devnet config (`anchor/programs/bench/tests/launch.rs`): the pool carries the template (range, liquidity, anchor, fee schedule stored exactly, `OnlyB`), the position belongs to the token state, and the tokens bought match the curve to the base unit from 0.001 SOL to 10,000 SOL. A config turned static is refused by DAMM v2 (`InvalidConfigType`), which is why the program accepts only a dynamic one.
    - **Verified on a devnet fork 2026-11-10** (a local chain forking devnet, so devnet's DAMM v2 build and Bench's real config; `npm run close-and-launch:devnet`): three launches with their payouts (one depositor, two, and the 0.001 SOL minimum), each read back and checked against the template. 190,000–198,000 compute units, 991 bytes, 0.0196 SOL of rent.
    - **Verified on devnet 2026-11-10** (`npm run close-and-launch:devnet`, through Bench's backend; signatures in `docs-index.md`, step 5): the program is upgraded, the config and the template (`M0` = 50 SOL) are set, and a close was refused until `open_launches`. Then three launches with their payouts (one depositor, two, and the 0.001 SOL minimum, that one launched by the settle job), each read back and checked against the template. `bench_payer` sent them; `launch` takes any payer. 194,000–202,000 compute units, 999 bytes with the priority fee, 0.0196 SOL.
    - **Meteora's SDK reads the three pools and positions the same way** (`spike/scripts/15-check-launch.ts`, 39 checks): addresses, pair and order, range, liquidity, anchor, fee schedule, `OnlyB`, the position's owner, and the tokens the presale bought.
11. [x] Bench's own program pulls a launched token and restarts it: fee claim, removal, price drop, restart and payout in one instruction, and `reseed` after a pull into outside liquidity.
    - **Verified in LiteSVM 2026-11-10** against mainnet's DAMM v2 build (`anchor/programs/bench/tests/withdraw_all.rs`, `reseed.rs`): pulls after launches from 0.001 SOL to 10,000 SOL land exactly on `P_min` and restart, and a pull into an outsider's position leaves the restart to `reseed`.
    - **Verified on Surfpool 2026-11-10** against the same build, through Bench's backend (`tests/e2e/pull.e2e.test.ts`): four pulls built as the owner's browser builds them and sent through the relay, a restart finished by the settle job once holders had sold the price down, and the fees forwarded to the treasury. The buys, the sells and the outsider's position were plain DAMM v2 instructions (`swap2`, `create_position`, `add_liquidity`).
    - **Verified on devnet 2026-11-10** (`npm run pull:devnet`, through Bench's backend; signatures in `docs-index.md`, step 6): after the upgrade, pulls of TT 10, TT 17 and TT 12 (launched before it) and a second pull of TT 10 after a buy. Each landed exactly on `P_min` and restarted the position with nothing left in the vault; 159,677–161,234 compute units, 1,208 bytes. `sweep_treasury` forwarded the fees.
    - **Meteora's SDK reads the pulled pools the same way** (`spike/scripts/17-check-pull.ts`, 55 checks over five tokens, one of them with the outsider's position): the price, the anchor, the restarted liquidity, the tokens the liquidity needs, and that every lamport left in each pool is a fee.
    - **Verified on devnet 2026-11-10, the pull into an outsider's position and its `reseed`:** with `M0` = 50 SOL the outsider's position must hold more than 25 SOL before it can take half the vault, so one token (TT 15) was launched under `M0` = 0.5 SOL. After buys of 0.5 SOL by a holder and by the outsider, the outsider's position stopped the drop at 2.43 times `P_min` with half the vault sold; `reseed` landed exactly on `P_min` once the holder had sold the price down. Signatures in `docs-index.md`, step 6.

---

## Sources
- [Meteora – DAMM v2 Pool Fee Configs](https://docs.meteora.ag/developer-guides/damm-v2/pool-fee-configs)
- [Meteora – DAMM v2 Liquidity Locking](https://docs.meteora.ag/overview/products/damm-v2/liquidity-locking.md)
- [Meteora – DAMM v2 NFT Positions](https://docs.meteora.ag/core-products/damm-v2/nft-positions)
- [Meteora – DAMM v2 Concentrated Liquidity](https://docs.meteora.ag/core-products/damm-v2/concentrated-liquidity)
- [Meteora – DAMM v2 Introduction (fee collection)](https://docs.meteora.ag/developer-guide/guides/damm-v2/introduction)
