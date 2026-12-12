import { describe, expect, spyOn, test } from "bun:test";
import "./test-env";
import fc from "fast-check";
import { propertyOptions } from "../property-testing";
import {
  allowPullKeyApproval,
  allowPullKeyRelay,
  allowTrustedSaleApproval,
  allowTrustedSaleRelay,
  createAtOnce,
  createInFlight,
  createRateLimiter,
  createRefusalCap,
  monotonicNow,
  pullKeyRelayInFlight,
  RATE_LIMIT_MAX_KEYS,
  trustedSaleRelayInFlight,
  type RateLimiterOptions,
} from "./rate-limit";

/** A sweep timer the test runs by hand: how often one was started, unref'd and stopped. */
function handTimer() {
  const timers: { run: () => void; ms: number; unrefs: number }[] = [];
  let stopped = 0;
  const options: RateLimiterOptions = {
    setInterval(run, ms) {
      const timer = {
        run,
        ms,
        unrefs: 0,
        unref() {
          timer.unrefs += 1;
        },
      };
      timers.push(timer);
      return timer;
    },
    clearInterval() {
      stopped += 1;
    },
  };
  return { options, timers, stopped: () => stopped };
}

/**
 * The limiter's meaning, written the slow way: the keys in the order their
 * windows end, each lookup a walk. `createRateLimiter` must answer the same
 * and hold the same keys after every step.
 */
function referenceLimiter(limit: number, windowMs: number, maxKeys: number) {
  const keys: { key: string; count: number; resetAt: number }[] = [];
  return {
    allow(key: string, time: number): boolean {
      const at = keys.findIndex((entry) => entry.key === key);
      const bucket = at === -1 ? undefined : keys[at];
      if (!bucket || bucket.resetAt <= time) {
        if (bucket) keys.splice(at, 1);
        else if (keys.length >= maxKeys) keys.shift();
        keys.push({ key, count: 1, resetAt: time + windowMs });
        return true;
      }
      if (bucket.count >= limit) return false;
      bucket.count += 1;
      return true;
    },
    sweep(time: number) {
      while (keys.length > 0 && keys[0].resetAt <= time) keys.shift();
    },
    size: () => keys.length,
  };
}

