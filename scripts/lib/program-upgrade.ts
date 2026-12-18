/**
 * A program's upgrade through a multisig (scripts/upgrade-program.ts): the
 * upgradeable loader's `upgrade` instruction, and what must hold before it
 * is handed to the multisig's members.
 *
 * The build is written into a buffer account first, by any wallet (`solana
 * program write-buffer`), and the buffer is handed to the program's upgrade
 * authority (`solana program set-buffer-authority`). The upgrade then
 * copies the buffer's bytes into the program's data account and empties the
 * buffer: the SOL the buffer held, and what the program's account holds
 * above its rent minimum, go to an account the instruction names (the
 * loader calls it the spill account).
 *
 * Read in the loader's own interface (`solana-loader-v3-interface` 8.0.1:
 * `UpgradeableLoaderInstruction::Upgrade`, `UpgradeableLoaderState`), and
 * tried on devnet through a Squads vault at mainnet's sizes
 * (docs/development.md, Going to mainnet, item 4).
 *
 * No node is asked here and no key is read: plain functions.
 */
import { createHash } from "node:crypto";
import {
  AccountRole,
  getAddressDecoder,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";

export const UPGRADEABLE_LOADER_ADDRESS =
  "BPFLoaderUpgradeab1e11111111111111111111111" as Address;
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111" as Address;
const RENT_SYSVAR_ADDRESS =
  "SysvarRent111111111111111111111111111111111" as Address;
const CLOCK_SYSVAR_ADDRESS =
  "SysvarC1ock11111111111111111111111111111111" as Address;

/** A Buffer account before the build's own bytes: its kind (4 bytes) and its authority (1 and 32). */
export const BUFFER_HEADER = 37;
/** A ProgramData account before the program's own bytes: its kind (4), the slot of its last deployment (8) and its upgrade authority (1 and 32). */
export const PROGRAM_DATA_HEADER = 45;
/** The upgradeable loader's number for a Buffer account, little-endian. */
const BUFFER_KIND = [1, 0, 0, 0];
/**
 * The most bytes an account can grow by in an instruction that a program
 * calls, as a multisig calls the loader. The upgrade sets the program's
 * account to the build's size (SIMD-0433), so through a multisig a build
 * can be this much longer than the account and no more: one byte over, the
 * multisig's transaction fails (`InvalidRealloc`) though the same upgrade
 * simulates fine on its own. Tried on devnet on 2026-12-12.
 */
export const MOST_GROWTH_THROUGH_A_PROGRAM = 10_240;

/** What only the upgrade authority can do here, as `upgradeAuthorityProblem` (squads-export.ts) names it. */
export const UPGRADE_PURPOSE = {
  nobody: "nobody can upgrade it",
  only: "only that authority can upgrade it",
};

/** An account as a node gives it, as far as the checks here read it. */
export type LoaderAccount = { owner: string; data: ReadonlyUint8Array };

/**
 * The loader's `upgrade` instruction: `UpgradeableLoaderInstruction::Upgrade`,
 * number 3, with nothing after it. (Since SIMD-0430 a byte may follow that
 * says whether the buffer is emptied; without it the buffer is, as always.)
 * The accounts in the loader's order: the program's data account, the
 * program, the buffer, the account that gets the SOL, the rent and clock
 * sysvars, and the program's upgrade authority, which signs.
 */
export function upgradeInstruction(input: {
  program: Address;
  programData: Address;
  buffer: Address;
  /** Gets what the buffer held, and what the program's account holds above its rent minimum. */
  spill: Address;
  authority: Address;
}): Instruction {
  return {
    programAddress: UPGRADEABLE_LOADER_ADDRESS,
    accounts: [
      { address: input.programData, role: AccountRole.WRITABLE },
      { address: input.program, role: AccountRole.WRITABLE },
      { address: input.buffer, role: AccountRole.WRITABLE },
      { address: input.spill, role: AccountRole.WRITABLE },
      { address: RENT_SYSVAR_ADDRESS, role: AccountRole.READONLY },
      { address: CLOCK_SYSVAR_ADDRESS, role: AccountRole.READONLY },
      { address: input.authority, role: AccountRole.READONLY_SIGNER },
    ],
    data: new Uint8Array([3, 0, 0, 0]),
  };
}

/**
 * Why the account at the buffer's address can't be the upgrade's buffer, or
 * null: it must be a buffer of the upgradeable loader's whose authority is
 * `vault`, the program's own upgrade authority (the loader refuses any
 * other), with a build in it.
 */
export function bufferProblem(
  account: LoaderAccount | null,
  vault: Address
): string | null {
  if (!account)
    return "there is no account at the buffer's address on this cluster (an upgrade empties the buffer it used)";
  if (
    account.owner !== UPGRADEABLE_LOADER_ADDRESS ||
    account.data.length < BUFFER_HEADER ||
    BUFFER_KIND.some((byte, at) => account.data[at] !== byte) ||
    (account.data[4] !== 0 && account.data[4] !== 1)
  )
    return "the account at the buffer's address isn't a buffer of the upgradeable loader's";
  if (account.data[4] === 0)
    return "the buffer has no authority, so no upgrade can use it: write the build into a new buffer";
  const authority = getAddressDecoder().decode(account.data, 5);
  if (authority !== vault)
    return `the buffer's authority is ${authority}, not the vault: hand it over first (solana program set-buffer-authority <buffer> --new-buffer-authority <vault>)`;
  if (account.data.length === BUFFER_HEADER) return "the buffer holds no build";
  return null;
}

/** The build a buffer holds: every byte after its head. */
export function buildOf(buffer: LoaderAccount): ReadonlyUint8Array {
  return buffer.data.subarray(BUFFER_HEADER);
}

/** A build's SHA-256 in hex, as `sha256sum` prints it for the build's file. */
export function sha256Of(build: ReadonlyUint8Array): string {
  return createHash("sha256")
    .update(build as Uint8Array)
    .digest("hex");
}

/** Whether `value` can be a SHA-256 in hex. */
export function isSha256(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value);
}

