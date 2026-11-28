/**
 * The budgets of a member's trusted-sale transactions, which Bench's
 * server prepares and its relay checks (app/lib/server/trusted-sale-relay.ts)
 * and the member's browser holds what Bench prepared to
 * (client.ts: checkPrepared, since the second review's H-38). No
 * server-only code.
 *
 * What they state in their v1 message config (on v1 an unset limit means
 * zero).
 *
 * Compute units. Measured in LiteSVM on 2026-11-09: a first deposit (it
 * creates the ticket) used 20,529 compute units, a withdrawal 13,573. Since
 * H-11 a deposit also opens the member's token account, about 23,000 more
 * where it is missing (docs/docs-index.md, step 5, verified on devnet
 * 2026-11-10: a payout with one new token account took up to 37,059, with
 * two 59,314), so a first deposit takes about 43,500. The cap is 100,000,
 * about 2.3 times that. Both the ticket's address and the token account's
 * are searched for on the chain (each try of a bump costs 1,500), and both
 * searches are fixed for a wallet and a mint: a member whose two searches
 * run long would fail every deposit into that sale, so the margin is wide
 * (37 tries beyond the measured ones). It costs nothing: a version 1
 * transaction's fee doesn't grow with its limit, and Bench sets no priority
 * fee on these. A withdrawal is unchanged.
 *
 * Loaded account data: 2 MiB, kept. Each account counts its data and 64
 * bytes; an upgradeable program counts its program data account too. A
 * deposit loads Bench's program (1,180,496 bytes built; devnet's program
 * account holds 1,371,728, the largest build it was ever extended for, and
 * an account never shrinks), SPL Token (134,080 bytes, mainnet's build as
 * LiteSVM ships it), the associated token program (105,032), the System and
 * Ed25519 programs and eight small accounts (about 2 KB in all with the
 * builtins and loaders; the instructions sysvar counts nothing). On devnet
 * that is about 1,613,000 bytes, 484,000 below the limit; with mainnet's
 * program account at the build's own size about 1,422,000. A withdrawal
 * loads neither token program. The limit is the same as for passkey
 * changes and ticket closes (`MAX_LOADED_ACCOUNTS_DATA_SIZE` in
 * `pull-key-relay.ts`): it has to rise here first if Bench's program data
 * passes about 1.85 MB.
 */
export const DEPOSIT_COMPUTE_UNIT_LIMIT = 100_000;
export const WITHDRAW_COMPUTE_UNIT_LIMIT = 40_000;
export const TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;
