# Bench: what the outside audit covers

For the auditors, and for Bench while the audit runs. The design docs are the source of truth (`docs/creator-withdrawal-model.md`, `docs/connections-and-approvals.md`, `docs/dlmm-pro.md`, and `docs/damm-v2.md` while DAMM v2 is in the program); this page points into them. `docs/docs-index.md`, step 10, says what each part of the work before the audit tested and found.

## Scope

**In scope**

- **The program,** `anchor/programs/bench`: Anchor 1.2.2, built for SBPF v3. About 7,100 lines of Rust, 29 instructions. It holds members' SOL (trusted-sale deposits) and every token's supply of 21,000,000 until the launch, and it calls Meteora's DAMM v2, Metaplex Token Metadata, SPL Token and the System Program.
- **Bench's signing code,** the server code that signs or pays as Bench:
  - the five relays: `app/lib/server/pull-key-relay.ts` (which also holds `decodeWireTransaction`), `trusted-sale-relay.ts`, `pull-relay.ts`, `close-sale-relay.ts`, `claim-fees-relay.ts`, with `relay-handler.ts`, `relay-rpc.ts` and their routes (`app/api/*/relay`);
  - the prepare routes (`app/api/trusted-sale/prepare`, `close-sale/prepare`, `claim-fees/prepare`);
  - the approval key (`app/lib/server/approval-signer.ts`) and the loading of Bench's payer (`bench-payer.ts`);
  - the browser's checks of what Bench prepared: `checkPrepared` (`app/lib/trusted-sale/client.ts`), `checkPreparedClose` (`app/lib/close-sale/client.ts`), `checkPreparedClaim` (`app/lib/claim-fees/client.ts`), and the pull's own building (`app/lib/pull/`).

**Out of scope:** DAMM v2, Metaplex and SPL Token themselves; the app's pages, market data and jobs, except where they call the code above; Turnkey; the hosting.

