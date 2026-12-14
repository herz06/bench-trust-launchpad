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
 * Loaded account data: Bench's program, at the largest anybody can make its
 * account (../chain/loaded-data.ts), and little beside it. A deposit also
 * loads SPL Token (108,645 bytes on mainnet), the associated token program
 * (105,032), the System and Ed25519 programs and eight small accounts
 * (about 2 KB in all with the builtins and loaders; the instructions sysvar
 * counts nothing). A withdrawal loads neither token program.
 */
import { BENCH_LOADED_DATA_LIMIT } from "../chain/loaded-data";

export const DEPOSIT_COMPUTE_UNIT_LIMIT = 100_000;
export const WITHDRAW_COMPUTE_UNIT_LIMIT = 40_000;
export const TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT =
  BENCH_LOADED_DATA_LIMIT;
