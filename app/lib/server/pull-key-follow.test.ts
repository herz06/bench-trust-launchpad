import "./test-env";
import { describe, expect, test } from "bun:test";
import { getBase58Decoder, type Blockhash, type Signature } from "@solana/kit";
import {
  FOLLOW_EXPIRY_GRACE_MS,
  FOLLOW_LAST_LOOK_INTERVAL_MS,
  FOLLOW_LIMIT_MS,
  followSentChange,
  type RelayStatusRpc,
} from "./pull-key-relay";
import { RelayBehindError } from "./relay-rpc";

/**
 * The watch after the answer of a pull-key change the relay handed on
 * without seeing it land (pull-key-relay.ts: followSentChange): its last look
 * is held to the slot at which the blockhash was seen no longer valid (the
 * verification round's N-22). A pooled RPC answers each request from one of
 * its nodes: here one node is ahead (it has the block that took the change,
 * and the blockhash is past), another behind (it has neither).
 */

const SIGNATURE = getBase58Decoder().decode(
  new Uint8Array(64).fill(4)
) as Signature;
const BLOCKHASH = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash;
const CHANGE = { signature: SIGNATURE, blockhash: BLOCKHASH };
const START = 1_000_000;

/** The slot the change landed in, and the slot the ahead node said "no longer valid" at. */
const LANDED_AT = 900n;
const AHEAD = 950n;

type Look = {
  what: "status" | "history" | "validity";
  minContextSlot?: bigint;
};

/**
 * A pooled RPC whose `node(n)` answers the nth look: "ahead" (at AHEAD, with
 * the change landed at LANDED_AT) or "behind" (at a slot before LANDED_AT,
 * where nobody knows the change). A look held to a slot that its node hasn't
 * reached throws RelayBehindError, as relay-rpc.ts does.
 */
function pooled(
  node: (look: Look, n: number) => "ahead" | "behind",
  options: { landed?: { confirmed: boolean; err: unknown } | null } = {}
) {
  const looks: (Look & { node: "ahead" | "behind" })[] = [];
  let time = START;
  const slept: number[] = [];
  const landed =
    options.landed === undefined
      ? { confirmed: true, err: null }
      : options.landed;
  const answer = (look: Look) => {
    const at = node(look, looks.length);
    looks.push({ ...look, node: at });
    time += 50;
    const slot = at === "ahead" ? AHEAD : LANDED_AT - 10n;
    if (look.minContextSlot !== undefined && slot < look.minContextSlot)
      throw new RelayBehindError();
    return { at, slot };
  };
  const rpc: Required<RelayStatusRpc> = {
    async signatureStatus(signature, options) {
      expect(signature).toBe(SIGNATURE);
      const { at } = answer({
        what: options?.searchHistory ? "history" : "status",
        minContextSlot: options?.minContextSlot,
      });
      // The status read before the change landed sees nothing.
      if (!options?.searchHistory) return null;
      return at === "ahead" ? landed : null;
    },
    async blockhashValid(blockhash) {
      expect(blockhash).toBe(BLOCKHASH);
      return answer({ what: "validity" }).at !== "ahead";
    },
    async blockhashValidAt(blockhash) {
      expect(blockhash).toBe(BLOCKHASH);
      const { at, slot } = answer({ what: "validity" });
      return { valid: at !== "ahead", slot };
    },
  };
  const follow = (stub: RelayStatusRpc = rpc) =>
    followSentChange(CHANGE, stub, {
      now: () => time,
      sleep: async (ms) => {
        slept.push(ms);
        time += ms;
      },
    });
  return { rpc, follow, looks, slept, elapsed: () => time - START };
}

describe("followSentChange: the last look held to the verdict's slot (N-22)", () => {
  test("the blockhash no longer valid by a node ahead, the last look on a node behind it: no answer, asked again, and the change is found landed", async () => {
    // The validity look reaches the node ahead; the first last look reaches
    // the node behind, which knows nothing of the change; the next one the
    // node ahead.
    const p = pooled((look, n) =>
      look.what === "validity" ? "ahead" : n <= 2 ? "behind" : "ahead"
    );
    expect(await p.follow()).toBe("landed");
    const history = p.looks.filter((look) => look.what === "history");
    // Every last look held to the slot that said "no longer valid".
    expect(history.map((look) => look.minContextSlot)).toEqual([AHEAD, AHEAD]);
    expect(history.map((look) => look.node)).toEqual(["behind", "ahead"]);
    expect(p.slept).toEqual([
      FOLLOW_EXPIRY_GRACE_MS,
      FOLLOW_LAST_LOOK_INTERVAL_MS,
    ]);
  });

  test("held to nothing, the same pool calls a landed change expired: what the second review's H-17 fixed for the pull and the close", async () => {
    const p = pooled((look, n) =>
      look.what === "validity" ? "ahead" : n <= 2 ? "behind" : "ahead"
    );
    // A stub without the slot (`blockhashValid` alone): one last look, on
    // the node behind.
    const unpinned: RelayStatusRpc = {
      signatureStatus: p.rpc.signatureStatus,
      blockhashValid: p.rpc.blockhashValid,
    };
    expect(await p.follow(unpinned)).toBe("expired");
  });

  test("a last look from a node far enough on that doesn't know the change: expired", async () => {
    const p = pooled(() => "ahead", { landed: null });
    expect(await p.follow()).toBe("expired");
    expect(
      p.looks.filter((look) => look.what === "history").map((look) => look.node)
    ).toEqual(["ahead"]);
  });

  test("seen at the last look but not confirmed, or never answered by a node far enough on: looked at again every second, unknown once the two minutes are up", async () => {
    for (const p of [
      pooled(() => "ahead", { landed: { confirmed: false, err: null } }),
      pooled((look) => (look.what === "validity" ? "ahead" : "behind")),
    ]) {
      expect(await p.follow()).toBe("unknown");
      expect(p.elapsed()).toBeLessThanOrEqual(FOLLOW_LIMIT_MS);
      const history = p.looks.filter((look) => look.what === "history");
      expect(history.length).toBeGreaterThan(50);
      expect(new Set(history.map((look) => look.minContextSlot))).toEqual(
        new Set([AHEAD])
      );
    }
  });

  test("landed and refused by the program, seen by a node far enough on: failed_on_chain", async () => {
    const p = pooled(() => "ahead", {
      landed: { confirmed: true, err: { Custom: 6036 } },
    });
    expect(await p.follow()).toBe("failed_on_chain");
  });
});