/** Why the buffer doesn't hold the build that was reviewed, or null: its bytes hash to `expected` (hex). */
export function buildProblem(
  build: ReadonlyUint8Array,
  expected: string
): string | null {
  const held = sha256Of(build);
  if (held === expected.toLowerCase()) return null;
  return `the buffer holds ${build.length} bytes whose SHA-256 is ${held}, not ${expected.toLowerCase()}: it isn't that build`;
}

/**
 * Why the upgrade can't go through a multisig as it stands, or null: the
 * program's data account, `accountBytes` long now, becomes the build's
 * size, and through a multisig it can grow by
 * `MOST_GROWTH_THROUGH_A_PROGRAM` bytes at most. A shorter build is fine.
 */
export function growthProblem(input: {
  /** The program's data account as it is now, head and all. */
  accountBytes: number;
  buildBytes: number;
  program: Address;
}): string | null {
  const growth = PROGRAM_DATA_HEADER + input.buildBytes - input.accountBytes;
  if (growth <= MOST_GROWTH_THROUGH_A_PROGRAM) return null;
  // What is missing, and no less than the loader takes in one extension.
  const extension = Math.max(
    MOST_GROWTH_THROUGH_A_PROGRAM,
    growth - MOST_GROWTH_THROUGH_A_PROGRAM
  );
  return (
    `the build needs the program's account ${growth} bytes longer, and through a multisig an upgrade can add ${MOST_GROWTH_THROUGH_A_PROGRAM} at most: ` +
    `extend the program first, which any wallet can do and the multisig can't (solana program extend ${input.program} ${extension}), then run this again`
  );
}

/**
 * Why `spill` can't be the account the SOL comes back to, or null. The
 * loader refuses the buffer and the program's own accounts there. Beyond
 * that it would pay any address, so this wants a wallet that is on the
 * cluster already (the System Program's, with SOL in it): a mistyped
 * address, or a token account's, would take the SOL for good.
 */
export function spillProblem(input: {
  spill: Address;
  account: { owner: string; lamports: bigint } | null;
  program: Address;
  programData: Address;
  buffer: Address;
}): string | null {
  const { spill, account } = input;
  if (spill === input.buffer)
    return "the SOL can't come back to the buffer itself: name a wallet";
  if (spill === input.program || spill === input.programData)
    return "the SOL can't come back to the program's own accounts: name a wallet";
  if (!account || account.lamports === 0n)
    return `there is no account at ${spill} on this cluster: name a wallet that holds SOL already, so that a mistyped address can't take what comes back`;
  if (account.owner !== SYSTEM_PROGRAM_ADDRESS)
    return `${spill} isn't a wallet (its owner is ${account.owner}): name a wallet, so that what comes back can be moved again`;
  return null;
}

/**
 * What the upgrade pays to the account it names: what the buffer and the
 * program's data account hold together, less the rent minimum of the
 * program's account at the build's size (`rentMinimumAfter`). Null where
 * they hold less than that: the loader refuses the upgrade then.
 */
export function comesBack(input: {
  bufferLamports: bigint;
  programDataLamports: bigint;
  rentMinimumAfter: bigint;
}): bigint | null {
  const back =
    input.bufferLamports + input.programDataLamports - input.rentMinimumAfter;
  return back >= 0n ? back : null;
}

/** Lamports in SOL, with all nine places. */
export function solOf(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const rest = (lamports % 1_000_000_000n).toString().padStart(9, "0");
  return `${whole}.${rest}`;
}
