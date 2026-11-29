import { SECRET_RPC_URL } from "./test-env";
import { describe, expect, test } from "bun:test";
import type {
  Base64EncodedWireTransaction,
  Blockhash,
  Signature,
} from "@solana/kit";
import { BENCH_ERROR__DLMM_NOT_ON_FLOOR } from "../../generated/bench";
import type { LeaderFilter } from "./leader-filter";
import {
  BUSY_RETRY_MS,
  CONFIRMATION_WAIT_MS,
  createBlockEngine,
  createJitoPullSubmitter,
  createRpcPullSubmitter,
  JITO_MAINNET_BLOCK_ENGINE_URL,
  MAX_HEIGHT_AHEAD,
  type BlockEngine,
  type PullRpc,
  type PullSubmission,
} from "./pull-submitter";

const SUBMISSION: PullSubmission = {
  wire: "AQID" as Base64EncodedWireTransaction,
  signature: "5".repeat(88) as Signature,
  blockhash: "4".repeat(44) as Blockhash,
  lastValidBlockHeight: 200n,
};

/** A blockhash lasts about a minute. */
const BLOCKHASH_LIFETIME_MS = 60_000;

/** The slot the chain's height is read at, on the fake chain. */
const SLOT_PAST = 9_000n;

/** A clock that only moves when the submitter sleeps. */
function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
}

/**
 * A cluster as the submitter's RPC shows it. A test decides when the pull
 * lands (`landsAt`), when the cluster first sees it (`seenAt`), and what
 * fails; times are the fake clock's.
 */
function world() {
  const clock = fakeClock();
  const state = {
    /** The RPC's own `send` calls: the plain path's offers. */
    sends: [] as number[],
    seenAt: undefined as number | undefined,
    landsAt: undefined as number | undefined,
    err: null as unknown,
    expiresAt: BLOCKHASH_LIFETIME_MS,
    /** How many blocks the node that answers the height is behind the chain. */
    heightBehind: 0n,
    /** A status look held to a slot gets its answer from a node behind it. */
    statusBehind: false,
    /** The slots the status looks were held to. */
    floors: [] as (bigint | undefined)[],
    /** Each returns true for a call that should fail. */
    statusFails: () => false,
    validFails: () => false,
    sendFails: () => false,
    /** A send whose answer is lost after the node took it. */
    sendAnswerLost: () => false,
    onSend: () => {},
  };
  const failure = () => new Error(`fetch failed: ${SECRET_RPC_URL}`);
  const rpc: PullRpc = {
    async signatureStatus(_signature, options) {
      state.floors.push(options?.minContextSlot);
      if (state.statusFails()) throw failure();
      if (options?.minContextSlot !== undefined && state.statusBehind)
        throw new Error("behind the slot");
      if (state.landsAt !== undefined && clock.now() >= state.landsAt)
        return { confirmed: true, err: state.err };
      if (state.seenAt !== undefined && clock.now() >= state.seenAt)
        return { confirmed: false, err: null };
      return null;
    },
    // The chain is past the blockhash's last valid height (200) once its
    // minute is over; a node behind answers a lower one.
    async chainHeight() {
      if (state.validFails()) throw failure();
      const height = clock.now() < state.expiresAt ? 100n : 201n;
      return {
        blockHeight: height - state.heightBehind,
        slot: SLOT_PAST,
      };
    },
    async send() {
      if (state.sendFails()) throw failure();
      state.sends.push(clock.now());
      state.onSend();
      if (state.sendAnswerLost()) throw failure();
    },
  };
  return { clock, state, rpc, options: clock };
}

/** Jito's block engine: answers from a script, then "accepted". */
function blockEngine(
  clock: { now(): number },
  script: ("accepted" | "busy" | "refused")[] = [],
  onAccepted: () => void = () => {}
) {
  const calls: number[] = [];
  const engine: BlockEngine = {
    async sendBundle(transaction) {
      expect(transaction).toBe(SUBMISSION.wire);
      calls.push(clock.now());
      const answer = script.shift() ?? "accepted";
      if (answer === "accepted") onAccepted();
      return answer;
    },
  };
  return { engine, calls };
}

