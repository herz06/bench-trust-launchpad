import "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  checkClientAddressAtStart,
  clientAddressOf,
  parseClientAddressSource,
} from "./client-address";

/**
 * Where a browser's address comes from (client-address.ts; the passkey
 * review's finding 3): the header production names, the entry the
 * outermost trusted proxy added, and no start without a setting in
 * production. Which key an address makes is passkey-runtime.test.ts's.
 */

const headers = (values: Record<string, string>) => new Headers(values);

describe("the setting", () => {
  test("is cf-connecting-ip, or x-forwarded-for with 1 to 9 proxies; anything else is invalid", () => {
    expect(parseClientAddressSource(undefined)).toBeNull();
    expect(parseClientAddressSource("cf-connecting-ip")).toEqual({
      header: "cf-connecting-ip",
    });
    expect(parseClientAddressSource("X-Forwarded-For:2")).toEqual({
      header: "x-forwarded-for",
      proxies: 2,
    });
    for (const text of [
      "",
      "x-forwarded-for",
      "x-forwarded-for:0",
      "x-forwarded-for:12",
      "forwarded",
      "1",
    ])
      expect(parseClientAddressSource(text)).toBe("invalid");
  });
});

describe("the address", () => {
  test("from x-forwarded-for, the n-th entry from the right, as the proxies wrote them", () => {
    const source = { header: "x-forwarded-for", proxies: 2 } as const;
    expect(
      clientAddressOf(
        headers({
          "x-forwarded-for": "1.1.1.1,2.2.2.2 , 198.51.100.9,10.0.0.2",
        }),
        source
      )
    ).toBe("198.51.100.9");
    // Two header lines read as one, in order.
    const twoLines = new Headers();
    twoLines.append("x-forwarded-for", "1.1.1.1");
    twoLines.append("x-forwarded-for", "198.51.100.9, 10.0.0.2");
    expect(clientAddressOf(twoLines, source)).toBe("198.51.100.9");
    expect(
      clientAddressOf(headers({ "x-forwarded-for": "10.0.0.2" }), source)
    ).toBeNull();
    expect(clientAddressOf(headers({}), source)).toBeNull();
  });

  test("from cf-connecting-ip, as Cloudflare set it; x-forwarded-for isn't read", () => {
    const source = { header: "cf-connecting-ip" } as const;
    expect(
      clientAddressOf(
        headers({
          "cf-connecting-ip": "203.0.113.7",
          "x-forwarded-for": "6.6.6.6",
        }),
        source
      )
    ).toBe("203.0.113.7");
    expect(
      clientAddressOf(headers({ "x-forwarded-for": "6.6.6.6" }), source)
    ).toBeNull();
  });
});

describe("the check at start", () => {
  test("production without a setting doesn't start", () => {
    expect(() =>
      checkClientAddressAtStart(
        { NODE_ENV: "production", CLIENT_ADDRESS: null },
        () => {}
      )
    ).toThrow(
      "CLIENT_ADDRESS_HEADER is required in production: it is cf-connecting-ip, or x-forwarded-for:<n> where n (1 to 9) proxies in front of Bench each add to that header"
    );
  });

  test("with a setting it starts, and says which header in one line; development without one starts quietly", () => {
    const lines: string[] = [];
    checkClientAddressAtStart(
      {
        NODE_ENV: "production",
        CLIENT_ADDRESS: { header: "cf-connecting-ip" },
      },
      (line) => lines.push(line)
    );
    checkClientAddressAtStart(
      {
        NODE_ENV: "production",
        CLIENT_ADDRESS: { header: "x-forwarded-for", proxies: 2 },
      },
      (line) => lines.push(line)
    );
    checkClientAddressAtStart(
      { NODE_ENV: "development", CLIENT_ADDRESS: null },
      (line) => lines.push(line)
    );
    expect(lines).toEqual([
      "[client-address] a browser's address is cf-connecting-ip (every request through Cloudflare)",
      "[client-address] a browser's address is the address the outermost of 2 proxies added to x-forwarded-for",
    ]);
  });

  test("runs at every server's start, before the keys are loaded (instrumentation.ts)", () => {
    const source = readFileSync(
      path.resolve(import.meta.dir, "../../../instrumentation.ts"),
      "utf8"
    ).replace(/\s+/g, " ");
    const check = source.indexOf("checkClientAddressAtStart({");
    const keys = source.indexOf("await checkKeysAtServerStart();");
    expect(check).toBeGreaterThan(0);
    expect(keys).toBeGreaterThan(check);
    expect(source).toContain(
      "checkClientAddressAtStart({ NODE_ENV: serverEnv.NODE_ENV, CLIENT_ADDRESS: serverEnv.CLIENT_ADDRESS, });"
    );
  });
});
