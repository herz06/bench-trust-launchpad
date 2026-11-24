# Fee Schedule

> **Status: DECIDED.** Items marked **[VERIFY]** must be confirmed on devnet.
>
> **Goal:** a fee on buys and sells that starts at **1.5%** and falls with market cap to **0.36%**. It's pump.fun's schedule scaled by 1.2, so every tier is above pump.fun's. Of every fee, 20% goes to Meteora and the rest is split half to the token owner, half to Bench (0.3% / 0.6% / 0.6% at 1.5%).
>
> **Implementation:** DAMM v2's native **Fee Market Cap Scheduler**. No custom fee code. For a token whose pool is on DLMM Pro (built beside DAMM v2 since 2026-11-20; the AMM Bench launches on since 2026-11-24), DLMM Pro's own market-cap scheduler with the same values and the same split, 20 / 40 / 40: section 6.

---

## 1. How it's implemented: DAMM v2 Fee Market Cap Scheduler

DAMM v2 has a built-in base fee mode that lowers the fee as the pool price rises above its starting price:

```
passed_period = (current_sqrt_price − initial_sqrt_price) × 10,000 / (initial_sqrt_price × sqrt_price_step_bps)
fee (linear)  = cliff_fee − passed_period × reduction_factor        (capped at number_of_period)
```

With a fixed supply, market cap = price × supply, so a price-based schedule **is** a market-cap schedule. Why native fits our model:

- **Applies to every trade**, including trades through Jupiter and other aggregators. No Bench swap wrapper needed for fees, and no bypass.
- **Stateless:** the fee depends only on the current price versus the starting price. After a pull, the price falls back to the start and the fee automatically returns to 1.50%.
- **Paid in SOL** with the `OnlyB` collect fee mode (fees always in the quote token).
- **No custom fee code** to audit.

### Parameters (linear mode, 19 steps)

| Parameter | Value |
|---|---|
| `base_fee_mode` | 3 (linear market cap scheduler) |
| `cliff_fee_numerator` | 15,000,000 (1.50%) |
| `number_of_period` | 19 |
| `reduction_factor` | 600,000 (0.06% per step) |
| `sqrt_price_step_bps` | `(√(98,240 / M0) − 1) × 10,000 / 19`, where `M0` = starting market cap in SOL. For `M0` = 100 SOL: **15,970** (22,803 for 50 SOL, the template until 2026-11-19) |
| `scheduler_expiration_duration` | The maximum the program allows: u32::MAX = 4,294,967,295 s, about 136 years with timestamp activation **[VERIFIED on devnet 2026-11-08]**, see section 5 |
| Collect fee mode | `OnlyB` (SOL) |
| Dynamic (volatility) fee | Off |

The starting market cap is `M0` = 100 SOL since 2026-11-19, 50 SOL before (template in `creator-withdrawal-model.md`). The total supply (21M) doesn't affect the schedule, because the scheduler works on price ratios. If `M0` ever changes before launch, recompute `sqrt_price_step_bps` with the formula.

### Resulting tiers (`M0` = 100 SOL)

The native scheduler places tier boundaries at `M0 × (1 + k × s)²`, with `s` = `(√(98,240 / M0) − 1) / 19` (in practice the stored step, 15,970, over 10,000).

| Tier | From market cap (SOL) | Fee |
|---|---|---|
| 0 | start | **1.50%** |
| 1 | 674 | **1.44%** |
| 2 | 1,759 | **1.38%** |
| 3 | 3,354 | **1.32%** |
| 4 | 5,458 | **1.26%** |
| 5 | 8,073 | **1.20%** |
| 6 | 11,198 | **1.14%** |
| 7 | 14,833 | **1.08%** |
| 8 | 18,978 | **1.02%** |
| 9 | 23,633 | **0.96%** |
| 10 | 28,798 | **0.90%** |
| 11 | 34,473 | **0.84%** |
| 12 | 40,659 | **0.78%** |
| 13 | 47,354 | **0.72%** |
| 14 | 54,560 | **0.66%** |
| 15 | 62,275 | **0.60%** |
| 16 | 70,501 | **0.54%** |
| 17 | 79,237 | **0.48%** |
| 18 | 88,482 | **0.42%** |
| 19 | 98,238 and above | **0.36%** |

In terms of the SOL in the owner's position: a token holding 1,000 SOL (market cap 12,100 SOL) charges 1.14%, and the floor comes at about 3,000 SOL. Under the 50 SOL template the boundaries were 538, 1,546, 3,074 … 98,238 SOL: 1,000 SOL charged 1.02%, and the floor came at about 2,200 SOL.

