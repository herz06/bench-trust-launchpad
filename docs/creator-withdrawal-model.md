# Creator Withdrawal Model: The Creator Never Holds Tokens

> **Status: DECIDED. This is the design we are going with.**
> Implement exactly as specified below. Do not add alternatives, partial withdrawals, creator token allocations or creator mint access without an explicit decision to change this document.
>
> **AMM: Meteora DAMM v2.** How each rule maps to DAMM v2 instructions: `damm-v2.md`.

## Quote token: SOL

Every token is paired with **SOL**, not USDC. Presale deposits, pool liquidity, withdrawals and fees are all in SOL.

- Pools use the standard **wrapped SOL** mint `So11111111111111111111111111111111111111112`, not the Token-2022 native mint (not supported by DAMM v2).
- The program wraps SOL into a WSOL account before depositing or swapping, and unwraps it (closes the WSOL account) before paying the creator, so the creator receives native SOL.
- "Same money → same price" holds **in SOL**. The USD price of two tokens with the same SOL in their pools still differs if SOL/USD changed in between. Accepted.

## Rule

The creator MUST never hold tokens they could sell. Their only income is withdrawing the whole liquidity position at once, which pays out all the SOL in it and drops the token's price to near zero, plus claiming trading fees in SOL.

This makes the model more trustworthy for buyers: the creator can't sell into the pool bit by bit, can't mint and dump, and can't take a partial cut.

## Requirements (must implement)

1. **The program owns the liquidity position, not the creator.** The position MUST belong to a PDA of our program. If the creator held it directly, they could remove liquidity partially (every AMM allows that) and receive tokens. The creator can only call our program's instructions.
2. **`withdraw_all` is the creator's main instruction.** In one atomic transaction, the program MUST:
    - verify the owner's passkey approval of this pull (see **Pull without warning**, item 1)
    - claim and split the position's fees, exactly like `claim_fees`, so there's never a reason to claim right before a pull
    - remove 100% of the liquidity through a CPI to the AMM
    - unwrap and send only the **SOL** to the creator
    - keep the unsold tokens in a program-owned vault
    - run the price drop and restart (see **Pull and restart**)

    There MUST be no partial withdrawal and no token payout.