**The commit:** `aefb83a` (`main` after #52). Its verifiable build has SHA-256 `b616ecfab5d9b9bbff882ba75d72a192bdcce47b33b0f50c61482616314609cb` (906,200 bytes): CI run 43493811178 built it from #52's merge commit, whose files are `aefb83a`'s, and kept it as the run's artifact (`bench-verifiable-ed18e3c1…`, until 2027-02-11). A local `anchor build` gives the same file. Devnet runs exactly that file since 2026-11-13 (Devnet, below). From then on the program and the signing code change only for the audit's findings. No tag is set for now (decided 2026-11-13).

**Changed 2026-11-20: the audit comes after the choice between two AMMs.** Meteora DLMM Pro is being built into the program beside DAMM v2 (`docs/dlmm-pro.md`; `docs/docs-index.md`, step 11), and which of the two mainnet launches on is decided once it is built. The audit hasn't started. It will cover the build that exists after that choice, with only the chosen AMM in it: the other one's code is deleted first. Until then the program changes again, and devnet runs builds that aren't audited from the day step 11 reaches it. The build named above stays the reference for the DAMM v2 code. Step 11 changes that code in two ways only, with every test's record unchanged: one check in each of its five pool instructions (which AMM a launch goes to, which AMM a token is on), and three pieces both AMMs share moved into functions of their own (the pull's payout, the passkey step, the template's fee check). This page is brought up to date when the audit's build is fixed: the scope, the instruction count, the invariants and the questions for the chosen AMM.

**Changed 2026-11-24: the choice is made. Bench launches on Meteora DLMM Pro, in launch pools** (`docs/docs-index.md`, step 12; `docs/dlmm-pro.md`). The audit hasn't started. It will cover the build of step 12's second release, from which DAMM v2's code is deleted, and this page is rewritten for that build then: the scope, the instruction count, the roles, the invariants and the questions. Step 12's first release changes the DLMM Pro code in two places only: `dlmm_create_pool` creates the token's launch pool where it created a pool of a dedicated config (it shows DLMM Pro one base unit of the supply and one lamport of wrapped SOL and takes both back), and the config's setting, `set_dlmm_config`, is gone. The DAMM v2 code and every record of its tests are untouched by it.

## Roles and keys

| Who | Can | Can't |
|---|---|---|
| **Upgrade authority** (a multisig at go-live) | Replace the program, and so do anything. Is the admin when the settings are created. | |
| **Admin** (`Global.admin`; a multisig at go-live; hands over in two steps, `set_admin` then `accept_admin` by the new one) | Change the site address passkey approvals must name (`set_passkey_origin`); name Bench's payer, who confirms with its own key; set the approval key, the DAMM v2 config, the template until frozen, the treasury; open launches, once. | Move members' SOL or tokens; pull; block a withdrawal, a payout or a ticket's close through the payer. **Can** stop every pull and key change through the site address, and together with a taken X account make a pull possible without the owner (kept: `creator-withdrawal-model.md`, Pull without warning, item 1); **can** make launches fail through the DAMM v2 config after they opened (kept: Closing the trusted sale, rule 6). |
| **Bench's payer** (`Global.bench_payer`, a key on Bench's server) | Sign `create_token` (no token appears without it); pay for deposits' tickets and get their rent back; lend a pull's wrapped-SOL rent. | Move members' SOL or tokens; block a withdrawal or a payout (only its address is checked there). |
| **The approval key** (`Global.approval_signer`, Bench's backend) | Sign deposit approvals: who may deposit into which sale, until when. | Move anything; make an approval work twice. |
| **An owner** (a member's Turnkey wallet, with a passkey) | Close their sale; pull, with the wallet's signature and a passkey approval; claim their half of the fees; change their passkeys. | Hold tokens of their own token; stop a withdrawal or a payout. |
| **A depositor** | Deposit with an approval; take the whole deposit back while the sale is open, with no one else's signature. | |
| **Anyone** | Send `launch`, `payout`, `close_ticket`, `reseed`, `collect_fees`, `sweep_treasury`. | Change where their results go. |

## Invariants, and what holds them

| Invariant | Held by |
|---|---|
| Each mint's 21,000,000 tokens are all accounted for, and nothing mints more. Before the launch every token is in the program's vault. | `tests/sequences.rs` after every step; `tests/create_token.rs` |
| The sale vault holds its rent plus what is committed; the tickets add up to it; the depositors are counted right. | `tests/sequences.rs`; `tests/trusted_sale.rs` |
| While a sale is open (a lapsed close counts), every depositor can take their whole deposit back, whatever Bench's payer or admin does. | `tests/sequences.rs` (on a copy of the world, every fifth step); `tests/trusted_sale.rs`; `tests/substitution.rs` |
| Payouts never exceed what the launch bought; the leftover is less than one base unit per depositor; they go only into each depositor's associated token account. | `src/properties.rs`; `tests/payout.rs`; `tests/sequences.rs` |
| Bench gets exactly half the claimed fees, rounded down; `bench_fees` grows by nothing else, and SOL leaves it only to the treasury. | `src/properties.rs`; `tests/claim_fees.rs`, `collect_fees.rs`, `treasury.rs`; `tests/sequences.rs` |
| A pull either reaches the pool's minimum and restarts the position, or sold exactly half the vault and owes the restart. DAMM v2 never takes more than it was offered, or any SOL in a restart. | `tests/withdraw_all.rs`, `reseed.rs`, `sequences.rs`; `tests/damm_stand_in.rs` (a stand-in DAMM v2 that breaks each rule) |
| No Bench instruction sends tokens to the owner. No SOL appears or disappears, apart from fees. | `tests/sequences.rs` |
| Every account of every instruction is checked: a wrong one is refused, and by Bench where Bench checks it. | `tests/substitution.rs` and its record, `tests/fixtures/substitutions.txt` (29 instructions) |
| Every check matters. | Step 10, part 1: each of 364 checks removed once; 302 made a test fail, 21 don't compile, 39 are explained one by one, 2 were gaps and now have tests (`docs/docs-index.md`, step 10, part 1) |
| A passkey approval works once, for one action of one token, made on Bench's site and not inside another site's frame, by a registered key. | `src/properties.rs` (the WebAuthn check); `tests/register.rs`, `key_changes.rs`, `recovery.rs`, `withdraw_all.rs`, `top_level.rs` |
| A deposit approval works once, for one wallet and one token, before it expires. | `tests/trusted_sale.rs`; `src/approval.rs`'s tests |
| Bench signs and sends only the transactions each relay allows. | the relays' tests and property tests (`app/lib/server/*-relay.property.test.ts`: thousands of mutated transactions, an oracle written apart from the relays); defect copies of each new check |

## Known limits

The accepted ones are said where they apply. The main places:

- `creator-withdrawal-model.md`: Known limit (accepted); Known limits found before the audit; Pull and restart, item 3 (a restart that may never come) and item 4's notes (a rent increase, lamports sent to program addresses); Pull without warning, item 1 (the site address).
- `connections-and-approvals.md`: Can the approval be worked around? (the threat table: a taken X account, Bench's own site); Wallet authority, item 4 (a member who lost their X account; one hostile passkey).
- `docs-index.md`, step 10, parts 1 and 2: what Anchor ignores (a byte after an instruction's arguments), the checks that can never be the first to refuse, what the "anything else" client-data format lets through, and that the program never reads the RP ID hash.

## Questions for the auditors

1. The pull relies on DAMM v2's PartialFill mode for the half-the-vault cap, and checks after each call what left Bench's accounts. Is anything a DAMM v2 upgrade could change still unchecked?
2. The "anything else" client-data format checks the challenge, then Bench's origin as the next member, and refuses `"crossOrigin":true` right after it. Is that enough for every browser and passkey provider?
3. The payout reads its tickets from remaining accounts without deriving their addresses: the owner, the discriminator, the size and the mint are checked, and the cleared amount is written into the account before any transfer. Is that sound?
4. Lamports anyone can send to a program address beforehand are absorbed (the fee payer gets them back, or the owner). Can any of them skew a split or block an instruction?
5. The admin can stop pulls through the site address and launches through the DAMM v2 config (both kept and documented). Would you recommend a time lock or a freeze?
6. The relays decode version 1 transactions themselves. Is there a shape Solana accepts that the relays read differently?
7. The close runs on a recent blockhash (since 2026-11-15; before, on a durable nonce). For one press of the button the owner's browser may sign up to three closes, each only after Bench said the last one ran out, and it asks again with the same signed close when an answer is lost. Can two of an owner's closes both land, and does anything but Bench's fee follow from that? One way we know of: the relay calls a close run out only after two looks at its blockhash, 2.5 seconds apart (`afterRunOut` in `close-sale-relay.ts`), but two looks at lagging nodes of a pooled RPC could still call it run out while it can land; the browser then signs a fresh one beside it.

## How to build and test

- **Toolchain,** pinned and checksummed in `scripts/ci/install-solana-toolchain.sh`: Solana CLI, platform-tools, Anchor 1.2.2 and Surfpool; Rust from `anchor/rust-toolchain.toml`.
- **The program:** `cd anchor && anchor build --ignore-keys`, then `cargo test` (294 tests). Longer runs: `PROPTEST_CASES` and `PROPTEST_RNG_SEED` for the properties; `BENCH_SEQUENCES`, `BENCH_SEQUENCES_STEPS` and `BENCH_SEQUENCES_SEED` for the random sequences (a failure names its seed, which replays it); `BENCH_PROGRAM_SO` runs the tests against another build, `DLMM_PRO_SO` against another build of DLMM Pro; `BENCH_WRITE_SUBSTITUTIONS=1` and `BENCH_WRITE_VECTORS=1` write the records anew. Coverage: the command in `README.md`.
- **The app:** `npm test` (unit tests; `PROPERTY_RUNS` and `PROPERTY_SEED` for longer property runs), and `npm run test:e2e` against a local Surfpool with the environment CI sets (`.github/workflows/ci.yml`, the program job).
- **The live programs:** `.github/workflows/live-programs.yml` checks every week that mainnet's DAMM v2 and DLMM Pro are the builds the tests run and that Token-2022 hasn't changed, and runs both AMMs' end-to-end tests against the live programs on mainnet forks when one did (decided 2026-11-21; until then DAMM v2's ran every week).

## Devnet

- Program `5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t`; Meteora's DAMM v2 `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`; Bench's DAMM v2 config `63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu`; the treasury `EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR`.
- Devnet ran the audited build from 2026-11-13, 21:23 UTC, to 2026-11-23: the program read back from devnet was that file byte for byte (SHA-256 `b616ecfa…609cb`). Its account was extended by 22,456 bytes first (`rYgkA7EGEZSWP5u3p3vdVWa5piBWGmopUTipRb9yc55D7Ht3TcMN8d4MgeoZuRLr7UB1ekuVWEGxBdjdvDbbBo8`), then upgraded (`5yfRsi8x4DbEoXMZqc48ekAroWm7Xx9vwY1aRWaEvP79EnpzswQUqip9Yphf86hhMDTChfMMx1GT88PwzjqfiY4q`, slot 521958384). The checks run on it afterwards are in `docs-index.md` (step 10, part 6, "Verified on devnet 2026-11-13").
- Devnet ran part 10's build from 2026-11-23, 14:00 UTC, to 2026-11-24 (#81, merge `c48e4d0`: DLMM Pro beside DAMM v2): CI's Verifiable build of that commit (run 44927742445), SHA-256 `b0873ecd3c0a2dc85097f966d86dede6f630de32f96f332ac0deae906ff63e63`, 1,354,728 bytes, and the program read back from devnet is that file byte for byte. Its account was extended by 448,528 bytes first (`31TnqtPdbDnrhed6KVXY1yoPdCr7wDrKqkVuecyqqKqLhCYKdD6ALqnvEVZyq5DqeN5BXJrK8YrAtkD9JGJgwtPW`), then upgraded (`3x7awb1jKUwQ71ihYTj7iuXsBjohoyu4w6qNgF66NGog67ck1m1LCfs3C7L6WeQBtPWDFkoP9Pfn5ZXVDb4m5YTA`, slot 525453636). The checks run on it afterwards are in `docs-index.md` (step 11, part 10, "Devnet runs this build since 2026-11-23").
- Devnet runs step 12's first release since 2026-11-24, 21:03 UTC (#88, merge `f85de83`: DLMM Pro launch pools, DAMM v2 still in): CI's Verifiable build of that commit (run 45481198585), SHA-256 `d02fed8a62215d1fdc36bd7846918769f828a58b67cea7234ac231dca54b3050`, 1,371,728 bytes, and the program read back from devnet is that file byte for byte. Its account was extended by 17,000 bytes first (`dmcmoQVU9nbrCcQqSWQqBBv4WqkMKz87atwQ2Yh5SxUHV8Qv1vdw33gnYEKLWzy3Sp7Wq8PNFSQiZChSCw6kr5r`), then upgraded (`2no2gAyN6tFKjPLnMtxBoy8kiNayPFTP7EDtrDN2qrsDYytPKm1YhPkdJeGerPwk221vNuhufW1p5ZHPAjgq6dX9`, slot 525918759). New launches there go to DLMM Pro since 21:05 UTC. The checks run on it afterwards are in `docs-index.md` (step 12, "On devnet since 2026-11-24"). It isn't the audit's build: that is the second release's.
