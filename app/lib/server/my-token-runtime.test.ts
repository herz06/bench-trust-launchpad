import "./test-env";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import {
  allowMyTokenHolders,
  createOwnTokens,
  MY_TOKEN_HOLDERS_LIMIT,
  OWN_TOKENS_KEPT,
} from "./my-token-runtime";
import type { OwnTokenState } from "./my-token-runtime";
import { addressOf } from "./test-market";

/**
 * The owner's holders route's wiring, as far as it goes without a session
 * or a chain: the member's own token as it is kept, the limit, and what the
 * route file does. The handler's rules are in my-token-handlers.test.ts,
 * the payouts' in sale-payouts.test.ts.
 */

const wallet = (n: number) => addressOf(5, n);

/** Wallet n's token state, as far as the holders route reads it. */
const state = (n: number, phase: SalePhase): OwnTokenState => ({
  mint: addressOf(1, n),
  number: n,
  phase,
  depositors: 4,
});

/** A reading of token states that answers from `states` and counts what it was asked. */
function reading(states: Map<Address, OwnTokenState | null>) {
  const asked: Address[] = [];
  return {
    asked,
    tokenState: async (owner: Address) => {
      asked.push(owner);
      return states.get(owner) ?? null;
    },
  };
}

describe("a member's own token", () => {
  test("a live token's state is read once and kept: the mint, the number, and the tickets its sale had, nothing else", async () => {
    const chain = reading(new Map([[wallet(1), state(1, SalePhase.Live)]]));
    const ownToken = createOwnTokens(chain);
    const expected = {
      mint: addressOf(1, 1),
      number: 1,
      live: true,
      depositors: 4,
    };
    expect(await ownToken(wallet(1))).toEqual(expected);
    expect(await ownToken(wallet(1))).toEqual(expected);
    expect(chain.asked).toEqual([wallet(1)]);
  });

  test("a sale that runs is read again each time, and kept once it is live", async () => {
    const states = new Map([[wallet(2), state(2, SalePhase.Open)]]);
    const chain = reading(states);
    const ownToken = createOwnTokens(chain);
    expect((await ownToken(wallet(2)))?.live).toBe(false);
    states.set(wallet(2), state(2, SalePhase.Closed));
    expect((await ownToken(wallet(2)))?.live).toBe(false);
    states.set(wallet(2), state(2, SalePhase.Live));
    expect((await ownToken(wallet(2)))?.live).toBe(true);
    expect((await ownToken(wallet(2)))?.live).toBe(true);
    expect(chain.asked).toEqual([wallet(2), wallet(2), wallet(2)]);
  });

  test("a wallet without a token is read again each time; a phase this build doesn't know is not live", async () => {
    const states = new Map<Address, OwnTokenState | null>([[wallet(3), null]]);
    const chain = reading(states);
    const ownToken = createOwnTokens(chain);
    expect(await ownToken(wallet(3))).toBeNull();
    expect(await ownToken(wallet(3))).toBeNull();
    states.set(wallet(3), state(3, 7 as SalePhase));
    expect((await ownToken(wallet(3)))?.live).toBe(false);
    expect(chain.asked).toHaveLength(3);
  });

  test("a reading that fails is passed on, and nothing is kept", async () => {
    let fail = true;
    const ownToken = createOwnTokens({
      tokenState: async (owner) => {
        if (fail) throw new Error("unreadable");
        return owner === wallet(4) ? state(4, SalePhase.Live) : null;
      },
    });
    expect(ownToken(wallet(4))).rejects.toThrow("unreadable");
    fail = false;
    expect((await ownToken(wallet(4)))?.live).toBe(true);
  });

  test("each wallet's own: 1,000 kept, the one asked for least recently going first", async () => {
    const states = new Map<Address, OwnTokenState | null>();
    for (let n = 0; n <= OWN_TOKENS_KEPT; n++)
      states.set(wallet(n), state(n, SalePhase.Live));
    const chain = reading(states);
    const ownToken = createOwnTokens(chain);
    for (let n = 0; n <= OWN_TOKENS_KEPT; n++)
      expect((await ownToken(wallet(n)))?.number).toBe(n);
    expect(chain.asked).toHaveLength(OWN_TOKENS_KEPT + 1);
    // The second is kept, and asked for now it goes last of all; the first
    // went when the 1,001st came.
    await ownToken(wallet(1));
    expect(chain.asked).toHaveLength(OWN_TOKENS_KEPT + 1);
    await ownToken(wallet(0));
    expect(chain.asked).toHaveLength(OWN_TOKENS_KEPT + 2);
    // Kept again, the first put out the third, not the second.
    await ownToken(wallet(1));
    expect(chain.asked).toHaveLength(OWN_TOKENS_KEPT + 2);
    await ownToken(wallet(2));
    expect(chain.asked).toHaveLength(OWN_TOKENS_KEPT + 3);
    expect(OWN_TOKENS_KEPT).toBe(1_000);
  });
});

