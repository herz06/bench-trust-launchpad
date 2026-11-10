/**
 * Shared by the admin scripts for the launch settings (set-damm-config.ts,
 * set-template.ts, freeze-template.ts, open-launches.ts): load the admin's
 * keypair, check it is the global settings' admin, and send one instruction
 * as a version 1 transaction.
 */
import { readFileSync } from "node:fs";
import {
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import {
  fetchMaybeGlobal,
  findGlobalPda,
  type Global,
} from "../../app/generated/bench";

export type Rpc = ReturnType<typeof createSolanaRpc>;

export const ZERO_ADDRESS = "11111111111111111111111111111111" as Address;

/** A Solana CLI keypair file. It is read, never printed. */
export async function loadKeypair(path: string): Promise<KeyPairSigner> {
  return await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(path, "utf8")) as number[])
  );
}

/** The global settings; throws unless they exist and `admin` is their admin. */
export async function readGlobalAsAdmin(
  rpc: Rpc,
  admin: Address
): Promise<{ address: Address; data: Global }> {
  const [address] = await findGlobalPda();
  const global = await fetchMaybeGlobal(rpc, address);
  if (!global.exists)
    throw new Error("no global settings yet: run scripts/init-global.ts first");
  if (global.data.admin !== admin)
    throw new Error("the keypair isn't the global settings' admin");
  return { address, data: global.data };
}

/** The global settings as they are now. */
export async function readGlobal(rpc: Rpc): Promise<Global> {
  const [address] = await findGlobalPda();
  const global = await fetchMaybeGlobal(rpc, address);
  if (!global.exists) throw new Error("global settings not found");
  return global.data;
}

/**
 * Sends `instruction` as a version 1 transaction paid and signed by `admin`,
 * and waits until it's confirmed. Both resource limits go in the message
 * config, measured by simulation (on v1 an unset limit is zero, not a
 * default); a failing instruction already fails that simulation, so nothing
 * is sent.
 */
export async function sendAdminInstruction(
  rpc: Rpc,
  admin: KeyPairSigner,
  instruction: Instruction
): Promise<Signature> {
  const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
  const message = await estimateAndSetResourceLimitsFactory(
    estimateResourceLimitsFactory({ rpc })
  )(
    pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(admin, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
      (m) => appendTransactionMessageInstruction(instruction, m),
      (m) => fillTransactionMessageProvisoryResourceLimits(m)
    )
  );
  const transaction = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(transaction);
  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(transaction), {
      encoding: "base64",
    })
    .send();
  for (let attempt = 0; attempt < 60; attempt++) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    if (status?.err)
      throw new Error(`transaction failed: ${JSON.stringify(status.err)}`);
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    )
      return signature;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`transaction ${signature} not confirmed`);
}

/** The launch settings, for the scripts' output (bigints as strings). */
export function launchSettings(global: Global) {
  return {
    launchesOpen: global.launchesOpen,
    templateFrozen: global.templateFrozen,
    dammConfig: global.dammConfig === ZERO_ADDRESS ? null : global.dammConfig,
    startingMarketCapLamports: global.startingMarketCap.toString(),
    sqrtMinPrice: global.sqrtMinPrice.toString(),
    launchLiquidity: global.launchLiquidity.toString(),
    feeSqrtPriceStepBps: global.feeSqrtPriceStepBps,
  };
}
