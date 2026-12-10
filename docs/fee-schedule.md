# Fee Schedule

> **Status: DECIDED.** Items marked **[VERIFY]** must be confirmed on devnet.
>
> **Goal:** a fee on buys and sells that starts at **1.5%** and falls with market cap to **0.36%**. It's pump.fun's schedule scaled by 1.2, so every tier is above pump.fun's. Of every fee, 10% goes to Meteora and the rest is split half to the token owner, half to Bench (0.15% / 0.675% / 0.675% at 1.5%; since 2026-12-10, section 6).
>
> **Implementation:** DLMM Pro's own **market-cap scheduler**, in its linear mode (section 1; what is DLMM Pro's own in it: section 6). No custom fee code. DAMM v2's native Fee Market Cap Scheduler ran the same schedule until step 12's second release: `decisions/damm-v2-history.md`.

---

## 1. How it's implemented: DLMM Pro's market-cap scheduler

DLMM Pro has a built-in base fee mode, the market-cap scheduler, that lowers the fee as the pool price rises above its starting price:

```
passed_period = (current_sqrt_price − initial_sqrt_price) × 10,000 / (initial_sqrt_price × sqrt_price_step_bps)
fee (linear)  = cliff_fee − passed_period × reduction_factor        (capped at number_of_period)
```

With a fixed supply, market cap = price × supply, so a price-based schedule **is** a market-cap schedule. Why native fits our model:

- **Applies to every trade**, including trades through Jupiter and other aggregators. No Bench swap wrapper needed for fees, and no bypass.
- **Stateless:** the fee depends only on the current price versus the starting price. After a pull, the price falls back to the start and the fee automatically returns to 1.50%.
- **Paid in SOL** with the `OnlyY` collect fee mode (fees always in wrapped SOL, token Y).
- **No custom fee code** to audit.

### Parameters (linear mode, 19 steps)

