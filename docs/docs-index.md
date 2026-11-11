# Bench Design Docs: Index

> **Status: design decided.** Still open: devnet checks marked **[VERIFY]**, questions for Meteora marked **[ASK METEORA]**, one for Jito marked **[ASK JITO]** (`creator-withdrawal-model.md`, Pull without warning 7), the questions for Birdeye in `decisions/charts-and-market-data.md`, and one design decision marked **[DECIDE]**: whether a restart that is kept waiting is accepted (`creator-withdrawal-model.md`, Pull and restart 4).
>
> **Source of truth:** `creator-withdrawal-model.md`. If code and docs disagree, the docs win; ask before deviating.

## Files

| File | Covers | Status |
|---|---|---|
| `README__Bench.md` | Product: tokens, trusted sale, fees, connections, screens | Decided |
| `creator-withdrawal-model.md` | **Main on-chain spec:** rules, pull and restart, fees, connections, template, presale and launch | Decided. Build from this |
| `connections-and-approvals.md` | What a connection gives (trusted-sale access, targeted buys), storage in phase 1's database, transition from phase 1, approval flow, bypass check, wallet authority | Decided |
| `fee-schedule.md` | DAMM v2 Fee Market Cap Scheduler: parameters, tiers, split | Decided |
| `token-order-requirement.md` | Token A/B ordering against WSOL; mint address grinding | Decided |
| `damm-v2.md` | How Bench uses Meteora DAMM v2: features, pull and restart mapping, custom logic list, devnet checklist | Decided |

`decisions/` holds records of why things were chosen (`decisions/amm-options.md`, `decisions/charts-and-market-data.md`). Don't build from them.

## Key decisions at a glance

Details and exact values live in the files above.

| Topic | Decision |
|---|---|
| AMM | Meteora DAMM v2, concentrated range from the start price to the global maximum |
| Quote token | SOL (wrapped SOL mint) |
| Supply | 21,000,000, 6 decimals, fixed; minted into the program vault at token creation, mint authority revoked immediately |
| Token metadata | Classic SPL Token with Metaplex metadata, unchangeable after creation: name `TT <n>`, symbol `TT<n>`, description `Bench Trust Token (TT <n>)`, one shared image; JSON on permanent storage |
| Starting market cap | 50 SOL, same for every token |
| Owner | Never holds tokens; earns only via `withdraw_all` (all SOL) and `claim_fees` |
| Position | Owned by a program PDA; tiny permanently locked anchor slice |
| Pull | One transaction: claim fees, remove all unlocked liquidity, pay all SOL to the owner, best-effort price drop, restart with unsold tokens (permissionless `reseed` if needed; no further pull until it has run). The only action that needs a second factor: the owner's passkey, checked on-chain by `withdraw_all` (secp256r1), so an X account alone can't pull and Bench can't block a pull. Nothing visible until it lands: built and signed in the browser, Bench sees it only when submitting, sent as a private Jito bundle timed to a trusted validator, no preparation |
| Fees | 1.5% falling to 0.36% with market cap (native scheduler); 20% Meteora, 40% owner, 40% Bench; paid in SOL; applies to every trade. The owner claims theirs with `claim_fees`. Bench collects its half at any time with `collect_fees`, without the owner, whose half then waits for their next claim or pull. Bench's share is forwarded to its treasury (a multisig on mainnet) |
| Token creation | Automatic at the owner's first connection, with no signature from the owner; it opens the trusted sale; Bench pays. Phase-1 members with connections get theirs in one job at go-live (phase 1's database stays live until then). Closing the trusted sale needs > 0 SOL in it |
| Trusted sale | Connections only, via backend-signed approvals; no time limit; closed manually by the owner with one signature once Bench has opened launches (a one-time, irreversible switch for every token), which freezes the amount; a permissionless launch follows automatically, with pool creation and the presale buy in one instruction; depositors can withdraw until the close (and again if a launch is stuck 7 days after the close), the owner can't; minimum deposit 0.001 SOL |
| Connections | Mutual and permanent; give access to each other's trusted sales while they're open. Connections always see whose token it is and what the other invests in; they can be made any time, and after a close that's what they give (targeted buys on the market). Stored in phase 1's Postgres tables (invites to X account ids, one row per pair, wallets encrypted), with permanence enforced by the database. Approvals only for the member's own Bench wallet, signed with a key in a key-management service |
| Sign-up | Open to any X account. Only network members (at least one invitation received, or founders by X account id) can use the Connections page: see, accept and send invitations |
| Wallets | The Turnkey wallet each member gets at sign-up (phase-1 members already have one); X sign-in signs everything except the pull, through a 30-day signing session in the member's browser (one device at a time). The pull also needs a passkey, registered on-chain as the wallet's pull key (network members, at onboarding or the first phase-2 sign-in) and checked by the program |
| Fee payer | Bench pays fees and rent wherever the member may hold no SOL or funding the wallet would warn others (token creation, pull keys, deposits and taking them back, close, launch, payouts, pull, claims); members pay for trades and sending SOL out (`creator-withdrawal-model.md`, Who pays) |
| "Trusted with" | SOL in the owner's position: its liquidity at the pool's price, measured from the pool's minimum. Display only |
| Charts and market data | The chart is Birdeye's embedded widget, pinned to the token's own pool (mainnet only), light or dark as the site is. Price, market cap and "trusted with" are read from the chain and given in dollars and in SOL, dollars by default; the SOL/USD rate comes from Birdeye's API. A pull is shown in lists, not on the chart. Bench follows no swaps and keeps no candles (`decisions/charts-and-market-data.md`) |

## Suggested build order

1. **Devnet spike first:** verify the checklists in `damm-v2.md` (section 4) and `fee-schedule.md` (section 5) with scripts before writing the program. Most important: the anchor and price drop after a pull, precision at the global maximum price, the fee scheduler's maximum expiration, that a passkey approval can be checked on-chain inside the pull transaction (secp256r1) and the pull still fits one transaction (**verified on devnet 2026-11-08**, `spike/scripts/13-pull-passkey.ts`), and that the pull's private submission works (Jito bundle, validator selection; Jito runs only on mainnet and testnet, so this check runs on mainnet with a stand-in transaction). The Turnkey points (signing `close_sale` with a durable nonce, reading the X account behind each wallet) are settled (`creator-withdrawal-model.md`, Launch reliability; `connections-and-approvals.md`, Opening tokens safely). Until Bench's dedicated DAMM v2 configs exist (Meteora creates them on request, for devnet and mainnet, with the program's PDA as pool creator authority), test with a customizable pool.
2. **Database and wallets:** start from phase 1's `packages/db` (schema and migrations) and `wallet-crypto.ts`; don't recreate the schema. Add the permanence rules and passkey registration as pull keys (`connections-and-approvals.md`, Storage and Wallet authority).
    - **Done 2026-11-09:**
        - Phase 1's database with the permanence rules and the `bench_app` role.
        - The `bench` program with pull keys, on devnet at the devnet program ID, upgraded from the spike.
        - Bench's relay for pull-key transactions, and a dev page.
        - The key lifecycle, verified on devnet with a real passkey (`connections-and-approvals.md`, Wallet authority).
        - Sign-in with X and browser signing through Turnkey: the browser's 30-day signing session, the cross-check with Turnkey's record, and the relay taking the member from the session (`connections-and-approvals.md`, Wallet authority, item 1). Built and tested against a fake Turnkey organization, and verified 2026-11-09 in a browser with Windows Hello on Surfpool and devnet; the real organization is first used, and checked with one account, at go-live.
    - **Deferred:**
        - The recovery-started email.
        - Production storage for `bench_payer`.
        - The stack-height check, in step 6.
