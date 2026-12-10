/**
 * An outsider's attempt to create a Bench token's pool on Meteora DLMM Pro,
 * for scripts/close-and-launch-devnet.ts (`--outsider`) and for the
 * end-to-end tests (tests/dlmm-e2e/close-and-launch.e2e.test.ts): DLMM
 * Pro's own `initialize_pool_with_dynamic_config` through Bench's config,
 * as any wallet would send it, and the checks of how DLMM Pro answered.
 *
 * Why it is checked (docs/dlmm-pro.md, section 5): a token's pool is the
 * pool of the token and wrapped SOL through Bench's config, at an address
 * anyone can work out, and whoever creates it sets its fees and who may add
 * liquidity, for good. DLMM Pro creates a pool through the config only for
 * the config's pool creator authority, the program's PDA
 * `["dlmm_pool_creator"]`, which nobody but Bench's program signs for, and
 * that only inside a launch's first step. An outsider can sign as the
 * authority themselves, which isn't the config's, or name the PDA without
 * its signature. One who got through would hold the token's pool address,
 * and the token could never launch on DLMM Pro. Nothing could be stolen,
 * but the token would be stuck. (Before Bench had its config, its pools were
 * launch pools, which anyone holding some of the token could create: Bench's
 * vault holding every token until the launch was what kept strangers out. A
 * pair's launch pool is another address now, and takes nothing from Bench's
 * pool.)
 *
 * `initialize_pool_with_dynamic_config`'s accounts and its data are written
 * out by hand, as dlmm-devnet-pull.ts writes `open_position`'s: the scripts
 * run under Node, which loads no JSON without an import attribute.
 * dlmm-outside-pool.test.ts holds the accounts to DLMM Pro's interface file
 * (anchor/idls/dlmm_pro.json) and the data to the bytes Meteora's SDK wrote
 * (anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json).
 *
 * Pure: no chain access beyond address math, no server-only code, no
 * Meteora SDK.
 */
