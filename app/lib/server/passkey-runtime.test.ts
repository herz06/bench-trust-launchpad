import "./test-env";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { parseServerEnv } from "./env";
import {
  allowPasskeyRoute,
  botCheckOf,
  clientKey,
  clientOf,
  PASSKEY_LIMITS,
  SIGN_INS_PER_MINUTE,
} from "./passkey-runtime";
import { limitersFollowSystemTime } from "./test-clock";

/**
 * The passkey routes' limits and who counts as one browser
 * (passkey-runtime.ts), without a database: the routes themselves are in
 * passkey-handlers.test.ts, and what they do in passkey-flows.test.ts.
 */

const MINUTE = 60_000;

// The limiters run on the monotonic clock (rate-limit.ts): it follows the
// test's clock while these tests move it (test-clock.ts).
let undoClock: () => void;
beforeEach(() => {
  undoClock = limitersFollowSystemTime();
});
afterEach(() => {
  undoClock();
  setSystemTime();
});

const request = (headers: Record<string, string>) =>
  new Request("http://localhost:3002/api/passkey-stop", { headers });

describe("a browser's key", () => {
  test("is its address, with its kind in front: never 'all', nor anything a member's id could be", () => {
    expect(clientKey("203.0.113.7")).toBe("ip4:203.0.113.7");
    expect(clientKey(" 203.0.113.7 ")).toBe("ip4:203.0.113.7");
    expect(clientKey("all")).toBe("other:all");
    expect(clientKey("unknown")).toBe("other:unknown");
    expect(clientKey("")).toBe("unknown");
    expect(clientKey(null)).toBe("unknown");
    expect(clientKey(undefined)).toBe("unknown");
    for (const text of ["all", "ALL", "6f0c6a4e-1f7e-4c55-9a39-7c2a0c3f1b11"])
      expect(clientKey(text)).not.toBe(text);
    // Text that is no address is cut, and keyed apart from addresses.
    expect(clientKey("x".repeat(500))).toBe(`other:${"x".repeat(64)}`);
  });

  test("an IPv6 address counts by its /64: one subscriber's whole range is one browser", () => {
    const key = clientKey("2001:db8:1:2:3:4:5:6");
    expect(key).toBe("ip6:2001:db8:1:2::/64");
    for (const same of [
      "2001:db8:1:2::1",
      "2001:0db8:0001:0002:ffff:ffff:ffff:ffff",
      "2001:DB8:1:2::abcd",
      "[2001:db8:1:2::9]:443",
      "fe80::1%eth0".replace("fe80::1", "2001:db8:1:2::7"),
    ])
      expect(clientKey(same)).toBe(key);
    expect(clientKey("2001:db8:1:3::1")).toBe("ip6:2001:db8:1:3::/64");
    expect(clientKey("::1")).toBe("ip6:0:0:0:0::/64");
    expect(clientKey("2001:db8::")).toBe("ip6:2001:db8:0:0::/64");
  });

  test("IPv4 written as IPv6, or with a port, is the IPv4 address", () => {
    expect(clientKey("::ffff:203.0.113.7")).toBe("ip4:203.0.113.7");
    expect(clientKey("::ffff:cb00:7107")).toBe("ip4:203.0.113.7");
    expect(clientKey("203.0.113.7:51234")).toBe("ip4:203.0.113.7");
  });
});

