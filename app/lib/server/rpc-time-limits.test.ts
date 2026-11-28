import { SECRET_RPC_URL } from "./test-env";
import { afterEach, describe, expect, test } from "bun:test";
import {
  address,
  type Base64EncodedWireTransaction,
  type Signature,
} from "@solana/kit";
import { createSenderRpc } from "./bench-sender";
import { createClaimFeesRpc } from "./claim-fees-runtime";
import { createCloseSaleRpc } from "./close-sale-runtime";
import { createDirectSender, LISTING_REQUEST_TIMEOUT_MS } from "./launch-chain";
import { createPullRpc } from "./pull-runtime";
import { createRelayRpc, RELAY_READ_TIMEOUT_MS } from "./relay-rpc";
import { silentNode } from "./test-silent-node";
import { createAccountReader } from "./token-chain";

/**
 * T12 (the second review's H-33): every RPC call the relays, the launcher
 * and the jobs' listings make is given up at its own limit on a node that
 * never answers and heeds no abort, so no member's request, one-at-a-time
 * turn or close follow-up waits on a node for longer than its route allows.
 * The limits are shortened here: the real ones are 10, 15 and 45 seconds,
 * and 30 for a listing's request.
 */

const WIRE = "AQID" as Base64EncodedWireTransaction;
const SIGNATURE = "1".repeat(88) as Signature;
const SOMEONE = address("Sysvar1nstructions1111111111111111111111111");
const LIMIT = 40;

let node: ReturnType<typeof silentNode> | undefined;
afterEach(() => {
  node?.restore();
  node = undefined;
});

/** Each call's end: how long it took, and what it ended with. */
async function ends(calls: Record<string, () => Promise<unknown>>) {
  const ended: Record<string, { quick: boolean; failed: boolean }> = {};
  for (const [name, call] of Object.entries(calls)) {
    const started = Date.now();
    const error = await call().then(
      () => null,
      (caught: unknown) => caught
    );
    ended[name] = {
      quick: Date.now() - started < 1_000,
      failed:
        error instanceof Error &&
        // What is said names no URL (it may carry an API key).
        !error.message.includes("api-key"),
    };
  }
  return ended;
}

const allGivenUp = (names: string[]) =>
  Object.fromEntries(
    names.map((name) => [name, { quick: true, failed: true }])
  );

describe("each relay's RPC, on a node that never answers", () => {
  test("the trusted sale's and the pull keys' (relay-rpc.ts): every call", async () => {
    node = silentNode();
    const rpc = createRelayRpc(SECRET_RPC_URL, {
      blockhashTimeoutMs: LIMIT,
      simulateTimeoutMs: LIMIT,
      sendTimeoutMs: LIMIT,
      statusTimeoutMs: LIMIT,
      confirmTimeoutMs: 2 * LIMIT,
      pollIntervalMs: 5,
    });
    const calls = {
      latestBlockhash: () => rpc.latestBlockhash(),
      simulate: () => rpc.simulate(WIRE),
      send: () => rpc.send(WIRE),
      confirm: () => rpc.confirm(SIGNATURE),
      signatureStatus: () => rpc.signatureStatus(SIGNATURE),
      chainHeight: () => rpc.chainHeight(),
    };
    expect(await ends(calls)).toEqual(allGivenUp(Object.keys(calls)));
  });

  test("the close's (close-sale-runtime.ts): every call", async () => {
    node = silentNode();
    const rpc = createCloseSaleRpc(SECRET_RPC_URL, {
      blockhashTimeoutMs: LIMIT,
      simulateTimeoutMs: LIMIT,
      sendTimeoutMs: LIMIT,
      statusTimeoutMs: LIMIT,
    });
    const calls = {
      latestBlockhash: () => rpc.latestBlockhash(),
      simulate: () => rpc.simulate(WIRE),
      chainHeight: () => rpc.chainHeight(),
      send: () => rpc.send(WIRE),
      signatureStatus: () => rpc.signatureStatus(SIGNATURE),
    };
    expect(await ends(calls)).toEqual(allGivenUp(Object.keys(calls)));
  });

  test("the claim's (claim-fees-runtime.ts): every call", async () => {
    node = silentNode();
    const rpc = createClaimFeesRpc(SECRET_RPC_URL, {
      blockhashTimeoutMs: LIMIT,
      simulateTimeoutMs: LIMIT,
      sendTimeoutMs: LIMIT,
      statusTimeoutMs: LIMIT,
      confirmTimeoutMs: 2 * LIMIT,
      pollIntervalMs: 5,
    });
    const calls = {
      latestBlockhash: () => rpc.latestBlockhash(),
      simulate: () => rpc.simulate(WIRE),
      send: () => rpc.send(WIRE),
      confirm: () => rpc.confirm(SIGNATURE),
    };
    expect(await ends(calls)).toEqual(allGivenUp(Object.keys(calls)));
  });

  test("the pull's (pull-runtime.ts), its submitters' and Jito's leader checks: every call", async () => {
    node = silentNode();
    const rpc = createPullRpc(SECRET_RPC_URL, {
      simulateTimeoutMs: LIMIT,
      sendTimeoutMs: LIMIT,
      statusTimeoutMs: LIMIT,
      leaderTimeoutMs: LIMIT,
    });
    const calls = {
      simulate: () => rpc.simulate(WIRE, SOMEONE),
      signatureStatus: () => rpc.signatureStatus(SIGNATURE),
      chainHeight: () => rpc.chainHeight(),
      send: () => rpc.send(WIRE),
      slot: () => rpc.slot(),
      slotLeaders: () => rpc.slotLeaders(1n, 4),
    };
    expect(await ends(calls)).toEqual(allGivenUp(Object.keys(calls)));
  });

  test("the relays' account reads (token-chain.ts, with the relays' limit): every read", async () => {
    node = silentNode();
    const reader = createAccountReader(SECRET_RPC_URL, { timeoutMs: LIMIT });
    const calls = {
      getAccount: () => reader.getAccount(SOMEONE),
      getAccounts: () => reader.getAccounts([SOMEONE]),
      minimumBalance: () => reader.minimumBalance(0),
    };
    expect(await ends(calls)).toEqual(allGivenUp(Object.keys(calls)));
    expect(RELAY_READ_TIMEOUT_MS).toBe(10_000);
  });
});

describe("the launcher's and the jobs' calls, on a node that never answers", () => {
  test("the sender's (bench-sender.ts): every call", async () => {
    node = silentNode();
    const rpc = createSenderRpc(SECRET_RPC_URL, {
      blockhashTimeoutMs: LIMIT,
      simulateTimeoutMs: LIMIT,
      sendTimeoutMs: LIMIT,
      statusTimeoutMs: LIMIT,
    });
    const calls = {
      latestBlockhash: () => rpc.latestBlockhash(),
      blockHeight: () => rpc.blockHeight(),
      simulate: () => rpc.simulate(WIRE),
      send: () => rpc.send(WIRE),
      signatureStatus: () => rpc.signatureStatus(SIGNATURE),
    };
    expect(await ends(calls)).toEqual(allGivenUp(Object.keys(calls)));
  });

  test("a listing's request (launch-chain.ts): given up at its limit, and its signal aborted", async () => {
    const send = createDirectSender(LIMIT);
    let signal: AbortSignal | undefined;
    const started = Date.now();
    const error = await send((abortSignal) => {
      signal = abortSignal;
      return new Promise<never>(() => {});
    }).then(
      () => null,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(signal?.aborted).toBe(true);
    expect(LISTING_REQUEST_TIMEOUT_MS).toBe(30_000);
  });
});
