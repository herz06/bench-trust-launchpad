/**
 * An outsider's attempt to create a Bench token's pool on Meteora DLMM Pro,
 * for scripts/close-and-launch-devnet.ts (`--outsider`) and for the
 * end-to-end tests (tests/dlmm-e2e/close-and-launch.e2e.test.ts): DLMM
 * Pro's own `initialize_launch_pool` as any wallet would send it, the
 * instructions a simulation needs in front of it, and the checks of how
 * DLMM Pro answered.
 *
 * Why it is checked (docs/creator-withdrawal-model.md, Known limits on DLMM
 * Pro): a token and wrapped SOL have one launch pool, at an address anyone
 * can work out, and whoever creates it sets its fees and who may add
 * liquidity, for good. Bench has no config of Meteora's that keeps that
 * address for it. What keeps a stranger from creating the pool of a token
 * that hasn't launched is one rule of DLMM Pro's, that the payer must hold
 * some of both tokens, together with the fact that Bench's vault holds
 * every token there is until the launch. A stranger who got through would
 * hold the token's one pool address, and the token could never launch on
 * DLMM Pro. Nothing could be stolen, but the token would be stuck.
 *
 * `initialize_launch_pool`'s accounts and its data are written out by hand,
 * as dlmm-devnet-pull.ts writes `open_position`'s: the scripts run under
 * Node, which loads no JSON without an import attribute.
 * dlmm-outside-pool.test.ts holds the accounts to DLMM Pro's interface file
 * (anchor/idls/dlmm_pro.json) and the data to the bytes Meteora's SDK wrote
 * (anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json).
 *
 * Pure: no chain access beyond address math, no server-only code, no
 * Meteora SDK.
 */
import {
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getSyncNativeInstruction,
} from "@solana-program/token";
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
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenVaultPda,
} from "../../app/generated/bench";
import { decodeDlmmPool } from "../../app/lib/dlmm/accounts";
import { findDlmmLaunchPoolAddresses } from "../../app/lib/dlmm/addresses";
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
import { TOTAL_SUPPLY } from "../../app/lib/launch-template";
import {
  findTraderAccounts,
  getTransferInstruction,
} from "../../app/lib/trade/instructions";
import { check, type Check } from "./dlmm-devnet";
import type { AccountData } from "./dlmm-devnet-launch";
import { customErrorAt } from "./dlmm-devnet-pull";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

// ---------------------------------------------------------------- DLMM Pro's instruction

/** `initialize_launch_pool`'s accounts in order, each with whether it is written, whether it signs, and whether it may be left out. */
export const INITIALIZE_LAUNCH_POOL_ACCOUNTS: readonly {
  name: string;
  writable: boolean;
  signer: boolean;
  optional: boolean;
}[] = [
  { name: "pool", writable: true, signer: false, optional: false },
  { name: "token_x_mint", writable: false, signer: false, optional: false },
  { name: "token_y_mint", writable: false, signer: false, optional: false },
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
  { name: "token_x_program", writable: false, signer: false, optional: false },
  { name: "token_y_program", writable: false, signer: false, optional: false },
  { name: "system_program", writable: false, signer: false, optional: false },
  { name: "user_token_x", writable: false, signer: false, optional: false },
  { name: "user_token_y", writable: false, signer: false, optional: false },
  { name: "event_authority", writable: false, signer: false, optional: false },
  { name: "program", writable: false, signer: false, optional: false },
];

/**
 * `initialize_launch_pool`'s data as Meteora's SDK writes it for Bench's own
 * pool parameters at tick spacing 32, with an address that is no token
 * state named as the only one that may add and remove liquidity: its
 * discriminator, the fee schedule, the tick spacing, the floor's price, the
 * access rule with that address twice, and the rule's target. What an
 * outsider would pick makes no difference to who may create a pool; these
 * are known to be valid.
 */
export const OUTSIDE_POOL_DATA: ReadonlyUint8Array = getBase16Encoder().encode(
  [
    "5d0771d0cd928c5603c0e1e40000000000c027090000000000603e0000ffffff",
    "ff130000000000000020000129b3ba9220cfaa11000000000000000001000201",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "accbdc0d2d56420145ec9e62f43c0a9d974da65c45385238ad5957d80b10dda7",
    "accbdc0d2d56420145ec9e62f43c0a9d974da65c45385238ad5957d80b10dda7",
    "000000000000000000000000000000000100000000000000852a298e71350200",
  ].join("")
);

