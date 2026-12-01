import "server-only";
import type { Address } from "@solana/kit";
import { approvalKeyAddresses } from "./approval-signer";
import { benchPayer, type MessageSigner } from "./bench-payer";
import { createSenderRpc } from "./bench-sender";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import {
  createTurboStorage,
  type PermanentStorage,
  type VerifyOptions,
} from "./permanent-storage";
import { createAccountReader } from "./token-chain";
import {
  prepareTokenFile,
  type PrepareOutcome,
  type TokenFileDependencies,
} from "./token-files";
import { requireTokenImage, type TokenImage } from "./token-metadata";
import {
  databaseTokenFiles,
  loadMemberForOpening,
  memberHasConnection,
  memberTokenNumber,
} from "./token-members";
import type { OpeningDependencies } from "./token-opening";
import { withTurnkeyMember } from "./turnkey-alerts";
import { turnkeyServer } from "./turnkey-server";
import {
  checkWalletWithTurnkey,
  type WalletCheckClient,
  type WalletCheckOptions,
} from "./turnkey-wallet";
import type { WalletDetails } from "./wallet-crypto";

/**
 * What opening tokens runs on, from the server's settings: the go-live job and
 * the catch-up run (scripts/open-tokens.ts), the dev trigger, and later the
 * Connections page's accept path (openTokensForConnection).
 *
 * - Members come from the database (token-members.ts), one row at a time.
 * - Turnkey's independent check runs on the parent organization's read-only
 *   API, through the server's one Turnkey throttle as a job: at most 1
 *   request a second, and only while no sign-in waits (turnkey-throttle.ts).
 * - Token files go to Arweave through Turbo, signed with the uploader key
 *   (METADATA_UPLOADER_KEYPAIR_PATH, never bench_payer's nor the approval
 *   key, where this process has one: the verification round's N-25), or in dev builds
 *   with PERMANENT_STORAGE_FAKE=1 to the fake storage. Production builds
 *   replace NODE_ENV with "production" and drop the fakes' imports, as
 *   turnkey-server.ts does (scripts/check-production-build.mjs checks).
 * - The image is the cluster's (requireTokenImage): mainnet's is the final
 *   Bench image, on the real Arweave only, so the fake storage makes no
 *   token there.
 * - Token files uploaded ahead (token-files.ts) are kept in the database
 *   (`token_files`); the opener uses one only once it reads back exactly.
 */

export type OpeningRuntimeOptions = {
  /** Default: the app's database (DATABASE_URL). */
  database?: Database;
  /** Default: bench_payer from BENCH_PAYER_KEYPAIR_PATH. */
  benchPayer?: MessageSigner;
  /** Default: SOLANA_RPC_URL (may carry an API key: never log it or its errors). */
  rpcUrl?: string;
};

/**
 * How long a fresh upload may take to be served at arweave.net before the
 * read-back gives up. Measured on devnet 2026-11-09: Turbo accepts an upload
 * at once (status CONFIRMED), and ArDrive's own gateway serves it at once, but
 * arweave.net answered 404 for minutes before serving it: the image at once,
 * two token JSONs after about 4 and 9 minutes. Nothing is sent before the
 * read-back passes; the go-live job runs creations in parallel
 * (--concurrency) so these waits overlap.
 */
export const UPLOAD_READ_BACK: VerifyOptions = {
  timeoutMs: 15 * 60_000,
  intervalMs: 10_000,
};

/** Turnkey as a job: the server's one throttle, after sign-ins (turnkey-server.ts). */
async function throttledTurnkey(): Promise<WalletCheckClient> {
  return (await turnkeyServer("job")).api;
}

/**
 * Turnkey's check without a sign-in (turnkey-wallet.ts), with its rules
 * (`options`: the go-live sweep's are stricter than an opening's). The fake
 * organization learns the X accounts it answers for from sign-ins or, in dev,
 * from the member's x_user_id column: everything it answers is still derived
 * from the X id alone, so a wrong wallet in Bench's database is caught.
 * Turnkey's refusals name the member (`memberId` where the caller knows it)
 * and their sub-organization (turnkey-alerts.ts).
 */
export async function checkWithTurnkey(
  member: { xUserId: string; wallet: WalletDetails; memberId?: string },
  options: WalletCheckOptions = {}
): Promise<void> {
  if (process.env.NODE_ENV !== "production" && serverEnv.TURNKEY_FAKE) {
    const { registerFakeTurnkeyAccounts } = await import("./fake-turnkey.dev");
    registerFakeTurnkeyAccounts([member.xUserId]);
  }
  await withTurnkeyMember(
    {
      memberId: member.memberId ?? null,
      subOrganizationId: member.wallet.turnkeySubOrganizationId || null,
    },
    async () =>
      checkWalletWithTurnkey(
        await throttledTurnkey(),
        { xUserId: member.xUserId, wallet: member.wallet },
        options
      )
  );
}