const alwaysClear: LeaderFilter = { clear: async () => true };

describe("the plain path", () => {
  test("sends through the RPC and reads the landing from the chain", async () => {
    const w = world();
    w.state.onSend = () => {
      w.state.landsAt ??= w.clock.now() + 800;
    };
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
    // Sent at once, and not again: it landed before the next resend.
    expect(w.state.sends).toEqual([0]);
    expect(w.clock.now()).toBe(1_000);
  });

  test("offers the same bytes again every two seconds until one lands", async () => {
    const w = world();
    w.state.onSend = () => {
      if (w.state.sends.length === 3) w.state.landsAt = w.clock.now() + 500;
    };
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
    expect(w.state.sends).toEqual([0, 2_000, 4_000]);
  });

  test("a pull that landed with an error is said to have", async () => {
    const w = world();
    // The program's refusal of a pull whose sale didn't end on the floor.
    w.state.err = {
      InstructionError: [1, { Custom: BENCH_ERROR__DLMM_NOT_ON_FLOOR }],
    };
    w.state.onSend = () => {
      w.state.landsAt ??= w.clock.now() + 500;
    };
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({
      status: "landed-with-error",
      err: {
        InstructionError: [1, { Custom: BENCH_ERROR__DLMM_NOT_ON_FLOOR }],
      },
    });
  });

  test("once the chain is past the blockhash's last valid height, its status is read at a node past it: expired", async () => {
    const w = world();
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "expired" });
    // Offered every two seconds for the blockhash's minute, never after.
    expect(w.state.sends).toHaveLength(BLOCKHASH_LIFETIME_MS / 2_000);
    expect(Math.max(...w.state.sends)).toBeLessThan(BLOCKHASH_LIFETIME_MS);
    // The verdict's look was held to the slot the height was read at
    // (the second review's H-17); the ones before weren't.
    expect(w.state.floors.at(-1)).toBe(SLOT_PAST);
    expect(w.state.floors.slice(0, -1).every((f) => f === undefined)).toBe(
      true
    );
    // No grace is waited: the node past the height has every block before it.
    expect(w.clock.now()).toBe(BLOCKHASH_LIFETIME_MS);
  });

  test("H-17: a node behind answers a lower height, which can't end it early: the pull is offered again until a node past the height says so", async () => {
    const w = world();
    // The height's node runs 150 blocks behind: it never sees the chain
    // past the last valid height within the minute; the submission goes on
    // offering until its own limit.
    w.state.heightBehind = 150n;
    w.state.landsAt = BLOCKHASH_LIFETIME_MS - 1_000;
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
    expect(w.state.sends).toHaveLength(BLOCKHASH_LIFETIME_MS / 2_000);
  });

  test("H-17: past the height, a status from a node behind the slot is no answer: unknown, never expired", async () => {
    const w = world();
    w.state.statusBehind = true;
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "unknown" });
  });

  test("a block that took it just before the blockhash ran out still counts", async () => {
    const w = world();
    // Seen by the node past the height at its first look.
    w.state.landsAt = BLOCKHASH_LIFETIME_MS;
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
  });

  test("seen but not confirmed when the blockhash runs out: its confirmation is waited for", async () => {
    const w = world();
    w.state.seenAt = BLOCKHASH_LIFETIME_MS - 100;
    w.state.landsAt = BLOCKHASH_LIFETIME_MS + 4_000;
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });

    // Never confirmed in that time: Bench can't say, and doesn't guess.
    const stuck = world();
    stuck.state.seenAt = BLOCKHASH_LIFETIME_MS - 100;
    const unknown = await createRpcPullSubmitter(
      { rpc: stuck.rpc },
      stuck.options
    ).submit(SUBMISSION);
    expect(unknown).toEqual({ status: "unknown" });
    expect(stuck.clock.now()).toBe(
      BLOCKHASH_LIFETIME_MS + CONFIRMATION_WAIT_MS
    );
  });

  test('H-32: a send whose answer failed may have reached the node: never "not sent"; expired once a node past the height doesn\'t know it', async () => {
    const w = world();
    w.state.sendFails = () => true;
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "expired" });
    expect(w.state.sends).toHaveLength(0);
  });

  test("H-32: a send the node took whose answer was lost, and that landed: landed", async () => {
    const w = world();
    w.state.sendAnswerLost = () => true;
    w.state.onSend = () => {
      w.state.landsAt ??= w.clock.now() + 700;
    };
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
  });

  test("an RPC that doesn't answer at all ends it after a few tries: unknown, since a send may have reached it (H-32)", async () => {
    const w = world();
    w.state.statusFails = () => true;
    w.state.validFails = () => true;
    w.state.sendFails = () => true;
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "unknown" });
    expect(w.clock.now()).toBeLessThan(5_000);
    // Where nothing could be offered at all (Jito's leaders unreadable, below),
    // it is "not sent".
  });

  test("an RPC that stops answering after the pull was sent: unknown, not expired", async () => {
    const w = world();
    let down = false;
    w.state.onSend = () => {
      down = true;
    };
    w.state.statusFails = () => down;
    w.state.validFails = () => down;
    w.state.sendFails = () => down;
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "unknown" });
    expect(w.state.sends).toEqual([0]);
  });

  test("a few failed calls in between don't end it", async () => {
    const w = world();
    let calls = 0;
    // Every other status call fails.
    w.state.statusFails = () => calls++ % 2 === 1;
    w.state.landsAt = 9_000;
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
  });

  test("no outcome carries an error's text", async () => {
    for (const fail of ["send", "all"] as const) {
      const w = world();
      w.state.sendFails = () => true;
      if (fail === "all") {
        w.state.statusFails = () => true;
        w.state.validFails = () => true;
      }
      const outcome = await createRpcPullSubmitter(
        { rpc: w.rpc },
        w.options
      ).submit(SUBMISSION);
      expect(JSON.stringify(outcome)).not.toContain("secret-test-key");
      expect(JSON.stringify(outcome)).not.toContain("rpc.example.com");
    }
  });
});

