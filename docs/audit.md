# Bench: what the outside audit covers

For the auditors, and for Bench while the audit runs. The design docs are the source of truth (`docs/creator-withdrawal-model.md`, `docs/connections-and-approvals.md`, `docs/dlmm-pro.md`); this page points into them. `docs/docs-index.md`, steps 10 to 12, says what each part of the work before the audit tested and found.

## Scope

**In scope**

- **The program,** `anchor/programs/bench`: Anchor 1.2.2, built for SBPF v3. About 9,600 lines of Rust, 28 instructions. It holds members' SOL (trusted-sale deposits) and every token's supply of 21,000,000 until the launch, and it calls Meteora's DLMM Pro, Metaplex Token Metadata, SPL Token and the System Program.
- **Bench's signing code,** the server code that signs or pays as Bench:
  - the five relays: `app/lib/server/pull-key-relay.ts` (which also holds `decodeWireTransaction`), `trusted-sale-relay.ts`, `pull-relay.ts`, `close-sale-relay.ts`, `claim-fees-relay.ts`, with `relay-handler.ts`, `relay-rpc.ts` and their routes (`app/api/*/relay`);
  - the prepare routes (`app/api/trusted-sale/prepare`, `close-sale/prepare`, `claim-fees/prepare`);
  - the approval key (`app/lib/server/approval-signer.ts`) and the loading of Bench's payer (`bench-payer.ts`);
  - the browser's checks of what Bench prepared: `checkPrepared` (`app/lib/trusted-sale/client.ts`), `checkPreparedClose` (`app/lib/close-sale/client.ts`), `checkPreparedClaim` (`app/lib/claim-fees/client.ts`), and the pull's own building (`app/lib/pull/`).

**Out of scope:** DLMM Pro, Metaplex and SPL Token themselves; the app's pages, market data and jobs, except where they call the code above; Turnkey; the hosting.

**Not decided: the passkey check at sign-in.** Since 2026-11-25 (`docs-index.md`, step 13) Bench's server checks a member's passkey before Turnkey opens their signing session (`app/lib/server/webauthn-verify.ts`, `passkey-flows.ts`, `pending-sign-in.ts`, `x-sign-in.ts`, and the routes under `app/api/auth/`, `app/api/passkeys/` and `app/api/passkey-stop/`), and every session is limited to signing. So that code now guards members' wallets, as the relays guard Bench's payer: a mistake in it would let a taken X account sign for the wallet. It isn't signing code and isn't in the scope above. **[DECIDE]** whether the audit covers it.

**The commit:** the merge of step 12's second release into `main`, named here with CI's verifiable build of it once that has run. The branch's build is `bench.so`, 1,041,288 bytes, SHA-256 `e0039adb52f1abe7dfb6c09ba4df06aa2d7a15d2d9c0f85fc873529f000c8fc8`, built twice locally with the same result; CI's verifiable build of the merge must give the same file. From then on the program and the signing code change only for the audit's findings. No tag is set for now (decided 2026-11-13).

**The audit's build is step 12's second release** (`docs/docs-index.md`, step 12). The audit was moved to after the choice between Meteora DAMM v2 and DLMM Pro on 2026-11-20, so that it covers only the chosen AMM. The choice was made on 2026-11-24: Bench launches on DLMM Pro, in launch pools, and the second release deleted DAMM v2's code from the program and the app. The audit hasn't started. The build named here until then, `aefb83a` (DAMM v2 alone, 2026-11-13), and what was planned for it are in `docs/docs-index.md`, step 10.

## Roles and keys

