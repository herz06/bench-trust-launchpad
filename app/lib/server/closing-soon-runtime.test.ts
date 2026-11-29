import "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  CLOSE_LAPSE,
  findGlobalPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import {
  CLOSING_SOON_PRESS_LIMIT,
  CLOSING_SOON_READ_LIMIT,
  closingSoonDependencies,
  createClosingSoonMail,
  saleStateOf,
} from "./closing-soon-runtime";
import type { Database } from "./db";
import { closingSoonMail, type BulkMailer, type Mail } from "./mailer";
import {
  createFakeChain,
  deployPrograms,
  writeToken,
  type FakeChain,
} from "./test-token-chain";

/**
 * The "closing soon" routes' wiring, as far as it goes without a database:
 * where the chain says a sale stands, the limits, the mails of a press, and
 * who counts as asking. The routes through these dependencies, against
 * Postgres, are in closing-soon.test.ts.
 */

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const OWNER = addressOf(7);
const MINT = addressOf(44);
const NOW = 1_800_000_000n;

let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  spy.mockRestore();
});

/** A database that nothing may ask: whatever touches it fails. */
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was asked");
    },
  }
) as Database;

describe("where the chain says the owner's sale stands", () => {
  let chain: FakeChain;

  beforeEach(async () => {
    chain = createFakeChain();
    await deployPrograms(chain);
  });

  async function setLaunchesOpen(open: boolean) {
    const [global] = await findGlobalPda();
    const account = chain.accounts.get(global)!;
    chain.set({
      ...account,
      data: Uint8Array.from(
        getGlobalEncoder().encode({
          ...getGlobalDecoder().decode(account.data),
          launchesOpen: open,
        })
      ),
    });
  }

  async function setPhase(phase: SalePhase, closedAt = 0n) {
    const [address] = await findTokenStatePda({ owner: OWNER });
    const account = chain.accounts.get(address)!;
    chain.set({
      ...account,
      data: Uint8Array.from(
        getTokenStateEncoder().encode({
          ...getTokenStateDecoder().decode(account.data),
          phase,
          closedAt,
        })
      ),
    });
  }

  const token = () =>
    writeToken(chain, {
      owner: OWNER,
      mint: MINT,
      number: 23,
      uri: "https://arweave.net/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

  test("no token yet: none, and the settings aren't read", async () => {
    expect(await saleStateOf(chain.reader, OWNER, NOW)).toEqual({
      kind: "none",
    });
    expect(chain.reads).toHaveLength(1);
  });

  test("an open sale, with launches open or not", async () => {
    await token();
    await setLaunchesOpen(true);
    expect(await saleStateOf(chain.reader, OWNER, NOW)).toEqual({
      kind: "open",
      launchesOpen: true,
    });
    await setLaunchesOpen(false);
    expect(await saleStateOf(chain.reader, OWNER, NOW)).toEqual({
      kind: "open",
      launchesOpen: false,
    });
  });

  test("closed, and closed for 7 days: launching, then open again as the program treats it", async () => {
    await token();
    await setLaunchesOpen(true);
    await setPhase(SalePhase.Closed, NOW - 60n);
    expect(await saleStateOf(chain.reader, OWNER, NOW)).toEqual({
      kind: "closed",
    });
    await setPhase(SalePhase.Closed, NOW - CLOSE_LAPSE + 1n);
    expect(await saleStateOf(chain.reader, OWNER, NOW)).toEqual({
      kind: "closed",
    });
    await setPhase(SalePhase.Closed, NOW - CLOSE_LAPSE);
    expect(await saleStateOf(chain.reader, OWNER, NOW)).toEqual({
      kind: "open",
      launchesOpen: true,
    });
  });

  test("live: the settings aren't read", async () => {
    await token();
    await setPhase(SalePhase.Live, NOW - 60n);
    const before = chain.reads.length;
    expect(await saleStateOf(chain.reader, OWNER, NOW)).toEqual({
      kind: "live",
    });
    expect(chain.reads.length - before).toBe(1);
  });

  test("another wallet's token is no token of this owner's", async () => {
    await token();
    expect(await saleStateOf(chain.reader, addressOf(8), NOW)).toEqual({
      kind: "none",
    });
  });

  test("settings that can't be found: launches count as closed", async () => {
    await token();
    const [global] = await findGlobalPda();
    chain.accounts.delete(global);
    expect(await saleStateOf(chain.reader, OWNER, NOW)).toEqual({
      kind: "open",
      launchesOpen: false,
    });
  });

  test("a chain that can't be read: the read rejects", async () => {
    await token();
    chain.failReads = true;
    await expect(saleStateOf(chain.reader, OWNER, NOW)).rejects.toThrow();
  });
});

describe("the limits per member", () => {
  test("reads: 60 a minute; presses: 10 in 10 minutes", () => {
    expect(CLOSING_SOON_READ_LIMIT).toEqual({ limit: 60, windowMs: 60_000 });
    expect(CLOSING_SOON_PRESS_LIMIT).toEqual({
      limit: 10,
      windowMs: 10 * 60_000,
    });
    const deps = closingSoonDependencies(() => {}, { database: untouchable });
    const member = crypto.randomUUID();
    for (let n = 0; n < 10; n++)
      expect(deps.allow(member, "announce")).toBe(true);
    expect(deps.allow(member, "announce")).toBe(false);
    // Each action counts apart, and each member.
    expect(deps.allow(member, "read")).toBe(true);
    expect(deps.allow(crypto.randomUUID(), "announce")).toBe(true);
  });
});

describe("the mails of a press", () => {
  const APP = "https://bench.example";
  /** The sale, read again before the mails go: open still. */
  const OPEN = async () => true;

  function mailing(mailer: () => Promise<BulkMailer>) {
    const tasks: (() => Promise<void>)[] = [];
    const mail = createClosingSoonMail({
      after: (task) => tasks.push(task),
      mailer,
      appUrl: APP,
    });
    return { mail, tasks };
  }

  function bulk(take: (mails: readonly Mail[]) => number) {
    const sent: (readonly Mail[])[] = [];
    const mailer: BulkMailer = {
      send: async () => {
        throw new Error("one mail at a time was asked for");
      },
      sendEach: async (mails) => {
        sent.push(mails);
        return take(mails);
      },
    };
    return { mailer, sent };
  }

  test("nothing before the answer is out; then one mail to each address, all of them the same", async () => {
    const { mailer, sent } = bulk((mails) => mails.length);
    const { mail, tasks } = mailing(async () => mailer);
    mail(["mira@member.example", "jonas@member.example"], OPEN);
    expect(sent).toEqual([]);
    expect(tasks).toHaveLength(1);
    await tasks[0]();
    expect(sent).toEqual([
      [
        closingSoonMail({ to: "mira@member.example", appUrl: APP }),
        closingSoonMail({ to: "jonas@member.example", appUrl: APP }),
      ],
    ]);
    expect(errors).toEqual([]);
  });

  test("mails that didn't go out are counted in the log, never named", async () => {
    const { mailer } = bulk(() => 1);
    const { mail, tasks } = mailing(async () => mailer);
    mail(
      ["mira@member.example", "jonas@member.example", "kiko@member.example"],
      OPEN
    );
    await tasks[0]();
    expect(errors).toEqual([
      "[mail-alert] [closing-soon] 2 of 3 mails not sent",
    ]);
  });

  test("a host that can't keep work alive after the answer: the mails start at once, one fixed line, and nothing thrown", async () => {
    const { mailer, sent } = bulk((mails) => mails.length);
    const mail = createClosingSoonMail({
      after: () => {
        throw new Error("after() was called outside a request scope");
      },
      mailer: async () => mailer,
      appUrl: APP,
    });
    expect(() => mail(["mira@member.example"], OPEN)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent.map((mails) => mails.map((m) => m.to))).toEqual([
      ["mira@member.example"],
    ]);
    expect(errors).toEqual(["[closing-soon] mails can't be kept alive"]);
  });

  test("the sale is read again just before the mails go: one not open any more mails nobody (N-27)", async () => {
    const { mailer, sent } = bulk((mails) => mails.length);
    const { mail, tasks } = mailing(async () => mailer);
    let reads = 0;
    mail(["mira@member.example", "jonas@member.example"], async () => {
      reads += 1;
      return false;
    });
    // Not before the answer is out.
    expect(reads).toBe(0);
    await tasks[0]();
    expect(reads).toBe(1);
    expect(sent).toEqual([]);
    expect(errors).toEqual([
      "[closing-soon] the sale isn't open any more: 2 mails not sent",
    ]);
  });

  test("a sale that can't be read again mails nobody: said with the mail alert's prefix, counts only", async () => {
    const { mailer, sent } = bulk((mails) => mails.length);
    const { mail, tasks } = mailing(async () => mailer);
    mail(["mira@member.example"], async () => {
      throw new Error("fetch failed: https://rpc.example/?api-key=secret");
    });
    await tasks[0]();
    expect(sent).toEqual([]);
    expect(errors).toEqual([
      "[mail-alert] [closing-soon] 1 mails held: the sale couldn't be read again",
    ]);
  });

  test("no mailer: one fixed line, and nothing thrown", async () => {
    const { mail, tasks } = mailing(async () => {
      throw new Error("RESEND_API_KEY=re_secret is broken");
    });
    mail(["mira@member.example"], OPEN);
    await tasks[0]();
    expect(errors).toEqual(["[mail-alert] [closing-soon] mails: no mailer"]);
  });
});

describe("who asks", () => {
  test("nobody signed in is nobody, and the database isn't asked", async () => {
    const deps = closingSoonDependencies(() => {}, {
      database: untouchable,
      sessionUser: async () => null,
    });
    expect(await deps.member()).toBeNull();
  });

  test("a member who hasn't finished signing up isn't set up, and their terms aren't asked for", async () => {
    const deps = closingSoonDependencies(() => {}, {
      database: untouchable,
      sessionUser: async () => ({
        id: crypto.randomUUID(),
        xUserId: "1001",
        onboardedAt: null,
      }),
    });
    expect(await deps.member()).toMatchObject({ setUp: false });
  });
});

describe("the route files", () => {
  const ROOT = path.resolve(import.meta.dir, "../../..");
  /** A source without its comments: what it does, not what it says about itself. */
  const codeOf = (file: string) =>
    readFileSync(path.join(ROOT, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
  const returnsOf = (source: string) =>
    [...source.matchAll(/\breturn\b[^;]*;/g)].map(([statement]) =>
      statement.replace(/\s+/g, " ")
    );
  const methodsOf = (source: string) =>
    [...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g)].map(
      ([, name]) => name
    );

  test("the owner's signal: a GET to its handler, with this server's dependencies, reading nothing of the request", () => {
    const source = codeOf("app/api/my-token/closing-soon/route.ts");
    expect(returnsOf(source)).toEqual([
      "return handleClosingSoon(closingSoonDependencies(after));",
    ]);
    expect(methodsOf(source)).toEqual(["GET"]);
    expect(/\brequest\b/.test(source)).toBe(false);
    expect(/\bResponse\b/.test(source)).toBe(false);
    expect(source).toContain('export const dynamic = "force-dynamic";');
  });

  test("the press: a POST to its handler with the request and this server's dependencies, and a minute for its mails", () => {
    const source = codeOf("app/api/my-token/closing-soon/announce/route.ts");
    expect(returnsOf(source)).toEqual([
      "return handleAnnounceClosingSoon(request, closingSoonDependencies(after));",
    ]);
    expect(methodsOf(source)).toEqual(["POST"]);
    expect(/\bResponse\b/.test(source)).toBe(false);
    expect(source).toContain('export const dynamic = "force-dynamic";');
    expect(source).toContain("export const maxDuration = 60;");
    expect(source).toContain('import { after } from "next/server";');
  });
});
