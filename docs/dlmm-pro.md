# Meteora DLMM Pro: How Bench Uses It

> **Status: DECIDED 2026-11-20, being built (`docs-index.md`, step 11).** Bench's program gets Meteora DLMM Pro (program `dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n`) beside DAMM v2. Each token's pool is on one of the two, and a setting of the admin says where new launches go. Which of the two mainnet launches on is decided later (`decisions/amm-options.md`, section 9). The rules live in `creator-withdrawal-model.md`; this file maps them to DLMM Pro, as `damm-v2.md` does for DAMM v2. Items marked **[VERIFY]** aren't confirmed with Bench's own program yet.
>
> **Where every fact about DLMM Pro comes from:** Meteora's SDK, `@meteora-ag/dlmm-pro-sdk` (0.1.3, pinned in `spike/`), its interface file (`anchor/idls/dlmm_pro.json` is that file, unchanged), and the tests of 2026-11-19 and 20 against mainnet's build (`spike/scripts/20-dlmm-pro-pull.ts`, `21-dlmm-pro-program.ts`; `spike/README.md`, Notes from 20 and 21). Never from memory. The SDK stays in `spike/`: the program and the app have their own code, held against the SDK's own functions and against mainnet's build.

---

## 1. What we use

| Need | DLMM Pro feature |
|---|---|
| Only our program can create a token's Bench pool | A **dynamic config** whose pool creator authority is our program's PDA `["dlmm_pool_creator"]` (`initialize_pool_with_dynamic_config`). Meteora creates it on request, one for devnet and one for mainnet, and picks its index, so its address is a setting (`set_dlmm_config`). Until it exists, the tests make one the way Meteora does: a stand-in for their operator account, then their real `create_dynamic_config` |
| The launch curve | One range of the program's position, from the floor tick (the grid price nearest the template's starting price) to the highest tick the grid has. Inside it the pool is a constant-product curve, as DAMM v2's single range is, and the last tokens can't be bought |
| Token-only launch | `add_liquidity_imbalance` with tokens only, which takes no SOL while the price is exactly on the range's lower tick. The position is an NFT held by the token state |
| Nobody else in the pool | The **ActivationAccess** extension: only the token state may add liquidity, withdraw or place limit orders; everyone can swap. The rule would end only if a swap took the price to a target, and the target sits at the top of the range: reaching it means buying the range empty |
| Pull | `remove_liquidity_by_bps` (all of it), a temporary buy limit order at the floor (`open_limit_order`), a `swap` into it, `cancel_limit_order` and `close_limit_order`, then `add_liquidity_imbalance` |
| No anchor, no `reseed` | In a closed pool the pull's own sale ends in its own order, exactly on the floor, so the unsold tokens go back in the same transaction, always |
| Fees in SOL only | The `OnlyY` collect fee mode (the token is token X, wrapped SOL token Y) |
| Market-cap fee schedule | The market-cap scheduler in its linear mode, with DAMM v2's values (`fee-schedule.md`) |
| Claiming fees | `refresh_fees_and_rewards`, then `claim_fee` |

**What is different for a token on DLMM Pro** (each said where it applies in `creator-withdrawal-model.md`):

- A pull never leaves a restart waiting, and a second pull is always possible.
- Nobody else can add liquidity or place orders in the token's pool. Pools elsewhere can still be created by holders: a config doesn't reserve the token pair, so once holders have tokens anyone can create another DLMM Pro pool for it, as anyone can create another DAMM v2 pool today.
- It starts at 100.02 SOL of market cap, not exactly 100 (section 2, the template).
- Meteora takes 10% of each fee, not 20%; the owner and Bench get 45% each; Bench's referral share is 2% of the fee.
- The launch is two instructions.
- A pull can leave dust in the pool (section 2, the pull).

## 2. Settings, launch, claims and pull on DLMM Pro

