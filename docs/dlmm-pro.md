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
| Nobody else in the pool | The **ActivationAccess** extension: only the token state may add liquidity, withdraw or place limit orders; everyone can swap. The rule would end only if a swap took the price to a target, and the target sits at the top of the range: reaching it means buying the range empty (what that takes and what follows: section 2, item 6) |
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
    - It is refused once the template is frozen (`freeze_template` covers both AMMs), and a launch refuses a DLMM Pro template that no longer matches `M0`: after a change of `M0` the DLMM Pro template is set again. **While new launches go to DLMM Pro, such a change stops every launch until then** (found while planning parts 7 to 9), while closes still go through and can lapse: `scripts/set-template.ts` says so and names the follow-up, `scripts/set-dlmm-template.ts`. Once the template is frozen this can't happen.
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

        **[VERIFIED end to end on a local chain 2026-11-21, part 7]** through Bench's launcher, on Surfpool with mainnet's DLMM Pro build and mainnet's limit on nested calls (`tests/dlmm-e2e/close-and-launch.e2e.test.ts`): both steps in one transaction, 306,000 to 316,000 compute units; with all 15 addresses the launch creates funded below their rent, the node refuses the two together with that error, and the launcher sends the pool's creation (218,000) and then the launch (132,000 to 134,000).
    - **What a launch costs the fee payer:** 0.0340 SOL, all rent but the fee (33,997,640 lamports in one transaction; sent one after the other, 29,738,120 for the first step and 4,264,520 for the second, each with its own 5,000-lamport fee), against 0.0196 SOL for a DAMM v2 launch (`creator-withdrawal-model.md`, Who pays). `rent_budget`, which the first step lends for DLMM Pro's accounts, comes back before the instruction ends, whatever its size.
    - **Lamports sent beforehand change nothing else.** What was sent to the two accounts that only exist inside the launch goes to the fee payer. What was sent to the pool's own SOL account above its rent is wrapped SOL in that account from the moment DLMM Pro creates it: a gift the pool doesn't count and nobody can take. **So that account's balance isn't the pool's SOL,** and nothing of Bench's reads it as such.
    - **If the second step doesn't land within 7 days,** the close lapses as on DAMM v2. The pool waits, empty and closed; after the owner's next close the second step runs alone, with what the sale holds then. A pool keeps the template it was created with: the second step takes the floor from the token's DLMM record, not from the settings.
    - **The switch decides both steps.** While new launches go to DAMM v2, neither runs (`WrongLaunchAmm`). A token whose first step ran before the switch moved back can still launch on DAMM v2, whose launch has addresses of its own; its DLMM Pro pool then stays empty for good.
    - **A stranger who sends the first step** only pays its rent: no argument changes the outcome.
3. **Fee claims (`dlmm_claim_fees`, `dlmm_collect_fees`):** `refresh_fees_and_rewards` and `claim_fee`, signed by the token state, into the same wrapped-SOL account as on DAMM v2, with the same split and the same rules for what waits in the token's SOL vault. DLMM Pro's refresh writes the pool, so the pool can't be passed read-only: Bench checks itself that the pool's price and liquidity are what they were before the call.
    - **[VERIFIED in LiteSVM 2026-11-20]** (`tests/dlmm_fees.rs`, Bench's program against mainnet's DLMM Pro): Bench gets exactly half of what the pool paid, rounded down, and the odd lamport is the owner's; neither the pool's price nor its liquidity moves, and no token does; a collection leaves the owner's half in the token's SOL vault and their next claim or pull pays it; a claim with nothing to pay, or one an empty wallet can't take, is refused as on DAMM v2. A claim and a pull together pay exactly what a pull alone pays.

        | | Calls | Compute units | Bytes (version 1) |
        |---|---|---|---|
        | `dlmm_claim_fees` (26 accounts) | 12 of 64 | 66,000 to 69,000 | 1,048 |
        | `dlmm_collect_fees` (25 accounts) | 11 | 65,000 to 73,000 | 951 |
