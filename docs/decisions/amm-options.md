> **Decision record, not a build instruction.** Kept to show why Meteora DAMM v2 was chosen. Build from `damm-v2.md`.

# AMM Options for the Bench Token Model

> **Status: DECIDED: Meteora DAMM v2.** Items marked **[VERIFY]** must be confirmed on devnet. The fallbacks in section 4.3 apply only if the devnet checklist (section 8) fails.
>
> **Principle:** avoid unaudited logic. Prefer native, audited instructions of an existing AMM over new mechanisms in our own program.
>
> **Decision: Meteora DAMM v2** (section 4). Fallbacks, only if verification fails: Meteora DLMM, then Orca Whirlpools. Sections 1–3, 6 and 7 record why; build from section 4, the custom logic list in section 5 and the checklist in section 8.
>
> A pull doesn't have to reset the price exactly to the starting price, and the next cycle doesn't have to match the launch template. That keeps two risky custom mechanisms out of the design: exact landing, and minting extra tokens to force a reset.

---

## 1. What the AMM must support

From `creator-withdrawal-model.md`:

| # | Requirement | Why |
|---|---|---|
| R1 | Token-only (single-sided) launch with 0 SOL | Buyers bring all the SOL |
| R2 | Position owned by our program's PDA | The owner must never hold the position or tokens |
| R3 | Remove 100% of the owner's liquidity at any time | `withdraw_all`: the owner takes every SOL buyers put in |
| R4 | After a pull, the price drops to near zero **in the same pool** and trading continues with a new owner position | The pull is a betrayal of trust and must show in the price. Exact starting price **not** required |
| R5 | Presale buy inside the launch transaction | Opening price set before anyone else can trade |
| R6 | Fees claimable separately, ideally in SOL only | `claim_fees`: after Meteora's 20%, 50/50 owner/Bench |
| R7 | Low cost per token | Every Bench user gets a token |
| R8 | Supported by aggregators and terminals | Visibility |

**Applies to every AMM:** anyone can add liquidity to a public pool, and none of the candidates supports owner-only liquidity. Outside SOL liquidity below the price can slow the price drop after a pull. With the relaxed R4 this is acceptable: the program does not force the price down by minting extra tokens; the drop finishes as holders sell (section 4.2).

---

## 2. Excluded

| Option | Reason |
|---|---|
| pump.fun, Meteora DBC, Raydium LaunchLab, Orca Wavebreak | Bonding-curve reserve is locked; no withdrawal possible (fails R3) |
| Raydium CPMM, Meteora DAMM v1 | Plain `x·y=k`, needs both tokens at creation (fails R1) |

---

## 3. Candidates compared

