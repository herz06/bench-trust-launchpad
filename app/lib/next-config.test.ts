import { afterEach, describe, expect, test } from "bun:test";
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
} from "next/constants";
import loadCustomRoutes from "next/dist/lib/load-custom-routes";
import { modifyRouteRegex } from "next/dist/lib/redirect-status";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import config from "../../next.config";

/**
 * Bench's site refuses to be shown in another site's frame (decided
 * 2026-11-13, step 10; next.config.ts): every answer, in every phase, says
 * so twice. The config is read as Next reads it (load-custom-routes), and
 * each route's source matched as Next's router matches a header route
 * (router-utils/filesystem.js: buildCustomRoute).
 */

const PHASES = [
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
];

/** A build's config sets NODE_OPTIONS for its type check: never past a test. */
const nodeOptions = process.env.NODE_OPTIONS;
const setNodeOptions = (value: string | undefined) => {
  if (value === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = value;
};
afterEach(() => setNodeOptions(nodeOptions));

/** Pages, routes, dev pages, Next's own files, and what is found nowhere. */
const PATHS = [
  "/",
  "/profile",
  "/settings",
  "/leaderboard",
  "/map",
  "/t/31",
  "/api/pull/config",
  "/api/close-sale/relay",
  "/api/dev/turnkey",
  "/dev/fake-x",
  "/auth/turnkey/callback",
  "/passkey/stop",
  "/_next/static/chunks/main.js",
  "/favicon.ico",
  "/nowhere/at/all/",
];

/** The headers Next sends on `path` from the config's header routes, by lower-case name. */
async function headersOn(phase: string, path: string) {
  const { headers } = await loadCustomRoutes(config(phase));
  const sent: Record<string, string[]> = {};
  for (const route of headers) {
    const match = getPathMatch(route.source, {
      strict: true,
      removeUnnamedParams: true,
      regexModifier: (regex) => modifyRouteRegex(regex),
    });
    if (!match(path)) continue;
    for (const { key, value } of route.headers)
      (sent[key.toLowerCase()] ??= []).push(value);
  }
  return sent;
}

/** The security headers every answer carries besides the framing ones (N-09). */
const SECURITY = {
  "x-content-type-options": ["nosniff"],
  "referrer-policy": ["strict-origin-when-cross-origin"],
  "cross-origin-opener-policy": ["same-origin"],
};

describe("no other site may frame Bench's", () => {
  for (const phase of PHASES)
    test(`every answer says so, once each way, with the security headers (${phase})`, async () => {
      for (const path of PATHS)
        expect([path, await headersOn(phase, path)]).toEqual([
          path,
          {
            "content-security-policy": ["frame-ancestors 'none'"],
            "x-frame-options": ["DENY"],
            ...SECURITY,
            // HSTS in production builds only: the dev server answers over http.
            ...(phase === PHASE_DEVELOPMENT_SERVER
              ? {}
              : {
                  // A year, and the domain's subdomains too (2026-11-30); no preload.
                  "strict-transport-security": [
                    "max-age=31536000; includeSubDomains",
                  ],
                }),
          },
        ]);
    });

  test("Next copies at most 1 byte of a page's body for the proxy, in every phase (N-09)", () => {
    // 0 is what the proxy needs, and Next 16.4.6 refuses it as a setting
    // (next/dist/server/config.js: "must be larger than 0 bytes").
    for (const phase of PHASES)
      expect(config(phase).experimental?.proxyClientMaxBodySize).toBe(1);
  });

  test("the rest of the config is as it was: dev pages in the dev server only", () => {
    expect(config(PHASE_DEVELOPMENT_SERVER).pageExtensions).toEqual([
      "dev.tsx",
      "dev.ts",
      "tsx",
      "ts",
      "jsx",
      "js",
    ]);
    for (const phase of [PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER])
      expect(config(phase).pageExtensions).toEqual(["tsx", "ts", "jsx", "js"]);
    expect(config(PHASE_PRODUCTION_BUILD).serverExternalPackages).toEqual([
      "ws",
    ]);
  });
});

describe("a build's type check may use 4 GB", () => {
  const optionsAfter = (phase: string, before: string | undefined) => {
    setNodeOptions(before);
    config(phase);
    return process.env.NODE_OPTIONS;
  };

  test("a build says so to the processes it starts, beside what is set", () => {
    expect(optionsAfter(PHASE_PRODUCTION_BUILD, undefined)).toBe(
      "--max-old-space-size=4096"
    );
    expect(optionsAfter(PHASE_PRODUCTION_BUILD, "--no-warnings")).toBe(
      "--no-warnings --max-old-space-size=4096"
    );
  });

  test("a limit somebody set stays", () => {
    for (const set of [
      "--max-old-space-size=3000",
      "--max_old_space_size=3000",
    ])
      expect(optionsAfter(PHASE_PRODUCTION_BUILD, set)).toBe(set);
  });

  test("the running server's and the dev server's limit isn't touched", () => {
    for (const phase of [PHASE_PRODUCTION_SERVER, PHASE_DEVELOPMENT_SERVER])
      expect(optionsAfter(phase, undefined)).toBeUndefined();
  });
});
