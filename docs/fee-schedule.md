# Fee Schedule

> **Status: DECIDED.** Items marked **[VERIFY]** must be confirmed on devnet.
>
> **Goal:** a fee on buys and sells that starts at **1.5%** and falls with market cap to **0.36%**. It's pump.fun's schedule scaled by 1.2, so every tier is above pump.fun's. Of every fee, 20% goes to Meteora and the rest is split half to the token owner, half to Bench (0.3% / 0.6% / 0.6% at 1.5%).
>
> **Implementation:** DAMM v2's native **Fee Market Cap Scheduler**. No custom fee code.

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
| `sqrt_price_step_bps` | `(√(98,240 / M0) − 1) × 10,000 / 19`, where `M0` = starting market cap in SOL. For `M0` = 50 SOL: **22,803** |
| `scheduler_expiration_duration` | The maximum the program allows: u32::MAX = 4,294,967,295 s, about 136 years with timestamp activation **[VERIFIED on devnet 2026-11-08]**, see section 5 |
| Collect fee mode | `OnlyB` (SOL) |
| Dynamic (volatility) fee | Off |

The starting market cap is `M0` = 50 SOL (template in `creator-withdrawal-model.md`). The total supply (21M) doesn't affect the schedule, because the scheduler works on price ratios. If `M0` ever changes before launch, recompute `sqrt_price_step_bps` with the formula.

### Resulting tiers (`M0` = 50 SOL)

The native scheduler places tier boundaries at `M0 × (1 + k × s)²`, with `s` = `(√(98,240 / M0) − 1) / 19`.

| Tier | From market cap (SOL) | Fee |
|---|---|---|
| 0 | start | **1.50%** |
| 1 | 538 | **1.44%** |
| 2 | 1,546 | **1.38%** |
| 3 | 3,074 | **1.32%** |
| 4 | 5,122 | **1.26%** |
| 5 | 7,690 | **1.20%** |
| 6 | 10,778 | **1.14%** |
| 7 | 14,386 | **1.08%** |
| 8 | 18,513 | **1.02%** |
| 9 | 23,161 | **0.96%** |
| 10 | 28,329 | **0.90%** |
| 11 | 34,017 | **0.84%** |
| 12 | 40,225 | **0.78%** |
| 13 | 46,952 | **0.72%** |
| 14 | 54,200 | **0.66%** |
| 15 | 61,968 | **0.60%** |
| 16 | 70,256 | **0.54%** |
| 17 | 79,063 | **0.48%** |
| 18 | 88,391 | **0.42%** |
| 19 | 98,238 and above | **0.36%** |

## 2. Behavior across pulls

- **First cycle:** before any pull, the fee is a direct function of the SOL in the owner's position, so tokens with the same SOL pay the same fee.
- **After a pull:** the price drops to near the start, so the fee returns to 1.50%.
- **Later cycles:** with fewer tokens in the position, the price (and market cap) rises faster per SOL, so the fee also falls faster per SOL than in the first cycle. It follows market cap, as intended.
- **"Trusted with"** (display, leaderboard) stays the SOL in the owner's position.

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
3. [x] Parameter limits: `number_of_period` = 19 and `sqrt_price_step_bps` = 22,803 accepted. **Verified on devnet 2026-11-08**: stored exactly as given.
4. [x] After a pull, the fee returns to the cliff fee once the price is back at the start. **Verified on devnet 2026-11-08** (`spike/scripts/04-price-drop.ts`): 1.44% before the pull (tier 1), 1.50% after the price drop.
5. [x] Which price the fee is computed at for a single large swap. If at the pre-swap price, a large presale buy pays the starting fee (1.50%) on its whole amount, slightly more than the same SOL spread over many public buys. **Verified on devnet 2026-11-08** (`spike/scripts/08-fee-tiers-referral.ts`): the pre-swap price. One buy from the start to 78.9x paid 1.50% on all of it; the same SOL spread over 7 buys paid 1.423% on average. Every trade paid its tier from the table above.
6. [x] Bench as referral account on its own trades. **Verified on devnet 2026-11-08** (`spike/scripts/08-fee-tiers-referral.ts`): Bench's WSOL account receives 20% of the protocol fee (4% of each fee) on buys and sells; the LP keeps 80%. The referral account must be a WSOL account (a token-A account is rejected).
7. [x] The fee a page quotes is the fee the pool charges. **Verified 2026-11-11** against the DAMM v2 build that runs on mainnet (`anchor/programs/bench/tests/quote_vectors.rs`): at each of the twenty steps, one price unit below every edge and on it, on pools of three templates, the fee worked out from the pool account (`app/lib/trade/quote.ts`) is the fee charged, to the lamport. The fee is the schedule's at the price before the trade, however many steps the trade crosses; a buy pays it from the SOL going in, a sale from the SOL coming out. The program's floor after the schedule's expiry applies only once 2^32 - 1 seconds have passed since the pool's activation (item 1). A pool with DAMM v2's dynamic (volatility) fee would be charged more than the schedule says: no Bench pool has one, and the page refuses to quote a pool that has (Questions for Meteora 3 in `docs-index.md`).

---

## Sources
- [pump.fun – Transaction fees](https://intercom.help/pumpfun-web/en/articles/11002413-transaction-fees-on-pump-fun)
- [Smithii – pump.fun Dynamic Fees V1 tier table](https://smithii.io/?p=25660)
- [Meteora – Fee Market Cap Scheduler math](https://docs.meteora.ag/anti-sniper-suite/fee-market-cap-scheduler/fee-market-cap-scheduler-math)
- [Meteora – What is Fee Market Cap Scheduler](https://docs.meteora.ag/anti-sniper-suite/fee-market-cap-scheduler/what-is-fee-market-cap-scheduler)
- [Meteora – DAMM v2 fees overview](https://docs.meteora.ag/core-products/damm-v2/fees/overview.md)
- [Meteora – DAMM v2 pool detail (protocol fee)](https://docs.meteora.ag/user-guides/how-to-use-damm-v2/damm-v2-pool-detail)
- [Meteora – DAMM v2 Pool Fee Configs](https://docs.meteora.ag/developer-guides/damm-v2/pool-fee-configs)