import {
  AccountRole,
  getBase16Encoder,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
  type TransactionSigner,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../app/generated/bench";
import { decodeDlmmPool } from "../../app/lib/dlmm/accounts";
import {
  findDlmmPoolAddresses,
  type DlmmPoolAddresses,
} from "../../app/lib/dlmm/addresses";
import { findDlmmPoolCreatorAddress } from "../../app/lib/dlmm/bench-addresses";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  dlmmProErrorName,
} from "../../app/lib/dlmm/program";
import {
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../../app/lib/launch-addresses";
import { check, type Check } from "./dlmm-devnet";
import type { AccountData } from "./dlmm-devnet-launch";
import { customErrorAt } from "./dlmm-devnet-pull";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

// ---------------------------------------------------------------- DLMM Pro's instruction

/** `initialize_pool_with_dynamic_config`'s accounts in order, each with whether it is written, whether it signs, and whether it may be left out. */
export const INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS: readonly {
  name: string;
  writable: boolean;
  signer: boolean;
  optional: boolean;
}[] = [
  { name: "pool", writable: true, signer: false, optional: false },
  { name: "token_x_mint", writable: false, signer: false, optional: false },
  { name: "token_y_mint", writable: false, signer: false, optional: false },
  { name: "config", writable: false, signer: false, optional: false },
  {
    name: "tick_array_bitmap_extension",
    writable: true,
    signer: false,
    optional: true,
  },
  { name: "oracle", writable: true, signer: false, optional: false },
  { name: "pool_authority", writable: false, signer: false, optional: false },
  { name: "reserve_x", writable: true, signer: false, optional: false },
  { name: "reserve_y", writable: true, signer: false, optional: false },
  { name: "token_badge_x", writable: false, signer: false, optional: true },
  { name: "token_badge_y", writable: false, signer: false, optional: true },
  { name: "creator", writable: false, signer: false, optional: false },
  { name: "payer", writable: true, signer: true, optional: false },
  {
    name: "pool_creator_authority",
    writable: false,
    signer: true,
    optional: false,
  },
  { name: "token_x_program", writable: false, signer: false, optional: false },
  { name: "token_y_program", writable: false, signer: false, optional: false },
  { name: "system_program", writable: false, signer: false, optional: false },
  { name: "event_authority", writable: false, signer: false, optional: false },
  { name: "program", writable: false, signer: false, optional: false },
];

/**
 * `initialize_pool_with_dynamic_config`'s data as Meteora's SDK writes it
 * for Bench's own pool parameters at tick spacing 32, with an address that
 * is no token state named as the only one that may add and remove
 * liquidity: its discriminator, the fee schedule, the tick spacing, the
 * floor's price, the access rule with that address twice, and the rule's
 * target. What an outsider would pick makes no difference to who may create
 * a pool; these are known to be valid.
 */
export const OUTSIDE_POOL_DATA: ReadonlyUint8Array = getBase16Encoder().encode(
  [
    "955248c5fdfc440f03c0e1e40000000000c027090000000000603e0000ffffff",
    "ff130000000000000020000129b3ba9220cfaa11000000000000000001000201",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "accbdc0d2d56420145ec9e62f43c0a9d974da65c45385238ad5957d80b10dda7",
    "accbdc0d2d56420145ec9e62f43c0a9d974da65c45385238ad5957d80b10dda7",
    "000000000000000000000000000000000100000000000000852a298e71350200",
  ].join("")
);

/**
 * DLMM Pro's `initialize_pool_with_dynamic_config` for the token `mint` and
 * wrapped SOL through `config`, as a wallet would send it: `payer` pays, and
 * `authority` stands as the config's pool creator authority, signing where
 * it is a signer and not where it is an address. Its accounts and their
 * roles are the interface file's, by name; the three optional ones are left
 * out, which Anchor writes as the program's own address, read only. The
 * pool's creator is the payer unless `creator` names another address.
 */
export async function getOutsidePoolInstruction(input: {
  mint: Address;
  config: Address;
  payer: TransactionSigner;
  authority: TransactionSigner | Address;
  creator?: Address;
}): Promise<Instruction> {
  const pool = await findDlmmPoolAddresses({
    mint: input.mint,
    config: input.config,
  });
  const named: Record<string, Address | TransactionSigner> = {
    pool: pool.pool,
    token_x_mint: input.mint,
    token_y_mint: WSOL_MINT_ADDRESS,
    config: input.config,
    oracle: pool.oracle,
    pool_authority: DLMM_POOL_AUTHORITY_ADDRESS,
    reserve_x: pool.reserveX,
    reserve_y: pool.reserveY,
    creator: input.creator ?? input.payer.address,
    payer: input.payer,
    pool_creator_authority: input.authority,
    token_x_program: TOKEN_PROGRAM_ADDRESS,
    token_y_program: TOKEN_PROGRAM_ADDRESS,
    system_program: SYSTEM_PROGRAM,
    event_authority: DLMM_EVENT_AUTHORITY_ADDRESS,
    program: DLMM_PRO_PROGRAM_ADDRESS,
  };
  const accounts: (AccountMeta | AccountSignerMeta)[] =
    INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS.map((meta) => {
      if (meta.optional)
        return {
          address: DLMM_PRO_PROGRAM_ADDRESS,
          role: AccountRole.READONLY,
        };
      const value = named[meta.name];
      const address = typeof value === "string" ? value : value.address;
      if (meta.signer && typeof value !== "string")
        return {
          address,
          role: meta.writable
            ? AccountRole.WRITABLE_SIGNER
            : AccountRole.READONLY_SIGNER,
          signer: value,
        };
      return {
        address,
        role: meta.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
      };
    });
  return {
    programAddress: DLMM_PRO_PROGRAM_ADDRESS,
    accounts,
    data: OUTSIDE_POOL_DATA,
  };
}

// ---------------------------------------------------------------- who an outsider can name

/** DLMM Pro's error for a pool creator authority that isn't the config's (`InvalidPoolCreatorAuthority`). */
export const DLMM_INVALID_POOL_CREATOR_AUTHORITY = 6046;
/** Anchor's error for an account that must sign and didn't (`AccountNotSigner`). */
export const ANCHOR_ACCOUNT_NOT_SIGNER = 3010;
/** The System Program's errors for an address that already holds an account, and for a payer without the lamports an account needs. */
export const SYSTEM_ACCOUNT_ALREADY_IN_USE = 0;
export const SYSTEM_INSUFFICIENT_LAMPORTS = 1;

/**
 * Who an outsider can name as the config's pool creator authority: their
 * own wallet, which signs but isn't the config's; or Bench's PDA, which is
 * the config's but which only Bench's program signs for.
 */
export type OutsidePoolAuthority = "own-signature" | "pda-unsigned";

/** One attempt: whom the outsider names, in the words of its check, and how DLMM Pro must refuse it. */
export type OutsidePoolCase = {
  authority: OutsidePoolAuthority;
  does: string;
  error: number;
  refusal: string;
};

/** The attempts an outsider can make before a token's launch, each with the error DLMM Pro must answer. */
export const OUTSIDE_POOL_CASES: readonly OutsidePoolCase[] = [
  {
    authority: "own-signature",
    does: "signs as the config's pool creator authority themselves",
    error: DLMM_INVALID_POOL_CREATOR_AUTHORITY,
    refusal: "InvalidPoolCreatorAuthority, 6046",
  },
  {
    authority: "pda-unsigned",
    does: "names Bench's PDA as the pool creator authority without its signature",
    error: ANCHOR_ACCOUNT_NOT_SIGNER,
    refusal: "Anchor's AccountNotSigner, 3010",
  },
];

/**
 * The addresses an outsider's attempt on `mint` through `config` turns on:
 * the token's pool through the config and what DLMM Pro creates with it
 * (its oracle and two reserves), and the PDA of Bench's program that is
 * the config's pool creator authority.
 */
export async function findOutsidePoolAddresses(
  input: { mint: Address; config: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<DlmmPoolAddresses & { poolCreator: Address }> {
  const [pool, poolCreator] = await Promise.all([
    findDlmmPoolAddresses(input),
    findDlmmPoolCreatorAddress(programAddress),
  ]);
  return { ...pool, poolCreator };
}

/** One transaction of an outsider's: its instructions, and the place of DLMM Pro's `initialize_pool_with_dynamic_config` among them. */
export type OutsidePoolAttempt = {
  instructions: Instruction[];
  attemptAt: number;
};

/**
 * An outsider's whole attempt as one transaction, for a simulation that
 * needs nothing on the chain beforehand and leaves nothing behind: DLMM
 * Pro's `initialize_pool_with_dynamic_config` through `config`, paid by the
 * outsider, with the authority the case names.
 */
export async function getOutsidePoolAttempt(
  input: {
    mint: Address;
    config: Address;
    outsider: TransactionSigner;
    authority: OutsidePoolAuthority;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<OutsidePoolAttempt> {
  const { mint, config, outsider } = input;
  const authority =
    input.authority === "own-signature"
      ? outsider
      : await findDlmmPoolCreatorAddress(programAddress);
  return {
    instructions: [
      await getOutsidePoolInstruction({
        mint,
        config,
        payer: outsider,
        authority,
      }),
    ],
    attemptAt: 0,
  };
}

// ---------------------------------------------------------------- how DLMM Pro answered

/** How a transaction ended, simulated or landed: the node's error (null where it went through) and its log. */
export type AttemptOutcome = { err: unknown; logs: readonly string[] | null };

/** What it would mean if an outsider's attempt went through. */
const WOULD_HAVE_LANDED =
  "THE ATTEMPT WOULD HAVE LANDED: a stranger could take this token's pool address through Bench's config, and the token could then never launch on DLMM Pro";

/** The node's error as text: its own structure, a bigint as a number. */
const errorText = (err: unknown): string =>
  JSON.stringify(err, (_, value) =>
    typeof value === "bigint" ? Number(value) : value
  );

/** The instruction a node's error names, `{ InstructionError: [index, …] }`; null for any other error. */
function failedAt(err: unknown): number | null {
  if (typeof err !== "object" || err === null || !("InstructionError" in err))
    return null;
  const failure = (err as { InstructionError: unknown }).InstructionError;
  return Array.isArray(failure) && failure.length === 2
    ? Number(failure[0])
    : null;
}

/**
 * How an attempt that should have been refused with `expected` at
 * `attemptAt` ended, for a check's detail: the error where it is the
 * expected one; what it means where the attempt went through; and for any
 * other error what it was, with a word on the one this file can explain
 * (the outsider's wallet can't pay, within the simulation, for the pool's
 * accounts, which DLMM Pro creates before it looks at who signed).
 */
function outcomeText(
  outcome: AttemptOutcome,
  attemptAt: number,
  expected: number
): string {
  if (outcome.err === null || outcome.err === undefined)
    return WOULD_HAVE_LANDED;
  const at = failedAt(outcome.err);
  const code = at === null ? null : customErrorAt(outcome.err, at);
  if (at === attemptAt && code === expected) return `error ${code}`;
  if (at === attemptAt && code === SYSTEM_INSUFFICIENT_LAMPORTS)
    return "the outsider's wallet can't pay for the pool's accounts, which DLMM Pro creates before it looks at who signed (the System Program's error 1): take a member whose wallet holds more, none of it is spent in a simulation";
  if (at === attemptAt && code !== null) {
    const name = dlmmProErrorName(code);
    return `another error: ${code}${name ? ` (DLMM Pro's ${name})` : ""}`;
  }
  return `another error: ${errorText(outcome.err)}`;
}

/**
 * The check of one attempt on a token whose pool doesn't exist yet: DLMM Pro
 * refuses it at the attempt's own instruction with the case's error. An
 * attempt that went through fails the check in capitals: it means the rule
 * that keeps a stranger out is gone.
 */
export function outsidePoolRefusalChecks(input: {
  attempt: OutsidePoolCase;
  attemptAt: number;
  outcome: AttemptOutcome;
}): Check[] {
  const { attempt, attemptAt, outcome } = input;
  return [
    check(
      `DLMM Pro refuses an outsider who ${attempt.does} (${attempt.refusal})`,
      customErrorAt(outcome.err, attemptAt) === attempt.error,
      outcomeText(outcome, attemptAt, attempt.error)
    ),
  ];
}

/**
 * The checks of an attempt on a token whose pool exists: the System Program
 * refuses to create an account at the pool's address, which DLMM Pro asks
 * for before it looks at who signed, and the log names that address as the
 * one in use.
 */
export function outsidePoolInUseChecks(input: {
  pool: Address;
  attemptAt: number;
  outcome: AttemptOutcome;
}): Check[] {
  const { pool, attemptAt, outcome } = input;
  return [
    check(
      "the pool's address is taken: an outsider's attempt to create a pool there is refused as already in use (the System Program's error 0)",
      customErrorAt(outcome.err, attemptAt) === SYSTEM_ACCOUNT_ALREADY_IN_USE,
      outcomeText(outcome, attemptAt, SYSTEM_ACCOUNT_ALREADY_IN_USE)
    ),
    check(
      "the address found in use is the token's pool, by the attempt's log",
      (outcome.logs ?? []).some(
        (line) => line.includes("already in use") && line.includes(pool)
      ),
      outcome.logs ? "" : "the node gave no log"
    ),
  ];
}

/** Who created the pool in `account`; null if it isn't a pool of DLMM Pro's. */
function poolCreatorOf(account: AccountData | null): Address | null {
  if (account?.owner !== DLMM_PRO_PROGRAM_ADDRESS) return null;
  try {
    return decodeDlmmPool(account.data).creator;
  } catch {
    return null;
  }
}

/**
 * Before a token's first step its pool's address is free: nothing of DLMM
 * Pro's lives there. Lamports someone sent to the address are no pool and
 * don't count. A pool there that Bench's program has no record of is
 * someone else's: the address is taken, and the token can't launch on DLMM
 * Pro.
 */
export function outsidePoolFreeChecks(input: {
  pool: AccountData | null;
}): Check[] {
  const taken = input.pool?.owner === DLMM_PRO_PROGRAM_ADDRESS;
  const creator = poolCreatorOf(input.pool);
  return [
    check(
      "the token's pool address is free: no pool lives there before Bench's first step",
      !taken,
      taken
        ? `THE ADDRESS IS TAKEN${creator ? ` by a pool that ${creator} created` : " by an account of DLMM Pro's"}, and Bench's program has no record of it: this token can't launch on DLMM Pro`
        : ""
    ),
  ];
}

/** The pool at a token's pool address is the one the token state created. */
export function outsidePoolCreatorChecks(input: {
  pool: AccountData | null;
  tokenState: Address;
}): Check[] {
  const creator = poolCreatorOf(input.pool);
  return [
    check(
      "the pool at that address is the one the token state created",
      creator === input.tokenState,
      creator === null
        ? "no pool of DLMM Pro's lives there"
        : creator === input.tokenState
          ? ""
          : `created by ${creator}`
    ),
  ];
}

/**
 * Whether two reads of the same addresses found the same accounts there:
 * each missing both times, or there both times under the same owner. A
 * simulation creates and closes nothing. What the accounts hold isn't
 * compared: a pool's bytes change with every trade of anyone's.
 */
export function sameAccountsExist(
  before: readonly (Pick<AccountData, "owner"> | null)[],
  after: readonly (Pick<AccountData, "owner"> | null)[]
): boolean {
  return (
    before.length === after.length &&
    before.every((was, at) => {
      const is = after[at];
      return was === null || is === null ? was === is : was.owner === is.owner;
    })
  );
}