describe("which header names the browser (the passkey review's finding 3)", () => {
  const CLOUDFLARE = { header: "cf-connecting-ip" } as const;
  const proxies = (n: number) =>
    ({ header: "x-forwarded-for", proxies: n }) as const;

  test("behind Cloudflare, cf-connecting-ip, never x-forwarded-for", () => {
    const behind = (headers: Record<string, string>) =>
      clientOf(request(headers), CLOUDFLARE, true);
    expect(
      behind({
        "cf-connecting-ip": "203.0.113.7",
        "x-forwarded-for": "198.51.100.1",
      })
    ).toBe("ip4:203.0.113.7");
    expect(behind({ "x-forwarded-for": "198.51.100.1" })).toBe("unknown");
    expect(behind({ "cf-connecting-ip": "2001:db8:1:2::5" })).toBe(
      "ip6:2001:db8:1:2::/64"
    );
  });

  test("behind proxies that add to x-forwarded-for, the entry the outermost one added: what a client writes first never chooses the key", () => {
    const one = (forwarded: string) =>
      clientOf(request({ "x-forwarded-for": forwarded }), proxies(1), true);
    // A new first entry with every request: the key stays the proxy's.
    for (const forged of ["6.6.6.6", "all", "2001:db8:dead::1", "x".repeat(80)])
      expect(one(`${forged}, 203.0.113.7`)).toBe("ip4:203.0.113.7");
    expect(one("203.0.113.7")).toBe("ip4:203.0.113.7");
    // A victim's address written first spends nothing of the victim's.
    expect(one("198.51.100.1, 203.0.113.7")).not.toBe("ip4:198.51.100.1");
    // Two proxies: the second from the right.
    const two = (forwarded: string) =>
      clientOf(request({ "x-forwarded-for": forwarded }), proxies(2), true);
    expect(two("6.6.6.6, 198.51.100.1, 10.0.0.1")).toBe("ip4:198.51.100.1");
    expect(two("198.51.100.1, 10.0.0.1")).toBe("ip4:198.51.100.1");
    // Fewer entries than proxies, or none: no address, the shared "unknown".
    expect(two("10.0.0.1")).toBe("unknown");
    expect(clientOf(request({}), proxies(1), true)).toBe("unknown");
    expect(one("203.0.113.7, ")).toBe("unknown");
    // cf-connecting-ip, which anyone can send, isn't read there.
    expect(
      clientOf(request({ "cf-connecting-ip": "203.0.113.7" }), proxies(1), true)
    ).toBe("unknown");
  });

  test("in production without a setting: refused, never guessed", () => {
    expect(() =>
      clientOf(request({ "x-forwarded-for": "203.0.113.7" }), null, true)
    ).toThrow("CLIENT_ADDRESS_HEADER is required in production");
    // Development and tests: the right-most entry, which Next sets to the
    // socket's address where no proxy did.
    expect(
      clientOf(
        request({ "x-forwarded-for": "6.6.6.6, 127.0.0.1" }),
        null,
        false
      )
    ).toBe("ip4:127.0.0.1");
  });

  test("the setting: cf-connecting-ip, or x-forwarded-for:<1 to 9>; anything else is refused, and BEHIND_CLOUDFLARE is read no more", () => {
    for (const [value, source] of [
      ["cf-connecting-ip", { header: "cf-connecting-ip" }],
      [" CF-Connecting-IP ", { header: "cf-connecting-ip" }],
      ["x-forwarded-for:1", { header: "x-forwarded-for", proxies: 1 }],
      ["x-forwarded-for:3", { header: "x-forwarded-for", proxies: 3 }],
      [undefined, null],
      ["", null],
    ] as const)
      expect(
        parseServerEnv({ ...process.env, CLIENT_ADDRESS_HEADER: value })
          .CLIENT_ADDRESS
      ).toEqual(source);
    for (const value of [
      "1",
      "x-forwarded-for",
      "x-forwarded-for:0",
      "x-forwarded-for:10",
      "x-real-ip",
      "true",
    ])
      expect(() =>
        parseServerEnv({ ...process.env, CLIENT_ADDRESS_HEADER: value })
      ).toThrow(
        "CLIENT_ADDRESS_HEADER: must be cf-connecting-ip, or x-forwarded-for:<n> where n (1 to 9) proxies in front of Bench each add to that header"
      );
    const old = parseServerEnv({ ...process.env, BEHIND_CLOUDFLARE: "1" });
    expect(old.CLIENT_ADDRESS).toBeNull();
    expect("BEHIND_CLOUDFLARE" in old).toBe(false);
  });

  test("this server's setting decides it: the tests' settings name none, so the right-most entry", () => {
    expect(
      clientOf(
        request({
          "cf-connecting-ip": "203.0.113.7",
          "x-forwarded-for": "6.6.6.6, 198.51.100.1",
        })
      )
    ).toBe("ip4:198.51.100.1");
  });
});

