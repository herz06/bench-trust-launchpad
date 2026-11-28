import "server-only";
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
 *   in both roles. In production it refuses to run without both; in
 *   development a key that isn't configured isn't an error (a member's own
 *   dev setup may have no approval key).
 * - **The chain's word before the first signature** (`guardedSigner`):
 *   neither key signs until the program's global settings on the chain name
 *   the keys this server holds, Global.bench_payer the payer and, where
 *   this server holds one, Global.approval_signer the approval key. While
 *   the settings can't be read, or name other keys, every signature is
 *   refused, and the next one asks again. Once they agree it holds for
 *   `CONFIRMED_FOR_MS`, then the settings are read again before the next
 *   signature.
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

/** What is wrong with the two keys as loaded, independent of the chain: nothing, a public test key, or one key in both roles. */
export function keyPairProblems(keys: {
  payer: Address | null;
  approval: Address | null;
}): string[] {
  const problems: string[] = [];
  for (const [role, key] of [
    ["Bench's payer", keys.payer],
    ["The approval key", keys.approval],
  ] as const)
    if (key && PUBLIC_TEST_KEYS.has(key))
      problems.push(`${role} is a key whose secret is public`);
  if (keys.payer && keys.approval && keys.payer === keys.approval)
    problems.push("Bench's payer and the approval key are the same key");
  return problems;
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

/**
 * The rule before a signature (see the top of this file), for the keys
 * this process holds: each registers itself as it loads (`hold`), and
 * `confirm(role)` resolves once the settings name every held key, or
 * rejects with a ServerKeyError, which the next call asks again.
 */
export function createChainGate(deps: ChainGateDependencies) {
  const now = deps.now ?? Date.now;
  const held = new Map<KeyRole, Address>();
  let confirmedUntil = 0;
  let confirmedFor = "";
  const heldNow = () =>
    [...held.entries()].map(([role, key]) => `${role}:${key}`).join(" ");
  return {
    hold(role: KeyRole, key: Address) {
      held.set(role, key);
    },
    async confirm(role: KeyRole): Promise<void> {
      if (!held.has(role))
        throw new ServerKeyError(`No ${role} key is held to sign with`);
      if (now() < confirmedUntil && confirmedFor === heldNow()) return;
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
      for (const [heldRole, key] of held)
        if (named[heldRole] !== key) {
          deps.log?.(
            `[server-keys] the program's settings name another ${heldRole === "payer" ? "bench_payer" : "approval signer"} than this server holds: nothing is signed`
          );
          throw new ServerKeyError(
            "The program's settings name other keys than this server holds, so Bench's keys don't sign"
          );
        }
      confirmedFor = heldNow();
      confirmedUntil = now() + CONFIRMED_FOR_MS;
    },
  };
}

let gate: ReturnType<typeof createChainGate> | undefined;

/** This process's gate, on the server's RPC (SOLANA_RPC_URL: never logged), each read within its time limit. */
function serverGate() {
  gate ??= createChainGate({
    readGlobal: () =>
      readGlobalKeys(
        createAccountReader(serverEnv.SOLANA_RPC_URL, {
          timeoutMs: RELAY_READ_TIMEOUT_MS,
        })
      ),
    log: (line) => console.error(line),
  });
  return gate;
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
};

/**
 * The check `register()` makes before the server takes a request
 * (instrumentation.ts). Loads each configured key (in production both must
 * be), and throws, which stops the server, for a key that doesn't load, a
 * public test key, or one key in both roles. The loaders are the server's
 * own by default, so the keys loaded here are the ones it signs with.
 */
export async function checkServerKeysAtStart(
  settings: StartSettings,
  load: {
    payer(): Promise<MessageSigner>;
    approval(): Promise<MessageSigner>;
  }
): Promise<{ payer: Address | null; approval: Address | null }> {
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
  };
  const problems = keyPairProblems(keys);
  if (problems.length > 0)
    throw new ServerKeyError(
      `Bench's keys are refused: ${problems.join("; ")}`
    );
  return keys;
}
