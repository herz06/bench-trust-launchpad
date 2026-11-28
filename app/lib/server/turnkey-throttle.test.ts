/**
 * The server's Turnkey throttle (turnkey-throttle.ts; the second review's
 * H-02): every call spaced to the plan's rate, sign-ins before jobs, a
 * sign-in refused rather than kept waiting, and Turnkey's refusals for the
 * rate logged by name and lane alone, paused for and retried a bounded number
 * of times. Time is a fake clock.
 */
import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  createTurnkeyThrottle,
  isTurnkeyOverQuota,
  isTurnkeyRateLimited,
  TurnkeyBusyError,
  type TurnkeyThrottleOptions,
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
    for (let steps = 0; steps < 5000; steps++) {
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

/** As the test organization answered every signature, 2026-11-27. */
const overQuota = () =>
  Object.assign(
    new Error(
      "Turnkey error 8: Resource exhausted: Signing is disabled because your organization is over its allotted quota. Please upgrade to a paid plan."
    ),
    { code: 8 }
  );

/** A Turnkey client whose calls note when they started; `failures` refuse the first so many of a name. */
function client(
  clock: FakeClock,
  failures: Record<string, number | (() => Error)> = {}
) {
  const starts: { name: string; at: number }[] = [];
  const remaining = { ...failures };
  const call = (name: string) => async (input?: unknown) => {
    starts.push({ name, at: clock.now() });
    const failure = remaining[name];
    if (typeof failure === "function") throw failure();
    if ((failure ?? 0) > 0) {
      remaining[name] = (failure as number) - 1;
      throw rateLimited();
    }
    return { name, input };
  };
  return {
    starts,
    api: {
      oauth2Authenticate: call("oauth2Authenticate"),
      oauthLogin: call("oauthLogin"),
      getSubOrgIds: call("getSubOrgIds"),
      getUsers: call("getUsers"),
      getWalletAccounts: call("getWalletAccounts"),
      label: "not a function",
    },
  };
}

function throttleOn(clock: FakeClock, options: TurnkeyThrottleOptions = {}) {
  const logs: string[] = [];
  const throttle = createTurnkeyThrottle({
    sleep: clock.sleep,
    now: clock.now,
    log: (line) => logs.push(line),
    ...options,
  });
  return { throttle, logs };
}

describe("the server's Turnkey throttle", () => {
  test("spaces every call to the plan's 3 a second, in the order they came, and passes calls through", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock);
    const { throttle } = throttleOn(clock);
    const signIn = throttle.wrap(api, "sign-in");
    const results = await clock.run(
      Promise.all([
        signIn.getSubOrgIds({ filterValue: "a" }),
        signIn.getUsers({ organizationId: "b" }),
        signIn.getWalletAccounts({ organizationId: "c" }),
      ])
    );
    // 334 ms apart: whole milliseconds, never over the rate.
    expect(starts.map((start) => [start.name, start.at])).toEqual([
      ["getSubOrgIds", 0],
      ["getUsers", 334],
      ["getWalletAccounts", 668],
    ]);
    // Arguments and answers pass through; other properties are untouched.
    expect(results[1]).toEqual({
      name: "getUsers",
      input: { organizationId: "b" },
    });
    expect(signIn.label).toBe("not a function");
  });

  test("doesn't wait after an idle spell", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock);
    const { throttle } = throttleOn(clock);
    const job = throttle.wrap(api, "job");
    await clock.run(job.getUsers());
    await clock.run(clock.sleep(10_000));
    const idleUntil = clock.now();
    await clock.run(job.getUsers());
    expect(starts.at(-1)?.at).toBe(idleUntil);
  });

  test("sign-ins go first: a job's calls wait while any sign-in waits, and go at most once a second", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock);
    const { throttle } = throttleOn(clock);
    const job = throttle.wrap(api, "job");
    const signIn = throttle.wrap(api, "sign-in");
    await clock.run(
      Promise.all([
        job.getSubOrgIds(),
        job.getUsers(),
        job.getWalletAccounts(),
        signIn.oauth2Authenticate(),
        signIn.getSubOrgIds(),
        signIn.oauthLogin(),
      ])
    );
    // The first job's call was already on its way; then every sign-in, then the jobs.
    expect(starts.map((start) => start.name)).toEqual([
      "getSubOrgIds",
      "oauth2Authenticate",
      "getSubOrgIds",
      "oauthLogin",
      "getUsers",
      "getWalletAccounts",
    ]);
    const jobs = [starts[0], starts[4], starts[5]].map((start) => start.at);
    expect(jobs[1] - jobs[0]).toBeGreaterThanOrEqual(1000);
    expect(jobs[2] - jobs[1]).toBeGreaterThanOrEqual(1000);
    // The sign-ins only waited for the plan's rate.
    expect(starts[3].at).toBeLessThanOrEqual(1002);
  });

  test("a sign-in that would wait too long is refused at once, sends nothing, and is logged", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock);
    const { throttle, logs } = throttleOn(clock, { maxSignInWaitMs: 1_100 });
    const signIn = throttle.wrap(api, "sign-in");
    const calls = Array.from({ length: 6 }, (_, i) =>
      signIn.getUsers({ wallet: `wallet-${i}` }).then(
        () => "done",
        (error: unknown) =>
          error instanceof TurnkeyBusyError ? "busy" : "other"
      )
    );
    const ended = await clock.run(Promise.all(calls));
    // At 0, 334, 668 and 1,002 ms; the next two would wait longer than 1.1 s.
    expect(ended).toEqual(["done", "done", "done", "done", "busy", "busy"]);
    expect(starts).toHaveLength(4);
    expect(logs).toEqual([
      "[turnkey] busy: getUsers (sign-in) would wait 2 s, refused",
      "[turnkey] busy: getUsers (sign-in) would wait 2 s, refused",
    ]);
    expect(logs.join(" ")).not.toContain("wallet-");
  });

  test("a rate-limit refusal is logged by name and lane, pauses every call a moment and jobs a minute, then is retried", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock, { getUsers: 1 });
    const { throttle, logs } = throttleOn(clock);
    const signIn = throttle.wrap(api, "sign-in");
    const job = throttle.wrap(api, "job");
    const [first, second, third] = await clock.run(
      Promise.all([
        signIn.getUsers({ wallet: "Wa11et" }),
        signIn.getSubOrgIds(),
        job.getWalletAccounts(),
      ])
    );
    expect(first).toMatchObject({ name: "getUsers" });
    expect(second).toMatchObject({ name: "getSubOrgIds" });
    expect(third).toMatchObject({ name: "getWalletAccounts" });
    expect(starts.map((start) => [start.name, start.at])).toEqual([
      ["getUsers", 0], // refused
      ["getSubOrgIds", 1000], // behind the moment's pause
      ["getUsers", 1334], // the retry, in line again
      ["getWalletAccounts", 60_000], // the job: a minute
    ]);
    expect(logs).toEqual([
      "[turnkey] rate limited: getUsers (sign-in), retry 1 of 2",
    ]);
    // Nothing of what the call was asked with.
    expect(logs.join(" ")).not.toContain("Wa11et");
  });

  test("gives up after the retries, with Turnkey's error: a sign-in after 2, a job after 3", async () => {
    for (const [lane, retries] of [
      ["sign-in", 2],
      ["job", 3],
    ] as const) {
      const clock = new FakeClock();
      const { api, starts } = client(clock, { getUsers: 99 });
      const { throttle, logs } = throttleOn(clock);
      const error = await clock.run(throttle.wrap(api, lane).getUsers()).then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect(isTurnkeyRateLimited(error)).toBe(true);
      expect(starts).toHaveLength(retries + 1);
      expect(logs.at(-1)).toBe(
        `[turnkey] rate limited: getUsers (${lane}), given up`
      );
    }
    // A job's retries are a minute apart.
    const clock = new FakeClock();
    const { api, starts } = client(clock, { getUsers: 99 });
    const { throttle } = throttleOn(clock, { jobRetries: 1 });
    await clock
      .run(throttle.wrap(api, "job").getUsers())
      .catch(() => undefined);
    expect(starts.map((start) => start.at)).toEqual([0, 60_000]);
  });

  test("the monthly quota is logged and never retried", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock, { oauthLogin: overQuota });
    const { throttle, logs } = throttleOn(clock);
    await expect(
      clock.run(throttle.wrap(api, "sign-in").oauthLogin())
    ).rejects.toThrow("allotted quota");
    expect(starts).toHaveLength(1);
    expect(logs).toEqual([
      "[turnkey] over the signing quota: oauthLogin (sign-in)",
    ]);
  });

  test("other errors are thrown at once, without a retry or a log", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const { throttle, logs } = throttleOn(clock);
    const wrapped = throttle.wrap(
      {
        getUsers: async () => {
          calls++;
          throw Object.assign(new Error("Turnkey error 5: not found"), {
            code: 5,
          });
        },
      },
      "sign-in"
    );
    await expect(clock.run(wrapped.getUsers())).rejects.toThrow("not found");
    expect(calls).toBe(1);
    expect(logs).toEqual([]);
  });

  test("refuses a rate that isn't a positive number, and retries that aren't whole", () => {
    for (const rate of [0, -1, Number.NaN, Infinity]) {
      expect(() => createTurnkeyThrottle({ requestsPerSecond: rate })).toThrow(
        "requestsPerSecond"
      );
      expect(() =>
        createTurnkeyThrottle({ jobRequestsPerSecond: rate })
      ).toThrow("requestsPerSecond");
    }
    expect(() => createTurnkeyThrottle({ signInRetries: 1.5 })).toThrow(
      "retries"
    );
  });

  test("every Turnkey call of the server goes through it: sign-ins in their lane, the rest as jobs", async () => {
    const source = (file: string) =>
      Bun.file(new URL(`./${file}`, import.meta.url)).text();
    expect(await source("turnkey-server.ts")).toContain(
      "api: serverTurnkeyThrottle.wrap(server.api, lane)"
    );
    const runtime = await source("passkey-runtime.ts");
    expect(runtime.match(/turnkeyServer\(\s*"sign-in"\s*\)/g)).toHaveLength(2);
    expect(runtime).not.toMatch(/turnkeyServer\(\s*\)/);
    expect(await source("token-opening-runtime.ts")).toContain(
      'turnkeyServer("job")'
    );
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

  test("the monthly signing quota isn't a rate limit, even with code 8, and is known as the quota", () => {
    for (const message of [
      "Turnkey error 8: this organization cannot execute activities because it is over its allotted quota. Please reach out to the Turnkey team (help@turnkey.com) for more information.",
      "Turnkey error 8: this sub-organization cannot execute activities because its parent is over its allotted quota. Please reach out to the Turnkey team (help@turnkey.com) for more information.",
      overQuota().message,
    ]) {
      const error = Object.assign(new Error(message), { code: 8 });
      expect(isTurnkeyRateLimited(error)).toBe(false);
      expect(isTurnkeyOverQuota(error)).toBe(true);
    }
    expect(isTurnkeyOverQuota(rateLimited())).toBe(false);
  });
});
