/**
 * What scripts 25 and 26 share: a transaction an admin script printed for a
 * Squads vault (`--squads <vault>`, scripts/lib/squads-export.ts), taken the
 * way the Squads app's "Import base58 encoded tx" takes it, and run through
 * the Squads v4 program with keys the script holds: a vault transaction, its
 * proposal, the approvals, the execution.
 *
 * The printed document also carries the transaction's message alone, which
 * Squads' backup app imports. It is read here the way that app reads it
 * (`decodeAndDeserialize` in Squads-Protocol/public-v4-client), and must
 * hold the same instructions.
 */
import { utils } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  Message,
  MessageV0,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedMessage,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";

const ZERO_BLOCKHASH = "11111111111111111111111111111111";

/** What an admin script prints in its Squads form. */
export type Printed = {
  action: string;
  mode?: string;
  vault: string;
  transaction: { base58: string; base64: string };
  /** The transaction's message alone: what Squads' backup app imports. */
  message: { base58: string };
  instructions: Array<{
    programAddress: string;
    accounts: Array<{ address: string; signer: boolean; writable: boolean }>;
    data: string;
    dataBase64: string;
  }>;
};

/** One transaction of a run through Squads, as it landed. */
export type Step = {
  label: string;
  signature: string;
  bytes: number;
  err: unknown;
  units: number;
  logs: string[];
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Instructions in the form the admin scripts list them beside their transaction. */
export const listed = (instructions: TransactionInstruction[]) =>
  instructions.map((instruction) => ({
    programAddress: instruction.programId.toBase58(),
    accounts: instruction.keys.map((meta) => ({
      address: meta.pubkey.toBase58(),
      signer: meta.isSigner,
      writable: meta.isWritable,
    })),
    data: Buffer.from(instruction.data).toString("hex"),
    dataBase64: Buffer.from(instruction.data).toString("base64"),
  }));

/**
 * A printed message as Squads' backup app reads it: its instructions, or
 * null where that app would refuse the text (as it refuses a whole
 * transaction: "Message header is invalid").
 */
export function backupAppInstructions(
  text: string
): TransactionInstruction[] | null {
  try {
    const bytes = utils.bytes.bs58.decode(text);
    if (VersionedMessage.deserializeMessageVersion(bytes) !== "legacy")
      return null;
    const legacy = Message.from(bytes);
    return TransactionMessage.decompile(
      VersionedMessage.deserialize(new MessageV0(legacy).serialize()),
      { addressLookupTableAccounts: [] }
    ).instructions;
  } catch {
    return null;
  }
}

/** The Squads document among what an admin script printed (the template's prints its values first). */
export function squadsDocument(stdout: string): Printed {
  const found = stdout
    .split(/^(?=\{)/m)
    .filter((text) => text.trim().startsWith("{"))
    .map((text) => JSON.parse(text) as Printed)
    .filter((document) => document.mode === "squads");
  if (found.length !== 1)
    throw new Error(`${found.length} Squads documents in the output.`);
  return found[0];
}

/**
 * The printed transaction as an import reads it: its instructions, with the
 * vault their payer and only signer. Refuses one that isn't in the printed
 * form (a legacy transaction for this vault, a signature and a blockhash of
 * zeros), whose instructions aren't the ones listed beside it, or whose
 * message, printed beside it for Squads' backup app, isn't the transaction's
 * own or doesn't read there as the same instructions.
 */
export function importedInstructions(
  printed: Printed,
  vault: PublicKey
): TransactionInstruction[] {
  const bytes = utils.bytes.bs58.decode(printed.transaction.base58);
  const transaction = Transaction.from(bytes);
  const viaBackupApp = backupAppInstructions(printed.message?.base58 ?? "");
  const problems = [
    printed.vault !== vault.toBase58() && "printed for another vault",
    !Buffer.from(bytes).equals(
      Buffer.from(printed.transaction.base64, "base64")
    ) && "its base58 and base64 forms differ",
    !transaction.feePayer?.equals(vault) && "the fee payer isn't the vault",
    (transaction.signatures.length !== 1 ||
      transaction.signatures[0].signature !== null) &&
      "it carries a signature",
    transaction.recentBlockhash !== ZERO_BLOCKHASH &&
      "its blockhash isn't zeros",
    JSON.stringify(listed(transaction.instructions)) !==
      JSON.stringify(printed.instructions) &&
      "its instructions aren't the ones listed beside it",
    !Buffer.from(utils.bytes.bs58.decode(printed.message?.base58 ?? "")).equals(
      transaction.serializeMessage()
    ) && "its message form isn't the transaction's own message",
    (viaBackupApp === null ||
      JSON.stringify(listed(viaBackupApp)) !==
        JSON.stringify(printed.instructions)) &&
      "its message form doesn't read as the listed instructions in Squads' backup app",
    backupAppInstructions(printed.transaction.base58) !== null &&
      "the transaction itself reads as a message",
    transaction.instructions.some((instruction) =>
      instruction.keys.some(
        (meta) => meta.isSigner && !meta.pubkey.equals(vault)
      )
    ) && "a signer other than the vault",
  ].filter(Boolean);
  if (problems.length > 0) throw new Error(problems.join("; "));
  return transaction.instructions;
}

/** Until `signature` is confirmed or failed, for at most two minutes. */
export async function confirmed(
  connection: Connection,
  signature: string
): Promise<void> {
  for (let attempt = 0; attempt < 240; attempt++) {
    const { value } = await connection.getSignatureStatuses([signature]);
    const status = value[0];
    if (
      status &&
      (status.err ||
        status.confirmationStatus === "confirmed" ||
        status.confirmationStatus === "finalized")
    )
      return;
    await sleep(500);
  }
}

/** Sends `transaction`, paid by the first signer, and reads how it landed. */
export async function sendAndRead(
  connection: Connection,
  label: string,
  transaction: Transaction,
  signers: Keypair[]
): Promise<Step> {
  transaction.recentBlockhash = (
    await connection.getLatestBlockhash()
  ).blockhash;
  transaction.feePayer = signers[0].publicKey;
  transaction.sign(...signers);
  const wire = transaction.serialize();
  const signature = await connection.sendRawTransaction(wire, {
    skipPreflight: true,
  });
  await confirmed(connection, signature);
  let landed = null;
  for (let attempt = 0; attempt < 40 && !landed; attempt++) {
    landed = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (!landed) await sleep(500);
  }
  return {
    label,
    signature,
    bytes: wire.length,
    err: landed ? (landed.meta?.err ?? null) : "not found",
    units: landed?.meta?.computeUnitsConsumed ?? 0,
    logs: landed?.meta?.logMessages ?? [],
  };
}

/**
 * A vault transaction from `instructions`, its proposal, one approval from
 * each of `approvers`, and the execution tried by `creator` whatever the
 * approvals came to: below the threshold Squads must refuse it.
 */
export async function throughSquads(
  connection: Connection,
  run: {
    multisigPda: PublicKey;
    vault: PublicKey;
    /** Creates, pays the accounts' rent and executes. */
    creator: Keypair;
    approvers: Keypair[];
    instructions: TransactionInstruction[];
  }
) {
  const { multisigPda, vault, creator, approvers, instructions } = run;
  const before = await multisig.accounts.Multisig.fromAccountAddress(
    connection,
    multisigPda
  );
  const transactionIndex = BigInt(before.transactionIndex.toString()) + 1n;
  const steps: Step[] = [];
  steps.push(
    await sendAndRead(
      connection,
      "create and propose",
      new Transaction().add(
        multisig.instructions.vaultTransactionCreate({
          multisigPda,
          transactionIndex,
          creator: creator.publicKey,
          rentPayer: creator.publicKey,
          vaultIndex: 0,
          ephemeralSigners: 0,
          transactionMessage: new TransactionMessage({
            payerKey: vault,
            recentBlockhash: (await connection.getLatestBlockhash()).blockhash,
            instructions,
          }),
        }),
        multisig.instructions.proposalCreate({
          multisigPda,
          transactionIndex,
          creator: creator.publicKey,
          rentPayer: creator.publicKey,
          isDraft: false,
        })
      ),
      [creator]
    )
  );
  const approve = new Transaction();
  for (const approver of approvers)
    approve.add(
      multisig.instructions.proposalApprove({
        multisigPda,
        transactionIndex,
        member: approver.publicKey,
      })
    );
  // The creator pays; an approver that is the creator signs once.
  steps.push(
    await sendAndRead(connection, "approve", approve, [
      creator,
      ...approvers.filter(
        (approver) => !approver.publicKey.equals(creator.publicKey)
      ),
    ])
  );
  const execute = await multisig.instructions.vaultTransactionExecute({
    connection,
    multisigPda,
    transactionIndex,
    member: creator.publicKey,
  });
  steps.push(
    await sendAndRead(
      connection,
      "execute",
      new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
        execute.instruction
      ),
      [creator]
    )
  );
  const [proposal] = multisig.getProposalPda({ multisigPda, transactionIndex });
  const status = (
    await multisig.accounts.Proposal.fromAccountAddress(connection, proposal)
  ).status.__kind;
  return {
    executed: status === "Executed" && steps.every((step) => !step.err),
    status,
    steps,
    transactionIndex,
  };
}