3. **Fixed supply.** The full supply MUST be minted once, at token creation (the owner's first connection), into a program-owned vault, and the mint authority MUST be revoked in the same transaction. Nobody, including Bench and the creator, can ever mint again. At launch the vault's tokens go into the program-owned position; restarts use only the unsold tokens returned to the vault.
4. **No token allocation for the creator.** No dev share or team allocation at launch. Every token sits in the pool position, in the program vault, or with a buyer.
5. **`claim_fees` is the creator's second instruction.** The creator can claim trading fees at any time, separately from `withdraw_all`. The program MUST:
    - claim the position's fees through a CPI to the AMM, without touching the liquidity
    - split the position's **SOL** fees (the 80% left after Meteora's protocol fee) 50/50: unwrap and send half to the creator, half to the Bench treasury (see **Fees**, Bench's share)
    - keep any **token** fees in the program vault, where they go into the next restart position (with the `OnlyB` mode there should be none; this is a fallback)

    The creator never receives tokens through fees. The pool uses DAMM v2's `OnlyB` collect fee mode, so all fees are in SOL.

## Pull and restart (must implement)

A pull means the owner betrays the trust placed in them: they take every SOL that buyers put into the token. The price drops to near zero and the token keeps trading. The next cycle does **not** need to match the launch template, and the price does **not** need to land exactly on the starting price.

1. **Anchor:** at launch, the program permanently locks a tiny slice of its own position (DAMM v2 native `permanent_lock_position`). It is never withdrawn and keeps the pool from being empty, so the price can still move after a pull. Its trading fees are paid out by `claim_fees`.
2. **Pull (`withdraw_all`):** remove all unlocked liquidity (native `remove_all_liquidity`) and pay all SOL to the owner.
3. **Price drop (best effort):** sell vault tokens into the pool with a price limit at the pool's minimum price (DAMM v2 `swap2` PartialFill, which stops exactly at the minimum and takes only the tokens it needs). The swap MUST use **at most half of the vault's unsold tokens**, so there is always something left to restart with. SOL from this swap also goes to the owner. Without outside liquidity the drop needs only about 0.01% of the vault (the anchor), so the cap never binds. If outside liquidity absorbs the allowed tokens before the bottom is reached, the swap stops where it ends up. The program MUST NOT mint extra tokens to force the price down.
4. **Restart:** add the vault's remaining tokens as the owner's new token-only position. On DAMM v2 this is only possible at the pool's minimum price: if the price drop reached it, do it in the same transaction. Otherwise the permissionless `reseed` instruction does it once holders' selling has brought the price close to the minimum. `reseed` first sells a few vault tokens (PartialFill, price limit at the minimum) to land exactly on the minimum, then adds the remaining tokens token-only, so it needs no SOL. It MUST refuse unless that finishing sell is tiny (at most 0.1% of the vault's tokens), so nobody can call it early to sell vault tokens into outside liquidity. The SOL from the finishing sell is the owner's, but `reseed` pays nothing into their wallet: it stays in the token's SOL vault (`["sale_vault", mint]`) and goes to the owner with their next `withdraw_all`, like the presale's dust (decided 2026-11-10). Solana refuses a payment below the rent minimum into a wallet that holds no SOL, so paying the wallet could block the restart of an owner who has emptied theirs.
    - **No pull while a restart is pending (decided 2026-11-10).** From a pull whose price drop didn't reach the minimum until `reseed` has run, `withdraw_all` MUST be refused. The position then holds only the anchor, so there is nothing to withdraw: another pull could only repeat the price drop and sell a further half of the vault into outside liquidity, which would undo the cap in item 3. Fees stay claimable with `claim_fees`.
    - **Built 2026-11-10** (`anchor/programs/bench/src/instructions/withdraw_all.rs`, `reseed.rs`, `damm.rs`; tested in LiteSVM against mainnet's DAMM v2 build, `tests/withdraw_all.rs`, `tests/reseed.rs`, `tests/top_level.rs`):
        - **`withdraw_all`** is one instruction with two signers: the owner's wallet and whoever pays the fee (Bench's payer in practice; the program doesn't ask who). In order: the passkey check, `claim_position_fee`, `remove_all_liquidity`, the price drop (`swap2` PartialFill offering `floor(vault / 2)`, skipped if the price is at the minimum already), the restart (`add_liquidity`, token-only) if the pool's price equals the pool's own minimum, then the payout. The range and the minimum are read from the pool, not from the settings, which can still change before the template is frozen.
        - **How the SOL moves.** DAMM v2 pays wrapped SOL into `["pull_wsol", mint]`, which exists only inside the instruction; the fee payer lends its rent and gets it back before the instruction ends. Closing it unwraps everything into the token's SOL vault (`["sale_vault", mint]`), which also holds what is the owner's from before: the presale's dust and what a `reseed` sold. From there Bench's half of the claimed fees goes to `["bench_fees"]` and everything else above the vault's rent minimum to the owner. The odd lamport of the split is the owner's.
        - **A payout the owner's wallet can't take waits (decided 2026-11-10).** Solana refuses a payment that leaves a wallet below its rent minimum (650,240 lamports on devnet and mainnet on 2026-11-10; the program reads it from the cluster), so an owner whose wallet is empty can't be paid less than that. The pull runs all the same; that SOL stays in the token's SOL vault and goes out with their next pull, as `reseed`'s does. It can only happen when holders have sold nearly everything back: after the smallest launch (0.001 SOL) a pull still pays 990,997 lamports.
        - **Bench's share can't fail a pull either.** If `bench_fees` doesn't exist (no treasury was ever set) and Bench's half is below the rent minimum, the owner gets it.
        - **`reseed`** takes no argument and needs no signer but the fee payer. It requires a pending restart, offers `floor(vault / 1000)` in a PartialFill sell, and fails (`PriceNotAtMinimum`) unless the price is then exactly the pool's minimum; so the cap needs no arithmetic of its own. Then it adds the vault's tokens and clears the flag.
        - **The launch record** (`["launch", mint]`) gained `restart_pending`, the number of pulls and the time of the last one, out of reserved bytes: records from before still load.
        - **Measured** (LiteSVM): a pull uses 158,000–161,000 compute units for launches from 0.001 SOL to 10,000 SOL, 23 of the 64 entries of the instruction trace, and is 1,208 bytes as a version 1 transaction with every account inline, before the Jito tip. A pull into outside liquidity uses 125,000 (no restart), `reseed` 87,000.
        - **Tested with outside liquidity:** an outsider's position absorbed the half of the vault the drop may sell; the restart stayed owed, a second pull was refused, `reseed` was refused until holders had sold the price to within 0.1% of the vault of the minimum, then landed exactly on it; its SOL went to the owner with their next pull.
        - **Right after a pull nobody can sell.** At exactly the minimum price the pool holds no SOL, and DAMM v2 refuses a sell there (`PriceRangeViolation`), as it does at a launch's starting price. Selling works again as soon as someone has bought, up to the SOL buyers have put in. "The token keeps trading" means that: the UI should say so on a token whose price sits at the minimum.
        - **The backend finishes a restart (built 2026-11-10).** The settle job (`npm run settle-sales`; `app/lib/server/pull-upkeep.ts`) lists the live tokens whose record says a restart is owed, simulates `reseed` for each and sends it only if the simulation passes. While the price is still too far above the minimum, the program's own refusal (`PriceNotAtMinimum`) is the answer: the job counts the restart as waiting and tries again on its next run. Anyone else can send `reseed` too.
        - **Tested end to end on Surfpool against mainnet's DAMM v2 build** (`tests/e2e/pull.e2e.test.ts`), each pull made the way the owner's browser makes it and sent through Bench's relay:
            - After a deposit of 0.02 SOL and a holder's buy of 2 SOL, the pull paid the owner 2.0018 SOL; the rest was trading fees. The price was exactly the pool's minimum, the position was restarted, and the vault kept less than 0.001 token of dust. The same signed pull sent again was refused in Bench's simulation, and nothing was submitted. A second pull after another buy landed the same way.
            - Into an outsider's position (a holder had bought for 150 SOL, the outsider for 40 SOL): the drop sold exactly half the vault, the price stayed above the minimum and the restart stayed owed. Bench refused another pull before simulating or signing anything. The settle job left the restart alone twice; once holders had sold the price to within 0.1% of the vault of the minimum it sent `reseed`, which sold 0.02% of the vault for 0.001 SOL and landed exactly on the minimum. The owner's next pull paid that SOL out.
        - **[VERIFIED on devnet 2026-11-10** (`npm run pull:devnet`, through Bench's backend; signatures in `docs-index.md`, step 6)**]:** on the upgraded program, three tokens launched before the upgrade were pulled (TT 10, TT 17, and TT 12 with the 0.001 SOL minimum), each as one version 1 transaction of 1,208 bytes and about 160,000 compute units. Every SOL in the position went to the owner's wallet, which was empty before; the price landed exactly on the pool's minimum, and the position restarted with nothing left in the vault. A second pull of TT 10 after a buy landed the same way. Meteora's own SDK reads the pools the same way (`spike/scripts/17-check-pull.ts`).
        - **[VERIFIED on devnet 2026-11-10, the pull into outside liquidity and `reseed`:** with the template's 50 SOL the case takes about 61 SOL, so one token (TT 15) was launched under a 0.5 SOL template, which was set back to 50 SOL right after. A holder bought for 0.5 SOL; an outsider bought for 0.5 SOL and put those tokens, with SOL of their own, into a position. The owner's pull paid 1.384 SOL; the drop sold exactly half the vault and stopped at 2.43 times the minimum, so the restart stayed owed and Bench refused another pull. The settle job waited; once the holder had sold the price down it sent `reseed`, which sold 0.02% of the vault for 16,472 lamports and landed exactly on the minimum. The owner's next pull paid that out. The pull and `reseed` took the range from the pool while the settings named another template.**]**
5. **Same SOL → same price** holds across tokens until their first pull. After a pull, the new cycle uses only the unsold tokens over the same price range, so the price (and market cap) rises faster per SOL than in the first cycle. Accepted.
6. **No sell-out:** the price range has no practical top (see Presale and launch, step 3), so the position behaves like a constant-product curve and its last tokens can never actually be bought. There is always something left to restart with.

### Pull without warning (MUST hold)

Holders want to see a pull coming: anyone who knew in advance could sell first and take SOL that belongs to the owner. So pressing the button, the confirmation and the transaction MUST give nothing away until the pull has landed.

**Who could see it early.** Outsiders can't: Solana has no public mempool, and the pull is never broadcast (item 5). Before it lands, it passes only through the owner's browser, Turnkey (which signs it), Bench's backend (which submits it at once and holds the signed bytes in memory until it has landed or expired), Bench's RPC provider (which simulates it about a second before it is submitted; it lacks `bench_payer`'s signature then, so nobody can send it as it is), Jito, and the validator that produces the block. A dishonest validator is the one realistic way to front-run: it sees the pull in its own block and could put its own sell first. Items 5 and 7 make that unlikely; nothing on Solana can rule it out completely.

1. **Confirmation: the owner's passkey, checked on-chain.** Pull liquidity is the only action on Bench that needs a second factor. The owner approves it with a passkey registered for their wallet (`connections-and-approvals.md`, Wallet authority), and `withdraw_all` MUST verify that approval itself. So nobody can pull with the X account alone, not even by sending the transaction without Bench. The program needs no signature from Bench, so Bench can never block a pull. `withdraw_all` MUST:
    - require the owner's wallet signature as well (decided 2026-11-10): the passkey is a second factor on top of the X sign-in, not a replacement for it
    - check that the instruction directly before it is a secp256r1 check (Solana's P-256 precompile, which verifies passkey signatures; active on mainnet and devnet) of **exactly one** signature whose signature, public key and message all sit inside that same instruction (offsets' instruction index `0xFFFF`), as for the approval's Ed25519 check (see **Connections**). The precompile takes the signature as 64 bytes `r‖s` and accepts only low-S, so the browser converts WebAuthn's DER signature and normalizes S. It hashes the message itself.
    - check that the public key is one of the owner's registered pull keys
    - check that the signed message is WebAuthn's: `authenticatorData`, whose flags must show user presence and user verification, followed by `SHA-256(clientDataJSON)`. The program rebuilds `clientDataJSON` itself, from the challenge `SHA-256("bench-pull-v1" + program id + mint + pull counter + expires_at)` and Bench's origin (in the global settings). The browser only sends a format code:
        - standard: `{"type":"webauthn.get","challenge":…,"origin":…,"crossOrigin":false}`
        - the same with Chrome's extra member, which Chrome adds to one approval in five
        - anything else: the bytes after the challenge, which must still name Bench's origin. If such a format makes the pull too large, the browser asks for the approval again.

      This keeps the pull's size independent of the browser and proves the approval was made on Bench's site.
    - reject an `expires_at` in the past or more than 300 s ahead (the browser sets it about 2 minutes ahead), then increase the counter in the owner's `pull_keys` (the pull counter above, which key changes increase too; `connections-and-approvals.md`, Wallet authority), so an approval works only once
    - **Built 2026-11-10:** the check is the one the key changes use (`verify_registered_approval`), over `passkey::pull_challenge`. A recovery that has matured is applied first, so a replaced key can't approve. `withdraw_all`, the key changes and `presale_deposit` now also check the stack height, so they refuse a call from another program or from Bench's program itself (`NotTopLevel`); a test-only program that passes an instruction on through CPI (`anchor/programs/cpi_probe`, never deployed) shows all three refusing. As a version 1 transaction the pull has room for any clientDataJSON a browser produces: 1,208 of 4,096 bytes with a format code.
    - **[VERIFIED on devnet 2026-11-10, with Bench's own program and a real passkey in a browser** (`/dev/pull`; read back with `npm run pull:devnet -- --inspect`)**]:** the owner of TT 9, whose only pull key is a synced Windows Hello passkey, pulled: signature `aJQNpGwu9BDjwnpsGTEYx5hR5f2hizCPf723urXCRtPy5K9DuMvm3rDFdD9qChedP98UL4dxRtF1iVP1y22SL8f`. The browser sent the standard client data as a format code, the authenticator reported user presence and user verification, and the pull was 1,208 bytes and 158,229 compute units, the same size as with the software passkey of the scripts.
    - **[VERIFIED on devnet 2026-11-08** (`spike/scripts/13-pull-passkey.ts`, through a test program at the devnet program ID)**]:**
        - A real passkey (Windows Hello, synced) registered, then approved a pull that landed as one instruction: fee claim, removal, drop to `P_min`, restart, unwrap and fee split, at 121k CU.
        - Bad approvals were refused, each for its own reason: wrong challenge, other token, expired or too long, no user verification, unregistered key, client data from another site or not matching its format code, the check not directly before, two signatures, high-S, replay.
        - Size: 1,066 bytes as v0 with the shared lookup table. Bench's version is estimated at 1,103 of 1,232 bytes, whatever Chrome adds. Sending the client data in full instead, Chrome's extra member pushed a real pull to 1,236 bytes.
2. **No email, no code.** Nothing goes out before the pull: no code request, no email, no message to Bench's backend. The member's email is confirmed once at onboarding, never for a pull.
3. **Bench learns of the pull only when it submits it.**
    - The browser builds the pull transaction itself, from the pool data the token page already loads. The owner approves it with the passkey and signs it with their wallet.
    - The browser then sends the signed transaction. In one step, the backend checks that it contains exactly the owner's pull (with its passkey check) and a Jito tip, within a compute budget, adds `bench_payer`'s signature and submits it. The budget is part of a version 1 message, not an instruction: a ComputeBudget instruction does nothing there.
    - So there is no pending pull on the server. Nothing about it goes into the database, logs, error reports or analytics, and no dashboard, alert or admin tool at Bench, Turnkey's included, shows it.
    - While the owner confirms, nothing anyone else can see changes: no change on token pages, profiles, lists or APIs, no notification, nothing on-chain. Bench pages load no session recording, and analytics never record which button was pressed.
    - **Built 2026-11-10:**
        - **What the page keeps loaded** (`app/lib/pull/chain.ts`): the owner's token, its pool from the launch record, the pull keys with their counter, and a recent blockhash, read from the browser's RPC and refreshed in the background. With that, pressing the button asks nobody anything.
        - **The pull in the browser** (`app/lib/pull/client.ts`, `transactions.ts`): the passkey approves the challenge, the transaction is built with a fixed budget (300,000 compute units, 8 MiB of loaded account data) and no simulation, the wallet signs through the Turnkey session, and only then one request goes to Bench: `POST /api/pull/relay`. The config a page needs for this (program, `bench_payer`, origin, the tip) is public and loaded with the page (`GET /api/pull/config`).
        - **The relay** (`app/lib/server/pull-relay.ts`) takes the member from Bench's session and accepts only that member's own pull: a version 1 transaction with `bench_payer` as fee payer and a budget within its caps, holding exactly the passkey check (one signature, no accounts), `withdraw_all` identical byte for byte to the one Bench builds itself from the chain, and, where pulls go through Jito, one tip from `bench_payer` of at most 0.001 SOL to one of Jito's tip accounts with the `jitodontfront` marker. The signers must be `bench_payer` and the member's wallet, and the wallet's signature must verify. Then it simulates the pull, adds `bench_payer`'s signature and submits it, in that order. It answers when the pull has landed, landed and failed, or expired.
        - **Nothing is logged or stored.** Unlike Bench's other relays, the pull's route logs nothing at all, not even a refusal's code, and writes nothing to the database. The signed pull exists only in memory, for as long as the request runs (up to about a minute and a half). The rate limit (5 pulls per member in 10 minutes) is kept in memory too.
        - **The host's request log (decided 2026-11-10).** Whatever serves Bench records that a member's browser called `/api/pull/relay`, and when. That is accepted: who pulled and when is recorded, and becomes public with the pull itself. The entry is written while the request runs, so it can exist a few seconds before the pull has landed.
4. **One transaction, no preparation.** The pull is a single transaction: fees, liquidity, payout, price drop and restart. Nothing is sent on-chain before it: no account creation, no funding of the owner's wallet, no separate fee claim. Everything it needs already exists, or is created and closed inside it. `bench_payer` pays the fee.
5. **Sent privately.**
    - Only as a private Jito bundle, using Jito's protection against being bundled behind someone else's transaction (for example its `jitodontfront` marker). Never through a public RPC endpoint, and never from the browser.
    - Timed so that the block is produced by a validator that isn't known for front-running. The leader schedule is public, so the backend skips the slots of validators on sandwiching blocklists and on Bench's own list (item 7).
    - Simulation runs only on Bench's private RPC.
    - The transaction uses a recent blockhash. A bundle that doesn't land leaves no trace on-chain and expires within about a minute. Signed pulls are never stored; the owner confirms with the passkey again.
    - **[VERIFIED on mainnet 2026-11-10** (`spike/scripts/16-jito-private-path.ts`, with a stand-in: a 1-lamport transfer of a test wallet to itself; results in `spike/results/16-jito-private-path.json`)**]:**
        - **Jito takes version 1 transactions.** The stand-in, a version 1 transaction of 279 bytes naming a `jitodontfront` account and carrying its tip, was accepted by `sendBundle` as a bundle of one and landed (slot 467681425, signature `3nF7FwMaDCbzv9wvFyxDuzh1bHNGZu8viq3ADc3pDuy23Cux7as4CMwGmk8L4sLhJo5Yff34iZ7FqxQUSG58wxWX`), in a block whose leader runs Jito. So the pull is a version 1 transaction like every other Bench transaction, with no lookup table.
        - **A bundle that doesn't land leaves nothing on-chain.** One that couldn't succeed was accepted by `sendBundle`, then reported `Invalid`; its signature never appeared and the wallet's balance didn't change. The same stand-in as a version 0 transaction didn't land before its blockhash expired, also without a trace; why (most likely the tip auction) wasn't established.
        - **How the protection works** (Jito's documentation, read 2026-11-10): any account whose address starts with `jitodontfront`, added read-only to an instruction; it needn't exist. Jito's block engine then rejects a bundle unless that transaction is its first, so nobody can bundle a transaction ahead of it. It is enforced by the block engine only, and Jito states it isn't a guarantee. The tip (at least 1,000 lamports, to one of Jito's eight tip accounts) goes in the same transaction. Without an API key Jito allows one request a second per region.
        - **Leaders:** 388 of the next 400 slots had a leader running Jito, the longest gap being 4 slots (Jito's validator list against the leader schedule), so waiting for a suitable leader costs seconds at most.
        - **Cost:** 5,000 lamports of fee and the tip. Landed tips that hour: 10,000 lamports at the median, 56,907 at the 95th percentile; the stand-in landed with 20,000.
    - **Built 2026-11-10** (`app/lib/server/pull-submitter.ts`, `leader-filter.ts`, `validator-blocklist.ts`):
        - **Where Jito runs**, a pull leaves Bench only as a bundle of that one transaction, sent to Jito's block engine (`sendBundle`). No RPC is ever asked to send it. The same bytes are offered again every 3 seconds until the pull has landed or its blockhash has run out; Jito's limit of one request a second is respected, and two refusals without an acceptance end the attempt. Whether it landed is read from the chain, never from Jito's answer.
        - **The leader check:** before each offer the leaders of the next 12 slots (three leaders, about 5 seconds) are read from the leader schedule; while a listed validator is among them, nothing is sent. The list is a file in the repository, empty today, so today nothing waits.
        - **Where Jito doesn't run** (localnet and devnet) the pull goes through Bench's own RPC, without a tip, resent every 2 seconds. Which way a cluster's pulls go is a table in the code that must name every cluster (`PULL_PATHS`): mainnet's entry is the Jito path, and the relay accepts a tip exactly where pulls go through Jito.
        - **Tested** against a fake block engine and a fake RPC (landing, expiry, Jito busy or refusing, a listed leader, an RPC that stops answering), and through the plain path on Surfpool.
        - **[VERIFIED on mainnet 2026-11-10** (`scripts/jito-stand-in.ts`, the app's own code with a stand-in: one lamport from the test wallet to itself, carrying the tip and the marker as a pull carries them)**]:** handed to the submitter as the app wires it where Jito runs, the stand-in landed 1.7 seconds later (slot 467765143, signature `oUc3d3rqUpwzsyjzgWJf6X6nuKEjRMi1SutJi4w6f2ShgrPinKih2G4e1r2YG36vwNJGx3tQBH5JR6QSxuvraje`, 279 bytes, tip 20,000 lamports). The submitter read that from the chain, and the RPC was never asked to send. The leader check, given mainnet's leader schedule, held back while a listed validator led one of the next 12 slots and not otherwise. To run again before the first real pull, once mainnet is a cluster of the app.
    - **[VERIFY]** which sandwiching blocklists are maintained and in what form: a search on 2026-11-10 found none that is published and current. Until one is, the backend's list is Bench's own (item 7).
6. **What stays visible:** the pull itself, once it has landed, by design.
7. **Watch every pull.** After each pull, the indexer checks the same slot and the slots before it for sells that look like front-running. A validator whose block front-ran a pull goes on Bench's blocklist. A front-run in an earlier slot means the pull leaked somewhere else, and must be investigated.

## Fees (must implement)

Every buy and sell pays the pool's trading fee, set by DAMM v2's native **Fee Market Cap Scheduler** (parameters in `fee-schedule.md`). It applies to every trade, including trades through Jupiter and other aggregators. There is no fee logic in a Bench swap wrapper.

- **Rate:** 1.5% at the starting market cap, down 0.06% per tier as the market cap grows, to 0.36% from ~98,238 SOL market cap. The fee depends only on the current price versus the starting price, so after a pull it returns to 1.5%.
- **Paid in SOL:** the pool uses the `OnlyB` collect fee mode.
- **Split of every fee:** Meteora 20%, token owner 40%, Bench 40%. Meteora's share is taken by DAMM v2 directly; the remaining 80% accrues to the program-owned position and `claim_fees` splits it 50/50.

| Share | Of each fee | At 1.5% | At 0.36% |
|---|---|---|---|
| Meteora protocol fee | 20% | 0.30% | 0.072% |
| Token owner | 40% | 0.60% | 0.144% |
| Bench | 40% | 0.60% | 0.144% |

- **Bench's share (decided 2026-11-10):** it collects in an account of the program. A permissionless `sweep_treasury`, which Bench's backend sends, forwards it to the treasury address in the global settings (set by the admin; a multisig on mainnet). So a pull or a fee claim never pays an address outside the program for Bench, and an empty or wrong treasury wallet can't make one fail: Solana refuses a payment below the rent minimum into an account that holds no SOL.
    - **Built 2026-11-10:** `set_treasury` (admin) stores the address and brings `["bench_fees"]`, a System Program account without data, up to its rent minimum from the admin's wallet. The address may be a program address, as a multisig's vault is; only the zero address and `bench_fees` itself are refused. `sweep_treasury` sends everything above the rent minimum; it fails with the program's own errors when there is nothing to send, when the account passed isn't the treasury in the settings, or when the treasury would end up below its own rent minimum. 10,450 and 7,978 compute units.
    - **The backend (built 2026-11-10):** the admin sets the treasury with `scripts/set-treasury.ts`. The settle job reads what has collected and sends `sweep_treasury` once it is 0.05 SOL or more; below that it waits, and without a treasury it reports that the fees are waiting. On Surfpool it forwarded 1.1486 SOL, everything above the account's rent minimum, to a treasury that held nothing before.
    - **[VERIFIED on devnet 2026-11-10:** the treasury is set, and after four pulls `sweep_treasury` forwarded Bench's share, 203,998 lamports, to it to the lamport (signatures in `docs-index.md`, step 6).**]**
- **Fixed per pool:** the schedule is set at pool creation. Any change applies to new tokens only **[VERIFY whether fee parameters can be updated after creation]**.
- **"Trusted with"** (display, leaderboard) is the SOL in the owner's position, computed from the position's liquidity and the pool price. It is not used for fees.
- **Referral:** on trades made through Bench, pass Bench as the referral account; the referral share comes out of Meteora's protocol fee **[VERIFIED on devnet 2026-11-08: 20% of the protocol fee (4% of each fee), paid in SOL into Bench's WSOL account]**.

## Who pays transaction fees and rent (must implement)

Solana's network fees, not the trading fee above. **Rule:** Bench (`bench_payer`) pays whenever the member may hold no SOL at that moment, or funding the wallet first would warn others; the member pays for actions that spend their own SOL anyway. Whoever pays is the fee payer and signs last, on Bench's server, so Bench also sends what it pays for (simulated first, on its own RPC, resent where needed). The base fee is 5,000 lamports per signature, passkey and approval checks included; rent is the larger cost. **[VERIFIED on devnet 2026-11-09:** a pull-key registration (two signatures, one passkey check) paid 15,000 lamports, an addition (two and two) 20,000, a cancelled recovery (one and one) 10,000; the five key changes cost `bench_payer` 0.00185808 SOL in all, 0.00178308 of it the account's rent.**]**

| Action | Who pays | Why |
|---|---|---|
| Token creation (first connection) | Bench | The owner doesn't sign at all; most members hold no SOL then (Token creation, rule 4). 0.0192 SOL per token (measured on devnet 2026-11-09) |
| Pull-key registration and changes | Bench | At onboarding new members usually hold no SOL (`connections-and-approvals.md`, Wallet authority). About 0.0018 SOL of rent once per network member |
| Deposit | Bench | `bench_payer` signs anyway, since it pays the ticket rent (refunded when the ticket closes); the deposit amount stays exact. Measured on devnet 2026-11-09: 15,000 lamports (two signatures and the approval check) plus 0.00126 SOL of ticket rent the first time |
| Taking a deposit back | Bench (decided 2026-11-09) | The depositor may have put in all their SOL; closing the ticket refunds Bench's rent. Bench pays by policy, but the program doesn't require its signature, so Bench can't block a withdrawal (decided 2026-11-09). 10,000 lamports (measured on devnet 2026-11-09) |
| `close_sale` | Bench | Owners never hold tokens and may hold no SOL; Bench resends the durable-nonce transaction until it lands (Launch reliability, item 1). Bench pays by policy, but the program needs only the owner's signature, so Bench can't block a close. 10,000 lamports for the two signatures (measured on devnet 2026-11-10; 493 bytes with the nonce's advance). Bench prepares no close while `bench_payer` holds less than the launch needs (Launch reliability, item 8) |
| Launch, payout batches, `reseed` | Bench | Permissionless and run by Bench's backend; no member is there. Measured on devnet 2026-11-10: 0.0196 SOL per launch, all rent but the 5,000-lamport fee and a 10,000-lamport priority fee (0.0015 SOL of it is the payout vault's and comes back when the payouts complete), and 0.0015 SOL per depositor's token account; each paid ticket returns its 0.00126 SOL of rent. Close, launch and payout of a sale with one depositor cost 0.0184 SOL in all, with two depositors 0.0186 SOL. The priority fee rises until the transaction lands (Launch reliability, item 3). A `reseed` cost 10,000 lamports on devnet (2026-11-10; 85,323 compute units, 760 bytes): the fee and its first priority fee; a `sweep_treasury` cost the 5,000-lamport fee |
| Pull, plus its Jito tip | Bench | The owner's wallet may be empty, and funding it just before would be visible (Pull without warning, item 4). 15,000 lamports for the two signatures and the passkey check (measured on devnet 2026-11-10; 1,208 bytes), plus the tip where pulls go through Jito: 100,000 lamports by default, above the 95th percentile of landed tips measured on mainnet. The rent of the wrapped-SOL account is lent and comes back inside the pull |
| `claim_fees` | Bench (decided 2026-11-09) | An owner with an empty wallet couldn't otherwise claim their own fees |
| Trading (buy, sell) | The member (decided 2026-11-09) | They spend their own SOL anyway; Bench paying would subsidize bots and spam |
| Sending SOL out of the wallet | The member (decided 2026-11-09) | Same reason |

Bench's costs are bounded: tokens open only at a first connection (connections need invites), deposits need an approval, pull keys are for network members only, and every relayed transaction is rate-limited per member.

## Connections (must implement)

Connections are stored **off-chain only**, in Bench's database (Postgres): phase 1's tables, kept, with permanence now enforced by the database. Members' wallets are stored only encrypted, with a keyed hash for lookups. None of this is written on-chain. Connections are **mutual** (both people can deposit into each other's trusted sale) and **permanent**: they can never be removed. A connection gives access to the other person's trusted sale only while it's open. Connections can also be made after one or both sales are closed: then they show whose token it is and what that person invests in, for targeted buys on the market. Access logic, storage, the transition from phase 1 and the bypass check: `connections-and-approvals.md`.

Trusted-sale access is enforced with a **backend-signed approval**:

1. **Backend check:** before preparing a deposit, the backend confirms in the database that the buyer is a connection of the token's owner and not the owner, and it only ever approves the buyer's own Bench wallet (full list of checks: `connections-and-approvals.md`, Approval flow).
2. **Approval:** the backend signs the 121-byte message `"bench-approval-v1" + program id + buyer wallet + mint + expires_at` (about 10 minutes ahead) with the `approval_signer` key, and puts it in the transaction as an Ed25519 signature-check instruction directly before the deposit.
3. **On-chain verification:** `presale_deposit` MUST only run as a top-level instruction (not through another program). It MUST verify that the instruction directly before it is an Ed25519 check of **exactly one** signature whose signature, public key and message all sit inside that same Ed25519 instruction (otherwise a crafted transaction could make the check read other bytes); that the public key is `global.approval_signer`; and that the message matches this program, the depositing wallet and this mint, is not expired, and is not reused (each ticket's approval expiry only moves forward). It MUST also reject the owner's own wallet and require the `bench_payer` signature (Bench pays the ticket rent, refunded when the ticket closes).
4. **Key management:** `approval_signer` is stored in the program's global settings and can be rotated by the admin (`set_approval_signer`; deposits are refused while it's unset). The private key MUST live in a key-management service, never in an environment variable, a file or the database, and every environment MUST have its own key. A leaked key lets anyone deposit until it's rotated, but it can't move anyone's SOL or tokens. Exception (decided 2026-11-09): local development and devnet keep their approval keys in gitignored keypair files, as they do `bench_payer`'s; production refuses a file, and both keys move to the key-management service before go-live.
5. **Lifetime and reuse (built 2026-11-09):** `expires_at` is a signed 64-bit little-endian Unix time. The backend issues an approval about 10 minutes ahead, the program accepts at most 15 minutes (900 seconds) ahead, and each approval allows exactly one deposit: it must be newer than the last one the depositor's ticket used. The backend issues a fresh approval for every deposit, always newer than the ticket's last, so depositing again right after a withdrawal never waits.

Trade-off (accepted): users trust Bench's backend to approve exactly the owner's connections. In return the connection graph stays private and invitees need no wallet to be invited.

## Token creation and trusted sale opening (must implement)

The token number (`TT` + sign-up number) is assigned at sign-up, off-chain. The on-chain token is created **automatically** at the owner's **first connection**, and creating it **opens the trusted sale**. The owner doesn't sign or confirm anything. A person without connections has no on-chain token and cannot launch.

1. **Gate:** the backend creates the token as soon as the owner has at least one connection (every member has a wallet from sign-up), and the program requires the `bench_payer` signature, so a token can't appear any other way. One token per owner. The program keeps `bench_payer` in its global settings (`Global.bench_payer`, set and rotated by the admin with `set_bench_payer`); while it's unset (all zero), `create_token` refuses.
2. **No owner signature:** `create_token` is signed only by `bench_payer` and the new mint. The owner's wallet is an argument, not a signer: Bench created that wallet at sign-up and knows its address. The program accepts only a wallet as the owner: a System Program account without data, not `bench_payer`, and a point on the ed25519 curve, as every keypair's public key is (decided 2026-11-09). Program addresses are off the curve, so a PDA, such as another token's vault, can never become an owner. When two people connect, the backend opens the token of whichever of them doesn't have one yet, right away, and resends the transaction until it lands (idempotent: the token-state PDA allows one token per owner). Checks before and after creating it, and how the link between member and wallet stays hidden: `connections-and-approvals.md`, Opening tokens safely. Phase-1 members get theirs in one job at go-live (`connections-and-approvals.md`, Transition).
3. **Consent:** signing up is the consent. Bench's terms MUST say that a member's trusted sale opens at their first connection. Nothing goes live without the owner: closing the trusted sale needs their signature, and it's only possible once Bench has opened launches (see **Closing the trusted sale**, rule 6).
4. **Who pays:** Bench. `bench_payer` pays the rent and the transaction fee, so nobody needs SOL for their trusted sale to open. Measured on devnet 2026-11-08 (`spike/scripts/10-costs-and-pull-tx.ts`; mainnet rent is the same): 0.0163 SOL for the mint, metadata and vault, of which 0.01 SOL is Metaplex's protocol fee for the metadata. **Measured on devnet 2026-11-09** (8 tokens opened by the go-live job, after a rehearsal on a devnet fork): **0.0192302 SOL per token**, exactly the estimate. That's the rent of the six new accounts (token state 152 bytes, token number 41, mint 82, vault 165, sale vault 0, metadata 607; 5,080 lamports per byte plus 128 bytes of overhead each, the same on devnet and mainnet), Metaplex's 0.01 SOL fee and 10,000 lamports for the two signatures. `create_token` used 77,068–87,543 compute units on devnet (78,528–95,045 on the fork; the PDA bump searches vary) in a 722-byte version 1 transaction.
5. **What is created** (one transaction, Bench pays):
    - the mint: classic SPL Token, 6 decimals, no freeze authority
    - its Metaplex metadata, made unchangeable in the same transaction (`is_mutable = false`), so nobody, Bench included, can rename the token or swap its image
    - the full supply, minted into a program-owned token vault, then the mint authority revoked
    - the token state and the trusted-sale SOL vault

    Nothing launch-specific is created here, so a token that never launches costs Bench as little as possible.

    | Account | Address (seeds) | What it is |
    |---|---|---|
    | mint | a fresh keypair (rule 6) | Classic SPL Token, 6 decimals, no freeze authority; the token state is its mint authority until it's revoked in the same transaction |
    | token state | `["token_state", owner wallet]` | Owner, mint, number, sale phase (`Open` from creation), creation time, bumps, 64 reserved bytes for the trusted sale. 152 bytes; the mint sits at offset 40, so the token state can be found by mint |
    | token number | `["token_number", number as u32 little-endian]` | The mint that carries `TT <n>`. 41 bytes |
    | token vault | `["token_vault", mint]` | The SPL token account holding the full supply; its authority is the token state |
    | trusted-sale SOL vault | `["sale_vault", mint]` | A System Program account without data, topped up to the rent-exempt minimum (it may already hold SOL someone sent). Deposits and withdrawals are plain transfers; its balance minus the rent is the deposits |
    | metadata | Metaplex's `["metadata", Token Metadata program, mint]` | Unchangeable; its update authority is the token state, so no outside key holds it |

    **Token metadata** (no person, handle or wallet anywhere in it):
    - name `TT <n>` and symbol `TT<n>`, built by the program from the token number
    - description `Bench Trust Token (TT <n>)`, e.g. `Bench Trust Token (TT 31)`
    - image: one shared Bench image for every token, without a number (the name carries it), uploaded once to permanent storage before the first token. Its URI and SHA-256 are pinned in the code, and the backend checks the stored image against the hash before the first token. Until go-live, devnet and local chains use a placeholder (a plain square); mainnet refuses to create tokens until the final image is set (decided 2026-11-09).
    - `uri`: the token's own JSON file (name, symbol, description, link to the shared image), on Arweave through ArDrive's Turbo bundler, where files under 105 KiB upload free (decided 2026-11-09). The program accepts only `https://arweave.net/` followed by a 43-character Arweave id, so the link can never point to Bench's own server or anywhere else it could still be changed. Before creating the token, the backend uploads the JSON, reads it back from arweave.net, compares the bytes, and only then passes the link to `create_token`. A fresh upload can take minutes to appear at arweave.net (measured on devnet 2026-11-09: Turbo confirmed each upload at once and ArDrive's own gateway served it at once, but arweave.net took from no time to about 9 minutes), so the read-back waits up to 15 minutes, and the go-live job opens tokens in parallel so these waits overlap.
    - **Uploads:** signed with a dedicated uploader key per environment, never `bench_payer`'s; it needs no SOL and has no power on-chain. The Turbo SDK runs only in a separate `node` process per upload, in Node's permission sandbox: it reads only its own file and `node_modules`, can't write files, start processes or load native code, gets an empty environment and receives the key over stdin. Its answer isn't trusted: every upload is read back and compared (decided 2026-11-09; the SDK's reviewed advisories are in `scripts/reviewed-advisories.json`, and CI fails on any new one).
6. **Mint address:** the mint is a fresh keypair generated off-chain until its address sorts before WSOL (`token-order-requirement.md`). The program MUST reject a mint that doesn't. One token per owner is enforced by a token-state PDA seeded by the owner's wallet, and one token per number by a PDA seeded by the token number. The program builds the name `TT <n>` itself from that number. Token numbers run from 1 to 99,999,999, because Metaplex allows 10 characters for the symbol: `TT` plus 8 digits.
7. **Launch gate:** `close_sale` MUST require `presale_total > 0`, so a trusted sale can't be closed with 0 SOL (all preconditions: **Closing the trusted sale**, rule 2). Every deposit carries a Bench approval that checked the connection, so a deposit also proves a connection without putting connections on-chain.
8. **Launch costs:** Bench also pays the rent for the pool, position and vaults at launch (`bench_payer` sends the launch). This more expensive part is only created once real SOL has been deposited, which keeps the cost of fake accounts low.
9. **No pool front-running:** the mint exists long before launch, so the pool MUST be created through a **Bench-dedicated DAMM v2 dynamic config** whose `pool_creator_authority` is our program's PDA. Only our program can create a pool with that config. Dedicated configs are created by Meteora on request **[ASK METEORA]**.

## Access guarantees (must implement)

Before launch, the token can only be obtained through the trusted sale, and only Bench's program can create the token's pool.

1. **All tokens are locked in the program until launch.** The full supply is minted at token creation into a program-owned vault, and the mint authority is revoked immediately, so nobody can ever mint. Before launch, tokens can only leave the vault through `launch`, into the program-owned position. Nobody can buy, sell or pool the token before launch, because no tokens exist outside the program.
2. **Only connections can enter the trusted sale.** Every deposit needs a backend-signed approval bound to the buyer's wallet, the mint and an expiry (see Connections). An approval can't be reused or passed to another wallet.
3. **Only Bench can create a token.** `create_token` requires the `bench_payer` signature.
4. **Only Bench's program can create the token's pool.** The pool is created through a Bench-dedicated DAMM v2 dynamic config whose `pool_creator_authority` is the program PDA, so nobody can create that pool beforehand.
5. **No gap at launch.** Pool creation with the program-owned position, the anchor lock and the presale swap happen in one transaction. Public trading starts at the opening price set by the trusted sale.
6. **Program upgrades.** The program's upgrade authority MUST be a multisig. Whoever can upgrade the program could add another mint path.
7. **Copycat tokens.** Anyone can create a different token called "TT 31". The Bench UI and indexer MUST only show mints whose token state was created by Bench's program, and token pages show the mint address.
8. **Other liquidity (accepted limit).** Nobody can be technically stopped from adding liquidity after launch, but the model makes it a losing bet:
    - **Liquidity added to the Bench pool by others** is taken at a pull: the price-drop swap sells vault tokens into it (up to half the unsold tokens), and that SOL goes to the owner. The conversion happens inside the pull transaction, so outside LPs have no window to withdraw first.
    - **Outside LPs share the LP fees.** Anyone can add liquidity to the Bench pool and earn a pro-rata share of the 80% LP fees, which otherwise go 50/50 to the owner and Bench. They also keep their share of the pool's liquidity in the next cycle, so they collect part of new buyers' SOL after a restart. What deters them is the pull: it converts their SOL into tokens at falling prices. Measured on devnet 2026-11-08 (`spike/scripts/09-outside-liquidity.ts`): the pull sent most of an outsider's SOL to the owner, and its holdings were worth 83–87% less at the bottom. It still held 27–67% of the next cycle's liquidity (100% without the drop cap).
    - **Pools elsewhere** (Raydium, Orca, other DAMM v2 pools) can be created by anyone holding tokens. A pull doesn't touch them directly, but the price collapses and arbitrage drains them: arbitrageurs buy cheap tokens from the Bench pool (that SOL lands in the owner's new position) and sell them into the other pool until its price matches. Its funders are left holding near-worthless tokens.
    - Blocking other pools technically would require restricting transfers (transfer hooks or frozen accounts), which DAMM v2 doesn't support and which would trap holders.

## Template (must implement)

Every token uses the same template, so the same SOL in a token means the same price (until its first pull).

| Parameter | Value |
|---|---|
| Total supply | **21,000,000 tokens**, 6 decimals. Minted once at token creation; mint authority revoked immediately |
| Quote token | SOL (wrapped SOL mint) |
| Starting market cap (`M0`) | **50 SOL** |
| Starting price (`P_min`) | ≈ 0.00000238 SOL per token (50 SOL / 21M) |
| `sqrt_min_price` (DAMM v2, Q64.64) | 900,108,944,359,803,676 (token 6 decimals, SOL 9 decimals) **[VERIFIED on devnet 2026-11-08: the SDK's `getSqrtPriceFromPrice` and exact integer math agree]** |
| `sqrt_max_price` | DAMM v2 global maximum |
| Anchor slice | **1e-4 (0.01%) of the launch liquidity**, permanently locked at launch. Tuned on devnet 2026-11-08 (`spike/scripts/03-anchor-lock.ts`): even after the smallest launch (0.001 SOL) it holds ~98 lamports at a pull, so the price drop never depends on a 0-SOL swap; it keeps 2,100 tokens at `P_min` |
| Fee scheduler `sqrt_price_step_bps` | 22,803, derived from `M0` (formula in `fee-schedule.md`); recompute if `M0` changes |

**Curve (first cycle):** a constant-product curve with `M0` acting as a virtual SOL reserve.
- Market cap = `M0 × (1 + SOL_in_position / M0)²`
- Tokens bought with S SOL from the start = `supply × S / (M0 + S)`
- **Exact amounts (measured 2026-11-10 against the DAMM v2 program):**
    - `S` is the SOL that reaches the position: what a buyer pays minus the pool's trading fee. The presale buy starts at the starting price, so it pays 1.5% on its whole amount (`fee-schedule.md`, section 5, item 5).
    - The formulas above are for a range without a top. The pool's range ends at DAMM v2's maximum price, so a buy gets slightly more: `supply × S / (M0 + S × (1 − √P_min / √P_max))`. For `M0` = 50 SOL that is at most 1.1 parts in 10¹¹ more (236 base units on a 10,000 SOL presale). With it, every launch in the tests matches DAMM v2 to the base unit, for `M0` from 0.001 SOL to 97,000 SOL.

**Trusted sale of S SOL:**
- Depositors' share of supply = `S / (M0 + S)`
- Depositors' average entry market cap = `M0 + S`
- Public opening market cap = `(M0 + S)² / M0`
- Depositors' paper multiple at launch = `1 + S / M0` (only realizable against later buyers)

**Calibration:** `M0` lives in the program's global settings during the closed beta and MUST be frozen before the public mainnet launch. Changing it afterwards would split tokens into two price classes and break "same SOL → same price" across tokens.

- **Built 2026-11-10:** `M0` is the template's only free value.
    - `set_template` (admin) takes `M0` in lamports, `sqrt_min_price` and the fee scheduler's step. The program checks that both follow from `M0` (the largest whole numbers that satisfy their formulas) and refuses anything else, so the settings can't disagree with each other. It computes the launch position's liquidity itself: for `M0` = 50 SOL, 18,902,287,831,770,629,596,802,439,841,552, the SDK's number.
    - A template needs a fee step of at least 1, so `M0` must stay below the market cap where the fee reaches its floor (98,240 SOL).
    - `freeze_template` (admin) is one-way: afterwards `set_template` is refused for good.
    - `set_damm_config` (admin) sets Bench's dedicated config. The program accepts only an account of DAMM v2 that is a dynamic config and names the program's PDA `["damm_pool_creator"]` as its pool creator authority. DAMM v2 refuses to create a pool with a launch's own range and fees through a static config, so a config no launch could use is refused when it's set, not by the first launch.

**Transparency (must implement in the UI):**
- During the trusted sale, show live the projected opening market cap and the share of supply the trusted sale will hold.
- On the token page, show the share of supply bought in the trusted sale.

## Presale and launch (must implement)

The presale decides the token's opening price. More presale SOL means a higher opening price, following the same rule as normal buys: same SOL in → same price.

1. **Deposits** are SOL, held by a PDA of our program. Each depositor's amount is stored in a per-user ticket account. Every deposit MUST carry a valid Bench approval (see Connections) and be at least the technical minimum (see **Launch reliability**, item 7). The trusted sale is open to every connection of the owner.
    - **Built 2026-11-09:** deposits go to the token's sale vault `["sale_vault", mint]`. Each depositor has a ticket `["ticket", mint, depositor]` (121 bytes: depositor, mint, amount, the expiry of the last approval it used). The token state keeps `presale_total`, the lamports deposited and not taken back, and `depositors`, the tickets holding more than 0. A deposit adds to the ticket; several deposits are fine.
2. **No withdrawal before launch.** Presale funds MUST NOT be withdrawable by the creator before launch. The creator's only access to them is `withdraw_all` after launch. Depositors can take their own SOL back at any time until the owner closes the sale (`presale_withdraw`), so funds are never stuck if the owner doesn't close it. If a closed sale can't launch for 7 days, withdrawals reopen (see **Closing the trusted sale**, rule 5).
    - **Built 2026-11-09:** a withdrawal returns the depositor's whole deposit; only the depositor signs. Bench pays the fee by policy but can't block it: without Bench, the depositor sends it and pays their own fee (decided 2026-11-09). A depositor can deposit again right after, with no waiting (decided 2026-11-09).
    - The ticket closes, refunding its rent to `bench_payer`, once its last approval has expired. Until then it stays, empty, so that approval can't be used again, and a new deposit reuses it. `close_ticket` closes an empty ticket whose approval has expired; anyone can send it, and Bench's backend does.
3. **Launch is one atomic transaction** that runs right after the owner closes the trusted sale (rules, front-running protection and reliability: see **Closing the trusted sale**). The program MUST, in this order:
    1. create the pool through Bench's dedicated DAMM v2 config at the template starting price, with the program-owned, token-only position holding the full supply from the vault, and permanently lock its anchor slice. The pool's price range runs from the template starting price up to DAMM v2's **global maximum price** (effectively unlimited; costs almost no depth near the start) **[VERIFIED on devnet 2026-11-08: quotes follow the curve within 1e-11 up to u64::MAX lamports]**
    2. wrap the total presale SOL and swap it into the position

    The opening price is the price after step 2. The dedicated config prevents anyone else from creating the pool, and atomicity prevents anyone from buying between creating the pool (step 1) and the presale swap (step 2).
    - **Built 2026-11-10:** `launch` is one instruction that anyone can send. Its only argument is `rent_budget`: what the fee payer lends for DAMM v2's new accounts, of which the unused part comes back before the instruction ends. Nothing a caller passes changes the outcome. DAMM v2's pool creation has one `payer` that both pays the rent and signs the token transfers, so:
        - `["launch_payer", mint]`, a program address without data, is that payer. The token state approves it for the supply, and DAMM v2 pulls the tokens straight from the token vault.
        - The token state is the pool's `creator`, so it owns the position's NFT. The NFT's mint is the program address `["position_nft_mint", mint]`. So the pool, its vaults and the position all follow from the token's mint and Bench's config, and the launch needs one signature.
        - The presale is wrapped in `["launch_wsol", mint]`, which exists only inside the instruction. The swap takes exactly `presale_total`, never the sale vault's rent or lamports someone sent to it.
        - Everything is measured as a difference, so lamports or tokens sent to any of these addresses beforehand change nothing.
        - The program checks the result itself: the pool took the supply (at most 1,000 base units of rounding left in the vault), the swap used the presale and bought tokens. The swap's own minimum is 1 token unit, because nobody can trade between the pool's creation and the swap.
        - It writes the launch record, which also makes a second launch impossible.

    | Account | Address (seeds) | What it is |
    |---|---|---|
    | launch record | `["launch", mint]` | Created by `launch`: mint, pool, position, launch time, tokens bought, tickets left to pay, bumps, 64 reserved bytes. 191 bytes. The pull and fee claims will pin the pool and position against it |
    | payout vault | `["payout_vault", mint]` | The tokens the presale bought, until `payout` has handed them out; then it closes. Its authority is the token state |
    | position NFT mint | `["position_nft_mint", mint]` | The mint of the position's NFT (Token-2022, created by DAMM v2), signed for by the program |
    | launch payer | `["launch_payer", mint]` | A System Program account without data: DAMM v2's payer during the launch, empty before and after |
    | launch WSOL | `["launch_wsol", mint]` | The presale as wrapped SOL during the launch; closed before the instruction ends |
    | pool creator authority | `["damm_pool_creator"]` | The pool creator authority of Bench's DAMM v2 config. It only signs |

    The global settings gained the launch switch, the template (`M0`, `sqrt_min_price`, the launch liquidity, the fee step), its freeze and the config's address; the token state gained the close's time and the phases `Closed` and `Live`. All of it came out of reserved bytes, so accounts from before still load.
4. **Payout:** the tokens from the presale swap go to a program vault. Each depositor gets `user_deposit / total_deposits × tokens_bought`, floored, paid out after launch in permissionless batches (see **Launch reliability**, item 5). Bench pays for each depositor's token account; closing the ticket refunds its rent to `bench_payer`.
    - **Built 2026-11-10:** `payout` takes pairs of a ticket and a token account that belongs to the ticket's depositor. Any token account of theirs will do; Bench's backend uses the associated one and creates it in the same transaction.
        - Each depositor gets `floor(deposit × tokens_bought / presale_total)` and their ticket closes, its rent going to `bench_payer`.
        - A ticket that is closed or empty is skipped, and a ticket named twice is paid once, so a resent batch is harmless.
        - After the last ticket, what flooring left over (less than one base unit per depositor) goes to the token vault and the payout vault closes. A payout sent after that fails, because the vault is gone; the backend treats that as done.
        - The depositors' tokens wait in their own vault, so a pull can never count them as unsold.
    - **Limits per transaction (measured):** 28 depositors whose token accounts exist already (a transaction names at most 64 accounts), or 10 when each account is created in the same transaction (a transaction's instruction trace holds 64 entries and a creation takes 5). Solana keeps only 10,000 bytes of a transaction's logs, which cuts off the events of larger batches, so the backend reads accounts, never logs.
    - **Bench's backend (built 2026-11-10)** pays 8 depositors per transaction, each with the creation of their associated token account (idempotent, so an account that exists is no problem). A batch the cluster refuses is paid ticket by ticket: a depositor can make their own token account refuse a payout, and would otherwise hold up the other seven. Such a ticket stays unpaid until the depositor undoes it; the tokens wait in the payout vault.
5. **No presale cap.** With no practical top to the price range, any realistic presale fills completely. The launch MUST revert if the presale swap does not use the full presale SOL apart from rounding dust of a few lamports (a guard against misconfiguration). Dust stays in the vault and goes to the owner with the first `withdraw_all`. No refund path is needed.
    - **Built 2026-11-10:** the launch reverts if more than 10 lamports of the presale stay unused. In every test, from 0.001 SOL to 10,000 SOL, the swap used all of it.
6. **Disclosure at deposit time** (use this wording): "Your SOL is used to buy at launch. You can take it back until the owner closes the trusted sale. The creator can withdraw all SOL in the pool right after launch, which drops the price to near zero. You keep your tokens."

## Closing the trusted sale (must implement)

The trusted sale opens at the owner's first connection and has **no time limit**. It stays open until the owner closes it, possibly forever. Closing is possible once Bench has opened launches, a one-time switch for every token (rule 6). Closing it launches the token in two transactions: the owner's `close_sale` freezes the trusted sale, and `launch` follows automatically within seconds. For the owner it is one button and one signature.

### Rules
1. **No expiry.** The program has no deadline for the trusted-sale phase. Depositors can withdraw their own SOL at any time while it's open, so funds are never stuck.
2. **Only the owner closes it.** `close_sale` requires the owner's signature; `bench_payer` pays the fee. Preconditions: launches are open (rule 6), the sale is open, the owner has a registered pull key (`connections-and-approvals.md`, Wallet authority), and `presale_total > 0`.
3. **The close freezes the amount.** From the close on, deposits and trusted-sale withdrawals are rejected, so whatever is in the sale when the close executes is exactly what launches. There is no guard against last-second changes: the owner decides to close the sale, not to close it at a specific amount. Deposits and withdrawals that land before the close are included; later ones are rejected.
4. **Anyone can complete the launch.** `launch` needs no signature from the owner and only runs on a closed sale, exactly once; the phase then changes to live. Bench's backend sends it as soon as the close lands. If Bench is down, the owner or anyone else can send it.
5. **A stuck close lapses.** If the token hasn't launched 7 days after the close (only possible during an outage or a breaking Meteora change), the sale reopens: depositors can withdraw again, and the owner can close again later.
6. **Launches open once, for every token.** At go-live, trusted sales open and take deposits, but nobody can close one yet. The program's global settings hold a launch switch (`launches_open`), off at deployment. The admin multisig turns it on once (`open_launches`); no instruction can turn it off again, so Bench can't stop launches afterwards. From then on, every owner closes whenever they want, including owners whose trusted sale opens later. Deposits and withdrawals work as usual before the switch.

**Built 2026-11-10:**
- **`close_sale`** has one signer, the owner, and writes only the token state. `bench_payer` isn't one of its accounts: Bench pays the fee as the transaction's fee payer, and the owner (or anyone) could pay instead. It checks, in this order: launches are open, the sale is open, it holds more than 0 SOL. The owner's pull keys must exist. 8,996 compute units in a 386-byte version 1 transaction.
- **The lapse (rule 5) needs no transaction of its own.** From 7 days after the close, deposits, withdrawals and `close_sale` treat a sale that hasn't launched as open, and the first of them resets it. `launch` refuses a close that has lapsed, so the two never overlap: up to the last second of the 7 days the launch still runs.
- **`open_launches`** needs the DAMM v2 config and the template to be set, and is refused a second time. No other instruction touches the switch. On devnet it is on since 2026-11-10.

**Built 2026-11-10, the backend:**
- **The owner's close** (`app/lib/server/close-sale-relay.ts`; the nonce accounts and what happens to a signed close: Launch reliability, item 1):
    - `POST /api/close-sale/prepare` checks what the program will check (launches are open, the sale is open and holds deposits, the owner has a pull key) and that `bench_payer` can pay for the launch, so the owner reads a clear refusal before signing. It picks a free nonce account and builds the unsigned version 1 transaction: `AdvanceNonceAccount`, then `close_sale`, with `bench_payer` as the fee payer and the nonce's authority. It simulates it and reserves nothing. The request names nothing: a member can only close their own sale.
    - The owner signs once in their browser (`app/lib/close-sale/client.ts`).
    - `POST /api/close-sale/relay` trusts nothing from the prepare step. The message must be, byte for byte, the close Bench builds for the member's own wallet on one of its nonce accounts, within the budget, at the nonce's current value, with the member's valid signature. The relay simulates it as the member sent it, and only then does `bench_payer` sign. It claims the nonce account in `pending_closes` before the first send, then sends the same bytes every 2 seconds until they land.
    - After 45 seconds without a landing it answers "pending". The signed close stays in `pending_closes`, the settle job keeps sending it, and the owner's page asks again with the same transaction; no second signature. While a close of theirs is on its way, an owner can't start another.
    - Both routes take same-origin requests from network members only, are rate-limited per member, and log refusal codes only.
    - 9,146 compute units in a 493-byte version 1 transaction (measured on devnet 2026-11-10).
- **After the close** (`app/lib/server/launcher.ts`): the relay launches the token at once and answers with the launch's outcome; the depositors' payouts go on after the answer.
    - `launch` is sent by `bench_payer` alone, simulated first and resent until it lands. Then the launcher reads the launch back from the chain against the template: the token state, the launch record, the pool (pair, range, liquidity, anchor, fee schedule, creator), the position and its NFT, the tokens bought and the pool's SOL. A launch that reads back wrong is reported, and its depositors are paid all the same: the tokens are theirs.
    - A token that is live already counts as launched, whoever sent the launch.
    - Everything is decided from the chain's state, never from a transaction's logs.
- **The settle job** (`npm run settle-sales`) finishes whatever a close's own follow-up left, in this order: it sends the pending closes again, launches every closed sale (the oldest close first), pays out every live token that still has unpaid tickets, and closes empty tickets whose approval has expired.
    - `-- --dry-run` sends nothing: it lists what a run would do, simulates each launch and compares the cost with `bench_payer`'s balance. `-- --run --max-sol <SOL>` does it, and stops before `bench_payer` would have spent more than the cap.
    - One token's failure doesn't hold up the others. A failure the next token would meet too (the payer short, the RPC not answering) stops the run.
    - It can run next to the relay's own follow-up: both go by the chain's state. It prints counts only.
    - Not scheduled yet: it has to run regularly before go-live (`docs-index.md`, step 5).
- **Tested** end to end on Surfpool against the real DAMM v2 program (`tests/e2e/close-and-launch.e2e.test.ts`): a close through prepare and relay; a close that doesn't reach the cluster at first and is sent again until it lands; a close that another one got ahead of; the launch, its read-back and the payouts through the launcher, through the relay's follow-up and through the settle job.
- **Verified on devnet 2026-11-10** with generated members (`npm run close-and-launch:devnet`; signatures in `docs-index.md`, step 5): launches opened, then two sales closed through prepare and the relay and launched and paid out by the launcher (one depositor, and two). A third, holding the 0.001 SOL minimum, was closed only; the settle job launched it and paid it out. Every read-back matched the template.

### No front-running (MUST hold)
1. **Nothing to trade before launch.** No tokens exist outside the program before launch, so nobody can buy, sell or provide liquidity early. This also makes the seconds between the close and the launch harmless.
2. **Nobody else can create the pool.** Only our program's PDA can create pools with Bench's dedicated DAMM v2 config, and the program only does so inside `launch` **[VERIFIED on devnet 2026-11-08: other signers are refused; the PDA creates pools through a test program at the devnet program ID]**.
3. **Pool creation and the presale buy are inseparable.** Creating the pool with the program-owned token-only position and the presale swap MUST happen in the **same instruction** of our program. No transaction can contain one without the other, so nobody can trade in between, and nothing can be inserted between them within a block **[VERIFIED on devnet 2026-11-08 with a test program: pool creation through the config, presale swap and anchor lock as CPIs of one instruction, 983 bytes with the shared lookup table]**.
4. **Public trading starts at the opening price.** The pool opens for trading immediately, but only after the presale swap has moved the price. Anyone buying right after the launch, bots included, pays the curve price at the opening market cap and gets no advantage over the trusted sale.
5. **If the launch is too large for one transaction:** only item 3 must stay together. The anchor lock may move to a follow-up transaction; `withdraw_all` is only allowed once it's done. **Not needed (built 2026-11-10):** pool creation, anchor lock and presale buy are one instruction (Launch reliability, item 5).
6. **No blocking the launch:** a third party sending lamports to the pool's future addresses must not make pool creation fail **[VERIFIED on devnet 2026-11-08 for a customizable pool and for a pool through Bench's devnet config: pre-funding all six future addresses didn't block creation]**.

### Launch reliability (MUST hold)

Goal: pressing "Close trusted sale" always launches the token. The only intended way for it not to launch is a trusted sale that is empty at that moment.

1. **The owner signs one small transaction, once.** `close_sale` only touches the token state, so it lands easily. It uses a durable nonce (Solana's native mechanism for transactions that don't expire; Bench keeps a pool of nonce accounts), so Bench's backend can resend the same signed transaction until it lands. The owner never signs twice because of congestion. The owner signs with their Turnkey wallet after signing in with X; no passkey is needed, since only the pull needs one. Turnkey's `signTransaction` adds only the owner's signature and leaves the transaction unchanged: the nonce stays in the blockhash field, and the empty slot is left for `bench_payer`, which signs the identical message afterwards (settled 2026-11-08; confirmed by the Turnkey team 2026-11-09). The owner's wallet, passed as `signWith`, must be a required signer of the transaction, or Turnkey adds no signature (`connections-and-approvals.md`, Wallet authority). Backup path: sign the message bytes with Turnkey's raw-payload signing (Ed25519, `HASH_FUNCTION_NOT_APPLICABLE`).
    - **Built 2026-11-10:** Bench's nonce accounts are derived, not stored: account `i` is `createAccountWithSeed(bench_payer, "close-nonce-<i>")`, with `bench_payer` as its nonce authority, up to 32 (`scripts/create-close-nonces.ts` creates them). A nonce account carries one unlanded close at a time; the relay claims it with a row in `pending_closes` before the first send (`connections-and-approvals.md`, Storage).
    - **A signed close stays valid until its nonce advances.** So `bench_payer` signs only a close that just passed simulation, the signed bytes leave the server only to be sent, and a row goes only when its close can never land again: its signature is confirmed, or its nonce has moved on.
2. **The launch can't fail on business rules.** The close already checked `presale_total > 0` and froze the sale, so last-second deposits or withdrawals can't affect the launch.
3. **Unlimited retries without the owner.** Because `launch` needs no owner signature, the backend rebuilds it with a fresh blockhash and a higher priority fee on every retry until it lands.
    - **Built 2026-11-10:** the priority fee is a total per transaction, stated in the version 1 message. A launch starts at 10,000 lamports and doubles with each new blockhash, up to 0.001 SOL; a payout batch starts at 5,000 lamports and stops at 0.0002 SOL. One attempt lasts up to 10 minutes; after that the settle job tries again (Closing the trusted sale).
4. **Idempotent.** A resent close or launch that arrives after the first one landed fails harmlessly ("already closed", "already live"), and the backend treats that as success.
    - **Built 2026-11-10:** the relay answers "closed" for a sale that is closed or live already, and the launcher "already live". A signed close that another close got ahead of is still sent until the program has refused it. That uses up its nonce: forgotten instead, it would stay valid and could close the sale once more after a lapse.
5. **Constant-size launch.** `launch` MUST NOT read or write depositor tickets. Its cost is the same with 1 or 10,000 depositors; token distribution to depositors happens afterwards in separate, permissionless batches. The launch is a version 1 transaction with every account inline and no address lookup table (decided 2026-11-09): version 1 transactions can't use one and, at up to 4,096 bytes, don't need one.
    - **Measured 2026-11-10** (in the program's tests against mainnet's DAMM v2 build, on a devnet fork and on devnet): 991 bytes with 26 accounts and one signature, 999 with a priority fee; 183,000–202,000 compute units, 216,000 when someone pre-funded all ten future addresses.
    - **The tight limit is the instruction trace:** a transaction may run 64 instructions, calls into other programs included. The launch uses 38, and 50 with all ten future addresses pre-funded (a pre-funded address costs up to two more), so pre-funding can't block it (No front-running, item 6).
6. **Simulate first.** The backend simulates the close before the owner signs, and the launch before sending it, and fixes any problem first (for example, topping up `bench_payer`).
    - **Built 2026-11-10:** prepare simulates the unsigned close; the relay simulates it again with the owner's signature on it, and only then does `bench_payer` sign. The launcher simulates every launch and every payout batch before sending it, and the settle job's dry run simulates each launch that is due.
7. **No dust failures.** Each single deposit must be at least a technical minimum of **0.001 SOL**, so the presale swap always produces tokens. This isn't a trust threshold; it only rules out amounts too small to swap.
8. **Bench's payer never runs dry.** Monitor the `bench_payer` balance and top it up automatically; it pays the close fee, the launch rent, and the fee and Jito tip of every pull.
    - **Built 2026-11-10:** before a launch is sent, `bench_payer` must hold 0.07 SOL: the 0.05 SOL it lends for DAMM v2's rent, of which the unused part comes back in the same instruction, and the 0.02 SOL the launch costs. Bench prepares and relays a close only while the payer holds that and the close's fee, so a close that goes through doesn't leave its launch waiting for SOL. The settle job never spends more than its `--max-sol`. The monitoring and the automatic top-up aren't built yet.
9. **Catch external changes early.** A scheduled test runs the close and launch against the live DAMM v2 program and Bench's config on a mainnet fork, so a Meteora upgrade or config change is noticed before an owner presses the button.

**Remaining cases where the button doesn't launch:**
- Launches aren't open yet (rule 6): the button isn't offered, and a close would be rejected.
- The trusted sale is empty when the close executes (every depositor withdrew just before). The close is rejected and nothing changes; the owner can close again once there are deposits.
- External outages: Solana halts, or Meteora pauses or changes its program. The close and the launch keep being resent and land once things recover. If the launch can't happen within 7 days, the close lapses (rule 5).

## Known limit (accepted)

Nothing on-chain can stop a creator from buying early with a second wallet, or joining the presale anonymously, and selling later like any holder. Solana has no identity layer.

Required mitigations:

- **Disclosure:** state the rule ("the creator receives only SOL, from a full withdrawal or from fees") and be honest that alt wallets can't be fully excluded.
- **Monitoring:** the indexer flags wallets funded from the creator's wallet. Not proof, but it makes the pattern visible.
- **Verified creators:** the platform knows who they are, which deters abuse.

## Consequences

- **No mint-and-drain.** The creator never has tokens, so they can't mint and sell into outside SOL liquidity. Outside liquidity stays unattractive anyway: once the main liquidity is pulled, the token has no value.
- **Disclosure text shown to buyers** (use this wording): "The creator can withdraw all SOL in the pool at once, which drops the price to near zero, and can claim trading fees in SOL. The creator holds no tokens, and nobody can mint new tokens."