describe("the limits", () => {
  test("are the ones decided", () => {
    expect(PASSKEY_LIMITS).toEqual({
      signInX: { limit: 20, windowMs: 10 * MINUTE },
      step: { limit: 60, windowMs: 10 * MINUTE },
      recovery: { limit: 20, windowMs: 10 * MINUTE },
      stopPage: { limit: 20, windowMs: 10 * MINUTE },
      stopCredential: { limit: 10, windowMs: 10 * MINUTE },
      settings: { limit: 120, windowMs: 10 * MINUTE },
      settingsChange: { limit: 30, windowMs: 10 * MINUTE },
    });
    expect(SIGN_INS_PER_MINUTE).toBe(60);
  });

  test("'all' is everyone's only for X sign-ins; on the stop page it is a key like any other", () => {
    setSystemTime(new Date("2026-12-01T12:00:00Z"));
    // The stop page's own limit per key: "all" fills its own count, not anyone else's.
    for (let n = 0; n < PASSKEY_LIMITS.stopPage.limit; n++)
      expect(allowPasskeyRoute("all", "stopPage")).toBe(true);
    expect(allowPasskeyRoute("all", "stopPage")).toBe(false);
    expect(allowPasskeyRoute("ip4:203.0.113.99", "stopPage")).toBe(true);
    // X sign-ins in all: 60 a minute, whoever asks.
    for (let n = 0; n < SIGN_INS_PER_MINUTE; n++)
      expect(allowPasskeyRoute("all", "signInX")).toBe(true);
    expect(allowPasskeyRoute("all", "signInX")).toBe(false);
    expect(allowPasskeyRoute("ip4:203.0.113.99", "signInX")).toBe(true);
    setSystemTime(new Date("2026-12-01T12:01:00Z"));
    expect(allowPasskeyRoute("all", "signInX")).toBe(true);
  });

  test("a passkey's stops: ten in 10 minutes, each passkey its own", () => {
    setSystemTime(new Date("2026-12-01T13:00:00Z"));
    for (let n = 0; n < 10; n++)
      expect(allowPasskeyRoute("credential-a", "stopCredential")).toBe(true);
    expect(allowPasskeyRoute("credential-a", "stopCredential")).toBe(false);
    expect(allowPasskeyRoute("credential-b", "stopCredential")).toBe(true);
    setSystemTime(new Date("2026-12-01T13:10:00Z"));
    expect(allowPasskeyRoute("credential-a", "stopCredential")).toBe(true);
  });
});

describe("the X step's bot check on this server (the verification round's R-H-01)", () => {
  const settings = {
    secretKey: undefined as string | undefined,
    devMocks: false,
    production: true,
    appOrigin: "https://bench.markets",
  };

  test("a dev build with dev mocks lets every sign-in through", async () => {
    const check = botCheckOf({ ...settings, devMocks: true, secretKey: "s" });
    expect(await check(undefined, null)).toBe(true);
  });

  test("a development server without the settings lets every sign-in through", async () => {
    const check = botCheckOf({ ...settings, production: false });
    expect(await check(undefined, null)).toBe(true);
  });

  test("a production server without the settings lets none through, and says so in the log", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const check = botCheckOf(settings);
      expect(await check("token", "203.0.113.7")).toBe(false);
      expect(logged.mock.calls).toEqual([
        ["[passkeys] bot check refused: not configured"],
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  test("with the settings, a sign-in without a token is refused before Cloudflare is asked", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const check = botCheckOf({ ...settings, secretKey: "secret" });
      expect(await check(undefined, "203.0.113.7")).toBe(false);
      expect(logged.mock.calls).toEqual([
        ["[passkeys] bot check refused: missing"],
      ]);
    } finally {
      logged.mockRestore();
    }
  });
});
