> **Decision record, not a build instruction.** Kept to show why Meteora DAMM v2 was chosen first and why Bench moved to Meteora DLMM Pro on 2026-11-24 (section 9). Build from `dlmm-pro.md`. DAMM v2 is out of the program since step 12's second release; how Bench used it is in `decisions/damm-v2.md` and `decisions/damm-v2-history.md`.

# AMM Options for the Bench Token Model

> **Status: DECIDED 2026-11-24: Meteora DLMM Pro (section 9). Until then: Meteora DAMM v2 (sections 1 to 8).** Items marked **[VERIFY]** must be confirmed on devnet. The fallbacks in section 4.3 apply only if the devnet checklist (section 8) fails.
>
> **Principle:** avoid unaudited logic. Prefer native, audited instructions of an existing AMM over new mechanisms in our own program.
>
> **Decision: Meteora DAMM v2** (section 4). Fallbacks, only if verification fails: Meteora DLMM, then Orca Whirlpools. Sections 1–3, 6 and 7 record why; build from section 4, the custom logic list in section 5 and the checklist in section 8. Section 9 records a later look at Meteora DLMM Pro (2026-11-19 and 20), the decision of 2026-11-20 to build it beside DAMM v2 and choose between the two once it is built, and the choice of 2026-11-24: DLMM Pro, in launch pools (`dlmm-pro.md`).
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

## 9. DLMM Pro, looked at on 2026-11-19 and 20, built beside DAMM v2, and chosen on 2026-11-24

Meteora's newer AMM, DLMM Pro (program `dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n`), came up as a possible home for later launches. Tokens already live would stay on DAMM v2; nothing migrates. **The decision is unchanged: Bench launches on DAMM v2.** This section records what a devnet and mainnet-fork check found, so the question doesn't start from zero again.

**Decided 2026-11-20, after those checks: DLMM Pro is built beside DAMM v2, and the choice between the two comes once it is built.** The sentence above was the state until then; the findings below stand as written. What the user decided while planning the build (`docs-index.md`, step 11; `dlmm-pro.md`):

- **Both AMMs in Bench's one program.** Each token's pool is on one of them, and a setting of the admin says where new launches go. Tokens already live stay where they are. Whichever AMM isn't chosen is deleted from the program before the audit, which moves to after the choice.
- **Through a config of Bench's, in pools closed to outside liquidity and orders.**
- **The launch in two instructions, both right after the owner's close,** not with the first at the token's creation: Bench pays a pool's rent only for a token that really launches, and no token keeps a template older than its close.
- **The 50/50 split of what the position earns stays:** Meteora 10%, owner 45%, Bench 45%.
- **A pull leaves a pool's dust behind** where the position holds less SOL than the pull's temporary order needs, so that Bench's payer never lends SOL to a pull.
- **Tick spacing 32:** a start of 100.017 SOL of market cap, not the 99.698 SOL of the spacing 64 the checks below used.

**Decided 2026-11-24: Bench launches on DLMM Pro, and only there** (the user: "plan the build for dlmm pro, thats what we use"). The paragraphs above were the state until then; the findings below stand as written. What was decided that day (`docs-index.md`, steps 11 and 12; `dlmm-pro.md`):

- **No dedicated config** (the user: "we dont use the custom config"). A token's pool is the launch pool of the token and wrapped SOL. Of "through a config of Bench's, in pools closed to outside liquidity and orders" the closed pool stays and the config goes. Meteora's cut in a launch pool is 20%, as on DAMM v2, so the split is Meteora 20%, owner 40%, Bench 40%, not the 10 / 45 / 45 above.
- **The one-unit move is needed after all** (the finding below, "Nobody else can create a token's launch pool first"): inside the launch's first step the program shows DLMM Pro one base unit of the token and one lamport of wrapped SOL and takes both back. What keeps a stranger out is that rule of Meteora's, not a config of Bench's, and what follows from that is a known limit (`creator-withdrawal-model.md`, Known limits on DLMM Pro).
- **DAMM v2 leaves the program** with a second release, and that build goes to the audit. Devnet's tokens so far, all on DAMM v2, are retired then: "tokens already live stay where they are" held for a program with both AMMs.
- **Raydium was looked at the same day** (its CLMM, CPMM and LaunchLab, read in the programs' sources and on mainnet; nothing was run): only CLMM could carry Bench's model, and it has no closed pool and no fee that falls with the market cap. It changes nothing.

**Why it came up.** DAMM v2 has one weak spot for Bench. Once outsiders hold more than about half the starting market cap in a token's pool (50 SOL on the 100 SOL template, whatever the token's size), a pull no longer reaches the floor by itself, and the unsold tokens wait until holders have sold the pool nearly empty (`creator-withdrawal-model.md`, Pull and restart 3 and 4). On DLMM Pro tokens can go back at any price, so nothing would have to wait.