4. **Pull (`dlmm_withdraw_all`):** the passkey check and the payout are DAMM v2's pull's, the same functions. In between:
    1. the fee claim;
    2. everything out of the position (`remove_liquidity_by_bps`, 10,000);
    3. a buy limit order at the floor tick, paid from the SOL the pull just took out;
    4. a sale of vault tokens into it: half of what the order can take, and never more than half the vault;
    5. the check that the pool's price is exactly the floor's, else the whole pull fails;
    6. the order cancelled and closed: what it bought and the rest of its SOL come back;
    7. the vault's tokens back into the position, tokens only.

    - **It never fails for lack of tokens or SOL.** Already on the floor (nothing traded since the last pull, or holders sold it back down): claim and pay only. Nothing left to sell (holders own every token): everything out and paid, no sale. Too few tokens left to make any liquidity (under 15 base units at Bench's floor; DLMM Pro refuses to add nothing): everything out and paid, those base units stay in Bench's vault, and the pool is empty from then on, since nobody else can add to it and there is no anchor (in the test it took buys of 1,000,000 SOL to get there). Less SOL in the position than the order needs: see the next point. One state does stop a pull, and the claims with it, for good: a pool whose whole range was bought empty (item 6; decided 2026-11-20: left as it is).
    - **Dust stays (decided 2026-11-20).** The order is paid from the pull's own SOL. If the position holds less than twice the order (under 0.002 SOL at an order of 0.001 SOL), the pull claims and pays the fees and what waits for the owner, and leaves the position as it is, for the next pull. So Bench's payer never lends SOL to a pull, only rent that comes back inside it: the wrapped-SOL account's, and the temporary order's three accounts'. In the test program of 2026-11-20 the payer lent the difference and could end such a pull up to 3,750 lamports short.
    - **Whoever lends that rent has their account back as it was, or the pull fails.** The lender signs DLMM Pro's `open_limit_order`: the one signature of a wallet that reaches DLMM Pro (every other call is signed by the token state, a program address). With a wallet's signature a program can do more than take rent: move the wallet's lamports, make itself the owner of the account and empty it later, or give it data, after which it pays no fee again. So once the order is closed the program checks all three: every lamport is back (more, if someone had funded the order's addresses), the owner is the same, the size is the same; else `DlmmTookTooMuch`. The launch's first step bounds the same thing another way: DLMM Pro's rent goes through an address of the program's that holds only that rent.
    - **What Bench holds DLMM Pro to in a pull, and what it leaves to it.** After each call nothing has left the token vault or the wrapped-SOL account beyond what the call was offered; the removal pays at least the order; the sale ends exactly on the floor; the lender's account is as it was. How much DLMM Pro pays is its own: what a removal returns for the liquidity, what the sale pays, and what the cancelled order gives back. At stake in the last two are the sale's tokens and the order's SOL, 0.01 SOL at most.
    - **What the pull's own sale costs:** the sale fills half the order, and Meteora keeps half the pool's fee on what a limit order fills for (the interface file's `LIMIT_ORDER_PROTOCOL_FEE_BPS`, 5,000), out of what the owner gets. The fee is the pool's at the price the pull finds: 1.5% at first, so 0.375% of the order (3,750 lamports at 0.001 SOL), falling with the fee schedule to 0.09% of it (900 lamports) once the fee is at its floor of 0.36%. Less where the vault holds fewer tokens than the sale would take, and nothing where the sale is worth less than a lamport. The app's `pullLamports` (`app/lib/dlmm/numbers.ts`) works it out, and matches every recorded pull to the lamport.
    - **The order's size is the template's, from 1 lamport to 0.01 SOL, and a pool keeps the size it was created with.** **[VERIFIED in LiteSVM 2026-11-20]** the pull lands on the floor's own tick with every size:

        | Order (lamports) | The pull's sale (base units) | Cost per pull (lamports) | Dust left below (lamports) |
        |---|---|---|---|
        | 1 | 104 | 0 | 2 |
        | 100 | 10,498 | 0 | 200 |
        | 1,000 | 104,981 | 4 | 2,000 |
        | 10,000 | 1,049,816 | 37 | 20,000 |
        | 100,000 | 10,498,163 | 375 | 200,000 |
        | 1,000,000 (0.001 SOL, the size the tests use) | 104,981,639 | 3,750 | 2,000,000 |
        | 10,000,000 (0.01 SOL, the most the program takes) | 1,049,816,399 | 37,500 | 20,000,000 |

        **Decided 2026-11-20: 0.001 SOL,** the size the tests have used throughout. A pool can't change its size later, so a size at DLMM Pro's edge would be a risk: if Meteora ever set a least size for orders above a pool's, that pool's pulls would be refused.
    - **[VERIFIED in LiteSVM 2026-11-20]** (`tests/dlmm_pull.rs`, Bench's program against mainnet's DLMM Pro):
        - The pull pays the owner everything in the position less the sale's cost, with positions from 0.003 SOL to 1,000,000 SOL; the price ends exactly on the floor, on the floor's own tick; the vault's tokens are back in the position; nothing of the order is left behind; a second pull right away finds the floor and only pays; the token trades on, and every later pull lands the same way.
        - Holders own all but a few dozen to a few hundred base units, worth less than a lamport together: the sale is then half of those, the order pays nothing for them, and what goes back makes a liquidity of 7, or of 1, the least there is. DLMM Pro takes such a sale and such an add, the price lands on the floor, and the pull costs the owner nothing.
        - What the cancelled order gives back is rounded in the pool's favour. A sale worth less than a lamport gets none of its tokens back: they stay in the pool's own token account, nobody's. After five pulls and trades of up to 1,000,000 SOL that account held under 1,000 base units of such rounding.
        - Bench's payer ends every pull with what it had (the owner pays the fee), and the program refuses a pull that would leave it otherwise (above). Whoever lends the rent has to hold 0.0118 SOL for the length of the instruction (11,755,440 lamports: the wrapped-SOL account's 2,039,280 and the order's three accounts'), 2,039,280 lamports for a pull that finds the floor.
        - It needs the owner's wallet and their passkey, an approval works once and only for this pull of this token, and it runs only at the top of a transaction, as on DAMM v2.

        | | Calls | Compute units | Bytes (version 1) |
        |---|---|---|---|
        | The pull (36 accounts and the passkey check) | 50 of 64 | 326,000 to 349,000 | 1,605 of 4,096 |
        | Its fees claimed just before | 48 | | |
        | With a stranger's bitmap extension | 50 | 328,000 | |
        | Every address the pull creates funded above its rent | 52 | 335,000 | |
        | Every such address funded with the least anyone can send | 56 | 345,000 | |
        | On the floor, or dust left: claim and pay only | 10 (13 when fees are paid) | 84,000 to 87,000 | |

        The figures move by 1,500 compute units for every address search that takes one try more, from token to token. Working out the temporary order's two addresses (item 5) is two such searches in every pull: 3,000 compute units at best, 20,000 for the token of one test. **The pull's budget is 450,000 compute units** (set by the app since part 9; Bench's relay takes up to 600,000 for a token on DLMM Pro and keeps DAMM v2's cap of 400,000; DAMM v2's budget is 300,000 for 160,000 measured).
    - **No restart is ever owed,** so `reseed` and the launch record's `restart_pending` don't apply to a DLMM Pro token, and a second pull is always possible.
5. **Bench checks DLMM Pro itself,** as it checks DAMM v2 (`creator-withdrawal-model.md`, Pull and restart, Changed before the audit): Meteora can upgrade DLMM Pro at any time, and the token state signs every call into it.
    - After each call: what left Bench's token vault and wrapped-SOL account is at most what the call was given.
    - Before the first: every account is the one the token's DLMM record names; the pool is DLMM Pro's, still closed to everyone but the token state, with the recorded floor.
    - **The pull's temporary order has three accounts, and the pull takes no other address in their places.** The NFT's mint is an address of Bench's program; the account that holds the NFT and the order itself are the two DLMM Pro derives from that mint (its interface file: the token state's Token-2022 account for the NFT, and `["limit_order", mint]`), and the pull works both out and compares. DLMM Pro refuses any other account there today, but the token state signs the calls that take them, and it has authority over more than the two accounts measured after each call (the payout vault, for one). So every writable account DLMM Pro is handed in a pull is the record's, an address of Bench's program, one of those two, or the lender of the rent.
    - **Where the price stands never blocks the owner (decided 2026-11-20).** Nobody can bring a pool below its floor today (item 6). Should an upgrade of DLMM Pro ever let someone, the pull and both claims treat such a pool like one on its floor: the fees and what waits are paid, nothing else is taken (the position holds no SOL there), and the price stays where it was found. **[VERIFIED in LiteSVM 2026-11-20]** with the pool's price written below the floor.
    - The places the program reads in DLMM Pro's accounts are pinned at build time where the interface file names them, and by a test against a real pool where it doesn't.
    - **A stranger can pay for a pool's extra index account** (the "tick array bitmap extension"; the instruction takes only a payer). Swaps then name it. Bench's instructions carry it from the start and pass it on exactly when the pool says it exists, after checking that it is DLMM Pro's account of this pool. **[VERIFIED in LiteSVM 2026-11-20]** for the launch: with an extension created between the two steps, the second step, a buy and a sale land; and for the pull, which makes the same 50 calls with it (the claims don't name it).
    - **[VERIFIED in LiteSVM 2026-11-20] with a stand-in for DLMM Pro that breaks one rule at a time** (`programs/dlmm_stand_in`, test only and never deployed, loaded at DLMM Pro's address once a token's pool exists; `tests/dlmm_stand_in.rs`):
        - with nothing broken, the pull, both claims and the launch's second step land;
        - a fee claim, a removal, the order, the sale, the cancelled order or the add that takes one token or one lamport more than it was given is refused (`DlmmTookTooMuch`);
        - an order that keeps one lamport of whoever pays its rent, makes itself the owner of that account, or gives it data is refused (`DlmmTookTooMuch`), and the lender's account is untouched afterwards;
        - the payout vault named where the order or its NFT's account belongs is refused before anything is called (`WrongDlmmAccount`): the stand-in would take whatever it is handed;
        - a removal that pays less than the order needs is refused;
        - a sale that leaves the price above the floor, below it or where it was is refused (`DlmmNotOnFloor`);
        - a fee count that moves the pool's price or its liquidity makes both claims fail (`DlmmPoolMoved`);
        - a launch whose supply isn't in the pool afterwards, whose buy doesn't use the trusted sale, or buys nothing, is refused;
        - a pool that no longer reads as the one Bench created is refused by the pull, both claims and the launch before anything is called: another token, another mint beside it, another token account or SOL account, a starting price that isn't the recorded floor, someone else allowed to add or remove liquidity or named for swaps, either of the access rule's two slots changed, the target reached, another extension or none, a byte more or less, another kind of account, another program's.
        - the first step of a launch refuses what DLMM Pro created if it isn't what Bench asked for: the test writes the accounts the real DLMM Pro creates, one of them changed, and the stand-in creates nothing. 24 pools (another token, another creator, a price off the floor, liquidity already in, another tick spacing, fees in both tokens, a bitmap extension, another target, an access rule that lets anyone in) and 24 positions, NFT accounts, tick arrays and oracles that aren't the pool's, the floor tick's price among them.
    - **What the first step reads back before it records anything:** the pool is this token's (mints, reserves, the token state its creator), at the floor, empty, with the template's tick spacing and SOL-only fees, without an extra index account, closed to everyone but the token state, with the template's target; the position is the pool's and its NFT the token state's; the tick arrays and the oracle are the pool's; and the price DLMM Pro itself keeps for the floor tick is the one Bench worked out. DLMM Pro names the config's pool creator, the program's own address, as each pool's partner; with Bench's config a partner gets no share.
