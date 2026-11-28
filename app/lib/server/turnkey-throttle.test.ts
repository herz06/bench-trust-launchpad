/**
 * The server's Turnkey throttle (turnkey-throttle.ts; the second review's
 * H-02): every call spaced to the plan's rate, sign-ins before jobs, a
 * sign-in refused rather than kept waiting, and Turnkey's refusals for the
 * rate alerts by name, lane and whose call it was (the verification round's
 * N-01), paused for and retried a bounded number of times. Time is a fake
 * clock.
 */
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import "./test-env";
import {
  DEFAULT_JOB_REQUESTS_PER_SECOND,
  DEFAULT_SERVER_REQUESTS_PER_SECOND,
  parseServerEnv,
} from "./env";
import { withTurnkeyMember } from "./turnkey-alerts";
import {
  createTurnkeyThrottle,
  isTurnkeyOverQuota,
  isTurnkeyRateLimited,
  processShare,
  serverTurnkeyThrottle,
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
  const alerts: string[] = [];
  const throttle = createTurnkeyThrottle({
    sleep: clock.sleep,
    now: clock.now,
    log: (line) => logs.push(line),
    alert: (line) => alerts.push(line),
    ...options,
  });
  return { throttle, logs, alerts };
}

const NOBODY = "member unknown, sub-organization unknown";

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

  test("a rate-limit refusal is an alert by name and lane, pauses every call a moment and jobs a minute, then is retried", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock, { getUsers: 1 });
    const { throttle, logs, alerts } = throttleOn(clock);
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
    expect(alerts).toEqual([
      `[turnkey-alert] rate limited: getUsers (server, sign-in), retry 1 of 2; ${NOBODY}`,
    ]);
    expect(logs).toEqual([]);
    // Nothing of what the call was asked with.
    expect(alerts.join(" ")).not.toContain("Wa11et");
  });

  test("gives up after the retries, with Turnkey's error: a sign-in after 2, a job after 3", async () => {
    for (const [lane, retries] of [
      ["sign-in", 2],
      ["job", 3],
    ] as const) {
      const clock = new FakeClock();
      const { api, starts } = client(clock, { getUsers: 99 });
      const { throttle, alerts } = throttleOn(clock);
      const error = await clock.run(throttle.wrap(api, lane).getUsers()).then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect(isTurnkeyRateLimited(error)).toBe(true);
      expect(starts).toHaveLength(retries + 1);
      expect(alerts).toHaveLength(retries + 1);
      expect(alerts.at(-1)).toBe(
        `[turnkey-alert] rate limited: getUsers (server, ${lane}), given up; ${NOBODY}`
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

  test("the monthly quota is an alert and never retried", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock, { oauthLogin: overQuota });
    const { throttle, alerts } = throttleOn(clock);
    await expect(
      clock.run(throttle.wrap(api, "sign-in").oauthLogin())
    ).rejects.toThrow("allotted quota");
    expect(starts).toHaveLength(1);
    expect(alerts).toEqual([
      `[turnkey-alert] over the signing quota: oauthLogin (server, sign-in); ${NOBODY}`,
    ]);
  });

  test("an alert names whose call it was: the member and sub-organization the work said, else the sub-organization the call names, never the parent", async () => {
    const clock = new FakeClock();
    const { api } = client(clock, { getUsers: 99, oauthLogin: overQuota });
    const { throttle, alerts } = throttleOn(clock, {
      signInRetries: 0,
      jobRetries: 0,
      parentOrganizationId: "parent-org",
    });
    const signIn = throttle.wrap(api, "sign-in");
    const settle = (promise: Promise<unknown>) =>
      clock.run(promise).catch(() => undefined);
    // Said by the work around the call.
    await settle(
      withTurnkeyMember(
        { memberId: "member-1", subOrganizationId: "sub-1" },
        () => signIn.getUsers({ organizationId: "sub-other" })
      )
    );
    // The member said, the sub-organization not yet: the call's.
    await settle(
      withTurnkeyMember({ memberId: "member-2" }, () =>
        signIn.oauthLogin({ organizationId: "sub-2" })
      )
    );
    // Nothing said, and the call names the parent: nobody.
    await settle(signIn.getUsers({ organizationId: "parent-org" }));
    // A script's own process, and a call that names a sub-organization.
    const script = throttleOn(clock, {
      source: "script",
      jobRetries: 0,
      parentOrganizationId: "parent-org",
    });
    await settle(
      script.throttle.wrap(api, "job").getUsers({ organizationId: "sub-3" })
    );
    expect([...alerts, ...script.alerts]).toEqual([
      "[turnkey-alert] rate limited: getUsers (server, sign-in), given up; member member-1, sub-organization sub-1",
      "[turnkey-alert] over the signing quota: oauthLogin (server, sign-in); member member-2, sub-organization sub-2",
      `[turnkey-alert] rate limited: getUsers (server, sign-in), given up; ${NOBODY}`,
      "[turnkey-alert] rate limited: getUsers (script, job), given up; member unknown, sub-organization sub-3",
    ]);
  });

  test('a user\'s own limit (code 8, "exceeded maximum") is neither: thrown at once, no retry, no alert', async () => {
    const clock = new FakeClock();
    let calls = 0;
    const { throttle, alerts } = throttleOn(clock);
    const wrapped = throttle.wrap(
      {
        oauthLogin: async () => {
          calls++;
          throw Object.assign(
            new Error(
              "Turnkey error 8: user has exceeded maximum short-lived api keys"
            ),
            { code: 8 }
          );
        },
      },
      "sign-in"
    );
    await expect(clock.run(wrapped.oauthLogin())).rejects.toThrow(
      "exceeded maximum"
    );
    expect(calls).toBe(1);
    expect(alerts).toEqual([]);
  });

  test("other errors are thrown at once, without a retry or a log", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const { throttle, logs, alerts } = throttleOn(clock);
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
    expect(alerts).toEqual([]);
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

describe("each process's share of the plan's rate (the passkey review's finding 5)", () => {
  test("by default the server takes 2 a second and a job run on its own 1: 3 together, the Pro plan's rate", () => {
    const settings = parseServerEnv(process.env);
    expect([
      settings.TURNKEY_SERVER_REQUESTS_PER_SECOND,
      settings.TURNKEY_JOB_REQUESTS_PER_SECOND,
    ]).toEqual([2, 1]);
    expect(
      DEFAULT_SERVER_REQUESTS_PER_SECOND + DEFAULT_JOB_REQUESTS_PER_SECOND
    ).toBe(3);
    expect(processShare(settings, true)).toEqual({
      requestsPerSecond: 2,
      jobRequestsPerSecond: 1,
    });
    expect(processShare(settings, false)).toEqual({
      requestsPerSecond: 1,
      jobRequestsPerSecond: 1,
    });
  });

  test("each is a setting; a job's calls never take more than their process has", () => {
    const settings = parseServerEnv({
      ...process.env,
      TURNKEY_SERVER_REQUESTS_PER_SECOND: "2.5",
      TURNKEY_JOB_REQUESTS_PER_SECOND: "0.5",
    });
    expect(processShare(settings, true)).toEqual({
      requestsPerSecond: 2.5,
      jobRequestsPerSecond: 1,
    });
    expect(processShare(settings, false)).toEqual({
      requestsPerSecond: 0.5,
      jobRequestsPerSecond: 0.5,
    });
    for (const value of ["0", "-1", "abc", "1e3", "100", "0.0"])
      expect(() =>
        parseServerEnv({
          ...process.env,
          TURNKEY_JOB_REQUESTS_PER_SECOND: value,
        })
      ).toThrow("TURNKEY_JOB_REQUESTS_PER_SECOND: requests a second");
  });

  test("the process's throttle is one, kept on globalThis, made at its first call", () => {
    const key = Symbol.for("bench.turnkeyThrottle");
    const scope = globalThis as { [key]?: unknown };
    serverTurnkeyThrottle.wrap({ getUsers: async () => 1 }, "job");
    const first = scope[key];
    expect(first).toBeDefined();
    serverTurnkeyThrottle.wrap({ getUsers: async () => 2 }, "sign-in");
    expect(scope[key]).toBe(first);
  });

  test("the header says what holds: a job in another process can hold a sign-in up, its share is what stops it", async () => {
    const source = await Bun.file(
      new URL("./turnkey-throttle.ts", import.meta.url)
    ).text();
    // The comment's words, without its line breaks and stars.
    const words = source.replace(/\n\s*\*/g, " ").replace(/\s+/g, " ");
    expect(words).not.toContain(
      "the go-live job and the token opener never hold a sign-in up"
    );
    expect(words).toContain(
      "A job in another process can: only its share keeps it from it."
    );
  });
});

describe("the throttle's clock (the passkey review's finding 6)", () => {
  test("is monotonic by default: a wall clock set back an hour doesn't make a sign-in wait, or refuse it", async () => {
    const calls: number[] = [];
    const throttle = createTurnkeyThrottle({ log: () => {} });
    const signIn = throttle.wrap(
      { getUsers: async () => calls.push(performance.now()) },
      "sign-in"
    );
    await signIn.getUsers();
    // NTP steps the wall clock back an hour after a suspend: Date.now with it.
    setSystemTime(new Date(Date.now() - 3_600_000));
    try {
      const started = performance.now();
      await signIn.getUsers();
      // Only the plan's spacing: a third of a second, not the hour.
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(calls).toHaveLength(2);
    } finally {
      setSystemTime();
    }
  });

  test("with a clock of the test's, the times are that clock's alone", async () => {
    const clock = new FakeClock();
    const { api, starts } = client(clock);
    const { throttle } = throttleOn(clock);
    const signIn = throttle.wrap(api, "sign-in");
    const stepped = spyOn(Date, "now").mockReturnValue(0);
    try {
      await clock.run(
        Promise.all([signIn.getUsers(), signIn.getUsers(), signIn.getUsers()])
      );
    } finally {
      stepped.mockRestore();
    }
    expect(starts.map((start) => start.at)).toEqual([0, 334, 668]);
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
