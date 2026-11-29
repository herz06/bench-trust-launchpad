import "server-only";
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Address, SignatureBytes } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  getGlobalDecoder,
  getGlobalSize,
  GLOBAL_DISCRIMINATOR,
} from "../../generated/bench";
import { PUBLIC_TEST_KEYS } from "../chain/public-test-keys";
import type { MessageSigner } from "./bench-payer";
import { serverEnv } from "./env";
import { RELAY_READ_TIMEOUT_MS } from "./relay-rpc";
import { createAccountReader, type AccountReader } from "./token-chain";

/**
 * Bench's two server keys, and what holds them back (the second review's
 * H-26; decided 2026-11-27: server secrets):
 *
 * - **bench_payer** pays members' fees and rent (bench-payer.ts), and **the
 *   approval key** signs deposits' approvals and Bench's approval of a
 *   first pull key or a replacement (approval-signer.ts). The user
 *   generates both keypairs and shares only their public keys; the host
 *   holds each as a secret, a keypair file whose path is
 *   BENCH_PAYER_KEYPAIR_PATH or APPROVAL_SIGNER_KEYPAIR_PATH, on local and
 *   devnet as in production. Their bytes are never logged, and no error
 *   quotes them (bench-payer.ts: loadKeypairFile).
 * - **Never a key whose secret is public**: the program's golden test
 *   vectors' approval key (`PUBLIC_TEST_KEYS`) is refused in either role,
 *   by the loaders and by the scripts that name a key on the chain.
 * - **Two keys, never one**: at start (instrumentation.ts:
 *   `checkServerKeysAtStart`) the server refuses to run with the same key
 *   in both roles, and with an uploader key (Turbo's, for token files;
 *   METADATA_UPLOADER_KEYPAIR_PATH) that is either of them (the
 *   verification round's N-25: the uploader's secret goes to the upload
 *   worker's third-party code on every upload). In production it refuses to
 *   run without both; in development a key that isn't configured isn't an
 *   error (a member's own dev setup may have no approval key). Nor does it
 *   run with a key file where Next serves files (`public/`, a root
 *   `static/`, `.next/`), which would make the key public.
 * - **The chain's word before each role's signature** (`guardedSigner`):
 *   a key signs only while the program's global settings on the chain name
 *   it in its own role, Global.bench_payer the payer and
 *   Global.approval_signer the approval key. While the settings can't be
 *   read, or name another key in that role, its signatures are refused,
 *   and the next one asks again. Once they agree it holds for
 *   `CONFIRMED_FOR_MS`, then the settings are read again before that role's
 *   next signature. Only the signing role's own key decides (the
 *   verification round's N-10): a payer signature doesn't wait on the
 *   approval key, so naming a new approval key on the chain, routinely, for
 *   a leak or in the emergency plan, stops approvals alone and never a
 *   take-back, a pull, a close, a claim or an opening. Another held key the
 *   settings don't name is logged at each read. The order for a rotation:
 *   name the new key on the chain (`set_approval_signer`), then restart the
 *   server with the new key's file; approvals fail in between, nothing else.
 * - **One gate and one set of keys per process** (N-25): the gate, and the
 *   loaders' keys, are kept on `globalThis`, so the keys the start check
 *   loaded are the ones every route signs with, however Next splits the
 *   instrumentation's modules from the routes'.
 *
 * Nothing here logs a key; a line names the role whose key the settings
 * don't name, never an address.
 */

/** Keys whose secrets are public (../chain/public-test-keys.ts): never Bench's payer or its approval key. */
export { PUBLIC_TEST_KEYS };

/** A server key that can't sign: a public test key, two roles sharing one key, or the chain naming other keys. */
export class ServerKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServerKeyError";
  }
}

/** `signer` itself, unless its key is one whose secret is public: then a ServerKeyError, naming the role. */
export function refuseTestKey<T extends { address: Address }>(
  signer: T,
  role: string
): T {
  if (PUBLIC_TEST_KEYS.has(signer.address))
    throw new ServerKeyError(
      `${role} is a key whose secret is public (${PUBLIC_TEST_KEYS.get(signer.address)}): it may never sign for Bench`
    );
  return signer;
}

/** What is wrong with the keys as loaded, independent of the chain: nothing, a public test key, or one key in two roles. */
export function keyPairProblems(keys: {
  payer: Address | null;
  approval: Address | null;
  /** The uploader's (Turbo's) key, where this server has one. */
  uploader?: Address | null;
}): string[] {
  const problems: string[] = [];
  for (const [role, key] of [
    ["Bench's payer", keys.payer],
    ["The approval key", keys.approval],
    ["The uploader key", keys.uploader ?? null],
  ] as const)
    if (key && PUBLIC_TEST_KEYS.has(key))
      problems.push(`${role} is a key whose secret is public`);
  if (keys.payer && keys.approval && keys.payer === keys.approval)
    problems.push("Bench's payer and the approval key are the same key");
  if (keys.uploader && keys.uploader === keys.payer)
    problems.push("The uploader key is Bench's payer");
  if (keys.uploader && keys.uploader === keys.approval)
    problems.push("The uploader key is the approval key");
  return problems;
}