## 2. Behavior across pulls

- **First cycle:** before any pull, the fee is a direct function of the SOL in the owner's position, so tokens with the same SOL pay the same fee.
- **After a pull:** the price drops to near the start, so the fee returns to 1.50%.
- **Later cycles:** with fewer tokens in the position, the price (and market cap) rises faster per SOL, so the fee also falls faster per SOL than in the first cycle. It follows market cap, as intended.
- **"Trusted with"** (display, leaderboard) stays SOL-based: what the owner's pull would take out of the pool for them right now (since 2026-11-19; until then the SOL in the owner's position; `creator-withdrawal-model.md`, Fees).

## 3. Where the fee goes

DAMM v2 splits every trading fee:
- **Meteora protocol fee: 20% of the trading fee** by default. If a referral account is present, 20% of that protocol fee goes to the referrer.
- **LP fee (the rest):** accrues to the program-owned position and is paid out by `claim_fees` and `collect_fees`, **50% to the owner and 50% to Bench**.

## 4. Rules

1. **Fee basis: market cap**, through DAMM v2's native scheduler: no custom fee code, and no bypass through aggregators. "Trusted with" stays SOL-based.
2. **Traders pay 1.5% at the top tier.** Meteora's 20% protocol fee comes out of that; the owner and Bench split the rest 50/50. The same 20 / 40 / 40 split applies at every tier:

| Tier fee (traders pay) | Meteora (20%) | Owner (40%) | Bench (40%) |
|---|---|---|---|
| 1.50% (start) | 0.30% | 0.60% | 0.60% |
| 0.36% (floor) | 0.072% | 0.144% | 0.144% |

Pass Bench as the referral account on trades made through Bench, so Bench also receives the referral share of Meteora's protocol fee on its own trades **[VERIFIED on devnet 2026-11-08: 20% of the protocol fee, paid in SOL into Bench's WSOL account on each swap]**. Meteora's docs list the protocol fee as fixed at 20% and the referral share as fixed at 20% of it. The referral account is the treasury's associated wrapped-SOL account (decided 2026-11-11; `creator-withdrawal-model.md`, Fees).

## 5. Verify on devnet