| Who | Can | Can't |
|---|---|---|
| **Upgrade authority** (a multisig at go-live) | Replace the program, and so do anything. Is the admin when the settings are created. | |
| **Admin** (`Global.admin`; a multisig at go-live; hands over in two steps, `set_admin` then `accept_admin` by the new one) | Change the site address passkey approvals must name (`set_passkey_origin`); name Bench's payer, who confirms with its own key; set the approval key, the template until it is frozen, the treasury; open launches, once. Once launches are open, the template is its only say over a sale that is closed and whose pool doesn't exist yet: such a sale launches with the template as it is when its first step runs (`creator-withdrawal-model.md`, Closing the trusted sale, rule 6). | Move members' SOL or tokens; pull; block a withdrawal, a payout or a ticket's close through the payer; set a config of Meteora's or switch launches to another AMM (since step 12's second release there is neither); change the template of a pool that exists. **Can** stop every pull and key change through the site address, and together with a taken X account make a pull possible without the owner (kept: `creator-withdrawal-model.md`, Pull without warning, item 1). |
| **Bench's payer** (`Global.bench_payer`, a key on Bench's server) | Sign `create_token` (no token appears without it); pay for deposits' tickets and get their rent back; lend a pull the rent of its wrapped-SOL account and of its temporary order's three accounts. | Move members' SOL or tokens; block a withdrawal or a payout (only its address is checked there). |
| **The approval key** (`Global.approval_signer`, Bench's backend) | Sign deposit approvals: who may deposit into which sale, until when. | Move anything; make an approval work twice. |
| **An owner** (a member's Turnkey wallet, with a passkey) | Close their sale; pull, with the wallet's signature and a passkey approval; claim their half of the fees; change their passkeys. | Hold tokens of their own token; stop a withdrawal or a payout. |
| **A depositor** | Deposit with an approval; take the whole deposit back while the sale is open, with no one else's signature. | |
| **Anyone** | Send `dlmm_create_pool`, `dlmm_launch`, `payout`, `close_ticket`, `dlmm_collect_fees`, `sweep_treasury`. | Change where their results go. |

## Invariants, and what holds them

| Invariant | Held by |
|---|---|
| Each mint's 21,000,000 tokens are all accounted for, and nothing mints more. Before the launch every token is in the program's vault: the one base unit `dlmm_create_pool` shows DLMM Pro is back before that instruction ends. | `tests/sequences.rs` after every step; `tests/create_token.rs`; `tests/dlmm_launch.rs` |
| The sale vault holds its rent plus what is committed; the tickets add up to it; the depositors are counted right. | `tests/sequences.rs`; `tests/trusted_sale.rs` |
| While a sale is open (a lapsed close counts), every depositor can take their whole deposit back, whatever Bench's payer or admin does. | `tests/sequences.rs` (on a copy of the world, after one step in five on average, for one of its two tokens); `tests/trusted_sale.rs`; `tests/substitution.rs` |
| Payouts never exceed what the launch bought; the leftover is less than one base unit per depositor; they go only into each depositor's associated token account. | `src/properties.rs`; `tests/payout.rs`; `tests/sequences.rs` |
| Bench gets exactly half the claimed fees, rounded down; `bench_fees` grows by nothing else, and SOL leaves it only to the treasury. | `src/properties.rs`; `tests/dlmm_fees.rs`, `treasury.rs`; `tests/sequences.rs` |
| A pull that takes the position out ends exactly on the pool's floor with the unsold tokens back in the position, or fails whole. With under two base units left in the vault to sell it places no order and makes no sale, and the pool is left empty where the last buy left it; a position that holds less than twice the pull's order stays as it was. DLMM Pro never takes more than it was offered, and whoever lent the pull's rent ends with their account as it was. | `tests/dlmm_pull.rs`, `sequences.rs`; `tests/dlmm_stand_in.rs` (a stand-in DLMM Pro that breaks each rule) |
| No Bench instruction sends tokens to the owner. No SOL appears or disappears, apart from fees. | `tests/sequences.rs` |
| Every account of every instruction is checked: a wrong one is refused, and by Bench where Bench checks it. | `tests/substitution.rs` and its record, `tests/fixtures/substitutions.txt` (28 instructions) |
| Every check matters. | Every condition of every `require!`, every check-only statement and every account constraint of the audit's build removed once, 318 variants: 285 make a test fail, and 33 can't fail where they stand, each explained (`docs/docs-index.md`, step 12, the second release); the 6 gaps the pass found were tested before the build was named; before it, step 10, part 1, on the DAMM v2 build (`docs/docs-index.md`, step 10, part 1) |
| A passkey approval works once, for one action of one token, made on Bench's site and not inside another site's frame, by a registered key. | `src/properties.rs` (the WebAuthn check); `tests/register.rs`, `key_changes.rs`, `recovery.rs`, `dlmm_pull.rs`, `top_level.rs` |
| A deposit approval works once, for one wallet and one token, before it expires. | `tests/trusted_sale.rs`; `src/approval.rs`'s tests |
| Bench signs and sends only the transactions each relay allows. | the relays' tests and property tests (`app/lib/server/*-relay.property.test.ts`: thousands of mutated transactions, an oracle written apart from the relays); defect copies of each new check |

## Known limits

The accepted ones are said where they apply. The main places:

- `creator-withdrawal-model.md`: Known limit (accepted); Known limits found before the audit; Known limits on DLMM Pro; Pull and restart, item 4's notes (a rent increase, lamports sent to program addresses); Pull without warning, item 1 (the site address).
- `connections-and-approvals.md`: Can the approval be worked around? (the threat table: a taken X account, with or without the member's email, a copied session, Bench's own site); Wallet authority, item 1 (the passkey at sign-in's known limits), item 4 (a member who lost their X account; one hostile passkey).
- `docs-index.md`, step 10, parts 1 and 2: what Anchor ignores (a byte after an instruction's arguments), the checks that can never be the first to refuse, what the "anything else" client-data format lets through, and that the program never reads the RP ID hash.

## Questions for the auditors

1. The pull relies on DLMM Pro: a temporary buy order at the floor and a sale into it land the price exactly there, and the program checks after each call what left Bench's accounts and before the first that the pool is still the one it created (`dlmm-pro.md`, section 2, items 4 and 5). Is anything a DLMM Pro upgrade could change still unchecked?
2. The "anything else" client-data format checks the challenge, then Bench's origin as the next member, and refuses `"crossOrigin":true` right after it. Is that enough for every browser and passkey provider?
3. The payout reads its tickets from remaining accounts without deriving their addresses: the owner, the discriminator, the size and the mint are checked, and the cleared amount is written into the account before any transfer. Is that sound?
4. Lamports anyone can send to a program address beforehand are absorbed (the fee payer gets them back, or the owner). Can any of them skew a split or block an instruction?
5. The admin can stop pulls through the site address (kept and documented), and until the template is frozen it decides the template every closed sale without a pool launches with. Would you recommend a time lock or a freeze?
6. The relays decode version 1 transactions themselves. Is there a shape Solana accepts that the relays read differently?
7. The close runs on a recent blockhash (since 2026-11-15; before, on a durable nonce). For one press of the button the owner's browser may sign up to three closes, each only after Bench said the last one ran out, and it asks again with the same signed close when an answer is lost. Can two of an owner's closes both land, and does anything but Bench's fee follow from that? One way we know of: the relay calls a close run out only after two looks at its blockhash, 2.5 seconds apart (`afterRunOut` in `close-sale-relay.ts`), but two looks at lagging nodes of a pooled RPC could still call it run out while it can land; the browser then signs a fresh one beside it.
8. Who can create a token's pool rests on a rule of Meteora's: DLMM Pro creates a pair's launch pool only for a payer who holds some of both tokens, and until the launch every token is in the program's vault (`creator-withdrawal-model.md`, Known limits on DLMM Pro; `dlmm-pro.md`, section 2, item 2). Is there another way to create an unlaunched token's launch pool first, or to make the first step record a pool it didn't create?
9. The lender of a pull's rent signs DLMM Pro's `open_limit_order`, the one wallet signature that reaches DLMM Pro, and the program checks afterwards that the lender's account is as it was: its lamports, its owner and its size (`dlmm-pro.md`, section 2, item 4). Can a call into DLMM Pro do anything else with that signature?
10. A pool whose whole range is bought empty is opened by DLMM Pro for good, and Bench refuses it from then on, but for the owner's claim of what waits (`creator-withdrawal-model.md`, Known limits on DLMM Pro; `dlmm-pro.md`, section 2, item 6). Is there a cheaper way to reach the access rule's target, or to open such a pool otherwise?

## How to build and test

- **Toolchain,** pinned and checksummed in `scripts/ci/install-solana-toolchain.sh`: Solana CLI, platform-tools, Anchor 1.2.2 and Surfpool; Rust from `anchor/rust-toolchain.toml`.
- **The program:** `cd anchor && anchor build --ignore-keys`, then `cargo test` (371 tests: 368 of the program's, 3 of the test programs'). Longer runs: `PROPTEST_CASES` and `PROPTEST_RNG_SEED` for the properties; `BENCH_SEQUENCES` (3 by default), `BENCH_SEQUENCES_STEPS` (80) and `BENCH_SEQUENCES_SEED` (a number or `random`) for the random sequences (a failure names its seed, which replays it); `BENCH_PROGRAM_SO` runs the tests against another build, `DLMM_PRO_SO` against another build of DLMM Pro; `BENCH_WRITE_SUBSTITUTIONS=1` and `BENCH_WRITE_VECTORS=1` write the records anew. Coverage: the command in `README.md`.
- **The app:** `npm test` (unit tests; `PROPERTY_RUNS` and `PROPERTY_SEED` for longer property runs), and the end-to-end tests, `npm run test:e2e` (`tests/e2e`, no AMM in them) and `npm run test:e2e:dlmm` (`tests/dlmm-e2e`), against a local Surfpool with the environment CI sets (`.github/workflows/ci.yml`, the program job).
- **The live programs:** `.github/workflows/live-programs.yml` checks every week that mainnet's DLMM Pro is the build the tests run and that Token-2022 hasn't changed, and runs DLMM Pro's end-to-end tests against the live programs on a mainnet fork when one did (decided 2026-11-21; DAMM v2 left the check with step 12's second release).

## Devnet

- Program `5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t`; Meteora's DLMM Pro `dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n` (devnet runs another build of it than mainnet: `dlmm-pro.md`, section 2, item 6); the treasury `EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR`. Devnet's 25 tokens launched on DAMM v2 are retired: every instruction that touches a pool refuses them, and the site doesn't show them (`docs-index.md`, step 12).
- Devnet ran the build then named for the audit from 2026-11-13, 21:23 UTC, to 2026-11-23: the program read back from devnet was that file byte for byte (SHA-256 `b616ecfa…609cb`). Its account was extended by 22,456 bytes first (`rYgkA7EGEZSWP5u3p3vdVWa5piBWGmopUTipRb9yc55D7Ht3TcMN8d4MgeoZuRLr7UB1ekuVWEGxBdjdvDbbBo8`), then upgraded (`5yfRsi8x4DbEoXMZqc48ekAroWm7Xx9vwY1aRWaEvP79EnpzswQUqip9Yphf86hhMDTChfMMx1GT88PwzjqfiY4q`, slot 521958384). The checks run on it afterwards are in `docs-index.md` (step 10, part 6, "Verified on devnet 2026-11-13").
- Devnet ran part 10's build from 2026-11-23, 14:00 UTC, to 2026-11-24 (#81, merge `c48e4d0`: DLMM Pro beside DAMM v2): CI's Verifiable build of that commit (run 44927742445), SHA-256 `b0873ecd3c0a2dc85097f966d86dede6f630de32f96f332ac0deae906ff63e63`, 1,354,728 bytes, and the program read back from devnet is that file byte for byte. Its account was extended by 448,528 bytes first (`31TnqtPdbDnrhed6KVXY1yoPdCr7wDrKqkVuecyqqKqLhCYKdD6ALqnvEVZyq5DqeN5BXJrK8YrAtkD9JGJgwtPW`), then upgraded (`3x7awb1jKUwQ71ihYTj7iuXsBjohoyu4w6qNgF66NGog67ck1m1LCfs3C7L6WeQBtPWDFkoP9Pfn5ZXVDb4m5YTA`, slot 525453636). The checks run on it afterwards are in `docs-index.md` (step 11, part 10, "Devnet runs this build since 2026-11-23").
- Devnet ran step 12's first release from 2026-11-24, 21:03 UTC (#88, merge `f85de83`: DLMM Pro launch pools, DAMM v2 still in): CI's Verifiable build of that commit (run 45481198585), SHA-256 `d02fed8a62215d1fdc36bd7846918769f828a58b67cea7234ac231dca54b3050`, 1,371,728 bytes, and the program read back from devnet is that file byte for byte. Its account was extended by 17,000 bytes first (`dmcmoQVU9nbrCcQqSWQqBBv4WqkMKz87atwQ2Yh5SxUHV8Qv1vdw33gnYEKLWzy3Sp7Wq8PNFSQiZChSCw6kr5r`), then upgraded (`2no2gAyN6tFKjPLnMtxBoy8kiNayPFTP7EDtrDN2qrsDYytPKm1YhPkdJeGerPwk221vNuhufW1p5ZHPAjgq6dX9`, slot 525918759). New launches there went to DLMM Pro from 21:05 UTC. The checks run on it afterwards are in `docs-index.md` (step 12, "On devnet since 2026-11-24").
- Devnet runs step 12's first release until the second is merged. Then CI's verifiable build of the merge is deployed there, read back byte for byte, and checked on devnet (`docs-index.md`, step 12, the second release); its run, hash and transactions go here.
