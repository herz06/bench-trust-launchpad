/**
 * No stranger can make Bench's transactions too large to load
 * (loaded-data.ts): every limit the app states holds with each program that
 * anybody can enlarge at the largest an account can be, and the app states
 * no limit that isn't held to that here. No network:
 *   bun test --conditions=react-server app/lib/chain/loaded-data.test.ts
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../close-sale/transactions";
import { DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../dlmm/claim";
import { DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../dlmm/pull";
import { DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../server/dlmm-launch-chain";
import {
  FILL_LOADED_ACCOUNTS_DATA_SIZE_BASE,
  MAX_LOADED_ACCOUNTS_DATA_SIZE as LAUNCHER_MAX,
  PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../server/launcher";
import { MAX_LOADED_ACCOUNTS_DATA_SIZE as PULL_KEY_MAX } from "../server/pull-key-relay";
import { MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE } from "../server/pull-relay";
import { SWEEP_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../server/pull-upkeep";
import { CREATE_TOKEN_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../server/token-chain";
import { CLOSE_TICKET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../server/trusted-sale-tickets";
import { TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../trusted-sale/budget";

const ROOT = join(import.meta.dir, "..", "..", "..");

/** The largest an account can be (Solana's MAX_PERMITTED_DATA_LENGTH). */
const LARGEST_ACCOUNT = 10_485_760;
/** The most a transaction may load (SIMD-0186). */
const MOST = 67_108_864;
/** What each account counts beside its data. */
const PER_ACCOUNT = 64;
/** An upgradeable program: its own 36 bytes, and the account its code lives in. */
const program = (data: number) => 36 + data + 2 * PER_ACCOUNT;

/** Programs nobody can enlarge, at their sizes on mainnet (read 2026-12-12). */
const SPL_TOKEN = program(108_645);
const ASSOCIATED_TOKEN = 105_032 + PER_ACCOUNT;
const MEMO = 74_800 + PER_ACCOUNT;
/**
 * Everything else a transaction names, far more than any has: a pull on
 * mainnet loads about 6 KB beside its programs (2026-12-12).
 */
const OTHER_ACCOUNTS = 512 * 1024;

/**
 * Every limit the app states, by the file and the name it has there: how
 * many programs that can be enlarged the transaction loads, what else is
 * large in it, and whether the close's orders account comes on top.
 */
const LIMITS: Record<
  string,
  { limit: number; canGrow: number; fixed?: number; orders?: true }
> = {
  // Bench's program.
  "app/lib/trusted-sale/budget.ts TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT":
    {
      limit: TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      canGrow: 1,
      fixed: SPL_TOKEN + ASSOCIATED_TOKEN,
    },
  "app/lib/close-sale/transactions.ts CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT":
    { limit: CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT, canGrow: 1 },
  "app/lib/server/pull-key-relay.ts MAX_LOADED_ACCOUNTS_DATA_SIZE": {
    limit: PULL_KEY_MAX,
    canGrow: 1,
  },
  "app/lib/server/trusted-sale-tickets.ts CLOSE_TICKET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT":
    { limit: CLOSE_TICKET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT, canGrow: 1 },
  "app/lib/server/pull-upkeep.ts SWEEP_LOADED_ACCOUNTS_DATA_SIZE_LIMIT": {
    limit: SWEEP_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    canGrow: 1,
  },
  "app/lib/server/launcher.ts FILL_LOADED_ACCOUNTS_DATA_SIZE_BASE": {
    limit: FILL_LOADED_ACCOUNTS_DATA_SIZE_BASE,
    canGrow: 1,
    orders: true,
  },
  "app/lib/server/launcher.ts PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT": {
    limit: PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    canGrow: 1,
    fixed: SPL_TOKEN,
    orders: true,
  },
  // A payout or a claim alone: the orders are in the most there is.
  "app/lib/server/launcher.ts MAX_LOADED_ACCOUNTS_DATA_SIZE": {
    limit: LAUNCHER_MAX,
    canGrow: 1,
    fixed: SPL_TOKEN + LARGEST_ACCOUNT,
  },
  // Bench's program and Metaplex's Token Metadata, which can be enlarged on devnet.
  "app/lib/server/token-chain.ts CREATE_TOKEN_LOADED_ACCOUNTS_DATA_SIZE_LIMIT":
    {
      limit: CREATE_TOKEN_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      canGrow: 2,
      fixed: SPL_TOKEN + ASSOCIATED_TOKEN,
    },
  // Bench's program, DLMM Pro and Token-2022.
  "app/lib/server/dlmm-launch-chain.ts DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT":
    {
      limit: DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      canGrow: 3,
      fixed: SPL_TOKEN + ASSOCIATED_TOKEN + MEMO,
      orders: true,
    },
  "app/lib/dlmm/pull.ts DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT": {
    limit: DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    canGrow: 3,
    fixed: SPL_TOKEN + ASSOCIATED_TOKEN + MEMO,
  },
  "app/lib/server/pull-relay.ts MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE": {
    limit: MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE,
    canGrow: 3,
    fixed: SPL_TOKEN + ASSOCIATED_TOKEN + MEMO,
  },
  "app/lib/dlmm/claim.ts DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT": {
    limit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    canGrow: 3,
    fixed: SPL_TOKEN + ASSOCIATED_TOKEN + MEMO,
  },
};

