import "./test-env";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { parseServerEnv } from "./env";
import {
  allowPasskeyRoute,
  clientKey,
  clientOf,
  PASSKEY_LIMITS,
  SIGN_INS_PER_MINUTE,
} from "./passkey-runtime";

/**
 * The passkey routes' limits and who counts as one browser
 * (passkey-runtime.ts), without a database: the routes themselves are in
 * passkey-handlers.test.ts, and what they do in passkey-flows.test.ts.
 */

const MINUTE = 60_000;

afterEach(() => {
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

describe("which header names the browser", () => {
  test("behind Cloudflare, cf-connecting-ip, never x-forwarded-for", () => {
    const behind = (headers: Record<string, string>) =>
      clientOf(request(headers), true);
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

  test("without Cloudflare, the first address of x-forwarded-for; cf-connecting-ip, which anyone can send, is never read", () => {
    const direct = (headers: Record<string, string>) =>
      clientOf(request(headers), false);
    expect(
      direct({
        "cf-connecting-ip": "203.0.113.7",
        "x-forwarded-for": "198.51.100.1, 10.0.0.1",
      })
    ).toBe("ip4:198.51.100.1");
    expect(direct({ "cf-connecting-ip": "203.0.113.7" })).toBe("unknown");
    expect(direct({ "x-forwarded-for": "all" })).toBe("other:all");
    expect(direct({})).toBe("unknown");
  });

  test("the setting is on only as BEHIND_CLOUDFLARE=1", () => {
    for (const [value, on] of [
      ["1", true],
      [" 1 ", true],
      ["0", false],
      ["true", false],
      ["", false],
      [undefined, false],
    ] as const)
      expect(
        parseServerEnv({ ...process.env, BEHIND_CLOUDFLARE: value })
          .BEHIND_CLOUDFLARE
      ).toBe(on);
  });

  test("this server's setting decides it: off unless BEHIND_CLOUDFLARE=1", () => {
    // The tests' settings don't set it.
    expect(
      clientOf(
        request({
          "cf-connecting-ip": "203.0.113.7",
          "x-forwarded-for": "198.51.100.1",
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
