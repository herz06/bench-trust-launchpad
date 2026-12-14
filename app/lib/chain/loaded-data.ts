/**
 * How much account data Bench's transactions may load. A version 1 message
 * states it (an unset limit means zero), and a transaction that loads more
 * fails before it runs. No server-only code: the member's browser states
 * some of these limits too, and holds what Bench prepared to them.
 *
 * What counts: the data of every account the transaction names and 64 bytes
 * for each, and for an upgradeable program the account its code lives in.
 * That account's size isn't in Bench's hands: Solana's loader lets any
 * wallet enlarge it (`ExtendProgram` asks for no authority) up to the
 * largest an account can be, for the rent of the added bytes, or for the
 * transaction's fee alone while the account holds more than its rent. So a
 * limit that fits the programs as they are today could be passed by
 * anybody, and every transaction that states it would fail until a new
 * build of the app is live. These fit every program at its largest.
 *
 * On mainnet, three of the programs Bench's transactions load can be
 * enlarged (read 2026-12-12): Bench's own, DLMM Pro and Token-2022. SPL
 * Token and Metaplex's Token Metadata have no upgrade authority, and the
 * associated token and Memo programs belong to the loader before: their
 * sizes are fixed.
 *
 * Not simply the most everywhere: a block counts 8 cost units for each
 * 32 KiB of the limit, which lowers what a priority fee buys. For a close
 * (30,000 compute units) that is about 7% at 12 MiB and a third at 64 MiB.
 *
 * What a member's browser measures by simulation first (a trade, SOL or
 * tokens sent out, a passkey change) states what the simulation loaded, so
 * it follows the programs' sizes by itself.
 */
const MIB = 1024 * 1024;

/** The largest an account can be, so the largest anybody can make a program's. */
export const LARGEST_ACCOUNT_DATA_SIZE = 10 * MIB;

/** For a transaction that loads Bench's program and no other that can be enlarged. */
export const BENCH_LOADED_DATA_LIMIT = 12 * MIB;

/** For one that loads others beside it: DLMM Pro and Token-2022, or Metaplex's (which can be enlarged on devnet). */
export const SEVERAL_PROGRAMS_LOADED_DATA_LIMIT = 32 * MIB;

/** The most a transaction may load: what Solana allows, and what it takes where a transaction of an older version states nothing (SIMD-0186). */
export const MOST_LOADED_DATA = 64 * MIB;