**What stood in the way.** DLMM Pro's only swap takes an input amount and a minimum output. It can't stop at a price, so the pull's "sell until the minimum" doesn't exist there.

**What the check showed** (`spike/scripts/20-dlmm-pro-pull.ts`, every instruction from Meteora's SDK 0.1.3; `spike/README.md`, Notes from 20; mainnet's build on a local fork at Bench's sizes, and devnet at a thousandth):

- **The pull works as one transaction and lands exactly on the floor.** It places a temporary buy order at the floor, sells into it, and takes it back: the order stops the sale where a price limit would.
- **It is heavier than on DAMM v2:** 43 to 47 of the 64 calls a transaction may make (23 today), about 220,000 to 250,000 compute units (about 160,000 today), 26 to 28 accounts, about 1,450 to 1,550 bytes. Bench's own calls come on top.
- **A swap crosses empty prices**, down and up.
- **Outsiders' bids no longer leave anything waiting.** Bids that take less than half the unsold tokens are sold through, and their SOL goes to the owner. Bids that take more stop the sale, and the tokens go back at once from there.
- **No amount has to be worked out beforehand** if the floor bid is big enough to take the whole half. The price for that is the trading fee on what the pull sells into its own bid (0.026 SOL on a pull of 1,000 SOL).
- **A pull that no longer fits the pool fails whole.** It never sells at a wrong price.
- **Outside liquidity can be switched off.** A pool can be created with an access rule under which only one named wallet, which would be Bench's program, may add liquidity, place orders and withdraw, while everyone may still trade. The rule ends when the price reaches a target, and the target can sit at the top of the price range: reaching it would take buying the pool's range empty, about 295,000 SOL for every token in it. In such a pool other people's liquidity, buy orders and sell orders were refused, also liquidity paid into a position opened in the named wallet's name, and the pull was the simple case: a fixed small sale, nothing worked out beforehand, exactly on the floor. DAMM v2 has no such rule: anyone can add a position there.

**The launch and the pull as calls from a program** (2026-11-20, `spike/scripts/21-dlmm-pro-program.ts` with a test program laid out like Bench's, `spike/dlmm-program`; `spike/README.md`, Notes from 21; mainnet's build on a local fork, devnet at a thousandth; every DLMM Pro call byte for byte the instruction Meteora's SDK builds; transactions measured as Bench sends its pull, version 1 with every account inline):

- **The launch fits one instruction:** the pool, closed to everyone but the program's address, the position, the whole supply and the trusted sale's buy, in 50 of the 64 calls a transaction may make (DAMM v2's launch: 38), 1,340 bytes, about 290,000 to 315,000 compute units. The program checks the pool's parameters itself: swaps open to all, everything else only once a swap reaches the top of the range.
- **Nobody else can create a token's launch pool first, and SOL sent to its future addresses doesn't block it.** The creator must own token accounts holding both tokens. An approval, which is how Bench's launch payer gets the supply today, doesn't count, so Bench's program would move one base unit to its launch payer and back inside the launch.
- **But SOL sent beforehand to the launch's 13 future addresses (a few thousandths of a SOL) pushes the one-instruction launch over 64 calls:** DLMM Pro then creates each of its nine accounts in three calls instead of one. In two transactions it lands, and nobody can trade or add anything to the pool between them: first the pool and the position (41 calls; 59 when everything that can be known in advance was funded, 53 with a one-time key for the position's NFT), then the supply and the sale's buy (16). So Bench's program would launch on DLMM Pro in two transactions.
- **The pull fits one transaction with Bench's own work** (the passkey check, the claim and its split, the payouts, unwrapping, the Jito tip): 48 to 52 of 64 calls (56 with its future addresses funded beforehand), 4 of 5 levels, 35 accounts, 1,555 of 4,096 bytes, about 305,000 to 330,000 compute units (DAMM v2's: 23 calls, about 160,000). That is over the 300,000 Bench's app asks for and within the relay's 400,000, so the budget would need raising.
- **Every pull landed exactly on the floor**, paid the owner to the lamport, gave Bench its half, left none of the position's SOL in the pool and returned all lent rent to Bench's payer. The program works the sale out on-chain and checks the floor itself.
- **The pull's short paths work too.** With nothing traded since the last pull it only claims and pays (10 calls, about 70,000 compute units). After a buy too small to fund the temporary buy order, Bench's payer lends what the order lacks and gets it back in the same pull. Once every token is bought there is nothing to sell; Bench's own pull skips its sale then, the test program refuses.
- **Fees as on DAMM v2:** the program's claim splits to the lamport, and Bench's referral gets 20% of Meteora's cut.
- **Through a config of Bench's** (only Meteora can create one; on the local copy a stand-in for their operator, then their real instruction) it works the same, with 45 calls for the launch. With its 12 future addresses funded beforehand the one-instruction launch still lands, at 63 of 64 calls: one to spare, so two transactions (49 and 16 calls) would be the safe choice there too. Meteora's cut there is 10% (20% in a launch pool), so owner and Bench would get 45% each and Bench's referral 2% of the fee. A config doesn't reserve the token pair: once holders have tokens, anyone can create the token's launch pool beside Bench's.

- **The launch's first part can come when the token is created** (tested with a week between the parts): the pool waited closed and empty, nothing could happen in it, and the close's second part (16 calls) then gave exactly the token a launch in one go would. The close would send only that part.
- **No extra fee against snipers (decided 2026-11-20).** DLMM Pro's dynamic fee, an extra fee for a few seconds after big price moves, was looked at and isn't wanted: Bench keeps its fee schedule.
- **The market after pulls:** with nobody else adding liquidity, each pull leaves only the vault's tokens in the pool, so the next cycle is thinner: after a pull at 1,000 SOL, 9% of the supply is back in the pool, and a 1 SOL buy at the floor raises the market cap by 23%. DAMM v2 behaves the same way when nobody adds liquidity.

**What DLMM Pro would add that DAMM v2 doesn't have.** The three points about other people's orders and liquidity apply to a pool left open to them. A pool created closed has none of them, at the price that nobody else can add depth and traders can't place limit orders in it.

- **A price grid.** The floor is the usable tick nearest the template's price: 99.70 SOL instead of 100 at tick spacing 64. The tick spacing is a choice with consequences (next point).
- **Small orders in the pull's way.** Every price that holds an order or liquidity is a step the pull's sale has to take, about 2,700 to 2,800 compute units each, so about 430 fit in one pull. At tick spacing 64 there are 719 usable prices between the floor and a price 100 times above it; at 256 there are 179. A wide spacing keeps a pull able to reach the floor whatever is placed in its way, at the cost of prices 2.6% apart.
- **Tick arrays to keep up.** A pull names every tick array its sale passes, and each must exist. Anyone can create one, but it has to happen ahead of time, not when the owner pulls.
- **Buy walls that hold a price.** On DAMM v2 every outsider's liquidity spans the whole range. On DLMM Pro it can sit at one price, where it holds the price up with less SOL (and loses that SOL to the owner in a pull).
- **Two AMMs side by side for good:** two code paths in the program and the app, two audit scopes.

**Still open (2026-11-20, after the decisions at the top of this section):**

- Bench's real program and app on DLMM Pro: being built (`docs-index.md`, step 11). The one-unit move isn't needed: it belongs to launch pools, and Bench launches through its config. (Since 2026-11-24 Bench launches in launch pools, and the one-unit move is built: `docs-index.md`, step 12.)
- Whether Meteora regards a target at the top of the range as the intended way to keep a pool closed, and whether anything of theirs can reopen one. (That Bench's pools are closed is decided.)
- The dedicated config itself, on devnet and later on mainnet, which Meteora creates on request, and whether Bench's pools can get a partner share of Meteora's cut. (Not needed since 2026-11-24: no dedicated config, and a launch pool has no partner.)
- What Meteora's operators can switch off in a pool, and what that does to a pull.
- How new the program is: its mainnet build is from 2026-11-06, with 63 pools on 2026-11-19, and devnet still ran a build from 2026-10-14.
- The choice between the two AMMs for mainnet. (Made on 2026-11-24: DLMM Pro.)

**Done with step 12's second release** (merged 2026-11-25 as #89, on devnet the same day): DAMM v2 is out of Bench's program and app, devnet's tokens launched on it are retired, and that build is the audit's (`docs-index.md`, step 12; how Bench's rules read on DAMM v2: `decisions/damm-v2-history.md`).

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
