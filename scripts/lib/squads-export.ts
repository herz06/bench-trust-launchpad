/**
 * The admin scripts' Squads mode (`--squads <vault address>`). On mainnet
 * Bench's admin is the vault of a Squads multisig: an address only the
 * Squads program can sign for, so no key file can send its instructions.
 * In this mode a script signs and sends nothing. It prints its instructions
 * as one transaction for the Squads app (Developers, Transaction Builder,
 * "Import base58 encoded tx"), where the multisig's members sign.
 *
 * What the app imports is what `solana-verify export-pda-tx --encoding
 * base58` prints (Solana's verified-builds docs): a whole transaction with
 * a legacy message, the vault as its fee payer and only signer, one
 * signature slot of 64 zero bytes and a recent blockhash of 32 zero bytes.
 * The app reads the instructions out of it; as it stands it can't be sent,
 * unsigned and with no block's hash. No compute-budget instruction is
 * added. The Squads app took this form on mainnet on 2026-12-01: a memo
 * for Bench's vault, imported and simulated there, and not initiated.
 *
 * Squads' backup app (backup.app.squads.so, the open-source client to use
 * when the Squads app can't be reached) imports another text: the
 * transaction's message alone, and it refuses the transaction ("Message
 * header is invalid"). So the message is printed beside the transaction.
 * It is the same bytes without their first 65, the signature count and the
 * one empty signature. That app shows an instruction's data in base64,
 * where the listing here had hex alone, so the listing carries both. Tried
 * on devnet on 2026-12-01 (docs/docs-index.md, step 27).
 *
 * Nothing here reads a key file, and nothing is sent: the node is asked
 * for balances, one account and one simulation. Where the node can't be
 * asked, the failure is passed on by its kind alone, since an error's own
 * text can carry the RPC URL, and with it an API key.
 */
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase16Decoder,
  getBase58Decoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionEncoder,
  isAddress,
  isSolanaError,
  pipe,
  setTransactionMessageFeePayer,
  type Address,
  type Base64EncodedWireTransaction,
  type GetAccountInfoApi,
  type GetBalanceApi,
  type GetMinimumBalanceForRentExemptionApi,
  type Instruction,
  type ReadonlyUint8Array,
  type Rpc,
  type SimulateTransactionApi,
} from "@solana/kit";

const ZERO_ADDRESS = "11111111111111111111111111111111";

// ---------------------------------------------------------------- the vault and the scripts' arguments

export const SQUADS_FLAG = "--squads";

const VAULT_REFUSAL =
  "the multisig's vault must be a Solana address, not the all-zero key";

/** Whether `value` can be a multisig's vault: a Solana address, and not the all-zero one. */
function isVaultAddress(value: string): value is Address {
  return isAddress(value) && value !== ZERO_ADDRESS;
}

/**
 * Who signs for the admin, as a script's arguments say it: a keypair file,
 * or with `--squads <vault address>` a multisig's vault. `rest` is what
 * follows on the command line.
 */
export type AdminArgument =
  | { mode: "key"; keypairPath: string; rest: string[] }
  | { mode: "squads"; vault: Address; rest: string[] };

/**
 * Reads the admin's place in a script's arguments: `args` starts where the
 * script takes `<admin-keypair.json>`, and `--squads <vault address>` (two
 * arguments) may stand there instead. Null where nothing stands there.
 * Throws, in fixed words, for `--squads` without an address a vault can
 * have.
 */
export function parseAdminArgument(
  args: readonly string[]
): AdminArgument | null {
  const [first, second] = args;
  if (first === undefined) return null;
  if (first !== SQUADS_FLAG)
    return { mode: "key", keypairPath: first, rest: args.slice(1) };
  if (second === undefined || !isVaultAddress(second))
    throw new Error(`${SQUADS_FLAG} takes an address: ${VAULT_REFUSAL}`);
  return { mode: "squads", vault: second, rest: args.slice(2) };
}

/** `parseAdminArgument` for a script: ends it, with the reason, for arguments that function refuses. */
export function requireAdminArgument(
  args: readonly string[]
): AdminArgument | null {
  try {
    return parseAdminArgument(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "bad arguments");
    process.exit(1);
  }
}

// ---------------------------------------------------------------- the transaction the Squads app imports