/** Arweave through Turbo, or the fake storage in dev builds with PERMANENT_STORAGE_FAKE=1. */
async function permanentStorage(
  benchPayerAddress: Address
): Promise<PermanentStorage> {
  if (
    process.env.NODE_ENV !== "production" &&
    serverEnv.PERMANENT_STORAGE_FAKE
  ) {
    const { sharedFakePermanentStorage } =
      await import("./permanent-storage-fake.dev");
    return sharedFakePermanentStorage();
  }
  if (!serverEnv.METADATA_UPLOADER_KEYPAIR_PATH) {
    throw new Error(
      "Token files need the uploader key (METADATA_UPLOADER_KEYPAIR_PATH)"
    );
  }
  return createTurboStorage({
    uploaderKeypairPath: serverEnv.METADATA_UPLOADER_KEYPAIR_PATH,
    // Neither of Bench's keys with power on-chain: not the payer, not the
    // approval key where this process has one (the start check refuses
    // the same in the server).
    mustDifferFrom: [benchPayerAddress, ...(await approvalKeyAddresses())],
    verify: UPLOAD_READ_BACK,
  });
}

/** Opening tokens' dependencies from the server's settings (see above). */
export async function createOpeningDependencies(
  options: OpeningRuntimeOptions = {}
): Promise<OpeningDependencies> {
  const database = options.database ?? db;
  const payer = options.benchPayer ?? (await benchPayer());
  const rpcUrl = options.rpcUrl ?? serverEnv.SOLANA_RPC_URL;
  const storage = await permanentStorage(payer.address);
  // Whose X account is whose, from the members this run loaded: Turnkey's
  // refusals during their check then name them.
  const loaded = new Map<string, string>();
  return {
    loadMember: async (memberId) => {
      const result = await loadMemberForOpening(memberId, database);
      if (result.kind === "member")
        loaded.set(result.member.xUserId, result.member.id);
      return result;
    },
    hasConnection: (memberId) => memberHasConnection(memberId, database),
    checkWithTurnkey: (member) =>
      checkWithTurnkey({ ...member, memberId: loaded.get(member.xUserId) }),
    storage,
    image: requireTokenImage(serverEnv.SOLANA_CLUSTER, storage.kind),
    files: databaseTokenFiles(database),
    accounts: createAccountReader(rpcUrl),
    sender: { rpc: createSenderRpc(rpcUrl), benchPayer: payer },
    uploadVerify: UPLOAD_READ_BACK,
  };
}

/** Thrown where token files can't be uploaded on this server: a setting is missing (the uploader key, say, or mainnet's final image). */
export class TokenFilesNotConfiguredError extends Error {
  constructor() {
    super("Token files can't be uploaded on this server");
    this.name = "TokenFilesNotConfiguredError";
  }
}

/** What uploading token files ahead runs on (token-files.ts), from the server's settings. */
export async function createTokenFileDependencies(
  options: { database?: Database; benchPayer?: MessageSigner } = {}
): Promise<TokenFileDependencies> {
  let storage: PermanentStorage;
  let image: TokenImage;
  try {
    // Only its address: the uploader key must be another one.
    const payer = options.benchPayer ?? (await benchPayer());
    storage = await permanentStorage(payer.address);
    image = requireTokenImage(serverEnv.SOLANA_CLUSTER, storage.kind);
  } catch {
    throw new TokenFilesNotConfiguredError();
  }
  return {
    storage,
    image,
    files: databaseTokenFiles(options.database ?? db),
    uploadVerify: UPLOAD_READ_BACK,
  };
}

/**
 * Uploads a member's token file ahead of their token: when they finish
 * signing up (onboarding-runtime.ts), so that their first connection opens
 * it in seconds. Takes as long as the upload's read-back: run it after the
 * answer. Throws TokenFilesNotConfiguredError where files can't be uploaded.
 */
export async function prepareMemberTokenFile(
  memberId: string,
  options: { database?: Database; benchPayer?: MessageSigner } = {}
): Promise<PrepareOutcome | "no-member"> {
  const number = await memberTokenNumber(memberId, options.database ?? db);
  if (number === null) return "no-member";
  return prepareTokenFile(number, await createTokenFileDependencies(options));
}