1. **Settings (admin).**
    - **The switch** (`set_launch_amm`): the settings say which AMM new launches go to, DAMM v2 until it is set. Anyone can send a launch, so it can't be the sender's choice. DLMM Pro can be chosen only once its config and template are set. Each launch record says which AMM its token is on; a record from before reads as DAMM v2.
    - **The config** (`set_dlmm_config`): accepted only if DLMM Pro owns the account, it is a dynamic config, and it names the program's PDA `["dlmm_pool_creator"]` as its pool creator authority.
    - **The template** (`set_dlmm_template`): the tick spacing, the floor tick, the fee step and the size of the pull's temporary order. The program checks them against the starting market cap `M0` in the settings and works out the rest itself, with DLMM Pro's own price formula (a tick `t` is the price `1.0001^t`; ported from the SDK's `getSqrtPriceFromTickId`, exact):
        - the floor tick is the usable tick (a multiple of the spacing) whose price is nearest `M0`'s;
        - the top tick is the highest usable one, `floor(443,636 / spacing) × spacing`;
        - the fee step follows DAMM v2's rule (`fee-schedule.md`: the largest step that brings the fee to its 0.36% floor by 98,240 SOL of market cap), counted from the floor's own market cap;
        - the access rule's target is the top tick's price over the floor's;
        - the two tick arrays that hold the floor and the top must be different ones inside the pool's own index (its "bitmap"), so that no launch needs the pool's extra index account (tick spacing 1 fails this and is refused);
        - the pull's temporary order is above 0 and at most 0.01 SOL (`MAX_DLMM_ORDER_LAMPORTS`), and the pull's sale is half of what such an order takes at the floor, `floor(order × 2^128 / price²) / 2`, at least one base unit.
    - **With `M0` = 100 SOL and tick spacing 32 (decided 2026-11-20):** floor tick -53,472, starting market cap 100.017 SOL (100,017,488,818 lamports), top tick 443,616, fee step 15,968 (the 0.36% floor from 98,232 SOL of market cap; DAMM v2: 15,970 and 98,238 SOL). Spacing 64, which every test of 2026-11-19 and 20 used, gives 99.698 SOL. The start can't be exactly 100 SOL: a range begins on the grid.
    - **[VERIFIED in LiteSVM 2026-11-20]** For 25 templates (starting market caps from 0.1 to 10,000 SOL, tick spacings 1 to 256, and starting market caps placed just beside where the nearest tick changes) the program accepts exactly the floor tick, top tick, floor price, target, fee step and tick arrays that Meteora's SDK works out, and refuses the usable ticks on either side (`tests/dlmm_settings.rs`, against `tests/fixtures/dlmm_math.vectors.json`).
    - It is refused once the template is frozen (`freeze_template` covers both AMMs), and a launch refuses a DLMM Pro template that no longer matches `M0`: after a change of `M0` the DLMM Pro template is set again.
    - These live in an account of their own, `["dlmm_settings"]`: the settings account has no room for a second config address.
2. **Launch: two instructions, both for a sale the owner has closed, both sendable by anyone.**
    - **`dlmm_create_pool`** creates the pool through Bench's config and opens the program's position from the floor to the top. The program builds every parameter itself: the fee schedule, `OnlyY`, the floor's price as the starting price, timestamp activation, and the access rule (the token state as the only address for adding and removing liquidity, nobody named for swaps, swaps open from the start, everything else only at the target). It then reads the new pool back and writes the token's DLMM record `["dlmm_pool", mint]`: the pool, its two reserves, its oracle, the position and its NFT account, the two tick arrays, the floor's price, the ticks and the template values it was created with. The position NFT's mint is the program address `["dlmm_position_nft_mint", mint]`: its own seed, not DAMM v2's, so a token whose first step ran is never stuck if the switch changes before the second. The record also keeps the bump of `["dlmm_order_nft_mint", mint]`, the address a pull's temporary order will use, so that no pull has to search for it.
    - **`dlmm_launch`** puts the whole supply into the position, tokens only, and buys with the whole trusted sale into the payout vault, in one instruction; it writes the launch record and sets the token live. Payouts are unchanged.
    - **Nobody can trade or add anything between the two:** the pool is closed to everyone but the token state, and a swap into a pool without liquidity is refused (`LiquidityIsZero`; tested 2026-11-20, also with a week between the steps, and with Bench's own program: whatever tick arrays the buyer names, the price stays on the floor).
    - **Why two.** SOL sent beforehand to the launch's future addresses makes DLMM Pro create each of its accounts in more calls, and a transaction may make 64. So Bench sends both instructions in one transaction where they fit, and one after the other where they don't. **[VERIFIED in LiteSVM 2026-11-20, with Bench's program against mainnet's build]:**

        | | Calls | Compute units | Bytes (version 1) |
        |---|---|---|---|
        | `dlmm_create_pool` | 32 | 180,000 to 213,000 | 1,058 |
        | `dlmm_launch` | 18 | 123,000 to 130,000 | 1,083 |
        | Both in one transaction | 50 of 64 | 299,000 to 328,000 | 1,323 of 4,096 |
        | Both, every future address funded above its rent | 58 of 64 | 320,000 to 350,000 | |
        | `dlmm_create_pool`, every future address funded below its rent | 50 | 210,000 to 219,000 | |

        With every address funded below its rent (the least anyone can send to an address is the rent of an empty account, 890,880 lamports; nine addresses, 0.008 SOL per token), the two are 68 calls and no longer fit one transaction: the second step is refused with `MaxInstructionTraceLengthExceeded`, nothing happens, and one after the other they land. The second step makes 18 calls whatever was sent. The compute units move with each token's addresses. Both together are more than a legacy transaction's 1,232 bytes, so the one-transaction launch is a version 1 transaction.
    - **What a launch costs the fee payer:** 0.0340 SOL, all rent but the fee (33,997,640 lamports in one transaction; sent one after the other, 29,738,120 for the first step and 4,264,520 for the second, each with its own 5,000-lamport fee), against 0.0196 SOL for a DAMM v2 launch (`creator-withdrawal-model.md`, Who pays). `rent_budget`, which the first step lends for DLMM Pro's accounts, comes back before the instruction ends, whatever its size.
    - **Lamports sent beforehand change nothing else.** What was sent to the two accounts that only exist inside the launch goes to the fee payer. What was sent to the pool's own SOL account above its rent is wrapped SOL in that account from the moment DLMM Pro creates it: a gift the pool doesn't count and nobody can take. **So that account's balance isn't the pool's SOL,** and nothing of Bench's reads it as such.
    - **If the second step doesn't land within 7 days,** the close lapses as on DAMM v2. The pool waits, empty and closed; after the owner's next close the second step runs alone, with what the sale holds then. A pool keeps the template it was created with: the second step takes the floor from the token's DLMM record, not from the settings.
    - **The switch decides both steps.** While new launches go to DAMM v2, neither runs (`WrongLaunchAmm`). A token whose first step ran before the switch moved back can still launch on DAMM v2, whose launch has addresses of its own; its DLMM Pro pool then stays empty for good.
    - **A stranger who sends the first step** only pays its rent: no argument changes the outcome.
3. **Fee claims (`dlmm_claim_fees`, `dlmm_collect_fees`):** `refresh_fees_and_rewards` and `claim_fee`, signed by the token state, into the same wrapped-SOL account as on DAMM v2, with the same split and the same rules for what waits in the token's SOL vault. DLMM Pro's refresh writes the pool, so the pool can't be passed read-only: Bench checks itself that the pool's price and liquidity are what they were before the call.
4. **Pull (`dlmm_withdraw_all`):** the passkey check and the payout are DAMM v2's pull's, the same functions. In between:
    1. the fee claim;
    2. everything out of the position (`remove_liquidity_by_bps`, 10,000);
    3. a buy limit order at the floor tick, paid from the SOL the pull just took out;
    4. a sale of vault tokens into it: half of what the order can take, and never more than half the vault;
    5. the check that the pool's price is exactly the floor's, else the whole pull fails;
    6. the order cancelled and closed: what it bought and the rest of its SOL come back;
    7. the vault's tokens back into the position, tokens only.

    - **It never fails for lack of tokens or SOL.** Already on the floor (nothing traded since the last pull, or holders sold it back down): claim and pay only. Nothing left to sell (holders own every token): everything out and paid, no sale. Less SOL in the position than the order needs: see the next point.
    - **Dust stays (decided 2026-11-20).** The order is paid from the pull's own SOL. If the position holds less than twice the order (under 0.002 SOL at an order of 0.001 SOL, the size tested; the order's size is a template setting, to be made as small as the tests allow), the pull claims and pays the fees and what waits for the owner, and leaves the position as it is, for the next pull. So Bench's payer never lends SOL to a pull, only rent that comes back inside it: the wrapped-SOL account's, and the temporary order's three accounts'. In the test program of 2026-11-20 the payer lent the difference and could end such a pull up to 3,750 lamports short.
    - **What the pull's own sale costs:** Meteora takes half the fee on a limit order's fill. At an order of 0.001 SOL that is 2,850 to 3,750 lamports per pull, out of what the owner gets.
    - **No restart is ever owed,** so `reseed` and the launch record's `restart_pending` don't apply to a DLMM Pro token, and a second pull is always possible.
5. **Bench checks DLMM Pro itself,** as it checks DAMM v2 (`creator-withdrawal-model.md`, Pull and restart, Changed before the audit): Meteora can upgrade DLMM Pro at any time, and the token state signs every call into it.
    - After each call: what left Bench's token vault and wrapped-SOL account is at most what the call was given.
    - Before the first: every account is the one the token's DLMM record names; the pool is DLMM Pro's, still closed to everyone but the token state, with the recorded floor, and its price isn't below it.
    - The places the program reads in DLMM Pro's accounts are pinned at build time where the interface file names them, and by a test against a real pool where it doesn't.
    - **A stranger can pay for a pool's extra index account** (the "tick array bitmap extension"; the instruction takes only a payer). Swaps then name it. Bench's instructions carry it from the start and pass it on exactly when the pool says it exists, after checking that it is DLMM Pro's account of this pool. **[VERIFIED in LiteSVM 2026-11-20]** for the launch: with an extension created between the two steps, the second step, a buy and a sale land. **[VERIFY]** for the claims and the pull (part 3).
    - **What the first step reads back before it records anything:** the pool is this token's (mints, reserves, the token state its creator), at the floor, empty, with the template's tick spacing and SOL-only fees, without an extra index account, closed to everyone but the token state, with the template's target; the position is the pool's and its NFT the token state's; the tick arrays and the oracle are the pool's; and the price DLMM Pro itself keeps for the floor tick is the one Bench worked out. DLMM Pro names the config's pool creator, the program's own address, as each pool's partner; with Bench's config a partner gets no share.
6. **Events.** The DLMM Pro instructions emit the events DAMM v2's emit (`Launched`, `Pulled`, `FeesClaimed`, `FeesCollected`), so Bench's records need nothing new; the first step of a launch adds `DlmmPoolCreated`, and `Launched` names an anchor of 0. The three settings instructions log `LaunchAmmSet`, `DlmmConfigSet` and `DlmmTemplateSet` the way the other settings do. They are written by a call of the program to itself, not into the transaction's log: a DLMM Pro pull makes about 50 calls, and a node keeps only 10,000 bytes of a transaction's log (devnet cut a 52-call pull's log on 2026-11-20).

## 3. Custom logic we write

DLMM Pro does the pricing and liquidity math. This logic is ours, and unaudited until our audit, which comes after the choice between the AMMs (`audit.md`):

| Component | Status |
|---|---|
| The switch and each token's AMM (`set_launch_amm`; one byte each in the settings and the launch record) | Built: step 11, parts 1 and 2 |
| `set_dlmm_config`, `set_dlmm_template`, DLMM Pro's price formula on-chain | Built: step 11, part 2 |
| Launch: `dlmm_create_pool`, `dlmm_launch`, the pool's parameters and its read-back | Built: step 11, part 2 |
| `dlmm_claim_fees`, `dlmm_collect_fees` | Step 11, part 3 |
| `dlmm_withdraw_all` with its paths | Step 11, part 3 |
| Calls into DLMM Pro, built by the program from the interface file with their account lists allocated once | From the test program (`spike/dlmm-program`, #73): Anchor's generated calls run a pull out of the program's 32 KB of memory |
| Account validation for every call | New. The main audit focus, as on DAMM v2 |
| Shared with DAMM v2, unchanged: the passkey check, the pull's payout, the 50/50 split, payouts, the trusted sale, the close | One function each since step 11, part 1 |

## 4. Checklist

**Verified with test programs and wallets, against mainnet's build on a local fork and on devnet** (2026-11-19 and 20, #71 to #74; `decisions/amm-options.md`, section 9):

1. [x] A swap crosses empty prices, down and up.
2. [x] The pull is one transaction and lands exactly on the floor, with a temporary buy order instead of a price limit.
3. [x] A pool created closed refuses everyone else's liquidity, buy orders and sell orders (`InvalidActivationAccess`); swaps stay open.
4. [x] Launch, claim and pull as calls from a program laid out like Bench's, each call byte for byte the SDK's instruction: launch 45 calls through a config, pull 48 to 52 (56 with addresses funded beforehand), 305,000 to 330,000 compute units, 1,555 bytes; claim 11 calls.
5. [x] Through a config created by Meteora's own instruction, only the program's PDA can create pools (`InvalidPoolCreatorAuthority` otherwise); Meteora's cut there is 10%, the referral's 2% of the fee.
6. [x] The launch in two parts, also with a week between them, gives exactly the token a launch in one go gives.
7. [x] The fee schedule's values are accepted and stored, with the longest expiry (2^32 - 1 seconds).

**To verify with Bench's own program** (step 11):

1. [x] A launch with a mint that sorts before wrapped SOL, as every Bench mint does (the tests above used mints sorting after it; DLMM Pro takes the two roles as passed and sorts the mints only for the pool's address). **Verified in LiteSVM 2026-11-20** (part 2): every launch of `tests/dlmm_launch.rs`.
2. [ ] Tick spacing 32: launch, trades, pull. **Launch and trades verified in LiteSVM 2026-11-20** (part 2): trusted sales from 0.001 to 10,000 SOL buy exactly what the curve gives, to the base unit, at a fee of 1.5% of which Meteora keeps a tenth; a buy and a sale afterwards land. The pull: part 3.
3. [ ] A stranger's extra index account on a closed pool: the launch's buy, a trade and a pull still land. **The launch's buy and trades verified in LiteSVM 2026-11-20** (part 2). The pull: part 3.
4. [ ] What strangers can add to a pull's cost in a closed pool (addresses funded beforehand, empty positions in the token state's name), and the pull's compute budget from that worst case.
5. [x] Both launch instructions in one transaction, and the fallback to two. **Verified in LiteSVM 2026-11-20** (part 2; the counts are in section 2, item 2). The launcher's choice between the two: part 7.
6. [ ] Every path of the pull, with Bench's payer ending each with what it had.
7. [ ] Claims and collections split to the lamport, the pool's price and liquidity unmoved.
8. [ ] The smallest order the pull can use.
9. [ ] On devnet, through Meteora's config: launch, trades, claims, pulls, and Meteora's SDK reading the same numbers.
10. [ ] On mainnet only: whether Birdeye draws a DLMM Pro pool's chart, and whether aggregators route through a closed pool.

## 5. Open with Meteora

- The dedicated config on devnet, for the pool creator authority `DSkkQD2ZyLwz39Ek36CRHrjsnQxBR95BUN6q41ME3Kj6` (the PDA `["dlmm_pool_creator"]` of devnet program `5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t`); a mainnet one once the mainnet program address is final.
- Whether a pool that stays closed for good is a use they intend and will keep supporting, and whether anything of theirs (an operator, a config, an upgrade) can reopen one or change its target.
- What their operators can switch off in a pool (`set_pool_status`), and what that does to a pull, which needs a swap, a limit order and an add.
- Whether Bench's pools can get a partner share of their cut (`partner_fee_bps` on the config). Collecting one would take one more instruction of Bench's.

---

## Sources
- `@meteora-ag/dlmm-pro-sdk` 0.1.3 (npm; source `github.com/MeteoraAg/dlmm-pro-sdk`), pinned in `spike/package.json`
- [Meteora – What is DLMM Pro](https://docs.meteora.ag/core-products/dlmm-pro/what-is-dlmm-pro)
- `spike/README.md`, Notes from 20 and Notes from 21; `spike/results/20-dlmm-pro-pull*.json`, `21-dlmm-pro-program*.json`