| | **Meteora DAMM v2** | Meteora DLMM | Orca Whirlpools | Raydium CLMM |
|---|---|---|---|---|
| **R1 single-sided launch** | ✅ Native feature ("launch single-sided liquidity", quote amount 0) | ✅ Token-only bins at/above the active bin | ✅ Range above current price | ✅ Same as Orca |
| **R2 program-owned position** | ✅ Position NFT held by our PDA | ✅ Position owner = our PDA | ✅ Position NFT held by our PDA | ✅ Same as Orca |
| **R3 full removal** | ✅ Native `remove_all_liquidity` | ✅ Native remove | ✅ Native decrease liquidity | ✅ Native |
| **R4 price drop after a pull** | Anchor (native permanent lock) keeps the pool movable; native swap from the vault drops the price | Needs liquidity to swap against (anchor) or Meteora's empty-range price move **[VERIFY instruction + permission]** | Swap through empty ranges: Orca documents that with zero liquidity a swap jumps to the next liquidity **[VERIFY no `ZeroTradableAmount` error]** | Same principle as Orca **[VERIFY]** |
| **R4 where the new owner position can start** | Only at the pool's minimum price (one range per pool) | Anywhere at/above the active bin | Anywhere above the current price | Same as Orca |
| **New concepts beyond native instructions** | Anchor (a locked slice of our own position) | Anchor, unless the price-move instruction works | None, or an anchor if zero-amount swaps are rejected | Same as Orca |
| **R5 presale swap compute** | ✅ Constant: one curve, no bins/ticks to cross | ⚠️ Grows with bins crossed; large presales may hit compute limits | ✅ Small with one wide position; very large moves may need several swap instructions | Same as Orca |
| **R6 fees in SOL only** | ✅ `OnlyB` collect fee mode (fees always in the quote token) | ❌ Fee in input token (sells pay in tokens) | ❌ Input token | ❌ Input token |
| **R7 first launch cost** | ~0.03–0.05 SOL | ~0.4–1.5 SOL, mostly **non-refundable** bin-array rent | ~0.2–0.3 SOL | ~0.29 SOL (StonkFun's reported cost) |
| **R7 cost per restart** | ~0 (same pool, same position) | ~0 if the new range reuses existing bin arrays | Possibly new tick arrays if the new range starts elsewhere | Same as Orca |
| **Template shape** | One price range for the whole pool, constant product (pump.fun-like) | Any shape via bins | One or more ranges | Same as Orca |
| **Token A/B order** | Base and quote assigned at creation **[VERIFY]** | **[VERIFY]** | Sorted by mint bytes | Sorted by mint bytes |
| **R8 aggregator support** | ✅ | ✅ | ✅ | ✅ |

Notes:
- All four are long-running, audited mainnet programs. Confirm the audit reports cover the program versions you integrate.
- DEX volume is not a decision factor: each token has its own pool, and aggregators route to it regardless of venue.
- The relaxed R4 helps Orca/Raydium most (their new position can start anywhere), but DAMM v2 still wins on cost, compute, SOL-only fees and fewest accounts.

---

## 4. Decision: Meteora DAMM v2

### 4.1 Why it is the cleanest
- **Every step is a native instruction:** single-sided pool creation, position NFT, add liquidity, swap, `remove_all_liquidity`, `permanent_lock_position`, `claim_position_fee`.
- **The template is the pool itself:** one price range `[P_min, P_max]` with `P_min` = starting price and `P_max` = DAMM v2's global maximum (effectively unlimited). No bin or tick accounts to manage. An unlimited top costs almost no depth near the start, means the position can never sell out, and removes the need for a presale cap.
- **Fees can be collected in SOL only**, so the owner never receives tokens through fees and no token-fee handling is needed.
- **Cheapest per token** and **constant swap compute**, which matters because every user has a token and the presale buy can be large.

### 4.2 Pull and restart, built from native instructions
1. **At launch:** the program's position permanently locks a tiny slice of its own liquidity with `permanent_lock_position` (the **anchor**). Locked liquidity can never be withdrawn but keeps trading and earning fees. It keeps the pool from ever being empty, so the price can still move after a pull.
2. **Pull (`withdraw_all`):** `remove_all_liquidity` removes the unlocked liquidity. All SOL goes to the owner.
3. **Price drop (best effort):** one native swap from the program vault toward `P_min`. With only the anchor left, very few tokens are needed, and the SOL it pays out also goes to the owner. It does **not** have to land exactly on `P_min`. If outside liquidity absorbs the tokens first, it stops where it ends up. **No extra tokens are minted to force it down.**
4. **Restart:** on DAMM v2, token-only liquidity can only be added at `P_min`. If the price drop reached it, the vault's remaining tokens go straight into the owner's position in the same transaction. If not, a permissionless `reseed` instruction adds them once holders' selling has brought the price to `P_min`. If rounding leaves the price a hair above `P_min`, the few lamports of SOL needed come from the pulled SOL and stay in the owner's position (they come back at the next pull).
5. **The new cycle uses whatever tokens are left.** It does not need to match the launch template. Same SOL → same price holds across tokens until their first pull.

The only non-native part is orchestration: choosing the anchor size, sending the swap, and checking the price before reseeding. No new pricing or liquidity math, and no minting after token creation.

### 4.3 Fallbacks (only if the devnet checklist fails)
- **Meteora DLMM** if the anchor or the swap-down doesn't work on DAMM v2. The new position can start at any bin, but it is the most expensive per token.
- **Orca Whirlpools** if neither Meteora option works. Zero-liquidity price jumps are documented behavior and the new position can start anywhere; costs more than DAMM v2 and fees come in the input token.

---

## 5. Custom logic needed in every AMM option

Choosing an existing AMM does not remove our own program. This logic is ours, unaudited until our audit:

| Component | Status |
|---|---|
| Token creation: mint, unchangeable metadata, full supply into the vault, mint authority revoked, token state, one-token-per-number PDA | New |
| Presale: approvals, tickets, deposit/withdraw | New |
| Presale token payout (permissionless batches) | New |
| `close_sale`: freeze the amount, 7-day lapse | New, small |
| Launch orchestration: pool, position, anchor lock, presale swap | New, CPI glue |
| Fees | None: DAMM v2's native Fee Market Cap Scheduler (see `fee-schedule.md`). Owner-can't-buy is enforced in the Bench app |
| `claim_fees` with 50/50 split of the LP share | New, CPI glue |
| `withdraw_all` + fee claim + best-effort price drop + restart | New, CPI glue |
| Permissionless `reseed` (adds vault tokens once the price is at `P_min`) | New, small: it only adds the program's own tokens to the owner's position |
| Minting after token creation | None: fixed supply, mint authority revoked at token creation (section 6) |
| Account validation for every CPI | New. The most common source of Solana exploits; the main audit focus |

Removed by the relaxed R4: minting extra tokens to force a reset, and the exact-landing requirement.

---

## 6. Supply after launch: DECIDED, option A (fixed supply)

The relaxed R4 makes the top-up mint unnecessary, because the new cycle doesn't have to match the template. "Trusted with" uses the SOL in the owner's position; fees use DAMM v2's market-cap scheduler (see `fee-schedule.md`).

| | **A. Fixed supply (chosen)** | B. Top-up mint |
|---|---|---|
| How | Mint the full supply at token creation, then revoke the mint authority. Restarts use only the unsold tokens. | Mint authority stays with a program PDA; each restart mints `template_amount − unsold_tokens`. |
| Custom logic | None after launch | Mint logic in every restart |
| Trust | Verifiable on-chain: nobody can ever mint. Token checkers show no mint authority. | Token checkers flag an active mint authority, even if it is a PDA |
| Each new cycle | Fewer tokens than the last, so the price rises faster per SOL | Same size as the launch |
| Edge case | None in practice: with the price range topped at the global maximum, the position can't sell out | None |

---

## 7. Alternative considered: our own curve program

A custom bonding-curve program that never graduates, where the pull simply empties its reserve, would also cover the model without any AMM:

| | DAMM v2 route | Own curve program |
|---|---|---|
| Pricing math | Meteora's (audited) | Ours, to be written, tested and audited |
| Price drop after a pull | Anchor + swap-down via CPI, reseed when at the bottom | Trivial: reserve to 0, price follows by formula |
| Third-party liquidity in the market | Possible, can delay the restart | Impossible: only the program trades |
| Fee tiers | Native scheduler, applied to every trade including aggregators | Always applied: every trade goes through the program |
| Cost per token | ~0.03–0.05 SOL | Only our own accounts |
| External dependency | Meteora program upgrades | None |
| Aggregator visibility | Immediate | Requires an integration (e.g. Jupiter's AMM interface) |

Both routes need an independent audit of our program. **Under the stated principle (prefer existing mechanisms), DAMM v2 is the pick.**

---

## 8. Devnet verification checklist (in order)

1. [ ] DAMM v2 concentrated pool with `sqrt_min_price` = template start, `sqrt_max_price` = global maximum, quote amount 0, position NFT held by a PDA. Check the math stays precise at that bound.
2. [ ] `permanent_lock_position` on a small slice; `remove_all_liquidity` leaves exactly that slice.
3. [ ] Pool creation (with the program-owned token-only position) and the presale swap fit in **one instruction** of our program. If the whole launch doesn't fit in one transaction, split the other steps as described in "Closing the trusted sale". Also confirm that lamports sent to the pool's future addresses can't block pool creation.
4. [ ] Swap-down from the vault after a pull moves the price to (or near) `P_min` when no outside liquidity exists. Exact landing not required.
5. [ ] Token-only liquidity can be re-added at `P_min`; check how many lamports are needed if rounding leaves the price slightly above.
6. [ ] Fee collection mode pays fees in SOL only.
7. [ ] Outside liquidity test: an outside wallet adds SOL liquidity; the swap-down stops early; `reseed` succeeds once holders' sells bring the price to `P_min`.
8. [ ] Measure the real cost per launch and per restart, and confirm `withdraw_all` with the fee claim fits in one transaction.
9. [ ] Dedicated dynamic config: request one from Meteora with `pool_creator_authority` = our program PDA, and confirm `initialize_pool_with_dynamic_config` accepts our concentrated range, fee scheduler and `OnlyB` mode.
10. [ ] Only if 2, 4 or 5 fails: repeat on DLMM, then Orca.

---

## Sources
- [Meteora – DAMM v2 Liquidity Locking](https://docs.meteora.ag/overview/products/damm-v2/liquidity-locking.md)
- [Meteora – DAMM v2 NFT Positions](https://docs.meteora.ag/core-products/damm-v2/nft-positions)
- [Meteora – DAMM v2 Concentrated Liquidity](https://docs.meteora.ag/core-products/damm-v2/concentrated-liquidity)
- [Meteora – DAMM v2 Overview](https://docs.meteora.ag/product-overview/damm-v2-overview)
- [Meteora – DAMM v2 Introduction (fee collection)](https://docs.meteora.ag/developer-guide/guides/damm-v2/introduction)
- [Meteora – Getting started (rent)](https://docs.meteora.ag/user-guides/getting-started-with-meteora)
- [Meteora – DLMM FAQ](https://docs.meteora.ag/user-faq/dlmm-faq)
- [Meteora – What is DLMM](https://docs.meteora.ag/core-products/dlmm/what-is-dlmm)
- [Orca – Whirlpool Fees (zero-liquidity areas)](https://docs.orca.so/developers/architecture/whirlpool-fees.md)
- [Orca – Price and Ticks](https://docs.orca.so/developers/architecture/price-and-ticks)
- [Crypto Briefing – StonkFun deployment cost](https://cryptobriefing.com/raydium-highest-weekly-revenue-tokenized-equities/)