3. **Token creation**, automatic at the owner's first connection (no owner signature), plus the one-time go-live job for phase-1 members, with every check in `connections-and-approvals.md` (Transition, Opening tokens safely): mint address grinding, mint (classic SPL Token) with unchangeable Metaplex metadata (JSON and the shared image on permanent storage), full supply into the program vault, mint authority revoked, token state, trusted-sale vault; Bench pays.
    - **Built 2026-11-09:**
        - `create_token` and `set_bench_payer` in the `bench` program (`creator-withdrawal-model.md`, Token creation).
        - Metadata on Arweave through Turbo, with the SDK in a sandboxed worker.
        - The check with Turnkey without a sign-in, the opener with its read-back, the hook for the accept path, the go-live job (`npm run open-tokens`, also the catch-up run) and a dev trigger (`npm run dev:connect`).
        - Tested in LiteSVM, in unit and database tests, end to end on Surfpool, and rehearsed on a devnet fork with generated members: the upgrade over devnet's settings, the dry run, a run that opened 8 tokens, and the hook.
        - **Verified on devnet 2026-11-09:**
            - The upgrade: extended by 65,536 bytes; signature `3vH1mziEtLEmSq9Buz9Tb9SyEePwPfqS7fyyNUGpvAqZ7EzCM6CEPyE5o5oL3MxPxj2b1bbH1if9p9ZpHtpUZbGJ`; the deployed bytes match the build.
            - `set_bench_payer` over the existing settings: signature `25AxdCYmbRMx9RNDYFuWHKPkKqBjHKyQPrZxLWnuwRKS8bg69cd9TV9bjEe4pYDWXHZ9jZjqvArtaNWzf2AQmviN`.
            - The placeholder image on Arweave.
            - The go-live job with 8 generated members and real Arweave, then the hook for a ninth.
            - 9 tokens, 0.0192302 SOL each. TT 10 (mint `9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy`) and TT 18 (mint `849cCUWpMxtXhBiBCpUfCg1jV8wcQ8ocoaBWDPvsR4y`) checked on-chain and on Arweave: name, symbol, unchangeable metadata, JSON and image.
    - **Deferred:**
        - The Connections page's accept path, which calls the hook.
        - Scheduling the catch-up run, and monitoring `bench_payer`.
        - The final token image, before mainnet's first token.
        - The production dry run and the one-account check with the real Turnkey organization, both at go-live.
        - Production key storage for `bench_payer` and the uploader key.
