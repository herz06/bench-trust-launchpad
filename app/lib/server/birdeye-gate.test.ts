import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  BIRDEYE_SPACING_MS,
  BIRDEYE_TURN_MS,
  createBirdeyeGate,
  type GateTimer,
} from "./birdeye-gate";

/**
 * The one way to Birdeye: one request at a time, at least 1.1 seconds
 * between two starts, and nothing a request does can stop the ones behind
 * it. On timers that only fire when a test moves their clock.
 */

/** Lets every promise that can settle now settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Timers that fire only when a test moves their clock, each at its own time. */
function fakeTimers() {
  const state = { time: 0 };
  let pending: Array<{ at: number; fire: () => void }> = [];
  const timer: GateTimer = (ms, fire) => {
    const entry = { at: state.time + ms, fire };
    pending.push(entry);
    return () => {
      pending = pending.filter((one) => one !== entry);
    };
  };
  /** Moves the clock `ms` on, firing each timer due on the way at its time. */
  async function advance(ms: number) {
    const until = state.time + ms;
    for (;;) {
      await settle();
      const due = pending
        .filter((one) => one.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      pending = pending.filter((one) => one !== due);
      state.time = due.at;
      due.fire();
    }
    state.time = until;
    await settle();
  }
  return { state, timer, advance, pending: () => pending.length };
}

/** A gate on fake timers, and requests that note when they start and end when a test says so. */
function world(options: { spacingMs?: number; turnMs?: number } = {}) {
  const t = fakeTimers();
  const gate = createBirdeyeGate({ ...options, timer: t.timer });
  /** Each request's name and when it started, in the order they started. */
  const started: Array<[string, number]> = [];
  const enders = new Map<string, () => void>();
  /** A request named `name`, which ends with its name when `end(name)` is called. */
  const request = (name: string) => () => {
    started.push([name, t.state.time]);
    return new Promise<string>((resolve) =>
      enders.set(name, () => resolve(name))
    );
  };
  const end = (name: string) => enders.get(name)!();
  return { t, gate, started, request, end };
}

describe("the gate", () => {
  test("its times: 1.1 seconds between two starts, a turn of 15 seconds at the most", () => {
    expect(BIRDEYE_SPACING_MS).toBe(1_100);
    expect(BIRDEYE_TURN_MS).toBe(15_000);
  });

  test("one request at a time, in the order they came, and at least 1.1 seconds between two starts", async () => {
    const w = world();
    const a = w.gate.run(w.request("a"));
    const b = w.gate.run(w.request("b"));
    const c = w.gate.run(w.request("c"));
    await w.t.advance(0);
    expect(w.started).toEqual([["a", 0]]);
    // a is answered at once: b waits for the 1.1 seconds all the same.
    w.end("a");
    expect(await a).toBe("a");
    await w.t.advance(1_099);
    expect(w.started).toEqual([["a", 0]]);
    await w.t.advance(1);
    expect(w.started).toEqual([
      ["a", 0],
      ["b", 1_100],
    ]);
    // b takes 5 seconds: c waits for it to end, long past the 1.1 seconds.
    await w.t.advance(4_999);
    expect(w.started).toHaveLength(2);
    w.end("b");
    await w.t.advance(0);
    expect(w.started).toEqual([
      ["a", 0],
      ["b", 1_100],
      ["c", 6_099],
    ]);
    w.end("c");
    expect(await Promise.all([b, c])).toEqual(["b", "c"]);
  });

  test("a request asked for long after the last one starts at once", async () => {
    const w = world();
    const first = w.gate.run(w.request("first"));
    await w.t.advance(0);
    w.end("first");
    await first;
    await w.t.advance(60_000);
    const later = w.gate.run(w.request("later"));
    await w.t.advance(0);
    expect(w.started).toEqual([
      ["first", 0],
      ["later", 60_000],
    ]);
    w.end("later");
    expect(await later).toBe("later");
  });

  test("what a request gives, its caller gets as it is: a value, a rejection, a throw", async () => {
    const w = world();
    const value = { figures: [1, 2] };
    const refused = new Error("refused");
    const thrown = new TypeError("thrown");
    const results = Promise.allSettled([
      w.gate.run(async () => value),
      w.gate.run(() => Promise.reject(refused)),
      w.gate.run(() => {
        throw thrown;
      }),
    ]);
    await w.t.advance(2 * BIRDEYE_SPACING_MS);
    expect(await results).toEqual([
      { status: "fulfilled", value },
      { status: "rejected", reason: refused },
      { status: "rejected", reason: thrown },
    ]);
    // The very value, not a copy.
    expect(((await results)[0] as PromiseFulfilledResult<unknown>).value).toBe(
      value
    );
  });

  test("a request that fails, rejects or throws doesn't jam it: the next goes when its time comes", async () => {
    const w = world();
    const failing = [
      w.gate.run(() => Promise.reject(new Error("http_429"))),
      w.gate.run(() => {
        throw new Error("thrown before any promise");
      }),
      w.gate.run(async () => {
        throw new Error("rejected later");
      }),
    ];
    for (const one of failing) one.catch(() => {});
    const after = w.gate.run(w.request("after"));
    await w.t.advance(3 * BIRDEYE_SPACING_MS - 1);
    expect(w.started).toEqual([]);
    await w.t.advance(1);
    expect(w.started).toEqual([["after", 3_300]]);
    w.end("after");
    expect(await after).toBe("after");
    for (const one of failing) await expect(one).rejects.toThrow();
  });

  test("a request that never ends holds its turn for 15 seconds at the most", async () => {
    const w = world();
    void w.gate.run(() => new Promise<never>(() => {}));
    const next = w.gate.run(w.request("next"));
    await w.t.advance(BIRDEYE_TURN_MS - 1);
    expect(w.started).toEqual([]);
    await w.t.advance(1);
    expect(w.started).toEqual([["next", 15_000]]);
    w.end("next");
    expect(await next).toBe("next");
  });

  test("a request that ended leaves no timer behind but the spacing's", async () => {
    const w = world();
    const one = w.gate.run(w.request("one"));
    await w.t.advance(0);
    // The spacing and the turn's limit.
    expect(w.t.pending()).toBe(2);
    w.end("one");
    await one;
    await w.t.advance(0);
    // The turn's limit is stopped once the request has ended.
    expect(w.t.pending()).toBe(1);
    await w.t.advance(BIRDEYE_SPACING_MS);
    expect(w.t.pending()).toBe(0);
  });

  test("the times can be set", async () => {
    const w = world({ spacingMs: 50, turnMs: 400 });
    void w.gate.run(() => new Promise<never>(() => {}));
    const b = w.gate.run(w.request("b"));
    const c = w.gate.run(w.request("c"));
    await w.t.advance(400);
    expect(w.started).toEqual([["b", 400]]);
    w.end("b");
    await b;
    await w.t.advance(49);
    expect(w.started).toHaveLength(1);
    await w.t.advance(1);
    expect(w.started).toEqual([
      ["b", 400],
      ["c", 450],
    ]);
    w.end("c");
    await c;
  });

  test("on the real timers too", async () => {
    const gate = createBirdeyeGate({ spacingMs: 40 });
    const starts: number[] = [];
    const ask = () =>
      gate.run(async () => {
        starts.push(performance.now());
        return starts.length;
      });
    expect(await Promise.all([ask(), ask(), ask()])).toEqual([1, 2, 3]);
    // A timer fires its time or later, give or take a millisecond.
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(39);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(39);
  });
});