describe("its limits (the second review's H-33)", () => {
  test("the caller's deadline ends it, wherever it stands: unknown once offered", async () => {
    const w = world();
    const outcome = await createRpcPullSubmitter(
      { rpc: w.rpc },
      w.options
    ).submit(SUBMISSION, { deadline: 10_000 });
    expect(outcome).toEqual({ status: "unknown" });
    expect(w.clock.now()).toBeLessThanOrEqual(10_000);
    expect(Math.max(...w.state.sends)).toBeLessThan(10_000);
  });

  test("a call that never returns is given up at the deadline: the submission answers, on a real clock", async () => {
    const hanging: PullRpc = {
      signatureStatus: () => new Promise(() => {}),
      chainHeight: () => new Promise(() => {}),
      send: () => new Promise(() => {}),
    };
    const started = Date.now();
    const outcome = await createRpcPullSubmitter(
      { rpc: hanging },
      { pollIntervalMs: 5 }
    ).submit(SUBMISSION, { deadline: started + 150 });
    expect(Date.now() - started).toBeLessThan(2_000);
    // Nothing answered, nothing was offered for certain.
    expect(["unknown", "not-sent"]).toContain(outcome.status);
  });
});

describe("the Jito path", () => {
  test("a bundle of the pull alone, and never the RPC's sendTransaction", async () => {
    const w = world();
    const jito = blockEngine(w.clock, [], () => {
      w.state.landsAt ??= w.clock.now() + 1_200;
    });
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders: alwaysClear },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
    expect(jito.calls).toEqual([0]);
    expect(w.state.sends).toHaveLength(0);
  });

  test("offered again every three seconds: a bundle that loses an auction is dropped", async () => {
    const w = world();
    let accepted = 0;
    const jito = blockEngine(w.clock, [], () => {
      accepted += 1;
      if (accepted === 3) w.state.landsAt = w.clock.now() + 500;
    });
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders: alwaysClear },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
    expect(jito.calls).toEqual([0, 3_000, 6_000]);
    expect(w.state.sends).toHaveLength(0);
  });

  test("waits while a listed validator leads, and sends when none does", async () => {
    const w = world();
    const asked: number[] = [];
    const leaders: LeaderFilter = {
      clear: async () => {
        asked.push(w.clock.now());
        return w.clock.now() >= 2_000;
      },
    };
    const jito = blockEngine(w.clock, [], () => {
      w.state.landsAt ??= w.clock.now() + 600;
    });
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
    // Asked every half second until the slots were clear; sent only then.
    expect(asked.slice(0, 5)).toEqual([0, 500, 1_000, 1_500, 2_000]);
    expect(jito.calls).toEqual([2_000]);
  });

  test("every offer asks about the leaders again", async () => {
    const w = world();
    let clear = true;
    const leaders: LeaderFilter = { clear: async () => clear };
    const jito = blockEngine(w.clock, [], () => {
      // After the first bundle, a listed validator takes the lead for good.
      clear = false;
    });
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "expired" });
    expect(jito.calls).toEqual([0]);
  });

  test("a listed validator leading until the blockhash runs out: never sent", async () => {
    const w = world();
    const jito = blockEngine(w.clock);
    const outcome = await createJitoPullSubmitter(
      {
        rpc: w.rpc,
        blockEngine: jito.engine,
        leaders: { clear: async () => false },
      },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({
      status: "not-sent",
      reason: "no-trusted-leader",
    });
    expect(jito.calls).toHaveLength(0);
    expect(w.state.sends).toHaveLength(0);
  });

  test("a leader schedule that can't be read sends nothing", async () => {
    const w = world();
    const jito = blockEngine(w.clock);
    const outcome = await createJitoPullSubmitter(
      {
        rpc: w.rpc,
        blockEngine: jito.engine,
        leaders: {
          clear: async () => {
            throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
          },
        },
      },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "not-sent", reason: "unreachable" });
    expect(jito.calls).toHaveLength(0);
    expect(JSON.stringify(outcome)).not.toContain("secret-test-key");
  });

  test("Jito's rate limit: tried again a little over a second later", async () => {
    const w = world();
    const jito = blockEngine(w.clock, ["busy", "busy"], () => {
      w.state.landsAt ??= w.clock.now() + 400;
    });
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders: alwaysClear },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
    expect(jito.calls).toHaveLength(3);
    expect(jito.calls[1] - jito.calls[0]).toBeGreaterThanOrEqual(BUSY_RETRY_MS);
    expect(jito.calls[2] - jito.calls[1]).toBeGreaterThanOrEqual(BUSY_RETRY_MS);
    expect(jito.calls[2]).toBeLessThan(4_000);
  });

  test("Jito busy until the blockhash runs out: busy may be an answer lost (H-32), so the chain decides: expired", async () => {
    const w = world();
    const jito = blockEngine(w.clock, Array(200).fill("busy"));
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders: alwaysClear },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "expired" });
  });

  test('Jito busy, then two refusals: may have been taken while busy, so not "not sent"; the chain decides', async () => {
    const w = world();
    const jito = blockEngine(w.clock, ["busy", "refused", "refused"]);
    w.state.landsAt = 5_000;
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders: alwaysClear },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
  });

  test("a bundle Jito refuses twice isn't sent", async () => {
    const w = world();
    const jito = blockEngine(w.clock, ["refused", "refused"]);
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders: alwaysClear },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "not-sent", reason: "refused" });
    expect(jito.calls).toEqual([0, 3_000]);
  });

  test("a refusal after Jito took it says nothing: the chain decides", async () => {
    const w = world();
    // Taken, then refused from then on (as Jito does for a transaction that
    // has been processed already).
    const jito = blockEngine(w.clock, [
      "accepted",
      ...Array(100).fill("refused"),
    ]);
    w.state.landsAt = 7_000;
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders: alwaysClear },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "landed" });
  });

  test("taken by Jito and never landed: expired", async () => {
    const w = world();
    const jito = blockEngine(w.clock);
    const outcome = await createJitoPullSubmitter(
      { rpc: w.rpc, blockEngine: jito.engine, leaders: alwaysClear },
      w.options
    ).submit(SUBMISSION);
    expect(outcome).toEqual({ status: "expired" });
    expect(jito.calls).toHaveLength(BLOCKHASH_LIFETIME_MS / 3_000);
    expect(w.state.sends).toHaveLength(0);
  });
});