describe("rate limit", () => {
  test("trusted-sale approvals and relayed transactions: 20 per member each, counted apart", () => {
    const member = "11111111-2222-4333-8444-555555555555";
    for (let i = 0; i < 20; i++)
      expect(allowTrustedSaleApproval(member)).toBe(true);
    expect(allowTrustedSaleApproval(member)).toBe(false);
    // Another member, and the relay's own budget, are untouched.
    expect(allowTrustedSaleApproval("other-member")).toBe(true);
    for (let i = 0; i < 20; i++)
      expect(allowTrustedSaleRelay(member)).toBe(true);
    expect(allowTrustedSaleRelay(member)).toBe(false);
  });

  test("Bench's approvals of a pull key: 10 per member, counted apart from the relay's", () => {
    const member = "33333333-4444-4555-8666-777777777777";
    for (let i = 0; i < 10; i++)
      expect(allowPullKeyApproval(member)).toBe(true);
    expect(allowPullKeyApproval(member)).toBe(false);
    expect(allowPullKeyApproval("another-member")).toBe(true);
    // The relay's budget is the relay's own.
    expect(allowPullKeyRelay(member)).toBe(true);
  });

  test("allows the limit per key and window, then refuses until the window ends", () => {
    let now = 1_000;
    const allow = createRateLimiter(3, 60_000, () => now);
    expect([allow("a"), allow("a"), allow("a"), allow("a")]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(allow("b")).toBe(true);
    now += 60_000;
    expect(allow("a")).toBe(true);
  });
});

describe("the limiters' clock (the verification round's N-09)", () => {
  test("is the monotonic one: a wall clock stepped forward or back changes no window", () => {
    const HOUR = 60 * 60_000;
    const realNow = Date.now();
    // The wall clock is watched before the limiter is made, so a limiter
    // that read it would read this one.
    const wall = spyOn(Date, "now").mockReturnValue(realNow);
    try {
      const limiter = createRateLimiter(1, HOUR);
      expect(limiter("member")).toBe(true);
      expect(limiter("member")).toBe(false);
      // Two hours ahead, then a day back: the window opened above still runs.
      wall.mockReturnValue(realNow + 2 * HOUR);
      expect(limiter("member")).toBe(false);
      wall.mockReturnValue(realNow - 24 * HOUR);
      expect(limiter("member")).toBe(false);
      expect(limiter("other")).toBe(true);
    } finally {
      wall.mockRestore();
    }
  });

  test("its windows end by the monotonic clock", () => {
    const HOUR = 60 * 60_000;
    const start = performance.now();
    const clock = spyOn(performance, "now").mockReturnValue(start);
    try {
      const limiter = createRateLimiter(1, HOUR);
      expect(limiter("member")).toBe(true);
      expect(limiter("member")).toBe(false);
      clock.mockReturnValue(start + HOUR);
      expect(limiter("member")).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test("monotonicNow never goes back", () => {
    let last = monotonicNow();
    for (let i = 0; i < 1_000; i++) {
      const next = monotonicNow();
      expect(next).toBeGreaterThanOrEqual(last);
      last = next;
    }
  });
});

describe("a limiter's keys (the second review's H-03)", () => {
  test(`holds at most ${RATE_LIMIT_MAX_KEYS.toLocaleString("en")} keys: a new one past them takes the oldest's place`, () => {
    let now = 0;
    const { options } = handTimer();
    const allow = createRateLimiter(1, 60_000, () => now, {
      ...options,
      maxKeys: 3,
    });
    for (const key of ["a", "b", "c"]) {
      expect(allow(key)).toBe(true);
      now += 1;
    }
    expect([allow("a"), allow("b"), allow("c")]).toEqual([false, false, false]);
    // A fourth key: "a", the oldest, makes room, and its count starts again.
    expect(allow("d")).toBe(true);
    expect(allow.size()).toBe(3);
    expect(allow("b")).toBe(false);
    expect(allow("c")).toBe(false);
    expect(allow("a")).toBe(true); // in "b"'s place now
    expect(allow("b")).toBe(true);
    // The default, for the server's own limiters.
    const plain = createRateLimiter(1, 60_000, () => now, options);
    for (let n = 0; n < RATE_LIMIT_MAX_KEYS + 10; n++) plain(`key-${n}`);
    expect(plain.size()).toBe(RATE_LIMIT_MAX_KEYS);
  });

  test("a key whose window ended goes to the end: the oldest is the one whose window ends first", () => {
    let now = 0;
    const { options } = handTimer();
    const allow = createRateLimiter(1, 100, () => now, {
      ...options,
      maxKeys: 3,
    });
    allow("a"); // ends at 100
    now = 10;
    allow("b"); // 110
    now = 20;
    allow("c"); // 120
    now = 100;
    expect(allow("a")).toBe(true); // ended: again, now ending at 200
    expect(allow("d")).toBe(true); // "b" makes room, not "a"
    expect(allow("a")).toBe(false);
    expect(allow("c")).toBe(false);
    expect(allow("b")).toBe(true); // "b" started again, in "c"'s place
    expect(allow("c")).toBe(true);
  });

  test("a request never sweeps: ended keys stay until the timer lets them go", () => {
    let now = 0;
    const { options, timers } = handTimer();
    const allow = createRateLimiter(20, 600_000, () => now, options);
    // More than the old sweep's 10,000, which a new key then walked whole.
    for (let n = 0; n < 10_005; n++) allow(`step:ip6:2001:db8:${n}::/64`);
    now = 600_000;
    expect(allow("step:ip6:2001:db8:ffff::/64")).toBe(true);
    expect(allow.size()).toBe(10_006);
    // The timer's sweep, from the front: every ended window, and nothing else.
    expect(timers).toHaveLength(1);
    timers[0].run();
    expect(allow.size()).toBe(1);
  });

  test("the sweep runs on an unref'd timer, a minute apart at most, only while keys are held", () => {
    let now = 0;
    const { options, timers, stopped } = handTimer();
    const allow = createRateLimiter(5, 10 * 60_000, () => now, options);
    // No key, no timer.
    expect(timers).toHaveLength(0);
    allow("a");
    allow("b");
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(60_000);
    // Unref'd: it keeps no job or test process alive.
    expect(timers[0].unrefs).toBe(1);
    now = 5 * 60_000;
    allow("c");
    timers[0].run();
    expect(allow.size()).toBe(3); // nothing has ended yet
    now = 10 * 60_000;
    timers[0].run();
    expect(allow.size()).toBe(1); // "a" and "b" have
    expect(stopped()).toBe(0);
    now = 15 * 60_000;
    timers[0].run();
    expect(allow.size()).toBe(0);
    // Empty: the timer stops, and the next key starts another.
    expect(stopped()).toBe(1);
    allow("d");
    expect(timers).toHaveLength(2);
    expect(timers[1].unrefs).toBe(1);
    // A window shorter than a minute is swept as often as it ends.
    const short = handTimer();
    createRateLimiter(5, 1_000, () => now, short.options)("x");
    expect(short.timers[0].ms).toBe(1_000);
  });

  test("refuses a cap that isn't a whole number from 1", () => {
    for (const maxKeys of [0, -1, 1.5, Number.NaN])
      expect(() => createRateLimiter(1, 1_000, Date.now, { maxKeys })).toThrow(
        "maxKeys"
      );
  });

  test("answers and holds what the slow reference does, step for step", () => {
    const key = fc.constantFrom("a", "b", "c", "d", "e", "f");
    const step = fc.oneof(
      fc.record({ kind: fc.constant("ask" as const), key }),
      fc.record({
        kind: fc.constant("wait" as const),
        ms: fc.integer({ min: 0, max: 150 }),
      }),
      fc.record({ kind: fc.constant("sweep" as const) })
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 4 }),
        fc.array(step, { minLength: 20, maxLength: 200 }),
        (limit, maxKeys, steps) => {
          let now = 0;
          const { options } = handTimer();
          const allow = createRateLimiter(limit, 100, () => now, {
            ...options,
            maxKeys,
          });
          const reference = referenceLimiter(limit, 100, maxKeys);
          for (const one of steps) {
            if (one.kind === "wait") now += one.ms;
            else if (one.kind === "sweep") {
              allow.sweep();
              reference.sweep(now);
            } else expect(allow(one.key)).toBe(reference.allow(one.key, now));
            expect(allow.size()).toBe(reference.size());
          }
        }
      ),
      propertyOptions(300)
    );
  });
});

describe("one request per key at a time", () => {
  test("a second one is turned away until the first has ended; other keys aren't held up", () => {
    const inFlight = createInFlight();
    expect(inFlight.begin("a")).toBe(true);
    expect(inFlight.begin("a")).toBe(false);
    expect(inFlight.begin("b")).toBe(true);
    inFlight.end("a");
    expect(inFlight.begin("a")).toBe(true);
    // Ending twice, or what never began, changes nothing for anyone else.
    inFlight.end("a");
    inFlight.end("a");
    inFlight.end("never");
    expect(inFlight.begin("b")).toBe(false);
  });

  test("the pull-key relay and the trusted-sale relay each keep their own", () => {
    const member = "22222222-3333-4444-8555-666666666666";
    expect(pullKeyRelayInFlight.begin(member)).toBe(true);
    // The member's deposit doesn't wait for their passkey change.
    expect(trustedSaleRelayInFlight.begin(member)).toBe(true);
    expect(pullKeyRelayInFlight.begin(member)).toBe(false);
    expect(trustedSaleRelayInFlight.begin(member)).toBe(false);
    pullKeyRelayInFlight.end(member);
    trustedSaleRelayInFlight.end(member);
  });
});

describe("at most so many tasks at once", () => {
  class Full extends Error {}
  const gate = (limit: number, holdMs = 60_000) =>
    createAtOnce({ limit: () => limit, holdMs, refuse: () => new Full() });
  /** A task that runs until `end` or `fail` is called. */
  function openTask() {
    let end!: (value: string) => void;
    let fail!: (error: Error) => void;
    const promise = new Promise<string>((resolve, reject) => {
      end = resolve;
      fail = reject;
    });
    return { run: () => promise, end, fail };
  }

  test("one more isn't started; a place is free again when a task ends, well or not", async () => {
    const run = gate(2);
    const [first, second] = [openTask(), openTask()];
    const firstRun = run(first.run);
    const secondRun = run(second.run);
    let started = false;
    const third = async () => {
      started = true;
      return "in";
    };
    await expect(run(third)).rejects.toBeInstanceOf(Full);
    expect(started).toBe(false);

    first.end("done");
    expect(await firstRun).toBe("done");
    expect(await run(third)).toBe("in");

    const failed = new Error("the task's own");
    second.fail(failed);
    await expect(secondRun).rejects.toBe(failed);
    // Both places are free again, and no more than both.
    const again = [openTask(), openTask()];
    const runs = again.map((task) => run(task.run));
    await expect(run(third)).rejects.toBeInstanceOf(Full);
    for (const task of again) task.end("done");
    await Promise.all(runs);
  });

  test("a task nobody answers keeps its place for holdMs alone, and its late end frees nobody else's", async () => {
    const run = gate(1, 20);
    const hung = openTask();
    const hungRun = run(hung.run);
    await expect(run(async () => "in")).rejects.toBeInstanceOf(Full);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await run(async () => "in")).toBe("in");

    const patient = gate(2, 20);
    const [late, next] = [openTask(), openTask()];
    const lateRun = patient(late.run);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const nextRun = patient(next.run);
    late.end("late");
    expect(await lateRun).toBe("late");
    // One place taken, one free: the late end didn't free `next`'s as well.
    const other = openTask();
    const otherRun = patient(other.run);
    await expect(patient(async () => "in")).rejects.toBeInstanceOf(Full);
    for (const task of [hung, next, other]) task.end("done");
    await Promise.all([hungRun, nextRun, otherRun]);
  });
});