describe("the limit per member", () => {
  test("60 a minute: the page asks every 15 seconds", () => {
    expect(MY_TOKEN_HOLDERS_LIMIT).toEqual({ limit: 60, windowMs: 60_000 });
    const member = crypto.randomUUID();
    const other = crypto.randomUUID();
    for (let n = 0; n < 60; n++) expect(allowMyTokenHolders(member)).toBe(true);
    expect(allowMyTokenHolders(member)).toBe(false);
    // Another member is counted on their own.
    expect(allowMyTokenHolders(other)).toBe(true);
  });
});

describe("the route file", () => {
  const ROOT = path.resolve(import.meta.dir, "../../..");
  /** A source without its comments: what it does, not what it says about itself. */
  const codeOf = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("the holders' file under /api/my-token hands every GET to its handler with this server's dependencies, and answers nothing of its own", () => {
    const found: string[] = [];
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const file = path.join(directory, name);
        if (statSync(file).isDirectory()) walk(file);
        else found.push(path.relative(ROOT, file).split(path.sep).join("/"));
      }
    };
    walk(path.join(ROOT, "app/api/my-token"));
    // Beside it, only the two "closing soon" routes, whose files
    // closing-soon-runtime.test.ts holds to the same.
    expect(found.sort()).toEqual([
      "app/api/my-token/closing-soon/announce/route.ts",
      "app/api/my-token/closing-soon/route.ts",
      "app/api/my-token/holders/route.ts",
    ]);

    const source = codeOf(
      readFileSync(path.join(ROOT, "app/api/my-token/holders/route.ts"), "utf8")
    );
    expect(
      [...source.matchAll(/\breturn\b[^;]*;/g)].map(([statement]) =>
        statement.replace(/\s+/g, " ")
      )
    ).toEqual(["return handleMyTokenHolders(myTokenHoldersDependencies());"]);
    expect(
      [...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g)].map(
        ([, name]) => name
      )
    ).toEqual(["GET"]);
    // Nothing of the request is read: whose holders they are is the session's to say.
    expect(/\brequest\b/.test(source)).toBe(false);
    expect(/\bResponse\b/.test(source)).toBe(false);
    expect(source).toContain('export const dynamic = "force-dynamic";');
  });

  test("the owner's list and a token's route ask the server's one holders book: a page of each sets off one read between them", () => {
    // The two are made on first use in market-runtime.ts, which no unit test
    // runs with a real node: what is held here is that there is one book,
    // and that both are given it. (createOwnerHolders and createHoldersCount
    // over one book, with the same mark: my-token-handlers.test.ts.)
    const source = codeOf(
      readFileSync(path.join(ROOT, "app/lib/server/market-runtime.ts"), "utf8")
    );
    expect(source.match(/\bcreateHoldersBook\(/g)).toHaveLength(1);
    expect(
      source.match(
        /function serverHoldersBook\(\)[^{]*\{[^}]*createHoldersBook\(/
      )
    ).not.toBeNull();
    expect(source).toMatch(
      /holdersCount \?\?= createHoldersCount\(\{ book: serverHoldersBook\(\) \}\)/
    );
    expect(source).toMatch(
      /ownerHolders \?\?= createOwnerHolders\(\{[^}]*book: serverHoldersBook\(\),/
    );
  });
});