/** One instruction as the transaction carries it, for the owner to compare with what the Squads app shows. */
export type SquadsInstruction = {
  programAddress: Address;
  /**
   * In the instruction's order. The flags are the transaction's, as any
   * reader of its bytes sees them: one role for each account, the widest
   * any instruction gives it, and the vault, as the fee payer, always
   * signer and writable.
   */
  accounts: { address: Address; signer: boolean; writable: boolean }[];
  /** The instruction's data, in hex. */
  data: string;
  /** The same data in base64, as Squads' backup app shows it. */
  dataBase64: string;
};

export type SquadsExport = {
  /** The whole transaction in base58: what the Squads app imports. */
  base58: string;
  /** The same bytes in base64: what a node simulates. */
  base64: Base64EncodedWireTransaction;
  /**
   * The transaction's message alone, in base58: what Squads' backup app
   * imports. The transaction without its first 65 bytes, the signature
   * count and the one empty signature.
   */
  messageBase58: string;
  instructions: SquadsInstruction[];
};

/**
 * `instructions` as one transaction the Squads app imports, with `vault`
 * as its fee payer and only signer. Each instruction is built with the
 * vault where it wants the admin's signature (`createNoopSigner(vault)`).
 *
 * Throws, in fixed words, for a vault that isn't an address, for no
 * instruction at all, and for instructions that need a signature besides
 * the vault's: the multisig can give only the vault's.
 *
 * The listing is read back from the transaction's own bytes, so it says
 * what the owner hands to Squads, not what a script meant to put there.
 */
export function exportForSquads(
  vault: string,
  instructions: readonly Instruction[]
): SquadsExport {
  if (!isVaultAddress(vault)) throw new Error(VAULT_REFUSAL);
  if (instructions.length === 0)
    throw new Error("there is no instruction to hand to the multisig");
  // No lifetime is set, and nobody signs: @solana/kit then writes the recent
  // blockhash as 32 zero bytes and the vault's signature as 64, which is the
  // form the Squads app imports.
  const transaction = compileTransaction(
    pipe(
      createTransactionMessage({ version: "legacy" }),
      (m) => setTransactionMessageFeePayer(vault, m),
      (m) => appendTransactionMessageInstructions(instructions, m)
    )
  );
  const message = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (message.version !== "legacy")
    throw new Error("the transaction isn't a legacy one");
  const { header, staticAccounts } = message;
  if (header.numSignerAccounts !== 1 || staticAccounts[0] !== vault)
    throw new Error(
      "an instruction needs a signature besides the vault's: it can't go through the multisig alone"
    );

  // A message lists its accounts as signers first, then the others, the
  // writable ones first in each group: an account's place gives its flags.
  const firstReadonlySigner =
    header.numSignerAccounts - header.numReadonlySignerAccounts;
  const firstReadonlyOther =
    staticAccounts.length - header.numReadonlyNonSignerAccounts;
  const account = (index: number) => {
    const signer = index < header.numSignerAccounts;
    return {
      address: staticAccounts[index],
      signer,
      writable: signer
        ? index < firstReadonlySigner
        : index < firstReadonlyOther,
    };
  };
  const hex = getBase16Decoder();
  const base64 = getBase64Decoder();
  return {
    base58: getBase58Decoder().decode(
      getTransactionEncoder().encode(transaction)
    ),
    base64: getBase64EncodedWireTransaction(transaction),
    messageBase58: getBase58Decoder().decode(transaction.messageBytes),
    instructions: message.instructions.map((instruction) => {
      const data = instruction.data ?? new Uint8Array(0);
      return {
        programAddress: staticAccounts[instruction.programAddressIndex],
        accounts: (instruction.accountIndices ?? []).map(account),
        data: hex.decode(data),
        dataBase64: base64.decode(data),
      };
    }),
  };
}

// ---------------------------------------------------------------- asking the node

/** The node, as far as this module asks it: balances, one account, and simulations. */
export type SquadsRpc = Rpc<
  GetAccountInfoApi &
    GetBalanceApi &
    GetMinimumBalanceForRentExemptionApi &
    SimulateTransactionApi
>;

/**
 * The answer to `request`. A failure is passed on by its kind alone: an
 * error's own text can carry the RPC URL, and with it an API key.
 */
export async function asked<T>(
  what: string,
  request: () => Promise<T>
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const kind = isSolanaError(error)
      ? `SolanaError ${error.context.__code}`
      : error instanceof Error
        ? error.name
        : "error";
    throw new Error(`${what} couldn't be asked of the node (${kind})`);
  }
}

/** JSON of what a node answered: its numbers arrive as bigints, which JSON.stringify refuses. */
function jsonOf(value: unknown): string {
  return String(
    JSON.stringify(value, (_, part: unknown) =>
      typeof part !== "bigint"
        ? part
        : part >= BigInt(Number.MIN_SAFE_INTEGER) &&
            part <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(part)
          : part.toString()
    )
  );
}