describe("Jito's block engine", () => {
  type Call = { url: string; init: RequestInit };
  function fetcher(answer: () => Response | Promise<Response>) {
    const calls: Call[] = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return answer();
    }) as typeof fetch;
    return { impl, calls };
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  test("sendBundle: one transaction, base64, to the bundles endpoint", async () => {
    const f = fetcher(() =>
      json({ jsonrpc: "2.0", id: 1, result: "d4ec691f98f18c37" })
    );
    const engine = createBlockEngine(JITO_MAINNET_BLOCK_ENGINE_URL, f.impl);
    expect(await engine.sendBundle(SUBMISSION.wire)).toBe("accepted");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe(
      "https://mainnet.block-engine.jito.wtf/api/v1/bundles"
    );
    expect(f.calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "sendBundle",
      params: [[SUBMISSION.wire], { encoding: "base64" }],
    });
  });

  test("sent with the client a member's browser uses: one header, and a time limit on the request", async () => {
    const f = fetcher(() => json({ result: "id" }));
    await createBlockEngine(undefined, f.impl).sendBundle(SUBMISSION.wire);
    expect(f.calls[0].url).toBe(
      `${JITO_MAINNET_BLOCK_ENGINE_URL}/api/v1/bundles`
    );
    expect(f.calls[0].init.headers).toEqual({
      "content-type": "application/json",
    });
    expect(f.calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  test("a trailing slash on the URL changes nothing", async () => {
    const f = fetcher(() => json({ result: "id" }));
    await createBlockEngine("https://ny.example/", f.impl).sendBundle(
      SUBMISSION.wire
    );
    expect(f.calls[0].url).toBe("https://ny.example/api/v1/bundles");
  });

  test("the rate limit, a server error or no connection: busy", async () => {
    for (const status of [429, 500, 503]) {
      const f = fetcher(() => json({ error: { message: "later" } }, status));
      expect(
        await createBlockEngine(undefined, f.impl).sendBundle(SUBMISSION.wire)
      ).toBe("busy");
    }
    const down = fetcher(() => {
      throw new Error("connect ECONNREFUSED");
    });
    expect(
      await createBlockEngine(undefined, down.impl).sendBundle(SUBMISSION.wire)
    ).toBe("busy");
  });

  test("an error answer, or one without a bundle id: refused", async () => {
    const refused = fetcher(() =>
      json({ error: { code: -32602, message: "bundle is invalid" } }, 400)
    );
    expect(
      await createBlockEngine(undefined, refused.impl).sendBundle(
        SUBMISSION.wire
      )
    ).toBe("refused");
    const empty = fetcher(() =>
      json({ jsonrpc: "2.0", id: 1, error: { message: "no" } })
    );
    expect(
      await createBlockEngine(undefined, empty.impl).sendBundle(SUBMISSION.wire)
    ).toBe("refused");
    const notJson = fetcher(() => new Response("<html>", { status: 200 }));
    expect(
      await createBlockEngine(undefined, notJson.impl).sendBundle(
        SUBMISSION.wire
      )
    ).toBe("refused");
  });
});

describe("N-20 (C): a given height that is wrong", () => {
  /**
   * The world's chain with the server's RPC able to say whether the
   * blockhash is still valid (it is for its minute), from a node at
   * `validSlot`: a look held to a slot past it is no answer.
   */
  function asking(options: { behindFirst?: number } = {}) {
    const w = world();
    const looks: bigint[] = [];
    let behind = options.behindFirst ?? 0;
    const wrong: number[] = [];
    const rpc: PullRpc = {
      ...w.rpc,
      async blockhashValid(blockhash, { minContextSlot }) {
        expect(blockhash).toBe(SUBMISSION.blockhash);
        looks.push(minContextSlot);
        if (behind > 0) {
          behind -= 1;
          throw new Error("behind the slot");
        }
        return w.clock.now() < w.state.expiresAt;
      },
    };
    const submitter = createRpcPullSubmitter(
      { rpc },
      { ...w.options, onWrongHeight: () => wrong.push(w.clock.now()) }
    );
    return { w, rpc, looks, wrong, submitter };
  }
  /** A browser RPC's lie: a real blockhash, with a height a block below the chain's. */
  const tooLow: PullSubmission = { ...SUBMISSION, lastValidBlockHeight: 99n };

  test("the chain past it while the blockhash is still valid: not expired, the blockhash decides, and the pull lands", async () => {
    const a = asking();
    a.w.state.onSend = () => {
      a.w.state.landsAt ??= 10_000;
    };
    expect(await a.submitter.submit(tooLow)).toEqual({ status: "landed" });
    // Asked at the slot the height was read at; said once.
    expect(a.looks.length).toBeGreaterThan(0);
    expect(new Set(a.looks)).toEqual(new Set([SLOT_PAST]));
    expect(a.wrong).toEqual([2_000]);
    // Offered again past the wrong height, until it landed.
    expect(a.w.state.sends.filter((at) => at > 2_000).length).toBeGreaterThan(
      0
    );
  });

  test("then its own validity ends it: once the server's RPC says it can't land, the last look held to the slot says expired", async () => {
    const a = asking();
    expect(await a.submitter.submit(tooLow)).toEqual({ status: "expired" });
    // Not before the blockhash's minute was over.
    expect(a.w.clock.now()).toBeGreaterThanOrEqual(BLOCKHASH_LIFETIME_MS);
    expect(a.w.state.floors.filter((floor) => floor !== undefined)).toEqual([
      SLOT_PAST,
    ]);
    expect(a.wrong).toEqual([2_000]);
  });

  test("a validity look with no answer from a node far enough on is no verdict: looked at again, and the pull lands", async () => {
    const a = asking({ behindFirst: 3 });
    a.w.state.onSend = () => {
      a.w.state.landsAt ??= 9_000;
    };
    expect(await a.submitter.submit(tooLow)).toEqual({ status: "landed" });
    expect(a.looks.length).toBeGreaterThanOrEqual(4);
  });

  test("a given height far above the chain's is held to the server's height plus 151: the submission ends with its blockhash, not at its limit", async () => {
    const w = world();
    // The chain climbs a block every 400 ms; the blockhash is good to 250.
    const heightAt = () => 100n + BigInt(Math.floor(w.clock.now() / 400));
    const rpc: PullRpc = {
      ...w.rpc,
      async chainHeight() {
        return { blockHeight: heightAt(), slot: SLOT_PAST + heightAt() };
      },
      async blockhashValid() {
        return heightAt() <= 250n;
      },
    };
    const outcome = await createRpcPullSubmitter({ rpc }, w.options).submit({
      ...SUBMISSION,
      lastValidBlockHeight: 1_000_000n,
    });
    expect(outcome).toEqual({ status: "expired" });
    // About a minute: 156 blocks at 400 ms past the first height read.
    expect(w.clock.now()).toBeLessThan(70_000);
    expect(MAX_HEIGHT_AHEAD).toBe(151n);
  });

  test("a stub without the look decides by the height alone, as before", async () => {
    const w = world();
    expect(
      await createRpcPullSubmitter({ rpc: w.rpc }, w.options).submit(tooLow)
    ).toEqual({ status: "expired" });
    expect(w.clock.now()).toBeLessThan(5_000);
  });
});
