/**
 * The Turnkey throttle (turnkey-throttle.ts): calls spaced to the plan's rate,
 * in order, and a rate-limit refusal pausing every call for a minute before
 * a bounded number of retries. Time is a fake clock.
 */
import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  createTurnkeyThrottle,
  isTurnkeyRateLimited,
} from "./turnkey-throttle";

/** Timers that fire only as the test advances the clock. */
class FakeClock {
  private time = 0;
  private timers: { at: number; resolve: () => void }[] = [];
  now = () => this.time;
  sleep = (ms: number) =>
    new Promise<void>((resolve) =>
      this.timers.push({ at: this.time + ms, resolve })
    );

  /** Fires timers in order, letting promises settle in between, until `promise` does. */
  async run<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    const tracked = promise.finally(() => {
      settled = true;
    });
    tracked.catch(() => {});
    for (let steps = 0; steps < 1000; steps++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (settled) return tracked;
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers.shift();
      if (!next) continue;
      this.time = Math.max(this.time, next.at);
      next.resolve();
    }
    throw new Error("The calls never finished");
  }
}

/** A Turnkey error as the SDK raises it for an HTTP 429. */
const rateLimited = () =>
  Object.assign(
    new Error(
      "Turnkey error 8: Resource exhausted; please wait a minute and try again."
    ),
    { code: 8, details: null }
  );

function client(clock: FakeClock, failures: Record<string, number> = {}) {
  const starts: { name: string; at: number }[] = [];
  const remaining = { ...failures };
  const call = (name: string) => async (input?: unknown) => {
    starts.push({ name, at: clock.now() });
    if ((remaining[name] ?? 0) > 0) {
      remaining[name]--;
      throw rateLimited();
    }
    return { name, input };
  };
  return {
    starts,
    api: {
      getSubOrgIds: call("getSubOrgIds"),
      getUsers: call("getUsers"),
      getWalletAccounts: call("getWalletAccounts"),
      label: "not a function",
    },
  };
}

describe("createTurnkeyThrottle", () => {
  test("spaces calls one second apart by default, in the order they were made", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock);
    const throttled = createTurnkeyThrottle(api, {
      sleep: clock.sleep,
      now: clock.now,
    });
    const results = await clock.run(
      Promise.all([
        throttled.getSubOrgIds({ filterValue: "a" }),
        throttled.getUsers({ organizationId: "b" }),
        throttled.getWalletAccounts({ organizationId: "c" }),
      ])
    );
    expect(starts).toEqual([
      { name: "getSubOrgIds", at: 0 },
      { name: "getUsers", at: 1000 },
      { name: "getWalletAccounts", at: 2000 },
    ]);
    // Arguments and answers pass through; other properties are untouched.
    expect(results[1]).toEqual({
      name: "getUsers",
      input: { organizationId: "b" },
    });
    expect(throttled.label).toBe("not a function");
  });

  test("follows a higher plan rate, and doesn't wait after an idle spell", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock);
    const throttled = createTurnkeyThrottle(api, {
      requestsPerSecond: 4,
      sleep: clock.sleep,
      now: clock.now,
    });
    await clock.run(Promise.all([throttled.getUsers(), throttled.getUsers()]));
    expect(starts.map((start) => start.at)).toEqual([0, 250]);

    await clock.run(clock.sleep(10_000));
    const idleUntil = clock.now();
    await clock.run(throttled.getUsers());
    expect(starts.at(-1)?.at).toBe(idleUntil);
  });

  test("a rate-limit refusal pauses every call for a minute, then retries", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock, { getSubOrgIds: 1 });
    const throttled = createTurnkeyThrottle(api, {
      sleep: clock.sleep,
      now: clock.now,
    });
    const [first, second] = await clock.run(
      Promise.all([throttled.getSubOrgIds(), throttled.getUsers()])
    );
    expect(first).toMatchObject({ name: "getSubOrgIds" });
    expect(second).toMatchObject({ name: "getUsers" });
    expect(starts).toEqual([
      { name: "getSubOrgIds", at: 0 }, // refused
      { name: "getSubOrgIds", at: 60_000 }, // after the pause
      { name: "getUsers", at: 61_000 }, // its turn moved behind the pause
    ]);
  });

  test("gives up after the retry limit, with Turnkey's error", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock, { getUsers: 99 });
    const throttled = createTurnkeyThrottle(api, {
      sleep: clock.sleep,
      now: clock.now,
    });
    const error = await clock.run(throttled.getUsers()).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(isTurnkeyRateLimited(error)).toBe(true);
    // The first try and 3 retries, a minute apart.
    expect(starts.map((start) => start.at)).toEqual([
      0, 60_000, 120_000, 180_000,
    ]);

    const once = new FakeClock();
    const strict = client(once, { getUsers: 99 });
    const noRetries = createTurnkeyThrottle(strict.api, {
      maxRetries: 0,
      sleep: once.sleep,
      now: once.now,
    });
    await expect(once.run(noRetries.getUsers())).rejects.toThrow(
      "Resource exhausted"
    );
    expect(strict.starts).toHaveLength(1);
  });

  test("other errors are thrown at once, without a retry", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const throttled = createTurnkeyThrottle(
      {
        getUsers: async () => {
          calls++;
          throw Object.assign(new Error("Turnkey error 5: not found"), {
            code: 5,
          });
        },
      },
      { sleep: clock.sleep, now: clock.now }
    );
    await expect(clock.run(throttled.getUsers())).rejects.toThrow("not found");
    expect(calls).toBe(1);
  });

  test("refuses a rate that isn't a positive number", () => {
    for (const requestsPerSecond of [0, -1, Number.NaN, Infinity]) {
      expect(() => createTurnkeyThrottle({}, { requestsPerSecond })).toThrow(
        "requestsPerSecond"
      );
    }
  });
});