/** A simulation the cluster refused. Its message is the cluster's error as JSON; `logs` is what the programs wrote. */
export class SquadsSimulationError extends Error {
  readonly logs: readonly string[];
  constructor(err: unknown, logs: readonly string[] | null) {
    super(`the simulation failed: ${jsonOf(err)}`);
    this.name = "SquadsSimulationError";
    this.logs = logs ?? [];
  }
}

/**
 * Simulates the exported transaction as it is, so that one the program
 * would refuse is never handed to the owner. The node doesn't check the
 * signature, since nobody has signed, and puts a recent blockhash in the
 * place of the zeros. Throws a SquadsSimulationError for a refusal.
 *
 * The vault pays the simulation's fee, as its fee payer: `vaultFundingProblem`
 * says beforehand what it must hold for that.
 */
export async function simulateForSquads(
  rpc: SquadsRpc,
  exported: Pick<SquadsExport, "base64">
): Promise<void> {
  const value = await asked("the simulation", async () => {
    const answer = await rpc
      .simulateTransaction(exported.base64, {
        encoding: "base64",
        commitment: "confirmed",
        sigVerify: false,
        replaceRecentBlockhash: true,
      })
      .send();
    return answer.value;
  });
  // Anything but an explicit "no error" counts as a refusal.
  if (value.err !== null)
    throw new SquadsSimulationError(value.err, value.logs);
}

// ---------------------------------------------------------------- what the vault must hold

/** One signature's fee, which the simulation charges the vault as its fee payer. */
export const SIMULATION_FEE_LAMPORTS = 5_000n;

/** Lamports an instruction takes out of the vault, and what for (as the refusal names it). */
export type VaultPayment = { lamports: bigint; purpose: string };

/**
 * Why the vault can't stand for these instructions yet, or null: it must
 * hold what they take from it, its own rent minimum after that (Solana
 * refuses a payment that leaves a wallet below it), and the fee of this
 * script's simulation. The multisig's own transaction charges the vault no
 * fee, so the last 5,000 lamports stay in the vault; a vault holding less
 * is refused here although Squads might get the instructions through.
 */
export function vaultFundingProblem(input: {
  vaultLamports: bigint;
  /** The rent minimum of an account without data, as the vault is. */
  rentMinimum: bigint;
  takes?: VaultPayment;
}): string | null {
  const taken = input.takes?.lamports ?? 0n;
  const needs = taken + input.rentMinimum + SIMULATION_FEE_LAMPORTS;
  if (input.vaultLamports >= needs) return null;
  return (
    `the vault holds ${input.vaultLamports} lamports and needs ${needs}: ` +
    (taken > 0n ? `${taken} for ${input.takes?.purpose}, ` : "") +
    `${input.rentMinimum} as its own rent minimum, and ${SIMULATION_FEE_LAMPORTS} for the fee this script's simulation charges it (the simulation spends nothing). Send SOL to the vault first`
  );
}

/**
 * What `account` lacks of the rent minimum for `space` bytes of data: what
 * an instruction that creates the account, or fills it up, takes from its
 * payer. Lamports already there count, as they do for the program.
 */
export async function rentShortfall(
  rpc: SquadsRpc,
  account: Address,
  space: number
): Promise<bigint> {
  const minimum = await asked("the rent minimum", () =>
    rpc.getMinimumBalanceForRentExemption(BigInt(space)).send()
  );
  const { value: held } = await asked("the account's balance", () =>
    rpc.getBalance(account).send()
  );
  return minimum > held ? minimum - held : 0n;
}

// ---------------------------------------------------------------- the program's upgrade authority

const UPGRADEABLE_LOADER =
  "BPFLoaderUpgradeab1e11111111111111111111111" as Address;
/** A ProgramData account before the program's own bytes: its kind (4 bytes), the slot of its last deployment (8) and its upgrade authority (1 and 32). */
const PROGRAM_DATA_HEADER = 45;
/** The upgradeable loader's number for a ProgramData account, little-endian. */
const PROGRAM_DATA_KIND = [3, 0, 0, 0];

/** A program's ProgramData account: the upgradeable loader's address for it, where its upgrade authority is written. */
export async function findProgramDataAddress(
  program: Address
): Promise<Address> {
  const [programData] = await getProgramDerivedAddress({
    programAddress: UPGRADEABLE_LOADER,
    seeds: [getAddressEncoder().encode(program)],
  });
  return programData;
}