/** The app's own code, by its path from the root: no tests, no test helpers, not the generated client. */
function appFiles(): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const at = join(dir, name);
      const path = relative(ROOT, at).split(sep).join("/");
      if (path === "app/generated" || path === "app/lib/testing") continue;
      if (statSync(at).isDirectory()) walk(at);
      else if (
        /\.tsx?$/.test(name) &&
        !/\.test\.tsx?$/.test(name) &&
        !name.startsWith("test-")
      )
        out.push({ path, text: readFileSync(at, "utf8") });
    }
  };
  walk(join(ROOT, "app"));
  return out;
}

/** A limit given a number where it stands, over a line's end too. */
const OWN_NUMBER =
  /\w*loaded_?accounts_?data_?size\w*\s*[:=]\s*\(?\s*\d[^\n]*/gi;
/** A limit's own name. */
const NAMED = /export const (\w*LOADED_ACCOUNTS_DATA_SIZE\w*)/g;

describe("what Bench's transactions may load", () => {
  test.each(Object.entries(LIMITS))(
    "%s holds with every program at its largest",
    (_name, { limit, canGrow, fixed = 0, orders }) => {
      const worst = canGrow * program(LARGEST_ACCOUNT) + fixed + OTHER_ACCOUNTS;
      expect(limit).toBeGreaterThanOrEqual(worst);
      // The orders come on top of the limit, and it stays one a transaction may state.
      expect(limit + (orders ? LARGEST_ACCOUNT : 0)).toBeLessThanOrEqual(MOST);
    }
  );

  test("the app states no other limit, and none as a number of its own", () => {
    const files = appFiles();
    // The walk reaches the server's code, the browser's and the pages.
    expect(files.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "app/lib/server/launcher.ts",
        "app/lib/trusted-sale/client.ts",
        "app/(site)/layout.tsx",
      ])
    );
    expect(
      files.flatMap(({ path, text }) =>
        Array.from(text.matchAll(OWN_NUMBER), ([found]) => `${path}: ${found}`)
      )
    ).toEqual([]);
    expect(
      files
        .flatMap(({ path, text }) =>
          Array.from(text.matchAll(NAMED), ([, name]) => `${path} ${name}`)
        )
        .sort()
    ).toEqual(Object.keys(LIMITS).sort());
  });

  test("the check sees a number wherever it stands", () => {
    for (const text of [
      "export const CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;",
      "export const CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT =\n  2_097_152;",
      "{ loadedAccountsDataSizeLimit: (2 * 1024 * 1024) }",
    ])
      expect(Array.from(text.matchAll(OWN_NUMBER))).toHaveLength(1);
    for (const text of [
      "loadedAccountsDataSizeLimit: number;",
      "loadedAccountsDataSizeLimit:\n  FILL_LOADED_ACCOUNTS_DATA_SIZE_BASE + ordersBytes,",
    ])
      expect(Array.from(text.matchAll(OWN_NUMBER))).toHaveLength(0);
  });
});