4. **Trusted sale:** access per connection and approvals (`connections-and-approvals.md`, What a connection gives and Approval flow), tickets, deposit/withdraw, technical minimum per deposit.
    - **Built 2026-11-09:**
        - The program: `presale_deposit` with the on-chain approval check, `presale_withdraw` (only the depositor signs, so Bench can't block it), `close_ticket`, and `set_approval_signer` (`creator-withdrawal-model.md`, Connections and Presale and launch).
        - The backend: the approval checks, the approval key, and the prepare and relay endpoints with the browser helper (`connections-and-approvals.md`, Approval flow).
        - Tests: LiteSVM, unit and database tests, and end to end on Surfpool.
    - **Verified on devnet 2026-11-09:**
        - The upgrade: extended by 73,728 bytes; signature `2UJ6nJ8bA3pzvC8vVZXxFANqn43E2XtAXR5SaBpdKD8kXfeAnAX5YZPVfhtaRBpff41dX64eTWRRrzwpWausW2kx`.
        - `set_approval_signer` over the existing settings: signature `5q3B3GyJsXnBwgnpQjwfJuW56mcCxeJVTaWACa8cxdyC4Z7WxmmGM8MVkLo5kEDNDknNvMHphzoQPnZsBHfQdaW1`.
        - Generated members (`npm run trusted-sale:devnet`): 7 deposits, 2 withdrawals, a deposit again right after a withdrawal, and a refusal for a member who wasn't connected.
        - Ten minutes later, `close_ticket` closed the ticket left empty by a withdrawal. Its rent came back to `bench_payer`: signature `2gCXRmhZCAQDtMkeubTZe9p39Lv6YmZhPFbhJb7jDb8dge94MwgaFfsRJLzWvA4LBFD1kSfpVGWVeyiEc9r7vfJG`, 6,117 compute units.
        - Deposits used 19,029–25,029 compute units in a 763-byte version 1 transaction (15,000 lamports); withdrawals 13,580 (453 bytes, 10,000 lamports).
    - **Deferred:**
        - The key-management signer for the approval key (with `bench_payer`'s, before go-live).
        - A test that `presale_deposit` refuses a CPI call (step 6, with the stack-height check).
        - The deposit UI (step 9).
5. **Close and launch:** Bench's one-time launch switch; the owner's `close_sale` (small, signed once with a durable nonce, needs the switch and a registered pull key, freezes the amount), then the permissionless `launch`: pool via the dedicated config with the program-owned position, anchor lock and presale swap, atomic and constant-size, retried by the backend until it lands; a close lapses if the launch is stuck for 7 days. Then token distribution to depositors in batches.
    - **Built 2026-11-10, the program:**
        - The launch settings: `set_damm_config`, `set_template`, `freeze_template` and `open_launches` (`creator-withdrawal-model.md`, Template and Closing the trusted sale).
        - `close_sale` with its lapse, `launch` and `payout` (`creator-withdrawal-model.md`, Presale and launch and Closing the trusted sale; `damm-v2.md`, section 2).
        - Tests in LiteSVM against the real DAMM v2 program (mainnet's build, kept as a fixture): 178 in all.
        - Scripts: one per launch setting for the admin, and `npm run close-and-launch:devnet`, which closes, launches and pays out with generated members and reads everything back.
    - **Rehearsed on a devnet fork 2026-11-10** (a local chain forking devnet): the upgrade, the settings, a close refused while launches are closed, then on the fork only the switch and three launches with their payouts (one depositor, two, and the 0.001 SOL minimum). Every read-back matched the template.
    - **Built 2026-11-10, the backend:**
        - The owner's close: Bench's durable nonce accounts, the `pending_closes` table (migration `0008`), and the prepare and relay endpoints with the browser helper (`creator-withdrawal-model.md`, Closing the trusted sale and Launch reliability; `connections-and-approvals.md`, Storage).
        - The launcher: the launch with its read-back against the template, and the payouts, sent by `bench_payer` with a priority fee that rises until they land.
        - The settle job (`npm run settle-sales`), which finishes whatever a close's own follow-up left.
        - Tests: unit and database tests, and end to end on Surfpool through the relay, the launcher and the settle job, against the real DAMM v2 program.
    - **Rehearsed on a devnet fork 2026-11-10, through the backend:** the nonce accounts; a close through prepare and relay, then the launch and the payout through the launcher, every read-back matching; two more sales closed only, then launched and paid out by the settle job.
    - **Verified on devnet 2026-11-10:**
        - The upgrade: extended by 196,608 bytes (signature `2qqoZFs5uuvrcqThZ3F7gZoVEjdhvXV7sU17UBf9aGaYDjvGapSgR8QpzpGNQTRx4q4naL5cjJpg5XLzp89Ar7yE`), then upgraded (signature `aCBJ1knciXucjm3SuhXeu6BxCoptsHyn1Vk4AWPace5MHt2iHuVuMVzVoMBf2AVA8iocygKrmoR8qSt5EDmMp4U`); the deployed bytes match the build.
        - `set_damm_config` over the existing settings: signature `2coU9Po53pNr7fq9iGeZYM75gYcAzBr8zm4HHDVRSLajFPqPHiZLpa3y9d7v49j3kidjiDgVyhgytNRQAvY7UNs1`. `set_template` with `M0` = 50 SOL: signature `HeqkMxxVx1WbGTKkLnbrAmk5Tj6Nfi8CewCzqrNa4dghagKruxNs386WQaLN1R9u1FjnWCbZ8nHBs5kCborSyBe`. The template isn't frozen.
        - A generated owner's pull key, registered with a software passkey (signature `2bvFETsm6UM3ypxGAZe3zXKrFfbz3YGNZj2b1Yt8a9xUDFaMjKkAprB3znCJMA9L7USYWaqQm9UYGjAA1fCAviYC`).
        - Bench's four close nonce accounts (`scripts/create-close-nonces.ts`, 0.0042 SOL): the first is `2Bk3EXWTH6fupaimW9QKd2aqcH8A7kwnqJn87UqPstYG`, created with signature `EBJJPFS5KEtxp8Bk8H5kzk4AfQf3AvHJpvgwQmfb7vzMnmuQqptB9iVqoDZy8vMtWXvDo3yyEQ3knS1eXrSXP5g`.
        - Before the switch, a close was refused: by the program with `LaunchesNotOpen` (simulated) and by Bench's prepare with `launches_not_open`. The settle job's dry run found nothing to do.
        - The switch: `open_launches`, signature `5FQNdneEDa31thQfyr7PSQVBR43rY4jbvdDpPaRa5JVZCA4zEdM2Ch1oM3KW6h6VZ5XwgWhXGcxFUjSBXdaN4gzv`. It can't be turned off again, so on devnet every owner can close from now on.
        - Three launches with generated members, through the backend (`npm run close-and-launch:devnet`). Each owner's close went through prepare and the relay, on a durable nonce:
            - TT 10, one depositor with 0.003 SOL: close `5rRnS6PwN96N2J6TXViozy7SefgnpXgjYqXNJGkTHUnjmurPCgXmkiWLgh6i7Py7LQndAtp39kwVM3XqQaMUkzV5`, launch `5uw6jzAYGpNnSpest84MHyRoVFKzTpqM5ooy96Y8SZrJb9tHVE9yp1x4FyLbrVNKfUQT3tNqDydMDxSqhLJszZhE`, payout `2zptKqaX4cnD9b3fA4n7KLFfXGEJTqa8NHRKaNiUcnSXFEVySpr5VgFt3mWHSfuGo89FaoiaAH857qSWzGywxj57`.
            - TT 17, two depositors with 0.02 SOL: close `2HZ1ecaCSVST4Q5dX1S4gwdWVjqRakeXPGuCj6DyiJPwKGsYZtkuuSdH7XSqHuZZkkgB2EUYz5uBWkdV6i9pQQso`, launch `4ei2X8zKRAwi4jB3cek7sbiaotJ9VRra5uMeYbAkaSz85pSEPRe4VyQfa4kMRhftqzpszswcspRogu4Q953Gws2m`, payout `BxkwxUFH2io5c1BSTMM8kVB2HGPwG6PaV8j65jfdrNcu9YHkPP9aU9kV8sVjud1DdndDqSKybuJ6BUBBQ3TarLH`.
            - TT 12, one depositor with the 0.001 SOL minimum: the script sent only the close (`4Md4FpN8gREq2gxipXjWAaF35fy2UjB1iPcqUK2ZmDcKiug5KZUixT9pFofAh3KQFVxghgx9tzswhWc4QF1T7SDy`). The settle job (`npm run settle-sales`) launched the token (`5WNqT2Yjuc2qXrHWyjhnPwjFRxwH37Z1mUszn1pv3412R4MSFk6F5ZgZpfcx3HS6T7AybrKJZNTKcFyryYA1JCip`) and paid it out (`2h6KbMsexGQdTYG5b8WipuZoWSwjTEe5npG2xoFZznoxauQZnRbk8ZWTChYu4EcgyX8Wz5BTYL82gMdzdQoE2eBK`).
        - Every launch was read back against the template: by the launcher, by the script, and with Meteora's own SDK (`spike/scripts/15-check-launch.ts`: 39 checks, results in `spike/results/15-check-launch.json`). Every depositor holds their share.
        - Measured:
            - A close: 9,146 compute units in a 493-byte version 1 transaction, 10,000 lamports.
            - A launch: 194,191–201,689 compute units in 999 bytes, 15,000 lamports of fees.
            - A payout: 35,559–37,059 compute units with one new token account (602 bytes), 59,314 with two (711 bytes), 10,000 lamports each.
            - Close, launch and payouts cost `bench_payer` 0.0184 SOL with one depositor and 0.0186 SOL with two. An owner's first pull key costs 0.0018 SOL more.
    - **Deferred:**
        - Scheduling the settle job, and monitoring and topping up `bench_payer` (with step 3's catch-up run).
        - The close button and its page (step 9); until then the close isn't signed in a browser.
        - The scheduled test against the live DAMM v2 program on a mainnet fork (`creator-withdrawal-model.md`, Launch reliability, item 9).
        - A way to pay a ticket whose depositor's associated token account refuses the payout: the program would take another token account of theirs.
6. **`withdraw_all`:** fee claim, removal, payout, price drop, restart, and the `reseed` instruction; the on-chain passkey check and private submission (`creator-withdrawal-model.md`, Pull without warning).
    - **Verified on mainnet 2026-11-10, the private path** (`spike/scripts/16-jito-private-path.ts`, with a stand-in transaction from a wallet used for nothing else): Jito's bundle endpoint takes a version 1 transaction, and it landed in a block of a Jito leader (signature `3nF7FwMaDCbzv9wvFyxDuzh1bHNGZu8viq3ADc3pDuy23Cux7as4CMwGmk8L4sLhJo5Yff34iZ7FqxQUSG58wxWX`); a bundle that can't land leaves nothing on-chain. So the pull stays a version 1 transaction. Details: `creator-withdrawal-model.md`, Pull without warning, item 5.
    - **Built 2026-11-10, the program:**
        - `withdraw_all` and `reseed` (`creator-withdrawal-model.md`, Pull and restart 4; `damm-v2.md`, section 2).
        - `set_treasury` and `sweep_treasury` (`creator-withdrawal-model.md`, Fees).
        - The stack-height check deferred from steps 2 and 4, for the pull, the key changes and `presale_deposit`, with a test that each refuses a call through CPI.
        - Tests in LiteSVM against the real DAMM v2 program: 205 in all.
    - **Built 2026-11-10, the backend:**
        - The pull in the browser: what a page keeps loaded, the transaction's builder and `pullLiquidity` (`app/lib/pull/`); nothing is asked of anyone before the passkey has approved.
        - Bench's relay for the pull (`POST /api/pull/relay`), which accepts only the member's own pull, simulates it, signs for `bench_payer` and submits it, and logs and stores nothing (`creator-withdrawal-model.md`, Pull without warning 3).
        - The submission: a Jito bundle of the pull alone where Jito runs, with the leader check against Bench's list; Bench's RPC on localnet and devnet (`creator-withdrawal-model.md`, Pull without warning 5).
        - `reseed` and `sweep_treasury` in the settle job, `scripts/set-treasury.ts`, and a dev page for a pull with a real passkey (`/dev/pull`).
        - Tested in unit tests and end to end on Surfpool against the real DAMM v2 program (`tests/e2e/pull.e2e.test.ts`): 28 end-to-end tests in all.
    - **Verified on mainnet 2026-11-10, the app's own Jito path** (`scripts/jito-stand-in.ts`): a stand-in through the submitter a pull goes through landed as a bundle in 1.7 seconds (signature `oUc3d3rqUpwzsyjzgWJf6X6nuKEjRMi1SutJi4w6f2ShgrPinKih2G4e1r2YG36vwNJGx3tQBH5JR6QSxuvraje`); the RPC was never asked to send. To run again before the first real pull on mainnet.
    - **Rehearsed on a devnet fork 2026-11-10** (a local chain forking devnet, with throwaway admin and payer keys): the new program over devnet's state, the treasury, then through `npm run pull:devnet` the pulls of TT 10, 17 and 12, a buy and a second pull, and the case that takes about 61 SOL with the template's 50 SOL: a pull into an outsider's position (a holder had bought for 150 SOL, the outsider for 40 SOL). The restart stayed owed, Bench refused another pull, the settle job forwarded 1.1306 SOL of fees and left the restart alone, then finished it once a holder had sold the price down; the owner's next pull landed. Meteora's SDK read the three pools the same way (`spike/scripts/17-check-pull.ts`, 33 checks).
    - **Verified on devnet 2026-11-10:**
        - The upgrade: extended by 149,400 bytes to 805,424 (signature `JrkYUVxzs5LyQy1b6QCRys1xYfJN9KPQpPjdyjfKoBkyDTDc9GP9X7yqaejZP7wehd68eZSkAv9UKmXoAV6KwxZ`, 0.759 SOL of rent), then upgraded (signature `3B2StbzvgVfgKi5SuFepsJRTPhJqnZDeXUTofayifqZec3kFLsLTD8nhhPU7grcqMSUMHChEpdcohX7V5xaeuXqR`). The program read back from devnet is the tested build byte for byte (SHA-256 `f34c57ecd87c082e0e95167bbb3d354dd0e5b0acaff6ffb891b1ad9ce12e01b6`). It must be deployed with the pinned Solana CLI 4.1.2: version 3.1.10 refuses the SBPF v3 binary.
        - The treasury: `set_treasury`, signature `2vwAayW79DUmKRXFGVy5c1fmbfhGsFEAScHbyWiiwtnAXA1NXUfoVwxkSYK1X28YhKAy38UHYcwdVyxzFfvqRQeJ`. Devnet's treasury is `EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR` (a devnet-only keypair in `anchor/keys/`, outside git); the fees collect in `9RezXV6RJa9BYo35DUvzGn1qmBbyNTp7MBtxfT3xeDtw`.
        - Three pulls with generated members, each made the way an owner's browser makes it and sent through Bench's relay (`npm run pull:devnet`), each a version 1 transaction of 1,208 bytes that cost `bench_payer` 15,000 lamports:
            - TT 10: `NtvrNzPRCACuPu6qevMFyUbHjBsSvZ5kndD3r4Gxsp6dCkESP1vwYN1Z84QCZJNtmmL8qFrFYHFLTqfftQQX7TG`, 159,677 compute units; the owner's wallet, empty before, got 0.002972994 SOL.
            - TT 17: `2KZjZ5TR8eSvnKF9Up3SQxu1aNgXJwYD7Sh2XNGBN1W6uJ3kSktfzNB85PXrpxmY6VVoNDJ5wHxVvBuYZ9WxZqfQ`, 159,739 compute units; 0.019819968 SOL.
            - TT 12, launched with the 0.001 SOL minimum: `5jWvkLyTanvR1tSnY66Rxb5GULq6sZ2N9Dktfhi39HympkE4NvrDgqEeSkxrMvQbfrbJ5D8nVT6zGcpYQp7RC8Sd`, 161,234 compute units; 0.000990997 SOL.
            - After each: the price exactly the pool's minimum, the position restarted with its anchor untouched, nothing left in the vault, the record and the pull keys' counter moved by one, and Bench's half of the claimed fees in the program's account.
        - A buy and a second pull: a generated member bought TT 10 for 0.01 SOL (`5183rEgqfH6rAdefpffaxnqoC4kpbiWP25j8pbiQGU4tf7dpA5Tfo7PRYBy1n3mFkVpHc77XvvnKgGNZQqXXQTjf`), and the owner pulled again (`2HsJp6UstnEjvPtzRCofVNXro21e7Z7LoZaMg4Ae2yvdVrhdi7qBnU8BAWCJhepTuR2DY2NRCpLjSULDZiUNrwUu`): 0.009909985 SOL.
        - The fees: `sweep_treasury` forwarded the 203,998 lamports collected, to the lamport (`4zbhTXTV9MRCaiTDCHdqGY9JRGZtf4AWeEuL6NKiQcyqZpq9NfBWmsNGsrmWHDHXYmkUFVEcVPo7ih582LfKsGum`, 7,977 compute units, 322 bytes, 5,000 lamports). The settle job's dry run then found nothing to do.
        - Meteora's SDK reads the pulled pools the same way (`spike/scripts/17-check-pull.ts`, 11 checks per token, results in `spike/results/17-check-pull.json`): the price, the position, the tokens, and that every lamport left in each pool is one of Meteora's or a position's fees.
        - On the upgraded program a fourth token went through deposit, close, launch and payout (TT 9, launch `5C8TH2BzJ9AWMr5DTjnQHHJR59rmKhcgxgEksGGzrTykqyqkto8uV4929mSiJj7XaF69rbRaxmm2YowaUd9zWdnp`). Its owner is a member signed in with the fake X login whose pull key is a real passkey.
        - **A pull in a browser with a real passkey** (Windows Hello, synced; `/dev/pull`): the owner of TT 9 approved, the browser signed through its Turnkey session, and Bench's relay sent it: signature `aJQNpGwu9BDjwnpsGTEYx5hR5f2hizCPf723urXCRtPy5K9DuMvm3rDFdD9qChedP98UL4dxRtF1iVP1y22SL8f`, 1,208 bytes, 158,229 compute units, the standard client data. 0.019819968 SOL arrived in the owner's wallet. Read back from its transaction with `npm run pull:devnet -- --inspect`, and by Meteora's SDK with the others.
        - **The pull into outside liquidity, on devnet itself.** With the template's 50 SOL the case needs about 61 SOL, so one token was launched under a smaller template (decided 2026-11-10): the admin set the template to 0.5 SOL (`2YkiQLUCPut7FSVSuVQ1MFJNdtYtF82zJDcwcrWKRjePK793dfUewXv6rH9ZUwNt33tPSwZyotyDSXUyrvrnN1tA`), TT 15 was closed and launched (`5ZQmBWKNpVGNAvbNdXoyKh3MB21aAWYjc5mXuXLEemXSTprMzJivhMXuM3JeaxrdedLD9ty9boiZqjViinabswcx`), and the template went back to 50 SOL at once (`4uwdGnponWNqmRNLLxzuzZjVBVjyeg5rJ1Zk6GYFSxx8S3aNp9vXAHUJr1rEaTW7WqAgSxMNjSuGMuZ5ajfAU87Z`), read back equal to what it was. TT 15's pool keeps its own range for good: a read-back against the settings' template no longer holds for it. Then, through `npm run pull:devnet` and the settle job:
            - A holder bought for 0.5 SOL and an outsider for 0.5 SOL; the outsider put their tokens, with SOL of their own, into a position in the pool (`48QRjGk8R1bA8wpn49JxEuSfh3EB9aMYKst7zfjJvLkWAWRxjEvVznCR3ffBvAJFef9fVdhVWkbADgkoxnSRz4DN`).
            - The owner's pull (`3N39Hwnpoxnhyno1BGVGxoYyMNmyyabKV9J3npY55VzaDqbcSaBHeBCadY1dygsRiELbd1WQ4X2quvNr1H5JEJ5Z`, 123,531 compute units, 1,208 bytes) paid 1.384314647 SOL. The drop sold exactly half the vault, the price stopped at 2.43 times the minimum, and the restart stayed owed. The owner's page offered no pull, and Bench refused one sent anyway (`restart_pending`) before simulating or signing.
            - The settle job left the restart waiting. After the holder had sold the price down to just above the minimum (`3P3qPpCSRGUernVBpszCcnUU6LkK7FArk3fLe9cHyQ3DPdVESDc1HZ6pCRi1bMNpnJcV6gzvQQpPxz1PfH6h4G8w`), its next run sent `reseed` (`4nugyGh1fTYy2a2S5632NVGwRCHbnV9tG8AfjNfWyMtrDRyA5qzAeTTgV8MsycytfU1ZTwtFuRrYNG2kXJpuETVe`, 85,323 compute units, 760 bytes, 10,000 lamports): it sold 0.02% of the vault for 16,472 lamports and landed exactly on the minimum.
            - After a buy, the owner's next pull landed (`3pCzVd8Z4ErcW5Yiwae1WyU6JABPyyjEmZSXuPoM17bGzpsuyvBGYDu5RqnQxZhDcDPYuoHSK8PCZuyJyjLcbn4b`) and paid out what the restart's sell had made. `sweep_treasury` forwarded 6,194,713 lamports (`4Gs5ok5LyEUxzUroe2o4C7KpQ6vxei3Wpbsc8ZmuBikQqZESKA8UWjVAmRLs4osPE5hfj2Ne19pozxcMpKrMShtM`).
            - Meteora's SDK reads TT 15 as it reads the others, the outsider's position included: 55 checks over the five tokens.
    - **Deferred:**
        - Which sandwiching blocklists to use (`creator-withdrawal-model.md`, Pull without warning 5): none found that is published and current.
        - Watching each pull for front-running (step 8), and the pull button and its page (step 9).
    - **Open:** whether a restart that is kept waiting is accepted (`creator-withdrawal-model.md`, Pull and restart 4, marked [DECIDE]).
7. **`claim_fees`** with the 50/50 split, and **`collect_fees`**, with which Bench takes its half without the owner.
    - **Decided 2026-11-10** (`creator-withdrawal-model.md`, Requirement 5, Fees, and Pull and restart 4):
        - Bench's share keeps collecting in one account for all tokens.
        - Bench collects its half at any time; the owner's half then waits in the token's SOL vault for their next claim or pull.
        - A claim pays the owner everything of theirs that waits in that vault. A claim that can't pay the owner is refused.
        - `open_launches` requires a treasury.
    - **Built 2026-11-10, the program:**
        - `claim_fees` and `collect_fees` (`creator-withdrawal-model.md`, Requirement 5; `damm-v2.md`, section 2).
        - The split as one function, which the pull calls too; in the pull that is the only change.
        - `open_launches` refuses until a treasury is set.
        - Tests in LiteSVM against the real DAMM v2 program: 243 in all.
        - An independent read-only review of the program found nothing serious; its notes are in `creator-withdrawal-model.md` (Pull and restart 4, "Noted in review"), and the tests it missed are added.
    - **Built 2026-11-10, the backend:**
        - The owner's claim: `POST /api/claim-fees/prepare` and `/relay`, the browser helper, and the reader an owner's page shows the claimable amount with (`creator-withdrawal-model.md`, Requirement 5).
        - Bench's collection: a step of the settle job before the sweep, for every live token where Bench's half has reached 0.01 SOL (`creator-withdrawal-model.md`, Fees).
        - A "Your fees" panel on the dev page `/dev/pull`; `npm run pull:devnet` with `--collect`, `--claim` and a refusal check for each; `spike/scripts/18-check-claim.ts`, which compares with Meteora's SDK.
        - Tests: 996 in the app (41 of them need a database), and 32 end to end on Surfpool against the real DAMM v2 program, 4 of them new.
        - An independent read-only review of the relay and the collection step found no way to make `bench_payer` sign or pay for anything but a member's own claim. Its four low findings are fixed (`creator-withdrawal-model.md`, Requirement 5, "Reviewed").
        - Rehearsed on a local fork of devnet's state with throwaway keys: the upgrade with the commands planned for devnet (the program on the fork came out byte for byte the build), then collections, claims and the settle job on the live tokens there.
    - **Verified on devnet 2026-11-10** (generated members; `npm run pull:devnet`, `npm run settle-sales`, `spike/scripts/18-check-claim.ts`):
        - **The upgrade:** extended by 78,320 bytes to 883,744 (signature `27pBiCeMoLhSkVTF1PQT1s4rcNFLpTMTywuWeR72LG3EYC69vFZ27rYcekdfYfX3bThoqRS3vwVgYZskZBCQ379z`, 0.398 SOL of rent), then upgraded (signature `2fjwhpRpCmCSxj7uujzike1ZeoEHP1hDuXhMWTNVsPuuddRDk5Us7iCT3tXbMmQ5LfeefL1PHM36ZfQnjKfB2KVe`). The program was built again from `main` first and came out the same; the one read back from devnet is that build byte for byte (SHA-256 `5fe02812726b7b269da37029bb54ffbc51fda7c76cf6b8ac2adb013a319d90d2`). The program before it is kept outside the repo.
        - **A collection, then the claim** (TT 10, whose position held 120,010 lamports): Bench's collection `FDNSS7EPT1c1Bpt95WjVsNBEZbmvQ8yw92TitQcs2nC7vZDQeeZQggUb3Qvin4fouFUqHYWDi8KjRhMu8eUwCsi` brought 60,005 lamports into the program's account; the owner's 60,005 waited in the token's SOL vault and their wallet didn't move. Their claim `LusUtaxrmKjbTZ5WqZWfV19QEXiPK337iwVvb7UPv3yZybg5ECYKERvkqSwk2XbQcsGPK2EczhnBu9gRTMgWHSd`, through prepare and the relay, paid exactly those 60,005, as their page had shown.
        - **With an outsider's position in the pool** (TT 15): after a buy the program's position held 25,711 lamports and the outsider's 6,766,220. The collection `2HuQQoKckJ7fuXnwGrk9UbAiMxMyM6ShXuMno8YqoTTRkNBbzev2fjPDPjdTGUYjRW3t6c9ugY76hX3NvBCbi55m` took the 25,711 only (12,855 for Bench), and the claim `5tMYov1M8v4hBpCMtdK596MssXLyNfqANHsEaKNhvR2Zrn6qHRc6Dso6LYAKXRq1zt65YKYsXBUpqD4aHMfdHzGe` paid the owner the 12,856 that waited.
        - **Refused, with nothing signed or sent:** a second claim right after a claim (`nothing_to_claim`); a claim of 1 lamport (`below_minimum`); a second collection right after a collection, and one where the position held 1 lamport, which Bench's code doesn't send and the program refuses in simulation (`NothingToCollect`). For each claim the owner's page had given the same reason as Bench.
        - **An emptied wallet** (TT 12; its owner sent out everything, `xX8JfiVHtnwk12hRe8ipN8HgbFCTknNfVookYzTwvRKkGFLTsmP6Cac8bCLQsuqfqX8Pj5tULrpzXaiesVrRDY1`): a claim of 120,000 lamports was refused (`owner_below_rent`; the rent minimum is 650,240). After another buy the claim `5HbKuyoJ6JCEkgas7fhQKJp245NVNupe8g1GhPLEJCWaVghRAcgXKVg3sb7d4MwqZR92mreY2ebSnqKe4DT6Hvqe` paid 720,000 into the empty wallet and 720,000 to Bench: both halves at once, with no collection before it.
        - **What waited and newer fees in one claim** (TT 12): a collection (`XBUyn5wZrXjKVDxTJtXL5jQd5gBYiptwvLWeZV9e71sp6pWvjHmkYiy34Z1Hih3QwkTGYa8EpJJHoZxtjLMFhcp`), a buy, then the claim `4GdC4Wkoc3RTkj8gUCXYAMpGnuKMCaaGrXLLkF178UqBwpQHqDzi9uQTg4vu5juJEp3Vt7LKf8wMeCCxM2wWJRUB`: 30,000 that had waited and 30,000 of the new fees to the owner, 29,999 to Bench.
        - **Lamports sent to the wrapped-SOL address beforehand** (TT 10, 2,000,000 lamports, twice): the claims went through (`4qqxKa3nN9wZdLFiEb5wPVvH9CHQrBEjJThFQmb4aQwWCt48tAYFNzRKVFw6KecW8RD5rgvdQjdDVYTLMWb2Bjp` after a 4.3 SOL buy, `3u71cyR4hQxBVfKALLcpK25qgqrwLoZ2NNiMAPVtSwLsf5AviYEQAJ2jHBBaDjz6q3Ym2eBBXzJgKcUi9vKSzHbN`). They weren't counted as fees: 1,488,440 of them, that account's rent, went to the fee payer and 511,560 to the owner, as the program's notes say.
        - **Around a pull:** the owner of TT 10 pulled after their claim (`fsgK85zzbhqhut2HGnu8ViUNXW6sB1i4m4WvXAHSZ7PxA9eRVz6WRnZNBMJm2KzeAiEWBv8xzsjaYAbKx5N3Pgv`, 4.245343629 SOL, no fees left to claim in it) and claimed again after a buy. The owner of TT 17 pulled after Bench's collection (`4wT74nfyvogQsfLeYddqJSJJnjyDThNoP3RpLQAPnre7TqrLYoDwXj48n8Fc8XUY7qTmGWWJTYYA5QqcnydkZtYi`): the pull paid out the 25,200,011 lamports that had waited. The pulls used 156,293 and 156,332 compute units and were 1,208 bytes, as before the upgrade.
        - **The settle job:** after a 4.2 SOL buy of TT 17 its dry run listed one token with 0.025200011 SOL for Bench and said the fees would be forwarded with what a run collects. The run collected it (`4BWCmdxqz2AKAQrY7v3aSTn8spU5LqZgxowe4qcKUZQyfPwy44qMm1iCf7MbL7gx7AEDYPnv5NDRgEYfGQRTRHcy`) and forwarded 0.051915417 SOL to the treasury (`4WCYjyFj3893nbuzqzFfoga7ss1Lx1sudAT3QHHwAWWyxXhN59FXoHz9FjBGhAK8yEzrSkncAzs6TnsGhg9ibxWV`), to the lamport, for 15,000 lamports.
        - **Measured:** a claim is 882 bytes and used 53,932 to 60,761 compute units; a collection is 793 bytes (with its priority fee) and used 55,400 to 58,400. Each cost `bench_payer` 10,000 lamports.
        - **Meteora's SDK** (`spike/scripts/18-check-claim.ts`; results in `spike/results/18-check-claim.json`) read the same unclaimed fees as the app before a collection (120,010 and 25,711 lamports), none after, and at the end the same for all five live tokens.
        - **A claim in a browser** (`/dev/pull`, signed in with the fake X login): after a generated member had bought TT 9 for 0.01 SOL, its owner claimed. The browser signed through its Turnkey session and Bench's relay sent the claim: signature `3YwGQ1VvMPz13EAqqNWrt4rU2jqaNpef4pGaznZSriSpCMdkuzYa1JX7zMHj3KKNDHLpu4e6iaJ4W2mEsLH968Xr`, a version 1 transaction of 882 bytes with `claim_fees` alone and no passkey check, 57,761 compute units. 60,011 lamports arrived in the owner's wallet, the payout read from the chain beforehand, and 60,011 in the program's fee account; `bench_payer` paid 10,000 lamports. Read back from its transaction with `npm run pull:devnet -- --inspect`.
    - **Deferred:**
        - The claim button and the My Token section (step 9), and the indexer reading `FeesClaimed` and `FeesCollected` (step 8).
        - Scheduling the settle job, deferred since step 5: until then Bench collects and forwards whenever the job is run.
        - Reading the live tokens' fees in batches, once there are more than tens of them (`creator-withdrawal-model.md`, Fees, Known limits).
    - **Noted in the relay's review, not checked or changed:** the comment above the re-encoding check in `decodeWireTransaction` (`app/lib/server/pull-key-relay.ts`, used by every relay) may not hold for version 1 transactions, where that check would always pass. The claim's relay doesn't rely on it: its byte comparison refuses a padded transaction.
    - **Open:** whether a restart that is kept waiting is accepted (step 6; `creator-withdrawal-model.md`, Pull and restart 4, marked [DECIDE]). Step 7 didn't touch it.
8. **Market data:** the numbers from the chain, the chart from Birdeye, a record of what Bench's program did on each token, and the watch after every pull. Never store wallet lookup hashes next to wallet addresses.
    - **Decided 2026-11-10** (`decisions/charts-and-market-data.md`). This step was "Indexer: DAMM v2 swap events → candles":
        - **No candles of our own, and no swap indexer.** The chart is Birdeye's embedded widget, pinned to the token's own pool. Devnet and localnet show a placeholder: Birdeye doesn't serve them.
        - **The chart follows the site's light/dark switch** (decided 2026-11-11): the widget has a light and a dark theme, and a token's chart takes the one the page is shown in.
        - **A pull is shown in lists, not on the chart:** the number of pulls and the time of the last one on a token's row, and each pull with its time and the SOL paid in a token's history.
        - **Price, market cap and "trusted with" come from the chain,** not from a third party: exact, right the moment a pull lands, and the same on devnet.
        - **Dollars first.** Every figure is given in dollars and in SOL, and dollars are what is shown by default (`README__Bench.md`: balances are shown in dollars). The SOL/USD rate comes from Birdeye's API, refreshed every 15 seconds at most. Without a rate only the SOL figure is given, labelled as SOL.
        - **"Trusted with" is the whole position** (`creator-withdrawal-model.md`, Fees): the pull's price drop pays the locked anchor's SOL to the owner too.
        - **In this step besides:** the record of pulls, restarts, fee claims and collections (deferred from step 7), and the watch after every pull (deferred from step 6).
        - **Not in this step:** holders, the trade list and profit and loss (step 9), and flagging wallets funded by the creator (before mainnet).
    - **Built 2026-11-11, the numbers and the chart:**
        - `GET /api/market/tokens` and `GET /api/market/tokens/<number>`: public and read-only, they say only what the chain shows anyone. Both are answered from one snapshot of every live token, which the server reads again every 5 seconds at most (the list of live tokens every 60), so the RPC is asked the same whether one person looks or a thousand. A read of the chain gets 10 seconds. If the chain can't be read, the last snapshot is served for up to a minute, with the time it was read; after that the routes answer 503.
        - Per token: price, market cap and "trusted with" in dollars and in SOL, the number of pulls and the time of the last one, whether a restart is owed, and whether the price is the pool's minimum, where nobody can sell. Only token states of Bench's program are listed (`creator-withdrawal-model.md`, Access guarantees 7).
        - The SOL/USD rate from Birdeye's API (`BIRDEYE_API_KEY`, required in production): one request every 15 seconds at most per server, and none while nobody looks. If Birdeye fails, or gives a price it set more than 10 minutes ago, the last good rate is served for up to 10 minutes, marked stale. After that the dollar figures are null and the SOL figures stand alone. The key goes to Birdeye in a header and appears nowhere else.
        - The chart component: Birdeye's widget in a sandboxed frame that is sent no referrer, given the mint and the pool of the token's own launch record; on localnet and devnet a note in its place. Each cluster's chart source is named in code, so mainnet can't be added without one.
        - Browser hooks that ask the routes every 5 seconds, and the dev page `/dev/market`.
    - **Built 2026-11-11, Bench's events and the watch:**
        - Four tables (migration `0009_token_events`; `connections-and-approvals.md`, Storage): `token_events`, `token_event_cursors`, `pull_checks`, `pull_check_outflows`. No wallet, member or lookup hash in any of them. One transaction can hold instructions for several tokens, so a row is named by its token's mint and its transaction, and a check by its pull's transaction and its mint.
        - The reader. A token's own transactions are the ones that name its launch record: every instruction of Bench's on a live token does, and a trade doesn't. Only finalized transactions are read, the oldest first, at most 1,000 per token in a run.
            - **What happened is taken from the instructions that ran** in a transaction, its own and the ones other programs called. The node keeps them whole, and nobody can write one that didn't run. So a transaction that only names the launch record, which anyone can send, stores nothing, whatever its logs look like.
            - **The amounts are the program's own event's,** from the logs. Logs are cut off after 10,000 bytes, and whoever sends a transaction can fill them. `claim_fees`, `collect_fees` and `reseed` can also run under another program, which could print a look-alike (noted in review 2026-11-10). So an event counts only from Bench's own call frame, and amounts are taken only from logs that are whole and show exactly one event for each instruction, in order: each of the four instructions emits exactly one.
            - **Otherwise the row is stored without amounts:** the pull, the restart, the claim or the collection happened, and what it moved isn't on record. Such a row waits for a person. So does a transaction of which it can't be told what the program did in it.
            - **The node's list of transactions isn't trusted further than it shows.** Only an empty page ends it. It must reach back to the last transaction read: from a list that doesn't, nothing is read. Inside one slot its order isn't taken for the ledger's.
        - After every run the stored events are held against the launch record: a pull the record counts must be stored, and once a token is read to its newest transaction the restarts still owed must match the record's flag.
        - The watch after every pull (`creator-withdrawal-model.md`, Pull without warning 7).
        - The job `npm run index-tokens` (`--dry-run`, `--run`, `--report`): reads every live token's new events and checks every pull that has no check yet. It needs the RPC and the database, and no key. Its exit code is 1 while any of these holds:
            - a finding waits for a decision, or a pull is still unchecked an hour after it landed;
            - a row is stored without its amounts, or a transaction couldn't be read, and nobody has listed it as reviewed;
            - the launch record counts a pull that isn't stored an hour after it, whether or not the token was read to its end;
            - the node has listed a transaction for an hour without serving it, or its list wasn't whole;
            - the stored restarts don't match the launch record, or a token can't be read.
        - A token's route lists its newest 50 pulls from these tables. When the chain counts a pull that isn't stored yet, the route has that token's events read once its answer is out: one reading per token at a time, at most every 15 seconds, of 50 transactions at most. So a pull's row appears on its own, without the job.
        - `npm run pull:devnet` reads the program's events from Bench's own call frame too.
        - Tests: 1,425 in the app (62 of them need a database), 51 in `packages/db`, and 37 end to end on Surfpool against the real DAMM v2 program, 5 of them new: the events read back amount for amount, every pull watched and a holder's sell before one found, the job, and one transaction that collects for two tokens. The watch's tests were also run against 64 copies of the watch with one defect each, and noticed every one.
        - An independent read-only review of the reader and the watch ran before the first commit. It found no way to store an event that didn't happen, and no path for the RPC URL or the Birdeye key into a log, an answer or a row. Its eleven findings are fixed: the rules above, and those in `creator-withdrawal-model.md` (Pull without warning 7), are as they are after it. The two that mattered most: one cheap transaction that names a pool's SOL vault could keep a pull unchecked for good, and a transaction with instructions for two tokens stored only the first token's event.
    - **Verified on devnet 2026-11-11** (on the server's RPC, generated members; `npm run index-tokens`, `npm run pull:devnet`, `spike/scripts/19-check-market.ts`):
        - **The events against steps 6 and 7.** The job read the 31 transactions that name the five live tokens' launch records and stored 21 events: 9 pulls, 1 restart, 7 fee claims and 4 collections. Each is a transaction named above, with the amounts recorded there (TT 10's pulls 2,972,994, 9,909,985 and 4,245,343,629 lamports, for example). Both checks passed for all five tokens. A second run read nothing.
        - **The numbers.** For the five live tokens the routes' answer and Meteora's SDK agree: the pool's address, the market cap and "trusted with" to the lamport, the price to its 15 decimal places, the pull counts and both flags (`spike/results/19-check-market.json`: 40 checks passed). The same figures as `npm run pull:devnet`'s survey.
        - **The watch over the nine pulls already made:** eight `clean` and one `noted` (`creator-withdrawal-model.md`, Pull without warning 7). No finding.
        - **A staged case** (TT 12): a generated member bought for 0.5 SOL (`58HioFL3rjyfCYg6RAEbZgu3N7j7Mbu9Ubdi1bjgvQPy6411LCckng4Th35DWvGzHV1T9DPfDsm3KS6yUdT2t9mm`) and sold 42,000 tokens back (`2tkLBMoCUZ9RiQFqgns2jWXhn3wP2ij7hKPhiPFN37wqMUvHAzeWk5zUZ9ZXqzKU8qgJiDZQn9eGLg4u3DJfJcsR`), which took 0.10075617 SOL out of the pool. 25 slots later the owner pulled (`5zAriynNkbLkxiL7ewqnGEYJacAaexhggy4d3tMboL3rsikmieeHAFkjdvo4YLL8Gnof5URoPdHCPs4TjRZMxZ8U`, 0.521872435 SOL).
            - The next run stored the pull and reported the sell: `leak suspected`, exit code 1, and `--report` named the pull, the sell and the validators of both slots.
            - The pull is now listed as reviewed in `app/lib/server/validator-blocklist.ts`, as Bench's own test, and the job ends ok again.
            - The token's route listed the new pull without the job being asked for it.
        - **Two clocks.** For that pull the launch record's time (the program's clock) and the node's time for its block are one second apart. A token's row shows the first, its history the second.
        - **Read again from an empty database, with the code as it is after its review:** 32 transactions and 22 events (the 21 above and the staged pull), each instruction with its event and the amounts above, none stored without amounts. Ten pulls checked, with the same outflows and verdicts. The node gave every transaction's instructions. The routes' numbers agree with Meteora's SDK again (40 checks).
        - **The watch's other way through the window,** block by block (`creator-withdrawal-model.md`, Pull without warning 7), forced by a limit of one fetched transaction: for the staged pull it read the window's 151 blocks in about a minute and found the same sell, in the same validator's slot, with the same verdict.
        - **The SOL/USD rate against Birdeye itself,** with a key of the free plan: Birdeye answered 1 SOL = $83.96, 0.10% from CoinGecko's price at that moment, and 21 askers made one request. The routes then gave all 15 figures of the five tokens in dollars, each its SOL figure times that rate. A wrong key is answered 401, and a second request in the same second 429 (the free plan allows one call a second): either leaves no rate and is logged as a code. The key appeared in no answer and no log.
    - **Not verified yet:**
        - On devnet, a transaction with instructions for two tokens and one whose logs are cut off. The first is covered end to end on Surfpool against the real program (one transaction that collects for two tokens), the second by unit tests.
        - Birdeye's chart with Bench's own pools, which is first possible on mainnet, and what the embed offers (`decisions/charts-and-market-data.md`, section 7: the questions for Birdeye).
    - **Deferred:**
        - The pages that show all this to members, with holders, the trade list and profit and loss: step 9.
        - Flagging wallets funded by the creator (`creator-withdrawal-model.md`, Known limit): before mainnet.
        - Scheduling `index-tokens`, with the settle job (deferred since step 5). Until then the events other than pulls are read, and the pulls are checked, whenever the job is run.
        - Pushing the numbers to the browser instead of asking every 5 seconds.
    - **Open:** the question for Jito (`creator-withdrawal-model.md`, Pull without warning 7, marked [ASK JITO]), and whether a restart that is kept waiting is accepted (step 6, marked [DECIDE]). Step 8 touched neither: a token's row only shows that a restart is owed.
9. **Frontend wiring.**
10. **Tests and fuzzing**, then an independent audit before mainnet.

## Questions for Meteora

1. A **Bench-dedicated DAMM v2 dynamic config** with `pool_creator_authority` = our program PDA, supporting a concentrated range (custom minimum, global maximum), single-sided token-A launch, `OnlyB` fees, the Fee Market Cap Scheduler and permanent locks. **Devnet config created 2026-11-08:** `63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu` (authority: the devnet program's PDA, seed `damm_pool_creator`). **Verified on devnet 2026-11-08** (`spike/scripts/12-config-pool.ts`): the PDA creates pools through it with our range, scheduler, `OnlyB` and permanent locks, signing from a test program at the devnet program ID. The mainnet config comes later, once the program is final.
2. The **maximum `scheduler_expiration_duration`** the program accepts (the fee schedule must effectively never expire). **Answered on devnet 2026-11-08:** u32::MAX, about 136 years (`spike/scripts/02-fee-expiration.ts`).
3. Whether **fee parameters can be updated** after a pool is created.
4. Whether an exception to the **fixed 20% protocol fee** is possible, and how the **referral share** is paid out. **Referral payout answered on devnet 2026-11-08:** paid in SOL straight into the referral's WSOL account on every swap (`spike/scripts/08-fee-tiers-referral.ts`). The protocol-fee exception is still for Meteora.

## Using these docs with Claude Code

Put the files in a `docs/` folder and add this to `CLAUDE.md`:

```markdown
## Design docs
- Read `docs/docs-index.md` first. `docs/creator-withdrawal-model.md` is the source of truth.
- If code and docs disagree, follow the docs and ask before deviating.
- Items marked [VERIFY] must be confirmed on devnet before relying on them.
- Items marked [DECIDE] are open decisions: ask before building anything they touch.
- Ignore `docs/decisions/` unless asked: those files explain past choices, not what to build.
- Phase 1's database (`packages/db` in the phase-1 repo, `frontend_demo`) is the starting point: keep its schema, migrations and `wallet-crypto.ts` unchanged.
```
