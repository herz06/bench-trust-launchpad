/**
 * wallets.ts against a real Postgres, in its own database (bench_test_c),
 * created and dropped here. Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { users } from "@bench-network/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { Database } from "./db";
import { devWalletAddress, sealDevWallet } from "./dev-wallets.dev";
import { walletLookupHash } from "./wallet-crypto";
import { memberIdForWallet, membersForWallets, memberWallet } from "./wallets";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_c";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("wallets.ts against Postgres", () => {
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let database: Database;
  const ids: Record<string, string> = {};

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

    for (const xUserId of ["dev_lena", "dev_mira"]) {
      const [row] = await database
        .insert(users)
        .values({
          xUserId,
          xHandle: xUserId,
          ...(await sealDevWallet(xUserId)),
        })
        .returning({ id: users.id });
      ids[xUserId] = row.id;
    }
    const [withoutWallet] = await database
      .insert(users)
      .values({ xUserId: "dev_nowallet", xHandle: "nowallet" })
      .returning({ id: users.id });
    ids.dev_nowallet = withoutWallet.id;
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  test("one member row in, that member's wallet out", async () => {
    expect(await memberWallet(ids.dev_lena, database)).toBe(
      await devWalletAddress("dev_lena")
    );
    expect(await memberWallet(ids.dev_mira, database)).toBe(
      await devWalletAddress("dev_mira")
    );
  });

  test("no wallet for an unknown member, or a member without one", async () => {
    expect(
      await memberWallet("00000000-0000-4000-8000-000000000000", database)
    ).toBeNull();
    expect(await memberWallet(ids.dev_nowallet, database)).toBeNull();
  });

  test("a wallet leads back to its member through the lookup hash", async () => {
    expect(
      await memberIdForWallet(await devWalletAddress("dev_mira"), database)
    ).toBe(ids.dev_mira);
    expect(
      await memberIdForWallet(
        "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B",
        database
      )
    ).toBeNull();
  });

  test("many wallets at once: each member's id and token number by wallet, and nothing for a wallet that is no member's", async () => {
    const lena = await devWalletAddress("dev_lena");
    const mira = await devWalletAddress("dev_mira");
    const nobody = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B";
    const numbers = new Map(
      (
        await database
          .select({ id: users.id, tokenNumber: users.tokenNumber })
          .from(users)
      ).map((row) => [row.id, row.tokenNumber])
    );
    const found = await membersForWallets([lena, nobody, mira, lena], database);
    expect(found).toEqual(
      new Map([
        [lena, { id: ids.dev_lena, tokenNumber: numbers.get(ids.dev_lena)! }],
        [mira, { id: ids.dev_mira, tokenNumber: numbers.get(ids.dev_mira)! }],
      ])
    );
    // The two are two members, each with their own number.
    expect(found.get(lena)!.tokenNumber).not.toBe(found.get(mira)!.tokenNumber);
    expect(await membersForWallets([], database)).toEqual(new Map());
    expect(await membersForWallets([nobody], database)).toEqual(new Map());
  });

  test("more wallets than one statement names are asked about in several", async () => {
    const lena = await devWalletAddress("dev_lena");
    const mira = await devWalletAddress("dev_mira");
    // 2,500 wallets nobody has, with the two members' at either end.
    const strangers = Array.from({ length: 2_500 }, (_, i) => `stranger-${i}`);
    const found = await membersForWallets([lena, ...strangers, mira], database);
    expect([...found.keys()].sort()).toEqual([lena, mira].sort());
    expect(found.get(mira)!.id).toBe(ids.dev_mira);
  });

  test("a member's wallet can't be overwritten, and a ciphertext copied onto a member without one doesn't open", async () => {
    const [lena] = await database
      .select({ walletCiphertext: users.walletCiphertext })
      .from(users)
      .where(eq(users.id, ids.dev_lena));
    // The database refuses it for every role (migration 0018).
    const refused = await database
      .update(users)
      .set({ walletCiphertext: lena.walletCiphertext })
      .where(eq(users.id, ids.dev_mira))
      .execute()
      .then(
        () => null,
        (error: { cause?: { message?: string } }) => error.cause?.message
      );
    expect(refused).toStartWith("a member's wallet is set once");
    expect(await memberWallet(ids.dev_mira, database)).toBe(
      await devWalletAddress("dev_mira")
    );
    // Onto a member without a wallet it is written, from empty, and doesn't
    // open: it is bound to Lena's X account.
    await database
      .update(users)
      .set({ walletCiphertext: lena.walletCiphertext })
      .where(eq(users.id, ids.dev_nowallet));
    await expect(memberWallet(ids.dev_nowallet, database)).rejects.toThrow();
  });
});

describe("membersForWallets when the database fails", () => {
  test("the error names no wallet and no lookup hash", async () => {
    const wallet = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B";
    const hash = walletLookupHash(wallet);
    // As drizzle fails: the statement and its parameters in the message.
    const failing = {
      select: () => ({
        from: () => ({
          where: () =>
            Promise.reject(
              new Error(
                `Failed query: select ... where wallet_lookup_hash in ($1)\nparams: ${hash}`
              )
            ),
        }),
      }),
    } as unknown as Database;
    const failure = await membersForWallets([wallet], failing).catch(
      (caught: unknown) => caught
    );
    expect(failure).toBeInstanceOf(Error);
    const text = `${(failure as Error).message} ${String((failure as Error).cause ?? "")} ${(failure as Error).stack ?? ""}`;
    expect((failure as Error).message).toBe(
      "wallets: the members could not be read"
    );
    expect(text).not.toContain(hash);
    expect(text).not.toContain(wallet);
  });
});