describe("isTurnkeyRateLimited", () => {
  test("knows Turnkey's 429 in both forms the SDK raises", () => {
    expect(isTurnkeyRateLimited(rateLimited())).toBe(true);
    // A 429 whose body isn't JSON: the SDK throws "<status> <statusText>".
    expect(isTurnkeyRateLimited(new Error("429 Too Many Requests"))).toBe(true);
    expect(isTurnkeyRateLimited(new Error("500 Internal Server Error"))).toBe(
      false
    );
    expect(
      isTurnkeyRateLimited(Object.assign(new Error("denied"), { code: 7 }))
    ).toBe(false);
    expect(isTurnkeyRateLimited(undefined)).toBe(false);
    expect(isTurnkeyRateLimited("429")).toBe(false);
  });

  test("knows the plan's, an endpoint's and an activity's limit messages", () => {
    for (const message of [
      "Turnkey error 14: Too many requests in a short period of time. Please wait a few minutes and try again.",
      "Turnkey error 14: Too many requests for this type of activity. Please wait a few minutes and try again.",
      "Turnkey error 14: this organization cannot execute activities because it has been rate limited. Please reach out to the Turnkey team (help@turnkey.com) for more information.",
      "Turnkey error 14: this sub-organization cannot execute activities because its parent has been rate limited. Please reach out to the Turnkey team (help@turnkey.com) for more information.",
    ]) {
      expect(isTurnkeyRateLimited(new Error(message))).toBe(true);
    }
  });

  test("the monthly signing quota isn't a rate limit, even with code 8", () => {
    for (const message of [
      "Turnkey error 8: this organization cannot execute activities because it is over its allotted quota. Please reach out to the Turnkey team (help@turnkey.com) for more information.",
      "Turnkey error 8: this sub-organization cannot execute activities because its parent is over its allotted quota. Please reach out to the Turnkey team (help@turnkey.com) for more information.",
    ]) {
      expect(
        isTurnkeyRateLimited(Object.assign(new Error(message), { code: 8 }))
      ).toBe(false);
    }
  });
});