/**
 * DLMM Pro's `initialize_launch_pool` for the token `mint` and wrapped SOL,
 * as a wallet would send it: `payer` pays, and shows `proofX` and `proofY`
 * as its own holdings of the two tokens. Its accounts and their roles are
 * the interface file's, by name; the three optional ones are left out,
 * which Anchor writes as the program's own address, read only. Only the
 * payer signs. The pool's creator is the payer unless `creator` names
 * another address.
 */
export async function getOutsidePoolInstruction(input: {
  mint: Address;
  payer: TransactionSigner;
  proofX: Address;
  proofY: Address;
  creator?: Address;
}): Promise<Instruction> {
  const pool = await findDlmmLaunchPoolAddresses({ mint: input.mint });
  const named: Record<string, Address | TransactionSigner> = {
    pool: pool.pool,
    token_x_mint: input.mint,
    token_y_mint: WSOL_MINT_ADDRESS,
    oracle: pool.oracle,
    pool_authority: DLMM_POOL_AUTHORITY_ADDRESS,
    reserve_x: pool.reserveX,
    reserve_y: pool.reserveY,
    creator: input.creator ?? input.payer.address,
    payer: input.payer,
    token_x_program: TOKEN_PROGRAM_ADDRESS,
    token_y_program: TOKEN_PROGRAM_ADDRESS,
    system_program: SYSTEM_PROGRAM,
    user_token_x: input.proofX,
    user_token_y: input.proofY,
    event_authority: DLMM_EVENT_AUTHORITY_ADDRESS,
    program: DLMM_PRO_PROGRAM_ADDRESS,
  };
  const accounts: (AccountMeta | AccountSignerMeta)[] =
    INITIALIZE_LAUNCH_POOL_ACCOUNTS.map((meta) => {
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

// ---------------------------------------------------------------- what an outsider can show

/** DLMM Pro's error for a payer that doesn't hold the tokens it shows (`InvalidTokenOwnerProof`). */
export const DLMM_INVALID_TOKEN_OWNER_PROOF = 6007;
/** Anchor's errors for a token account of another mint, and of another owner, than an instruction asks for (`ConstraintTokenMint`, `ConstraintTokenOwner`). */
export const ANCHOR_CONSTRAINT_TOKEN_MINT = 2014;
export const ANCHOR_CONSTRAINT_TOKEN_OWNER = 2015;
/** The System Program's errors for an address that already holds an account, and for a payer without the lamports an account needs. */
export const SYSTEM_ACCOUNT_ALREADY_IN_USE = 0;
export const SYSTEM_INSUFFICIENT_LAMPORTS = 1;

/**
 * What an outsider can show DLMM Pro as their holding of a token that
 * hasn't launched: their own token account, which is empty; Bench's vault,
 * which holds the supply and isn't theirs; or their wrapped SOL, which
 * isn't the token.
 */
export type OutsidePoolProof = "own-account" | "vault" | "wrapped-sol";

/** One attempt: what the outsider shows, in the words of its check, and how DLMM Pro must refuse it. */
export type OutsidePoolCase = {
  proof: OutsidePoolProof;
  shows: string;
  error: number;
  refusal: string;
};

/** The attempts an outsider can make before a token's launch, each with the error DLMM Pro must answer. */
export const OUTSIDE_POOL_CASES: readonly OutsidePoolCase[] = [
  {
    proof: "own-account",
    shows: "their own token account, which is empty",
    error: DLMM_INVALID_TOKEN_OWNER_PROOF,
    refusal: "InvalidTokenOwnerProof, 6007",
  },
  {
    proof: "vault",
    shows: "Bench's vault, which holds the supply and isn't theirs",
    error: ANCHOR_CONSTRAINT_TOKEN_OWNER,
    refusal: "Anchor's ConstraintTokenOwner, 2015",
  },
  {
    proof: "wrapped-sol",
    shows: "their wrapped SOL in the token's place",
    error: ANCHOR_CONSTRAINT_TOKEN_MINT,
    refusal: "Anchor's ConstraintTokenMint, 2014",
  },
];

/**
 * The addresses an outsider's attempt on `mint` turns on: the token's
 * launch pool, the outsider's own token accounts for the token and for
 * wrapped SOL (their associated ones), and Bench's vault of the token.
 */
export async function findOutsidePoolAddresses(
  input: { mint: Address; outsider: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<{ pool: Address; tokens: Address; wsol: Address; vault: Address }> {
  const [{ pool }, { tokens, wsol }, [vault]] = await Promise.all([
    findDlmmLaunchPoolAddresses({ mint: input.mint }),
    findTraderAccounts(input.outsider, input.mint),
    findTokenVaultPda({ mint: input.mint }, { programAddress }),
  ]);
  return { pool, tokens, wsol, vault };
}

/** Lamports an outsider wraps for an attempt: any amount is a holding of wrapped SOL, which anyone can have. */
export const OUTSIDER_WRAPPED_LAMPORTS = 1_000n;

/** One transaction of an outsider's: its instructions, and the place of DLMM Pro's `initialize_launch_pool` among them. */
export type OutsidePoolAttempt = {
  instructions: Instruction[];
  attemptAt: number;
};

/**
 * An outsider's whole attempt as one transaction, for a simulation that
 * needs nothing on the chain beforehand and leaves nothing behind: the
 * outsider's token account for the mint (created if missing; it stays
 * empty), their wrapped-SOL account (created if missing) with a few
 * lamports wrapped, then DLMM Pro's `initialize_launch_pool` showing
 * `proof` in the token's place and that wrapped SOL beside it.
 */
export async function getOutsidePoolAttempt(
  input: {
    mint: Address;
    outsider: TransactionSigner;
    proof: OutsidePoolProof;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<OutsidePoolAttempt> {
  const { mint, outsider } = input;
  const { tokens, wsol, vault } = await findOutsidePoolAddresses(
    { mint, outsider: outsider.address },
    programAddress
  );
  const shown = { "own-account": tokens, vault, "wrapped-sol": wsol };
  const create = (of: Address) =>
    getCreateAssociatedTokenIdempotentInstructionAsync({
      payer: outsider,
      owner: outsider.address,
      mint: of,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
  const instructions: Instruction[] = [
    await create(mint),
    await create(WSOL_MINT_ADDRESS),
    getTransferInstruction({
      from: outsider,
      to: wsol,
      lamports: OUTSIDER_WRAPPED_LAMPORTS,
    }),
    getSyncNativeInstruction({ account: wsol }),
    await getOutsidePoolInstruction({
      mint,
      payer: outsider,
      proofX: shown[input.proof],
      proofY: wsol,
    }),
  ];
  return { instructions, attemptAt: instructions.length - 1 };
}

// ---------------------------------------------------------------- how DLMM Pro answered

/** How a transaction ended, simulated or landed: the node's error (null where it went through) and its log. */
export type AttemptOutcome = { err: unknown; logs: readonly string[] | null };

/** What it would mean if an outsider's attempt went through. */
const WOULD_HAVE_LANDED =
  "THE ATTEMPT WOULD HAVE LANDED: a stranger could take this token's one pool address, and the token could then never launch on DLMM Pro";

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
 * other error what it was, with a word on the two this file can explain
 * (the outsider's wallet can't pay within the simulation; the outsider's
 * own accounts couldn't be prepared).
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
  if (at !== null && at <= attemptAt && code === SYSTEM_INSUFFICIENT_LAMPORTS)
    return "the outsider's wallet can't pay for what the transaction creates before DLMM Pro looks at what it is shown (the System Program's error 1): take a member whose wallet holds more, none of it is spent in a simulation";
  if (at !== null && at < attemptAt)
    return `the outsider's own token accounts couldn't be prepared, at instruction ${at}: ${errorText(outcome.err)}`;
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
      `DLMM Pro refuses an outsider who shows ${attempt.shows} (${attempt.refusal})`,
      customErrorAt(outcome.err, attemptAt) === attempt.error,
      outcomeText(outcome, attemptAt, attempt.error)
    ),
  ];
}

/**
 * The checks of an attempt on a token whose pool exists: the System Program
 * refuses to create an account at the pool's address, whatever the outsider
 * shows and holds, and the log names that address as the one in use.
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

/**
 * Before the attempts on a token that hasn't launched: Bench's vault holds
 * every token there is, so nobody else has one to show DLMM Pro.
 */
export function outsidePoolVaultChecks(input: {
  /** Base units in Bench's token vault; null if it couldn't be read. */
  vaultTokens: bigint | null;
}): Check[] {
  return [
    check(
      "Bench's vault holds the whole supply: nobody else has a token to show",
      input.vaultTokens === TOTAL_SUPPLY,
      `${input.vaultTokens ?? "?"} base units`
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
 * Before a token's first step its launch pool's address is free: nothing of
 * DLMM Pro's lives there. Lamports someone sent to the address are no pool
 * and don't count. A pool there that Bench's program has no record of is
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

/** The pool at a token's launch-pool address is the one the token state created. */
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
