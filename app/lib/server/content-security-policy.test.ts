import "./test-env";
import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { config, proxy } from "../../../proxy";
import { getScriptNonceFromHeader } from "next/dist/server/app-render/get-script-nonce-from-header";
import { avatarSources } from "../avatar";
import { JITO_MAINNET_ENDPOINTS } from "../jito/block-engine";
import { BIRDEYE_CHART_BASE_URL } from "../market/birdeye-chart";
import { GECKOTERMINAL_POOL_URL } from "../market/geckoterminal-chart";
import {
  connectOrigins,
  contentSecurityPolicy,
  FRAME_ORIGINS,
  IMAGE_ORIGINS,
  newNonce,
  pagePolicySources,
} from "./content-security-policy";
import { parseServerEnv } from "./env";

/**
 * The pages' Content Security Policy (content-security-policy.ts, proxy.ts;
 * the plan's group C): the header pinned word for word, a nonce Next reads
 * and that is new for every request, and the proxy's reach.
 */

const NONCE = "AAAAAAAAAAAAAAAAAAAAAA==";

describe("the policy", () => {
  test("in a build, word for word", () => {
    expect(
      contentSecurityPolicy({
        nonce: NONCE,
        development: false,
        connect: ["https://api.turnkey.com", "https://rpc.example.org"],
        appOrigin: "https://bench.markets",
      })
    ).toBe(
      [
        "default-src 'self'",
        `script-src 'nonce-${NONCE}' 'strict-dynamic'`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' https://pbs.twimg.com https://abs.twimg.com",
        "font-src 'self'",
        "connect-src 'self' https://api.turnkey.com https://rpc.example.org",
        "frame-src https://www.geckoterminal.com https://embed.birdeye.so",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; ")
    );
  });

  test("under next dev, React's eval and the dev server's websocket, and nothing more", () => {
    const build = contentSecurityPolicy({
      nonce: NONCE,
      development: false,
      connect: [],
      appOrigin: "http://localhost:3002",
    });
    const dev = contentSecurityPolicy({
      nonce: NONCE,
      development: true,
      connect: [],
      appOrigin: "http://localhost:3002",
    });
    expect(build).not.toContain("unsafe-eval");
    expect(dev).toBe(
      build
        .replace("'strict-dynamic'", "'strict-dynamic' 'unsafe-eval'")
        .replace("connect-src 'self'", "connect-src 'self' ws://localhost:3002")
    );
    // No 'unsafe-inline' for scripts, nor any host but the nonce's.
    for (const policy of [build, dev]) {
      const scripts = policy
        .split("; ")
        .find((directive) => directive.startsWith("script-src"));
      expect(scripts).not.toContain("unsafe-inline");
      expect(scripts).not.toContain("http");
    }
  });

  test("its hosts are the app's own: X's pictures and the two embedded charts (Turnstile's challenge no more since 2026-12-03)", () => {
    expect(FRAME_ORIGINS).toEqual([
      new URL(GECKOTERMINAL_POOL_URL).origin,
      new URL(BIRDEYE_CHART_BASE_URL).origin,
    ]);
    for (const host of IMAGE_ORIGINS) {
      const picture = `${host}/profile_images/1/a_normal.jpg`;
      // avatar.ts knows the host as X's: it asks for the larger picture.
      expect(avatarSources(picture)[0]).toContain("_200x200");
    }
  });
});

describe("what the browser fetches from", () => {
  test("Turnkey's API and the browser's RPC, by their origins; Jito's block engines only where large trades go there", () => {
    const settings = {
      TURNKEY_API_URL: "https://api.turnkey.com",
      PUBLIC_SOLANA_RPC_URL: "https://rpc.example.org/some/path",
      SOLANA_CLUSTER: "devnet" as const,
    };
    expect(connectOrigins(settings)).toEqual([
      "https://api.turnkey.com",
      "https://rpc.example.org",
    ]);
    const jito = connectOrigins(settings, {
      localnet: "plain",
      devnet: "jito",
      mainnet: "jito",
    });
    expect(jito.slice(2)).toEqual(
      JITO_MAINNET_ENDPOINTS.map((endpoint) => new URL(endpoint).origin)
    );
    // Mainnet's large trades go to Jito from the browser (trade-paths.ts),
    // so its pages may reach the block engines; devnet's and a local
    // chain's may not.
    expect(
      connectOrigins({ ...settings, SOLANA_CLUSTER: "mainnet" }).slice(2)
    ).toEqual(
      JITO_MAINNET_ENDPOINTS.map((endpoint) => new URL(endpoint).origin)
    );
    expect(
      connectOrigins({ ...settings, SOLANA_CLUSTER: "localnet" })
    ).toHaveLength(2);
  });

  test("from the server's settings: the fake organization is Bench's own, the cluster's public RPC where none is set", () => {
    const fake = parseServerEnv({
      ...process.env,
      PUBLIC_SOLANA_RPC_URL: "",
      SOLANA_CLUSTER: "devnet",
    });
    expect(connectOrigins(fake)).toEqual([
      "http://localhost:3002",
      "https://api.devnet.solana.com",
    ]);
    // The tests' settings: localnet, the fake organization.
    expect(pagePolicySources()).toEqual({
      development: false,
      connect: ["http://localhost:3002", "http://localhost:8899"],
      appOrigin: "http://localhost:3002",
    });
  });
});

describe("the nonce", () => {
  test("is one Next reads from the header, and new for every request", () => {
    const seen = new Set<string>();
    for (let n = 0; n < 50; n++) {
      const nonce = newNonce();
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      const policy = contentSecurityPolicy({
        nonce,
        development: false,
        connect: [],
        appOrigin: "https://bench.markets",
      });
      expect(getScriptNonceFromHeader(policy)).toBe(nonce);
      seen.add(nonce);
    }
    expect(seen.size).toBe(50);
  });
});

describe("the proxy", () => {
  test("sets the policy on the answer, and hands Next the same nonce in the request's headers", () => {
    const response = proxy(
      new NextRequest("http://localhost:3002/trade", {
        headers: {
          // A client's own are replaced.
          "x-nonce": "chosen-by-the-client",
          "content-security-policy": "script-src *",
        },
      })
    );
    const policy = response.headers.get("content-security-policy")!;
    const nonce = getScriptNonceFromHeader(policy)!;
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    // NextResponse.next({ request: { headers } }): how Next learns of them.
    expect(response.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
    expect(
      response.headers.get("x-middleware-request-content-security-policy")
    ).toBe(policy);
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(policy).toContain("frame-ancestors 'none'");
    // Another request, another nonce.
    const again = proxy(new NextRequest("http://localhost:3002/trade"));
    expect(
      getScriptNonceFromHeader(again.headers.get("content-security-policy")!)
    ).not.toBe(nonce);
  });

  test("runs for pages, never for /api, static files or the router's prefetches", () => {
    expect(config.matcher).toEqual([
      {
        source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
        missing: [{ type: "header", key: "next-router-prefetch" }],
      },
    ]);
    // The source's pattern, as a regular expression over the path.
    const runs = new RegExp(`^${config.matcher[0].source}$`);
    for (const page of [
      "/",
      "/trade",
      "/token/31",
      "/settings",
      "/passkey/stop",
      "/auth/turnkey/callback",
      "/dev/pull",
      "/missing/page",
    ])
      expect({ page, runs: runs.test(page) }).toEqual({ page, runs: true });
    for (const other of [
      "/api/pull/relay",
      "/api/auth/pending",
      "/api/dev/turnkey/public/v1/query",
      "/_next/static/chunks/main.js",
      "/_next/image",
      "/favicon.ico",
    ])
      expect({ other, runs: runs.test(other) }).toEqual({ other, runs: false });
  });
});