/** What only a program's upgrade authority can do, as a refusal names it: `initialize_global` unless a script says otherwise. */
export type UpgradeAuthorityPurpose = { nobody: string; only: string };

const INITIALIZE_GLOBAL_PURPOSE: UpgradeAuthorityPurpose = {
  nobody: "nobody can create its global settings (initialize_global)",
  only: "only that authority can create the global settings (initialize_global)",
};

/**
 * Why `vault` can't sign `initialize_global` (or what `purpose` names), or
 * null: the program takes it only from its upgrade authority, which the
 * first 45 bytes of its ProgramData account (`header`; null where the
 * account doesn't exist) name.
 */
export function upgradeAuthorityProblem(
  header: ReadonlyUint8Array | null,
  vault: Address,
  purpose: UpgradeAuthorityPurpose = INITIALIZE_GLOBAL_PURPOSE
): string | null {
  if (!header) return "the program isn't on this cluster";
  const none = header[12] === 0;
  if (
    header.length < PROGRAM_DATA_HEADER ||
    PROGRAM_DATA_KIND.some((byte, at) => header[at] !== byte) ||
    (!none && header[12] !== 1)
  )
    return "the program's ProgramData account can't be read";
  if (none) return `the program has no upgrade authority: ${purpose.nobody}`;
  if (getAddressDecoder().decode(header, 13) !== vault)
    return `the vault isn't the program's upgrade authority: ${purpose.only}`;
  return null;
}

/** Throws, with the reason, unless `vault` is the upgrade authority of `program` on this cluster. */
export async function requireUpgradeAuthority(
  rpc: SquadsRpc,
  program: Address,
  vault: Address
): Promise<void> {
  const programData = await findProgramDataAddress(program);
  const { value } = await asked("the program's ProgramData account", () =>
    rpc
      .getAccountInfo(programData, {
        encoding: "base64",
        // Its head only: the program's own bytes follow it.
        dataSlice: { offset: 0, length: PROGRAM_DATA_HEADER },
      })
      .send()
  );
  const problem = upgradeAuthorityProblem(
    value ? getBase64Encoder().encode(value.data[0]) : null,
    vault
  );
  if (problem) throw new Error(problem);
}

// ---------------------------------------------------------------- what a script prints

export const SQUADS_NEXT =
  "Squads app: Developers, Transaction Builder, Add instruction, Import base58 encoded tx: paste transaction.base58. Compare the instructions with what Squads shows, simulate there, then Initiate Transaction.";

/** The same through Squads' backup app, for when the Squads app can't be reached. */
export const SQUADS_BACKUP =
  "If the Squads app can't be reached, Squads' backup app (backup.app.squads.so): give it an RPC URL on its Settings page and the multisig account's address, not the vault's. Transactions, Import Transaction: paste message.base58. Compare the instructions with what it shows (each instruction's dataBase64), Simulate, Import, then load the page again to see the new transaction.";

/**
 * What a script prints in Squads mode: the transaction, its message alone,
 * what is in them, and what to do with each.
 */
export function squadsOutput(
  action: string,
  vault: Address,
  exported: SquadsExport
) {
  return {
    action,
    mode: "squads" as const,
    vault,
    transaction: { base58: exported.base58, base64: exported.base64 },
    message: { base58: exported.messageBase58 },
    instructions: exported.instructions,
    next: SQUADS_NEXT,
    backup: SQUADS_BACKUP,
  };
}

/**
 * The last step of every script's Squads mode: the transaction is made,
 * the vault's balance checked, the transaction simulated, and only then
 * printed. A refusal on the way throws, and nothing is printed.
 */
export async function printForSquads(
  rpc: SquadsRpc,
  input: {
    action: string;
    vault: Address;
    instructions: readonly Instruction[];
    /** What the instructions take out of the vault, where they take anything. */
    takes?: VaultPayment;
  }
): Promise<void> {
  const exported = exportForSquads(input.vault, input.instructions);
  const rentMinimum = await asked("the rent minimum", () =>
    rpc.getMinimumBalanceForRentExemption(0n).send()
  );
  const { value: vaultLamports } = await asked("the vault's balance", () =>
    rpc.getBalance(input.vault).send()
  );
  const problem = vaultFundingProblem({
    vaultLamports,
    rentMinimum,
    takes: input.takes,
  });
  if (problem) throw new Error(problem);
  await simulateForSquads(rpc, exported);
  console.log(
    JSON.stringify(squadsOutput(input.action, input.vault, exported), null, 2)
  );
}
