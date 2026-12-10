/**
 * Shared by the admin scripts: load the admin's keypair, check it is the
 * global settings' admin, and send one instruction as a version 1
 * transaction. With `--squads <vault address>` the admin is a multisig's
 * vault instead: no key is loaded and nothing is sent, and the script
 * prints its instructions for the Squads app (squads-export.ts).
 */
import {
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createNoopSigner,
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
  type TransactionSigner,
} from "@solana/kit";
import {
  fetchMaybeDlmmSettings,
  fetchMaybeGlobal,
  findDlmmSettingsPda,
  findGlobalPda,
  type DlmmSettings,
  type Global,
} from "../../app/generated/bench";
import {
  dlmmConfigOf,
  dlmmSettingsReadiness,
} from "../../app/lib/dlmm/bench-settings";
import { readKeypairFileBytes } from "./keypair-file";
import type { AdminArgument } from "./squads-export";

export type Rpc = ReturnType<typeof createSolanaRpc>;

export const ZERO_ADDRESS = "11111111111111111111111111111111" as Address;

/** A Solana CLI keypair file. It is read, never printed. */
export async function loadKeypair(path: string): Promise<KeyPairSigner> {
  return await createKeyPairSignerFromBytes(readKeypairFileBytes(path));
}

/**
 * Who an admin script acts for. `signer` stands in the admin's place when
 * an instruction is built, and `label` names it in a refusal. With a
 * keypair file, `key` is that key and signs what is sent. In Squads mode
 * the admin is the multisig's vault: nothing here can sign for it, and no
 * key file is read.
 */
export type AdminSigner =
  | {
      mode: "key";
      signer: TransactionSigner;
      key: KeyPairSigner;
      label: "the keypair";
    }
  | {
      mode: "squads";
      signer: TransactionSigner;
      vault: Address;
      label: "the vault";
    };

/** The admin a script's arguments name (squads-export.ts: parseAdminArgument). */
export async function loadAdmin(who: AdminArgument): Promise<AdminSigner> {
  if (who.mode === "squads")
    return {
      mode: "squads",
      signer: createNoopSigner(who.vault),
      vault: who.vault,
      label: "the vault",
    };
  const key = await loadKeypair(who.keypairPath);
  return { mode: "key", signer: key, key, label: "the keypair" };
}

/**
 * The global settings; throws unless they exist and `admin` is their admin.
 * `label` is what the refusal calls it: the keypair, or in Squads mode the
 * vault.
 */
export async function readGlobalAsAdmin(
  rpc: Rpc,
  admin: Address,
  label: AdminSigner["label"] = "the keypair"
): Promise<{ address: Address; data: Global }> {
  const [address] = await findGlobalPda();
  const global = await fetchMaybeGlobal(rpc, address);
  if (!global.exists)
    throw new Error("no global settings yet: run scripts/init-global.ts first");
  if (global.data.admin !== admin)
    throw new Error(`${label} isn't the global settings' admin`);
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

/**
 * The launch settings in the global settings, for the scripts' output. The
 * template is in Bench's DLMM Pro settings (`dlmmSettingsOutput`).
 */
export function launchSettings(global: Global) {
  return {
    launchesOpen: global.launchesOpen,
    templateFrozen: global.templateFrozen,
  };
}

/** Bench's DLMM Pro settings (`["dlmm_settings"]`) as they are now; null until the admin has set a template. */
export async function readDlmmSettings(rpc: Rpc): Promise<DlmmSettings | null> {
  const [address] = await findDlmmSettingsPda();
  const settings = await fetchMaybeDlmmSettings(rpc, address);
  return settings.exists ? settings.data : null;
}

/**
 * Why the template's switches (`open_launches`, `freeze_template`) and a
 * launch can't run on these settings, with what to run first; null where
 * they can. It is the program's own condition (`LaunchSettingsNotSet`): a
 * template in Bench's DLMM Pro settings. A launch's first step also needs
 * Bench's config named there (`DlmmConfigNotSet`), which neither switch
 * asks for: scripts/set-dlmm-config.ts names it, and the launcher waits
 * until it is.
 */
export function templateProblem(
  settings: Pick<DlmmSettings, "startingMarketCap" | "floorSqrtPrice"> | null
): string | null {
  const readiness = dlmmSettingsReadiness(settings);
  if (readiness === "ready") return null;
  return {
    "no-settings":
      "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first",
    "no-template":
      "the template isn't set: run scripts/set-dlmm-template.ts first",
  }[readiness];
}

/**
 * Why `open_launches` can't run on these settings, with what to run first;
 * null where it can. These are the program's own conditions
 * (anchor/programs/bench/src/instructions/settings.rs), in the order a
 * setup meets them: launches not open yet, a template, the template frozen
 * (`TemplateNotFrozen`: a sale closed under one template must not launch
 * under another), and the treasury.
 */
export function openLaunchesProblem(
  global: Pick<Global, "launchesOpen" | "templateFrozen" | "treasury">,
  settings: Pick<DlmmSettings, "startingMarketCap" | "floorSqrtPrice"> | null
): string | null {
  if (global.launchesOpen) return "launches are already open";
  const problem = templateProblem(settings);
  if (problem) return problem;
  if (!global.templateFrozen)
    return "the template isn't frozen, and the program opens launches only on a frozen template: run scripts/freeze-template.ts first";
  if (global.treasury === ZERO_ADDRESS)
    return "the treasury isn't set: run scripts/set-treasury.ts first";
  return null;
}

/** The DLMM Pro settings, for the scripts' output (bigints as strings), with whether a launch could run on them and the config its pools are created through. */
export function dlmmSettingsOutput(settings: DlmmSettings | null) {
  const readiness = dlmmSettingsReadiness(settings);
  if (!settings) return { readiness };
  return {
    readiness,
    config: dlmmConfigOf(settings) ?? "not set",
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