1. [x] **Scheduler expiration.** After `scheduler_expiration_duration`, the fee drops to the minimum **permanently, even if the price later falls**. That would break "fee returns to the top after a pull". Set it to the maximum the program accepts and confirm the maximum is long enough (years). **Verified on devnet 2026-11-08** (`spike/scripts/02-fee-expiration.ts`): the maximum is u32::MAX (about 136 years), and a 90-second schedule did expire to 0.36% at the start price.
2. [x] The market cap scheduler can be used on our pool type (custom concentrated range, `OnlyB`), not only on Meteora's launch-pool configs. **Verified on devnet 2026-11-08** on a customizable pool (`spike/scripts/01-concentrated-pool.ts`); Bench's dedicated config is checked with `damm-v2.md` §4 item 9.
3. [x] Parameter limits: `number_of_period` = 19 and `sqrt_price_step_bps` = 22,803 accepted. **Verified on devnet 2026-11-08**: stored exactly as given. The 100 SOL template's step, 15,970, was accepted by the program's `set_template` on devnet on 2026-11-19. **Verified on devnet 2026-11-21**: DAMM v2 stored it in the pool of the first launch under that template, TT 18's (`creator-withdrawal-model.md`, Template, Calibration).
4. [x] After a pull, the fee returns to the cliff fee once the price is back at the start. **Verified on devnet 2026-11-08** (`spike/scripts/04-price-drop.ts`): 1.44% before the pull (tier 1), 1.50% after the price drop.
5. [x] Which price the fee is computed at for a single large swap. If at the pre-swap price, a large presale buy pays the starting fee (1.50%) on its whole amount, slightly more than the same SOL spread over many public buys. **Verified on devnet 2026-11-08** (`spike/scripts/08-fee-tiers-referral.ts`): the pre-swap price. One buy from the start to 78.9x paid 1.50% on all of it; the same SOL spread over 7 buys paid 1.423% on average. Every trade paid its tier from the table above (the 50 SOL template's then).
6. [x] Bench as referral account on its own trades. **Verified on devnet 2026-11-08** (`spike/scripts/08-fee-tiers-referral.ts`): Bench's WSOL account receives 20% of the protocol fee (4% of each fee) on buys and sells; the LP keeps 80%. The referral account must be a WSOL account (a token-A account is rejected).
7. [x] The fee a page quotes is the fee the pool charges. **Verified 2026-11-11** against the DAMM v2 build that runs on mainnet (`anchor/programs/bench/tests/quote_vectors.rs`): at each of the twenty steps, one price unit below every edge and on it, on pools of three templates, the fee worked out from the pool account (`app/lib/trade/quote.ts`) is the fee charged, to the lamport. The fee is the schedule's at the price before the trade, however many steps the trade crosses; a buy pays it from the SOL going in, a sale from the SOL coming out. The program's floor after the schedule's expiry applies only once 2^32 - 1 seconds have passed since the pool's activation (item 1). A pool with DAMM v2's dynamic (volatility) fee would be charged more than the schedule says: no Bench pool has one, and the page refuses to quote a pool that has (Questions for Meteora 3 in `docs-index.md`).

## 6. On DLMM Pro (decided 2026-11-20)

A token whose pool is on DLMM Pro (`dlmm-pro.md`) has the same schedule, from DLMM Pro's own market-cap scheduler in its linear mode: 1.50% at the start, 19 steps of 0.06%, a step in `sqrt_price_step_bps`, the longest expiry, no dynamic fee, fees in SOL only (there the `OnlyY` mode). Three things to know:

- **The start.** The schedule counts from the pool's starting price, which on DLMM Pro is the grid price nearest `M0`: 100.017 SOL of market cap at tick spacing 32. The step follows section 1's formula from that start: **15,968**, which brings the 0.36% floor from 98,232 SOL of market cap (DAMM v2: 15,970 and 98,238 SOL). The tier boundaries are the table's to within 0.02%.
- **Where the fee goes: as on DAMM v2 (since 2026-11-24).** Bench uses no dedicated config (decided 2026-11-24, the user: "change the fee to 20% for meteora, we dont use the custom config. 40% each for the token owner and bench"), so its pools on DLMM Pro are launch pools, where Meteora's protocol fee is 20% of the trading fee and a referral gets 20% of that: 4% of each fee. The position's 80% is split 50/50 as always, so the split is section 4's:

| Tier fee (traders pay) | Meteora (20%) | Owner (40%) | Bench (40%) |
|---|---|---|---|
| 1.50% (start) | 0.30% | 0.60% | 0.60% |
| 0.36% (floor) | 0.072% | 0.144% | 0.144% |

  In a pool from a config of Bench's, Meteora's fee would have been 10% (the owner and Bench 45% each, the referral 2% of each fee), as decided on 2026-11-20 while a config was planned.

- **A pull's own sale** into its temporary order pays the fee too, and Meteora takes half of the fee on a limit order's fill (`dlmm-pro.md`, section 2, item 4).

**Verified 2026-11-19 and 20 with test pools** at tick spacing 64 (`spike/scripts/20-dlmm-pro-pull.ts`, `21-dlmm-pro-program.ts`): the schedule's values are accepted and stored with the expiry 2^32 - 1; a buy at the start pays 1.5%; Meteora's cut is 10% through a config created by Meteora's own instruction (20% in a launch pool); the referral account received exactly a fifth of it. **Verified in LiteSVM 2026-11-24 with Bench's own program, in launch pools at tick spacing 32** (`tests/dlmm_launch.rs`, `dlmm_fees.rs`, `dlmm_pull.rs`): Meteora's part of a trade's fee is a fifth, and half of the fee on the fill of a pull's own order. **[VERIFY]** on devnet with Bench's own program at tick spacing 32: the stored step, and the fee at each step's edge against the app's quote.

---

## Sources
- [pump.fun – Transaction fees](https://intercom.help/pumpfun-web/en/articles/11002413-transaction-fees-on-pump-fun)
- [Smithii – pump.fun Dynamic Fees V1 tier table](https://smithii.io/?p=25660)
- [Meteora – Fee Market Cap Scheduler math](https://docs.meteora.ag/anti-sniper-suite/fee-market-cap-scheduler/fee-market-cap-scheduler-math)
- [Meteora – What is Fee Market Cap Scheduler](https://docs.meteora.ag/anti-sniper-suite/fee-market-cap-scheduler/what-is-fee-market-cap-scheduler)
- [Meteora – DAMM v2 fees overview](https://docs.meteora.ag/core-products/damm-v2/fees/overview.md)
- [Meteora – DAMM v2 pool detail (protocol fee)](https://docs.meteora.ag/user-guides/how-to-use-damm-v2/damm-v2-pool-detail)
- [Meteora – DAMM v2 Pool Fee Configs](https://docs.meteora.ag/developer-guides/damm-v2/pool-fee-configs)