| Parameter | Value |
|---|---|
| `base_fee_mode` | 3: the market-cap scheduler, linear (`MarketCapSchedulerLinear`) |
| `data` | 31 bytes (the SDK's `encodeMarketCapSchedulerBaseFeeData`): the five values below, little-endian, then five zero bytes |
| Cliff fee (u64) | 15,000,000 (1.50%) |
| Reduction per step (u64) | 600,000 (0.06% per step) |
| Step in sqrt-price basis points (u32) | `(√(98,240 / M) − 1) × 10,000 / 19`, the largest whole step, where `M` is the market cap in SOL the pool starts at: the floor's, not `M0` (section 6). For `M0` = 100 SOL at tick spacing 32: **15,968** |
| Expiry (u32) | The most it can hold: u32::MAX = 4,294,967,295 s, about 136 years with timestamp activation |
| Number of steps (u16) | 19 |
| `collect_fee_mode` | 1: `OnlyY` (fees in wrapped SOL, token Y) |
| `dynamic_fee_parameter` | None: no dynamic (volatility) fee |

The starting market cap is `M0` = 100 SOL since 2026-11-19, 50 SOL before (template in `creator-withdrawal-model.md`). The total supply (21M) doesn't affect the schedule, because the scheduler works on price ratios. If `M0` ever changes before launch, recompute `sqrt_price_step_bps` with the formula.

### Resulting tiers (`M0` = 100 SOL)

The native scheduler places tier boundaries at `M0 × (1 + k × s)²`, with `s` = `(√(98,240 / M0) − 1) / 19` (in practice the stored step over 10,000). The table is for a start at exactly 100 SOL; a pool starts on the floor, at 100.017 SOL, and stores 15,968, which moves each boundary by less than 0.02% (674.455 SOL in place of 674.441 for tier 1). The table rounds each boundary down to whole SOL, so against its figures the difference is up to 0.07% (section 6).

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

DLMM Pro splits every trading fee:
- **Meteora protocol fee: 10% of the trading fee** in a pool through a config, as every Bench pool is since 2026-12-10 (20% in a launch pool, as Bench's pools were from 2026-11-24; section 6). If a referral account is present, 20% of that protocol fee goes to the referrer.
- **LP fee (the rest):** accrues to the program-owned position and is paid out by `dlmm_claim_fees` and `dlmm_collect_fees`, **50% to the owner and 50% to Bench**.

## 4. Rules

1. **Fee basis: market cap**, through DLMM Pro's own scheduler: no custom fee code, and no bypass through aggregators. "Trusted with" stays SOL-based.
2. **Traders pay 1.5% at the top tier.** Meteora's 10% protocol fee comes out of that; the owner and Bench split the rest 50/50. The same 10 / 45 / 45 split applies at every tier:

| Tier fee (traders pay) | Meteora (10%) | Owner (45%) | Bench (45%) |
|---|---|---|---|
| 1.50% (start) | 0.15% | 0.675% | 0.675% |
| 0.36% (floor) | 0.036% | 0.162% | 0.162% |

Pass Bench as the referral account on trades made through Bench, so Bench also receives the referral share of Meteora's protocol fee on its own trades: a fifth of it, 2% of each fee (section 6; 4% in a launch pool) **[VERIFIED on devnet 2026-11-24 on DLMM Pro, in launch pools: 4% of each fee to the lamport, on buys and sells made through the trade page's code (`docs-index.md`, step 12)]**. The referral account is the treasury's associated wrapped-SOL account (decided 2026-11-11; `creator-withdrawal-model.md`, Fees).

## 5. Verify on devnet

DAMM v2's checklist, every item verified on devnet from 2026-11-08 on, is in `decisions/damm-v2-history.md`. What was verified on DLMM Pro, and what is still to verify there, is in section 6.

## 6. On DLMM Pro (decided 2026-11-20)

Every token's pool is on DLMM Pro (`dlmm-pro.md`); section 1 has its scheduler's parameters. Three things to know:

- **The start.** The schedule counts from the pool's starting price, which on DLMM Pro is the grid price nearest `M0`: 100.017 SOL of market cap at tick spacing 32. The step follows section 1's formula from that start: **15,968**, which brings the 0.36% floor from 98,232 SOL of market cap. The tier boundaries are within 0.02% of those of a start at exactly 100 SOL, and within 0.07% of the table's figures, which are rounded down to whole SOL.
- **Where the fee goes (since 2026-12-10).** Bench's pools are created through Bench's own config on DLMM Pro (`dlmm-pro.md`, section 2, item 1; `docs-index.md`, step 57), where Meteora's protocol fee is 10% of the trading fee and a referral gets 20% of that: 2% of each fee. The position's 90% is split 50/50 as always, so the split is section 4's: 10 / 45 / 45.
  - **From 2026-11-24 to 2026-12-10** Bench used no dedicated config (the user: "change the fee to 20% for meteora, we dont use the custom config. 40% each for the token owner and bench"), so its pools were launch pools, where Meteora's protocol fee is 20% and the referral's 4% of each fee: 20 / 40 / 40 (0.30% / 0.60% / 0.60% at 1.5%, 0.072% / 0.144% / 0.144% at 0.36%). A token launched then keeps that split (the three trial tokens on mainnet).

- **A pull's own sale** into its temporary order pays the fee too, and Meteora takes half of the fee on a limit order's fill (`dlmm-pro.md`, section 2, item 4).

**Verified 2026-11-19 and 20 with test pools** at tick spacing 64 (`spike/scripts/20-dlmm-pro-pull.ts`, `21-dlmm-pro-program.ts`): the schedule's values are accepted and stored with the expiry 2^32 - 1; a buy at the start pays 1.5%; Meteora's cut is 10% through a config created by Meteora's own instruction (20% in a launch pool); the referral account received exactly a fifth of it. **Verified in LiteSVM 2026-11-24 with Bench's own program, in launch pools at tick spacing 32** (`tests/dlmm_launch.rs`, `dlmm_fees.rs`, `dlmm_pull.rs`): Meteora's part of a trade's fee is a fifth, and half of the fee on the fill of a pull's own order. **Verified in LiteSVM 2026-12-10, through Bench's config** (the same tests): a tenth, and still half on the pull's own order. **[VERIFY]** on devnet with Bench's own program at tick spacing 32: the stored step, and the fee at each step's edge against the app's quote.

---

## Sources
- [pump.fun – Transaction fees](https://intercom.help/pumpfun-web/en/articles/11002413-transaction-fees-on-pump-fun)
- [Smithii – pump.fun Dynamic Fees V1 tier table](https://smithii.io/?p=25660)
- [Meteora – Fee Market Cap Scheduler math](https://docs.meteora.ag/anti-sniper-suite/fee-market-cap-scheduler/fee-market-cap-scheduler-math)
- [Meteora – What is Fee Market Cap Scheduler](https://docs.meteora.ag/anti-sniper-suite/fee-market-cap-scheduler/what-is-fee-market-cap-scheduler)
- [Meteora – DAMM v2 fees overview](https://docs.meteora.ag/core-products/damm-v2/fees/overview.md)
- [Meteora – DAMM v2 pool detail (protocol fee)](https://docs.meteora.ag/user-guides/how-to-use-damm-v2/damm-v2-pool-detail)
- [Meteora – DAMM v2 Pool Fee Configs](https://docs.meteora.ag/developer-guides/damm-v2/pool-fee-configs)
