/**
 * level-public-notice.ts: the mail to the depositors whose orders a lapsed
 * close revealed (the verification round's N-08), and the addresses it goes
 * to, the latter against a real Postgres in its own database
 * (bench_test_level_notice), created and dropped here. That part needs a
 * superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 */
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { users } from "@bench-network/db";
import type { Address } from "@solana/kit";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { Database } from "./db";
import { devWalletAddress, sealDevWallet } from "./dev-wallets.dev";
import {
  confirmedAddressesOf,
  createLevelPublicNotice,
  levelPublicMail,
} from "./level-public-notice";
import type { BulkMailer, Mail } from "./mailer";

const APP_URL = "https://bench.example";
const WALLET_A = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const WALLET_B = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Address;

describe("the level-public mail", () => {
  test("says what happened and what the depositor can do; names no member, token, wallet or level", () => {
    const mail = levelPublicMail({ to: "ana@example.com", appUrl: APP_URL });
    expect(mail.to).toBe("ana@example.com");
    expect(mail.subject).toBe("Your trust level in a sale on Bench is public");
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain("launch within 7 days, so it is open again");
      expect(part).toContain("anyone can read the trust level you set");
      expect(part).toContain("before its owner closes the sale again");
      expect(part).toContain(APP_URL);
      expect(part).not.toMatch(/TT \d/);
    }
    // Nothing but the mail's own address.
    expect(mail.html).not.toContain("ana@example.com");
    expect(mail.text).not.toContain("ana@example.com");
  });

  test("its text and markup are escaped", () => {
    const mail = levelPublicMail({
      to: "ana@example.com",
      appUrl: 'https://bench.example/"><script>',
    });
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&quot;&gt;&lt;script&gt;");
  });
});

/** A mailer that keeps what it was given, taking `take` of each batch (all by default). */
function mailer(take?: number) {
  const sent: Mail[][] = [];
  const bulk: BulkMailer = {
    send: async () => true,
    sendEach: async (mails) => {
      sent.push([...mails]);
      return take ?? mails.length;
    },
  };
  return { sent, bulk };
}

describe("telling the depositors (createLevelPublicNotice)", () => {
  test("one mail to each confirmed address, through the batch endpoint; how many were taken", async () => {
    const m = mailer();
    const lines: string[] = [];
    const tell = createLevelPublicNotice({
      mailer: async () => m.bulk,
      addressesOf: async (wallets) => {
        expect(wallets).toEqual([WALLET_A, WALLET_B]);
        return ["ana@example.com", "ben@example.com"];
      },
      appUrl: APP_URL,
      log: (line) => lines.push(line),
    });
    expect(await tell([WALLET_A, WALLET_B])).toBe(2);
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0].map((mail) => mail.to)).toEqual([
      "ana@example.com",
      "ben@example.com",
    ]);
    expect(lines).toEqual([]);
  });

  test("nobody to tell, or nobody with a confirmed address: nothing is sent", async () => {
    const m = mailer();
    let asked = 0;
    const tell = createLevelPublicNotice({
      mailer: async () => m.bulk,
      addressesOf: async () => {
        asked += 1;
        return [];
      },
      appUrl: APP_URL,
      log: () => {},
    });
    expect(await tell([])).toBe(0);
    expect(asked).toBe(0);
    expect(await tell([WALLET_A])).toBe(0);
    expect(m.sent).toEqual([]);
  });

  test("never throws: addresses that can't be read, a mailer that can't be made, or mails Resend didn't take are said in a line with counts only", async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const unread = createLevelPublicNotice({
      mailer: async () => mailer().bulk,
      addressesOf: () =>
        Promise.reject(new Error("select ... where hash = 'secret'")),
      appUrl: APP_URL,
      log,
    });
    expect(await unread([WALLET_A])).toBe(0);
    const noMailer = createLevelPublicNotice({
      mailer: () => Promise.reject(new Error("no key")),
      addressesOf: async () => ["ana@example.com"],
      appUrl: APP_URL,
      log,
    });
    expect(await noMailer([WALLET_A])).toBe(0);
    const partly = createLevelPublicNotice({
      mailer: async () => mailer(1).bulk,
      addressesOf: async () => ["ana@example.com", "ben@example.com"],
      appUrl: APP_URL,
      log,
    });
    expect(await partly([WALLET_A, WALLET_B])).toBe(1);
    expect(lines).toEqual([
      "[mail-alert] [settle-sales] level-public notices: the addresses can't be read",
      "[mail-alert] [settle-sales] level-public notices: no mailer",
      "[mail-alert] [settle-sales] level-public notices: 1 of 2 mails not sent",
    ]);
  });
});

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_level_notice";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("the addresses, against Postgres", () => {
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let database: Database;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    database = drizzle(sql);
    await migrate(database, { migrationsFolder: MIGRATIONS });
    // Lena confirmed her address; Mira has one waiting to be confirmed;
    // Nils has none.
    for (const [xUserId, email, confirmed] of [
      ["dev_lena", "lena@example.com", true],
      ["dev_mira", "mira@example.com", false],
      ["dev_nils", null, false],
    ] as const) {
      const [row] = await database
        .insert(users)
        .values({
          xUserId,
          xHandle: xUserId,
          ...(await sealDevWallet(xUserId)),
        })
        .returning({ id: users.id });
      await database
        .update(users)
        .set({
          email,
          emailVerifiedAt: confirmed ? new Date("2026-11-01T00:00:00Z") : null,
        })
        .where(eq(users.id, row.id));
    }
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  test("a member's confirmed address, found through their wallet, once; none for a member without one, or a wallet that is no member's", async () => {
    const lena = await devWalletAddress("dev_lena");
    const mira = await devWalletAddress("dev_mira");
    const nils = await devWalletAddress("dev_nils");
    expect(
      await confirmedAddressesOf([lena, mira, nils, WALLET_A, lena], database)
    ).toEqual(["lena@example.com"]);
    expect(await confirmedAddressesOf([], database)).toEqual([]);
  });
});