describe("a cap on what landed refused", () => {
  const DAY = 24 * 60 * 60_000;

  test("paused from the limit's refusal until the window that began with the first one ends; then counted anew", () => {
    let time = 5_000;
    const cap = createRefusalCap(3, DAY, () => time);
    expect(cap.pausedFor("a")).toBe(0);
    cap.note("a", "one");
    time += 1_000;
    cap.note("a", "two");
    expect(cap.pausedFor("a")).toBe(0);
    time += 1_000;
    cap.note("a", "three");
    // The window is the first refusal's, not the last one's.
    expect(cap.pausedFor("a")).toBe(DAY - 2_000);
    time += DAY - 2_001;
    expect(cap.pausedFor("a")).toBe(1);
    time += 1;
    expect(cap.pausedFor("a")).toBe(0);
    expect(cap.size()).toBe(0);
    // A new window, with nothing left of the old one.
    cap.note("a", "four");
    cap.note("a", "five");
    expect(cap.pausedFor("a")).toBe(0);
    cap.note("a", "six");
    expect(cap.pausedFor("a")).toBe(DAY);
  });

  test("the same refusal noted again counts once, and each key has its own count", () => {
    const cap = createRefusalCap(2, DAY, () => 0);
    cap.note("a", "one");
    cap.note("a", "one");
    cap.note("a", "one");
    expect(cap.pausedFor("a")).toBe(0);
    // Another member's refusal with the same id is theirs alone.
    cap.note("b", "one");
    expect(cap.pausedFor("a")).toBe(0);
    expect(cap.pausedFor("b")).toBe(0);
    cap.note("a", "two");
    expect(cap.pausedFor("a")).toBe(DAY);
    expect(cap.pausedFor("b")).toBe(0);
    expect(cap.pausedFor("never noted")).toBe(0);
  });

  test("a limit of 1 pauses at the first refusal; refusals noted while paused neither lengthen the pause nor are kept", () => {
    let time = 0;
    const cap = createRefusalCap(1, 1_000, () => time);
    cap.note("a", "one");
    expect(cap.pausedFor("a")).toBe(1_000);
    time = 600;
    // One that was on its way when the pause began.
    cap.note("a", "two");
    expect(cap.pausedFor("a")).toBe(400);
    time = 1_000;
    expect(cap.pausedFor("a")).toBe(0);
  });

  test("windows that have ended are let go when the next refusal is noted, and it never holds more than maxKeys", () => {
    let time = 0;
    const cap = createRefusalCap(1, 1_000, () => time, { maxKeys: 3 });
    cap.note("a", "x");
    time = 100;
    cap.note("b", "x");
    time = 200;
    cap.note("c", "x");
    expect(cap.size()).toBe(3);
    // A fourth key while three windows run: the oldest gives way.
    time = 300;
    cap.note("d", "x");
    expect(cap.size()).toBe(3);
    expect(cap.pausedFor("a")).toBe(0);
    expect(cap.pausedFor("b")).toBe(800);
    expect(cap.pausedFor("d")).toBe(1_000);
    // b's and c's windows have ended by now: both go with the next note.
    time = 1_250;
    cap.note("e", "x");
    expect(cap.size()).toBe(2);
    expect(cap.pausedFor("d")).toBe(50);
    expect(cap.pausedFor("e")).toBe(1_000);
  });

  test("its numbers are whole and from 1", () => {
    for (const limit of [0, -1, 1.5, Number.NaN])
      expect(() => createRefusalCap(limit, 1_000)).toThrow("limit");
    for (const maxKeys of [0, -1, 2.5])
      expect(() => createRefusalCap(1, 1_000, () => 0, { maxKeys })).toThrow(
        "maxKeys"
      );
  });

  test("by default it runs on the process's monotonic clock, as the limiters do", () => {
    const clock = spyOn(performance, "now");
    try {
      const cap = createRefusalCap(1, 1_000);
      clock.mockReturnValue(10_000);
      cap.note("a", "one");
      clock.mockReturnValue(10_400);
      expect(cap.pausedFor("a")).toBe(600);
    } finally {
      clock.mockRestore();
    }
  });
});
