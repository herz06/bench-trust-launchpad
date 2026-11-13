/**
 * What the owner's My Token page reads, in their own browser, from the
 * browser's RPC (docs/docs-index.md, step 9, part 7; the second rule for
 * every page: a member's own figures are read by their own browser):
 *
 * - everything a pull is built from (app/lib/pull/chain.ts: loadPullInput:
 *   the token's state, its launch record and pool, the pull keys with their
 *   counter, a recent blockhash and the chain's clock, and what the owner's
 *   wallet holds against what it must keep, since it pays the pull's fee),
 *   which also says where the token stands;
 * - whether a passkey is set up, where the pull's read doesn't say;
 * - from Bench's global settings: whether launches are open (a close needs
 *   that), and Bench's payer, which a close Bench prepares is held to
 *   before the owner signs it (app/lib/close-sale/client.ts).
 *
 * The page reads it when it opens and every 20 seconds after
 * (app/lib/hooks/use-my-token.ts), so that pressing Pull asks nobody
 * anything before the passkey (docs/creator-withdrawal-model.md, Pull
 * without warning 2 and 3). No server-only code.
 */
import { address, type Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  getGlobalDecoder,
  getGlobalSize,
  GLOBAL_DISCRIMINATOR,
} from "../../generated/bench";
import {
  loadPullInput,
  readPullKeysState,
  type PullChainReader,
  type PullReadiness,
} from "../pull/chain";
import type { PullPageConfig } from "../pull/client";

/** `GET /api/pull/config`: the pull's public values, and the browser's RPC. */
export type MyTokenConfig = PullPageConfig & { rpcUrl: string };

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Reads `GET /api/pull/config`; throws where its answer can't be read, and
 * where it names another program than the one this page was built for: the
 * browser's checks of what Bench prepares must not take their program from
 * Bench.
 */
export async function fetchMyTokenConfig(
  fetchImpl: FetchLike = (input, init) => fetch(input, init)
): Promise<MyTokenConfig> {
  const response = await fetchImpl("/api/pull/config", {
    method: "GET",
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Bench answered ${response.status}`);
  const body = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  const text = (value: unknown, name: string): string => {
    if (typeof value !== "string" || value === "")
      throw new Error(`The config has no ${name}`);
    return value;
  };
  const tip = body?.tip as { lamports?: unknown } | null | undefined;
  const programId = address(text(body?.programId, "program id"));
  if (programId !== BENCH_PROGRAM_ADDRESS)
    throw new Error("The config names another program than this page's");
  // A whole number of lamports: the page works out what the owner's wallet
  // needs from it (pull/client.ts: walletNeedsFor) whenever it draws.
  const tipLamports = tip ? text(tip.lamports, "tip") : null;
  if (tipLamports !== null && !/^\d+$/.test(tipLamports))
    throw new Error("The config's tip isn't a number of lamports");
  return {
    rpcUrl: text(body?.rpcUrl, "RPC URL"),
    programId,
    benchPayer: address(text(body?.benchPayer, "bench_payer")),
    rpId: text(body?.rpId, "RP ID"),
    origin: text(body?.origin, "origin"),
    tip: tipLamports !== null ? { lamports: tipLamports } : null,
  };
}

/** What one read of the page gives. */
export type MyTokenRead = {
  readiness: PullReadiness;
  /** Whether a passkey (a pull key) is set up for the owner's wallet. */
  hasPasskey: boolean;
  /** Whether Bench's settings have launches open; null where they can't be read. */
  launchesOpen: boolean | null;
  /**
   * Bench's payer as its settings name it: the only key a close may be paid
   * by. Null where the settings can't be read or name none yet.
   */
  benchPayer: Address | null;
  /** When it was read, in milliseconds: a pull starts only from a read younger than 45 seconds, and stops if that passes before it reaches Bench. */
  loadedAt: number;
};

/** An address of 32 zero bytes: what the settings hold for one not set yet. */
const UNSET = address("11111111111111111111111111111111");

/**
 * Whether launches are open, and Bench's payer, from the program's global
 * settings; nulls where they can't be read, and no payer where none is set.
 */
async function readSettings(
  reader: PullChainReader,
  programId: Address
): Promise<{ launchesOpen: boolean | null; benchPayer: Address | null }> {
  const unread = { launchesOpen: null, benchPayer: null };
  const [at] = await findGlobalPda({ programAddress: programId });
  const account = await reader.account(at);
  if (
    !account ||
    account.owner !== programId ||
    account.data.length !== getGlobalSize() ||
    !GLOBAL_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return unread;
  try {
    const global = getGlobalDecoder().decode(account.data);
    return {
      launchesOpen: global.launchesOpen,
      benchPayer: global.benchPayer === UNSET ? null : global.benchPayer,
    };
  } catch {
    return unread;
  }
}

export async function loadMyToken(
  reader: PullChainReader,
  config: PullPageConfig,
  owner: Address,
  now: () => number = Date.now
): Promise<MyTokenRead> {
  const [readiness, settings] = await Promise.all([
    loadPullInput(reader, config, owner),
    readSettings(reader, config.programId),
  ]);
  const hasPasskey =
    readiness.status === "ready"
      ? true
      : readiness.status === "no-pull-keys"
        ? false
        : (await readPullKeysState(reader, config.programId, owner)) !== null;
  return { readiness, hasPasskey, ...settings, loadedAt: now() };
}
