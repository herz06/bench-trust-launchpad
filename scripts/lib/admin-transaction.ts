/**
 * Shared by the admin scripts for the launch settings (set-damm-config.ts,
 * set-template.ts, freeze-template.ts, open-launches.ts,
 * set-dlmm-template.ts, set-launch-amm.ts): load the admin's keypair, check
 * it is the global settings' admin, and send one instruction as a version 1
 * transaction.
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
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  fetchMaybeDlmmSettings,
  fetchMaybeGlobal,
  findDlmmSettingsPda,
  findGlobalPda,
  type DlmmSettings,
  type Global,
} from "../../app/generated/bench";
import { dlmmSettingsReadiness } from "../../app/lib/dlmm/bench-settings";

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
    // Where new launches go (`set_launch_amm`).
    launchAmm:
      global.launchAmm === AMM_DAMM_V2
        ? "DAMM v2"
        : global.launchAmm === AMM_DLMM_PRO
          ? "DLMM Pro"
          : `unknown (${global.launchAmm})`,
    dammConfig: global.dammConfig === ZERO_ADDRESS ? null : global.dammConfig,
    startingMarketCapLamports: global.startingMarketCap.toString(),
    sqrtMinPrice: global.sqrtMinPrice.toString(),
    launchLiquidity: global.launchLiquidity.toString(),
    feeSqrtPriceStepBps: global.feeSqrtPriceStepBps,
  };
}

/** Bench's DLMM Pro settings (`["dlmm_settings"]`) as they are now; null until the admin has set a DLMM Pro template. */
export async function readDlmmSettings(rpc: Rpc): Promise<DlmmSettings | null> {
  const [address] = await findDlmmSettingsPda();
  const settings = await fetchMaybeDlmmSettings(rpc, address);
  return settings.exists ? settings.data : null;
}

/**
 * Why new launches can't be switched to DLMM Pro on these settings, with
 * what to run first; null where they can. It is the program's own condition
 * (`set_launch_amm`: `LaunchAmmNotReady`): a DLMM Pro template, set for the
 * starting market cap the global settings hold today. Nothing else is asked:
 * a token's pool on DLMM Pro is its pair's launch pool, which needs no
 * config of Meteora's.
 */
export function dlmmSwitchProblem(
  settings: Pick<DlmmSettings, "startingMarketCap" | "floorSqrtPrice"> | null,
  global: Pick<Global, "startingMarketCap">
): string | null {
  const readiness = dlmmSettingsReadiness(settings, global.startingMarketCap);
  if (readiness === "ready") return null;
  return {
    "no-settings":
      "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first",
    "no-template":
      "the DLMM Pro template isn't set: run scripts/set-dlmm-template.ts first",
    stale:
      "the DLMM Pro template was set for another starting market cap: run scripts/set-dlmm-template.ts again",
  }[readiness];
}

/** The DLMM Pro settings, for the scripts' output (bigints as strings), with whether a launch could run on them today. */
export function dlmmSettingsOutput(
  settings: DlmmSettings | null,
  global: Pick<Global, "startingMarketCap">
) {
  const readiness = dlmmSettingsReadiness(settings, global.startingMarketCap);
  if (!settings) return { readiness };
  return {
    readiness,
    templateFor: settings.startingMarketCap.toString(),
    tickSpacing: settings.tickSpacing,
    floorTick: settings.floorTick,
    topTick: settings.topTick,
    floorSqrtPrice: settings.floorSqrtPrice.toString(),
    feeSqrtPriceStepBps: settings.feeSqrtPriceStepBps,
    orderLamports: settings.orderLamports.toString(),
    orderSaleTokens: settings.orderSaleTokens.toString(),
    tickArrays: [settings.floorArrayIndex, settings.topArrayIndex],
  };
}