/** The folders Next serves files from, under the app's own folder: a key file there is public. */
const SERVED_FOLDERS = ["public", "static", ".next"];

/** A path as it is on the disk: through its links where it exists, as written where it doesn't. */
function onDisk(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Why a key file's path is one Next would serve, or null (`appRoot` the
 * app's folder, the process's by default): the path as written and the
 * file it leads to, each against the served folders as written and as
 * they are on the disk.
 */
export function servedPathProblem(
  path: string,
  appRoot: string = process.cwd()
): string | null {
  const files = new Set([resolve(path), onDisk(path)]);
  for (const folder of SERVED_FOLDERS) {
    const written = resolve(appRoot, folder);
    for (const served of new Set([written, onDisk(written)]))
      for (const file of files)
        if (file === served || file.startsWith(served + sep))
          return `is under ${folder}/, which Next serves`;
  }
  return null;
}

// ---------------------------------------------------------------- the chain's word

/** How long the chain's word that it names this server's keys holds before it is asked again. */
export const CONFIRMED_FOR_MS = 10 * 60_000;

export type KeyRole = "payer" | "approval";

/** What the program's global settings name, read from the chain: null where they can't be read as the program's. */
export type GlobalKeys = { benchPayer: Address; approvalSigner: Address };

/** Reads the program's global settings for the keys they name; null for no settings, or an account that isn't them. Throws where the chain can't be read. */
export async function readGlobalKeys(
  reader: Pick<AccountReader, "getAccount">,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<GlobalKeys | null> {
  const [at] = await findGlobalPda({ programAddress });
  const account = await reader.getAccount(at);
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getGlobalSize() ||
    !GLOBAL_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  const global = getGlobalDecoder().decode(account.data);
  return {
    benchPayer: global.benchPayer,
    approvalSigner: global.approvalSigner,
  };
}

export type ChainGateDependencies = {
  /** The program's settings (`readGlobalKeys` on the server's RPC by default). */
  readGlobal(): Promise<GlobalKeys | null>;
  /** Milliseconds; tests inject. */
  now?: () => number;
  /** A line for the server's log: a role and a reason, never a key. */
  log?: (line: string) => void;
};

/** The program's field for a role, as a log line names it. */
const ROLE_NAMES: Record<KeyRole, string> = {
  payer: "bench_payer",
  approval: "approval signer",
};

/**
 * The rule before a signature (see the top of this file), for the keys
 * this process holds: each registers itself as it loads (`hold`), and
 * `confirm(role)` resolves once the settings name that role's key, or
 * rejects with a ServerKeyError, which the next call asks again. Each read
 * of the settings looks at every held key: one that agrees is trusted for
 * `CONFIRMED_FOR_MS`, one that doesn't is logged and signs nothing, and
 * only the signing role's decides this signature (N-10).
 */
export function createChainGate(deps: ChainGateDependencies) {
  const now = deps.now ?? Date.now;
  const held = new Map<KeyRole, Address>();
  /** Per role: the key the settings were last seen to name, and until when that holds. */
  const confirmed = new Map<KeyRole, { key: Address; until: number }>();
  return {
    hold(role: KeyRole, key: Address) {
      held.set(role, key);
    },
    async confirm(role: KeyRole): Promise<void> {
      const key = held.get(role);
      if (!key) throw new ServerKeyError(`No ${role} key is held to sign with`);
      const last = confirmed.get(role);
      if (last && last.key === key && now() < last.until) return;
      let global: GlobalKeys | null;
      try {
        global = await deps.readGlobal();
      } catch {
        throw new ServerKeyError(
          "Bench's settings can't be read from the chain yet, so Bench's keys don't sign"
        );
      }
      if (!global)
        throw new ServerKeyError(
          "The program has no global settings on this chain, so Bench's keys don't sign"
        );
      const named: Record<KeyRole, Address> = {
        payer: global.benchPayer,
        approval: global.approvalSigner,
      };
      for (const [heldRole, heldKey] of held) {
        if (named[heldRole] === heldKey) {
          confirmed.set(heldRole, {
            key: heldKey,
            until: now() + CONFIRMED_FOR_MS,
          });
          continue;
        }
        confirmed.delete(heldRole);
        deps.log?.(
          heldRole === role
            ? `[server-keys] the program's settings name another ${ROLE_NAMES[heldRole]} than this server holds: it signs nothing`
            : `[server-keys] the program's settings name another ${ROLE_NAMES[heldRole]} than this server holds: it signs nothing, the ${ROLE_NAMES[role]} still signs`
        );
      }
      if (named[role] !== key)
        throw new ServerKeyError(
          `The program's settings name another ${ROLE_NAMES[role]} than this server holds, so it doesn't sign`
        );
    },
  };
}

/** This process's gate, on `globalThis` (see the top of this file). */
const GATE_KEY = Symbol.for("bench.serverKeyGate");

/** This process's gate, on the server's RPC (SOLANA_RPC_URL: never logged), each read within its time limit. */
function serverGate() {
  const scope = globalThis as {
    [GATE_KEY]?: ReturnType<typeof createChainGate>;
  };
  return (scope[GATE_KEY] ??= createChainGate({
    readGlobal: () =>
      readGlobalKeys(
        createAccountReader(serverEnv.SOLANA_RPC_URL, {
          timeoutMs: RELAY_READ_TIMEOUT_MS,
        })
      ),
    log: (line) => console.error(line),
  }));
}

/**
 * `signer`, held to the chain's word (`createChainGate`): it signs only
 * once the program's settings name the keys this process holds.
 */
export function guardedSigner(
  signer: MessageSigner,
  role: KeyRole,
  chainGate: ReturnType<typeof createChainGate> = serverGate()
): MessageSigner {
  chainGate.hold(role, signer.address);
  return {
    address: signer.address,
    async sign(message: Uint8Array): Promise<SignatureBytes> {
      await chainGate.confirm(role);
      return signer.sign(message);
    },
  };
}

// ---------------------------------------------------------------- at start

export type StartSettings = {
  NODE_ENV: string;
  BENCH_PAYER_KEYPAIR_PATH: string;
  APPROVAL_SIGNER_KEYPAIR_PATH: string;
  /** Turbo's uploader key, optional: where it is set, it is checked too. */
  METADATA_UPLOADER_KEYPAIR_PATH?: string;
};

/**
 * The check `register()` makes before the server takes a request
 * (instrumentation.ts). Loads each configured key (in production both
 * server keys must be), and throws, which stops the server, for a key that
 * doesn't load, a public test key, one key in two roles (the uploader's
 * included), or a key file where Next serves files. The loaders are the
 * server's own by default, and keep what they load on `globalThis`, so the
 * keys loaded here are the ones it signs with.
 */
export async function checkServerKeysAtStart(
  settings: StartSettings,
  load: {
    payer(): Promise<MessageSigner>;
    approval(): Promise<MessageSigner>;
    /** The uploader key's address (its file's public half); needed where its path is set. */
    uploader?(): Promise<Address>;
  },
  appRoot: string = process.cwd()
): Promise<{
  payer: Address | null;
  approval: Address | null;
  uploader: Address | null;
}> {
  const production = settings.NODE_ENV === "production";
  const missing = [
    ["BENCH_PAYER_KEYPAIR_PATH", settings.BENCH_PAYER_KEYPAIR_PATH],
    ["APPROVAL_SIGNER_KEYPAIR_PATH", settings.APPROVAL_SIGNER_KEYPAIR_PATH],
  ]
    .filter(([, path]) => !path)
    .map(([name]) => name);
  if (production && missing.length > 0)
    throw new ServerKeyError(
      `Bench's keys must both be set in production: ${missing.join(", ")} is not set`
    );
  const uploaderPath = settings.METADATA_UPLOADER_KEYPAIR_PATH ?? "";
  for (const [name, path] of [
    ["BENCH_PAYER_KEYPAIR_PATH", settings.BENCH_PAYER_KEYPAIR_PATH],
    ["APPROVAL_SIGNER_KEYPAIR_PATH", settings.APPROVAL_SIGNER_KEYPAIR_PATH],
    ["METADATA_UPLOADER_KEYPAIR_PATH", uploaderPath],
  ] as const) {
    const problem = path ? servedPathProblem(path, appRoot) : null;
    if (problem)
      throw new ServerKeyError(`Bench's keys are refused: ${name} ${problem}`);
  }
  const loaded = async (
    path: string,
    loader: () => Promise<MessageSigner>,
    role: string
  ) => {
    if (!path) return null;
    try {
      return (await loader()).address;
    } catch (error) {
      // The loaders' messages quote nothing of a key (bench-payer.ts).
      throw new ServerKeyError(
        `${role} can't be loaded: ${error instanceof Error ? error.message : "unknown error"}`
      );
    }
  };
  const uploaderLoader = load.uploader;
  const keys = {
    payer: await loaded(
      settings.BENCH_PAYER_KEYPAIR_PATH,
      load.payer,
      "Bench's payer"
    ),
    approval: await loaded(
      settings.APPROVAL_SIGNER_KEYPAIR_PATH,
      load.approval,
      "The approval key"
    ),
    uploader:
      uploaderPath && uploaderLoader
        ? await loaded(
            uploaderPath,
            async () => ({
              address: await uploaderLoader(),
              sign: async () => {
                throw new ServerKeyError("The uploader key signs no message");
              },
            }),
            "The uploader key"
          )
        : null,
  };
  const problems = keyPairProblems(keys);
  if (problems.length > 0)
    throw new ServerKeyError(
      `Bench's keys are refused: ${problems.join("; ")}`
    );
  return keys;
}