6. **What anyone else can do to a Bench pool, and its floor. [VERIFIED in LiteSVM 2026-11-20]** (`tests/dlmm_outsiders.rs`, as a wallet would send it, against mainnet's DLMM Pro):
    - **Nobody else can open a position or place an order,** on either side, above the floor or on it: DLMM Pro refuses each with `InvalidActivationAccess`. Not even an empty position, so nobody can add to a pull's work that way.
    - **Nobody else can touch the program's position:** not lock it, name a delegate, count or claim its fees, take its liquidity out or give it more ranges.
    - **What anyone can pay for changes nothing:** empty tick arrays anywhere along the price's way (DLMM Pro doesn't enter them in the pool's index), room in the pool's oracle, the bitmap extension. Paid between the launch's two steps and again later, they change no amount of the launch, a buy, a sale, a claim or two pulls, each of which names the same two tick arrays as ever.
    - **Nobody can sell a pool below its floor.** On the floor there is no SOL in the pool to pay for a sale and nothing below to sell into, and DLMM Pro refuses a swap that can't use all it was given (`NotConsumingFullAmountIn`): one base unit or everything a holder has, whatever tick arrays the seller names. Above the floor a sale larger than the pool can pay fails whole.
    - **A pool whose range is bought empty is opened by DLMM Pro, and Bench refuses it from then on (decided 2026-11-20: left as it is).** What keeps a Bench pool closed is the access rule, and it ends when a swap takes the price to its target, which sits at the top of the range (section 1).
        - **What it takes:** a buy that ends on the top's price to the last digit. One that would go past it is refused whole, and one that stops short changes nothing: bought down to its last base unit but not onto the top, a pool is pulled as usual (`tests/dlmm_pull.rs`). The range costs 4.29 SOL for each unit of liquidity (about 14.5 base units of the token): 6.2 × 10^12 SOL with the supply in it, 296,000 SOL while the pool still holds one token, 26 SOL at a ten-thousandth of a token, 4.36 SOL at the least a position can hold. The buyer has it back by selling again, less the fees of both ways (0.08 SOL in that last case).
        - **How a pool gets that empty:** only through pulls. A pull puts back the tokens nobody bought, so the range shrinks when buyers take nearly everything and the owner pulls, again and again.
        - **What follows:** DLMM Pro marks the target as reached, for good (the mark stays when the buyer sells everything back). Anyone may then add liquidity and place orders. The pull, the owner's claim and Bench's collection refuse the pool with `UnexpectedDlmmPool`, also for good: the owner can't pull or claim again, Bench collects no more fees, and what the position holds stays in it. **So does what waits for the owner in the token's SOL vault** (their half of the fees Bench collected, and any payout their wallet couldn't take): both claims refuse the pool before they pay anything (found while planning parts 7 to 9). The fix, a claim that pays out only what waits once the pool is opened, goes into the next pull request of the program, before any audit.
        - **On Bench such a pool keeps trading** while Bench's own liquidity is the only liquidity in it (decided 2026-11-20, step 11's decision 12): "trusted with" shows 0 SOL, and the owner's page says that pulls and claims have ended. The target is the top's price rounded down, so a buy that ends in the sliver below the top opens a pool too; Bench's trade box stops every buy one tick below the top, so Bench's own box never opens one.
        - **Why it is left:** little is at stake. Such a pool is all but sold out, and what the position then holds is the buyer's own SOL and fees. Ending the position one step below the top would make the target unreachable; that was not chosen.
        - **[VERIFIED in LiteSVM 2026-11-20]** against mainnet's DLMM Pro, with a position of one unit of liquidity (4.36 SOL) and one of 3,159,890 (13.7 million SOL, 1.5% of it lost in fees on the way there and back).
    - **A holder with spare tokens can sell a pulled pool exactly back onto its floor.** DLMM Pro then crosses the floor's tick: the price is the floor's, the current tick the one below it, and nothing is active. A pull's own sale stops inside its order instead, on the floor's tick. From the crossed floor a buy gives what the same buy gives from the floor, to the base unit; a collection and a claim land; a pull finds the floor and only pays; and the pull after the next buy lands on the floor's own tick again.
    - **Random sequences over both AMMs** (`tests/dlmm_sequences.rs`): two tokens in one world while the admin's switch moves between DAMM v2 and DLMM Pro. A launch lands exactly where the switch and the token's state say; a token launches once and stays on its AMM; each AMM's instructions are refused for a token of the other. After every step the supply and the world's SOL add up, and **the owner of a live DLMM Pro token can pull** (tried on a copy of the world at every step).
    - **Devnet runs another build of DLMM Pro than mainnet** (read 2026-11-20 with `scripts/ci/live-dlmm.ts`, which compares a cluster's program with the tests' fixture). Before the devnet upgrade (part 10) the program's tests run against devnet's build too.
7. **Events.** The DLMM Pro instructions emit the events DAMM v2's emit (`Launched`, `Pulled`, `FeesClaimed`, `FeesCollected`), so Bench's records need nothing new; the first step of a launch adds `DlmmPoolCreated`, and `Launched` names an anchor of 0. The three settings instructions log `LaunchAmmSet`, `DlmmConfigSet` and `DlmmTemplateSet` the way the other settings do. They are written by a call of the program to itself, not into the transaction's log: a DLMM Pro pull makes about 50 calls, and a node keeps only 10,000 bytes of a transaction's log (devnet cut a 52-call pull's log on 2026-11-20). **[VERIFIED on a local chain 2026-11-21]** (part 7): the node returns those calls among a transaction's inner instructions, two for a launch in one transaction.

8. **The app and the server (step 11, parts 7 to 9, built 2026-11-21).** Bench's own code launches, shows, trades, claims from and pulls a token on DLMM Pro. No page names the AMM, and DAMM v2's code paths and bytes are as they were.
    - **The launch** (`app/lib/server/dlmm-launch-chain.ts`, `launcher.ts`): the launcher reads which launch is due. While the switch says DAMM v2, DAMM v2's, as before. On DLMM Pro, the second step alone where the token's DLMM record exists (its first step ran, sent by anyone); otherwise both steps in one transaction (a budget of 500,000 compute units). Only "too many calls" at the second instruction makes it send the pool's creation alone (400,000) and then the launch (300,000): any other refusal is reported and nothing is sent, so no pool is created for a launch that would fail anyway. Nothing that landed is sent again. The read-back checks the launch against the template the token's own record names, check by check, and works out the position's SOL from the curve, never from the pool's SOL account. The settle job finishes a launch whose first step landed alone; its dry run says how many launches take two transactions.
    - **The market:** a token's price and market cap by the same formulas as on DAMM v2; "trusted with" is what the program's pull would pay (`pullLamports`), 0 for an opened pool; a pool that no longer reads as Bench's still shows its token, with its price and "trusted with" 0; the trades list refreshes on the pool's own fee count; holders leave DLMM Pro's reserve out. While new launches go to DLMM Pro and its settings are ready, a sale shows the real start (100.017 SOL for 100 SOL) and projects on DLMM Pro's curve.
    - **Claims and the pull:** the owner's browser reads the token's DLMM record and builds the pull and the claim for DLMM Pro; it still signs only a claim it rebuilt byte for byte. Bench's pull relay takes the AMM, the instruction and the cap from the chain, never from what was sent. Bench's payer may end a pull higher only by exactly what others had sent to the four addresses whose rent it lends: the wrapped-SOL account's gift up to its rent, plus the temporary order's three accounts' whole where the pull made an order. **[VERIFIED in LiteSVM 2026-11-21]** against mainnet's DLMM Pro, for gifts from 890,880 lamports to 0.2 SOL at each of the four addresses, with and without an order: exact to the lamport. The relay asks the simulation for those three accounts after the pull; where a node answers neither every account's balances nor those, it takes either value an order or none would leave. A pool DLMM Pro opened: both relays refuse it, and the owner's page says pulls and claims have ended.

## 3. Custom logic we write

DLMM Pro does the pricing and liquidity math. This logic is ours, and unaudited until our audit, which comes after the choice between the AMMs (`audit.md`):

| Component | Status |
|---|---|
| The switch and each token's AMM (`set_launch_amm`; one byte each in the settings and the launch record) | Built: step 11, parts 1 and 2 |
| `set_dlmm_config`, `set_dlmm_template`, DLMM Pro's price formula on-chain | Built: step 11, part 2 |
| Launch: `dlmm_create_pool`, `dlmm_launch`, the pool's parameters and its read-back | Built: step 11, part 2 |
| `dlmm_claim_fees`, `dlmm_collect_fees` | Built: step 11, part 3 |
| `dlmm_withdraw_all` with its paths | Built: step 11, part 3 |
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
2. [x] Tick spacing 32: launch, trades, pull. **Launch and trades verified in LiteSVM 2026-11-20** (part 2): trusted sales from 0.001 to 10,000 SOL buy exactly what the curve gives, to the base unit, at a fee of 1.5% of which Meteora keeps a tenth; a buy and a sale afterwards land. **The pull verified in LiteSVM 2026-11-20** (part 3): every pull of `tests/dlmm_pull.rs` lands on tick -53,472.
3. [x] A stranger's extra index account on a closed pool: the launch's buy, a trade and a pull still land. **The launch's buy and trades verified in LiteSVM 2026-11-20** (part 2), **the pull too** (part 3): the same 50 calls, with every account swapped for a wrong one once more with the extension in place.
4. [x] What strangers can add to a pull's cost in a closed pool, and the pull's compute budget from that worst case. **Verified in LiteSVM 2026-11-20** (part 3): lamports sent to the four addresses a pull creates add 2 calls (above the rent) or 6 (the least anyone can send), 56 of 64 at the most, and go to the owner or the lender; a stranger can't open a position in a closed pool, not even an empty one; tick arrays and oracle room a stranger pays for add nothing. The budget is 450,000 compute units for 349,000 measured (section 2, item 4).
5. [x] Both launch instructions in one transaction, and the fallback to two. **Verified in LiteSVM 2026-11-20** (part 2; the counts are in section 2, item 2). **The launcher's choice between the two verified end to end on a local chain 2026-11-21** (part 7; section 2, item 2).
6. [x] Every path of the pull, with Bench's payer ending each with what it had. **Verified in LiteSVM 2026-11-20** (part 3; section 2, item 4): everything out and onto the floor; on the floor; dust left; no vault token to sell; too few to make any liquidity; and from a floor whose tick a holder's sale crossed.
7. [x] Claims and collections split to the lamport, the pool's price and liquidity unmoved. **Verified in LiteSVM 2026-11-20** (part 3; section 2, item 3).
8. [x] The smallest order the pull can use. **Verified in LiteSVM 2026-11-20** (part 3): 1 lamport works, as does every size up to 0.01 SOL (section 2, item 4). Decided the same day: 0.001 SOL.
9. [ ] On devnet, through Meteora's config: launch, trades, claims, pulls, and Meteora's SDK reading the same numbers.
10. [ ] On mainnet only: whether Birdeye draws a DLMM Pro pool's chart, and whether aggregators route through a closed pool.
11. [x] Bench refuses a DLMM Pro that takes too much, pays too little, ends a pull off the floor, moves the pool in a claim, or does more to the lender of a pull's rent than take that rent. **Verified in LiteSVM 2026-11-20** (part 3) with a stand-in that breaks one rule at a time (section 2, item 5).
12. [x] Nobody else can add liquidity, place an order or touch the program's position in a pool Bench's program created, and nobody can sell it below its floor. **Verified in LiteSVM 2026-11-20** (part 4; section 2, item 6).
13. [x] Random sequences over both AMMs keep every rule, and the owner of a live DLMM Pro token can pull at every step. **Verified in LiteSVM 2026-11-20** (part 4): 60 sequences of 160 steps from random seeds beside the three that every run makes (120 launches, 515 pulls on DLMM Pro).
14. [x] What buying a pool's whole range empty does. **Verified in LiteSVM 2026-11-20** (parts 3 and 4): DLMM Pro opens the pool for good, and Bench's pull and claims refuse it from then on; it takes the range's whole cost, 4.36 SOL at the least a position can hold. Decided the same day: left as it is (section 2, item 6).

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
