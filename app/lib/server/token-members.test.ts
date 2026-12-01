/**
 * token-members.ts and the dev trigger's database part (dev-connect.dev.ts)
 * against a real Postgres, in their own database (bench_test_e), created and
 * dropped here. Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connectionRequests, connections, users } from "@bench-network/db";
import { eq, sql as raw } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { Database } from "./db";
import { connectDevMembers } from "./dev-connect.dev";
import {
  fakeTurnkeyWalletDetails,
  fakeXUserId,
  sealFakeTurnkeyWallet,
} from "./fake-turnkey.dev";
import {
  connectedMemberIds,
  connectedMembers,
  countMembersWithoutWallet,
  databaseTokenFiles,
  finishedMemberNumbers,
  loadMemberForOpening,
  memberHasConnection,
  memberTokenNumber,
} from "./token-members";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_e";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("opening tokens: the database side", () => {
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let database: Database;
  /** Members by handle, in sign-up (token-number) order: lena, mira, jonas, kiko, aria. */
  const ids: Record<string, string> = {};
  const numbers: Record<string, number> = {};

  async function addMember(handle: string, withWallet = true) {
    const xUserId = fakeXUserId(handle);
    const [row] = await database
      .insert(users)
      .values({
        xUserId,
        xHandle: handle,
        ...(withWallet ? await sealFakeTurnkeyWallet(xUserId) : {}),
      })
      .returning({ id: users.id, tokenNumber: users.tokenNumber });
    ids[handle] = row.id;
    numbers[handle] = row.tokenNumber;
  }

  /** An accepted invite from `from` to `to`, and their connection row. */
  async function connect(from: string, to: string) {
    const [invite] = await database
      .insert(connectionRequests)
      .values({
        fromUserId: ids[from],
        toXUserId: fakeXUserId(to),
        toXHandle: to,
        status: "accepted",
        respondedAt: new Date(),
      })
      .returning({ id: connectionRequests.id });
    const [userAId, userBId] =
      ids[from] < ids[to] ? [ids[from], ids[to]] : [ids[to], ids[from]];
    await database
      .insert(connections)
      .values({ userAId, userBId, requestId: invite.id });
  }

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

    for (const handle of ["lena", "mira", "jonas", "kiko"])
      await addMember(handle);
    await addMember("aria", false);
    // Connections written out of token-number order, lena twice: kiko–jonas
    // first, then lena–mira, then lena–kiko. aria (no wallet) stays unconnected.
    await connect("kiko", "jonas");
    await connect("lena", "mira");
    await connect("lena", "kiko");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  test("one member row in: that row's id, X account, token number and decrypted wallet", async () => {
    for (const handle of ["lena", "jonas"]) {
      const result = await loadMemberForOpening(ids[handle], database);
      expect(result).toEqual({
        kind: "member",
        member: {
          id: ids[handle],
          xUserId: fakeXUserId(handle),
          tokenNumber: numbers[handle],
          wallet: await fakeTurnkeyWalletDetails(fakeXUserId(handle)),
        },
      });
    }
  });

  test("no member for an unknown or malformed id; no wallet for an empty ciphertext", async () => {
    expect(
      await loadMemberForOpening(
        "00000000-0000-4000-8000-000000000000",
        database
      )
    ).toEqual({ kind: "not-found" });
    for (const id of ["", "not-a-uuid", "1; drop table users", `${ids.lena}x`])
      expect(await loadMemberForOpening(id, database)).toEqual({
        kind: "not-found",
      });
    expect(await loadMemberForOpening(ids.aria, database)).toEqual({
      kind: "no-wallet",
    });
  });

  test("a ciphertext that doesn't open with the row's X account fails, naming no wallet", async () => {
    // Another member's ciphertext, bound to their X account, copied into a new row.
    const [{ walletCiphertext }] = await database
      .select({ walletCiphertext: users.walletCiphertext })
      .from(users)
      .where(eq(users.id, ids.mira));
    const [row] = await database
      .insert(users)
      .values({
        xUserId: fakeXUserId("swapped"),
        xHandle: "swapped",
        walletCiphertext,
      })
      .returning({ id: users.id });
    const wallet = (await fakeTurnkeyWalletDetails(fakeXUserId("mira")))
      .walletAddress;
    let message = "";
    try {
      await loadMemberForOpening(row.id, database);
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(wallet);
    // Leave the database as the other tests expect it: no extra wallets. A
    // wallet is never taken away (migration 0018), so as a replica does:
    // a test reset only.
    await database.transaction(async (tx) => {
      await tx.execute(raw`set local session_replication_role = replica`);
      await tx
        .update(users)
        .set({ walletCiphertext: null })
        .where(eq(users.id, row.id));
    });
    ids.swapped = row.id;
  });

  test("a connection on either side counts; none doesn't; a malformed id has none", async () => {
    for (const handle of ["lena", "mira", "jonas", "kiko"])
      expect(await memberHasConnection(ids[handle], database)).toBe(true);
    expect(await memberHasConnection(ids.aria, database)).toBe(false);
    expect(await memberHasConnection("not-a-uuid", database)).toBe(false);
  });

  test("connected members: ids only, each once, in token-number order", async () => {
    // Token numbers rise in sign-up order; the connections were made in
    // another order (kiko–jonas first), and lena has two.
    const inOrder = ["lena", "mira", "jonas", "kiko"];
    expect(inOrder.map((h) => numbers[h])).toEqual(
      inOrder.map((h) => numbers[h]).sort((x, y) => x - y)
    );
    expect(await connectedMemberIds(database)).toEqual(
      inOrder.map((h) => ids[h])
    );
    // The catch-up's listing: the same members in the same order, each with its number and nothing else.
    expect(await connectedMembers(database)).toEqual(
      inOrder.map((h) => ({ id: ids[h], tokenNumber: numbers[h] }))
    );
  });

  test("members without a wallet: every member counts, connected or not, empty ciphertexts too", async () => {
    // aria and the swapped row (cleared above).
    expect(await countMembersWithoutWallet(database)).toBe(2);
    await database
      .update(users)
      .set({ walletCiphertext: "" })
      .where(eq(users.id, ids.swapped));
    expect(await countMembersWithoutWallet(database)).toBe(2);
  });

  test("finished members' numbers: only those who finished signing up, in token-number order", async () => {
    // kiko, lena and jonas finish, out of token-number order; mira and aria haven't.
    for (const handle of ["kiko", "lena", "jonas"])
      await database
        .update(users)
        .set({ onboardedAt: new Date() })
        .where(eq(users.id, ids[handle]));
    try {
      expect(await finishedMemberNumbers(database)).toEqual(
        [numbers.lena, numbers.jonas, numbers.kiko].sort((a, b) => a - b)
      );
    } finally {
      // A finished sign-up stays finished for every role (migration 0019's
      // member trigger): the test's own reset runs as a replica does, where
      // no trigger fires. Test resets only.
      await database.transaction(async (tx) => {
        await tx.execute(raw`set local session_replication_role = replica`);
        await tx
          .update(users)
          .set({ onboardedAt: null })
          .where(raw`${users.xHandle} in ('kiko', 'lena', 'jonas')`);
      });
    }
  });

  test("a member's token number: their row's number alone; none for an unknown or malformed id", async () => {
    expect(await memberTokenNumber(ids.mira, database)).toBe(numbers.mira);
    expect(await memberTokenNumber(ids.aria, database)).toBe(numbers.aria);
    for (const id of [
      "00000000-0000-4000-8000-000000000000",
      "",
      "not-a-uuid",
      `${ids.lena}x`,
    ])
      expect(await memberTokenNumber(id, database)).toBeNull();
  });

  test("token files: kept by number, replaced, read back as kept", async () => {
    const files = databaseTokenFiles(database);
    const first = {
      uri: `https://arweave.net/${"a".repeat(43)}`,
      contentSha256: "a".repeat(64),
      storageKind: "arweave" as const,
    };
    const second = {
      uri: `https://arweave.net/${"b".repeat(43)}`,
      contentSha256: "b".repeat(64),
      storageKind: "fake" as const,
    };
    expect(await files.find(55)).toBeNull();
    await files.save(55, first, new Date("2026-11-25T19:00:00Z"));
    expect(await files.find(55)).toEqual(first);
    await files.save(55, second, new Date("2026-11-25T19:05:00Z"));
    expect(await files.find(55)).toEqual(second);
    expect(await files.find(56)).toBeNull();
    const [row] =
      await sql`select count(*)::int as total, extract(epoch from max(uploaded_at))::int as at from token_files`;
    expect(row.total).toBe(1);
    expect(row.at).toBe(Date.parse("2026-11-25T19:05:00Z") / 1000);
    // The table refuses what the program wouldn't take, and says so.
    await expect(
      files.save(57, { ...first, uri: "https://bench.markets/x" }, new Date())
    ).rejects.toThrow();
    await sql`truncate table token_files`;
  });

  test("dev trigger: creates missing fake members, accepts a pending invite, connects once", async () => {
    // mira has a pending invite to a new X account, "nova".
    await database.insert(connectionRequests).values({
      fromUserId: ids.mira,
      toXUserId: fakeXUserId("nova"),
      toXHandle: "nova",
    });
    const first = await connectDevMembers("Nova", "mira", database);
    expect(first.connection).toBe("created");
    const [nova, mira] = first.members;
    expect(nova.created).toBe(true);
    expect(nova.xUserId).toBe(fakeXUserId("nova"));
    expect(mira).toEqual({
      id: ids.mira,
      xUserId: fakeXUserId("mira"),
      created: false,
    });
    // nova's wallet is the fake organization's, sealed as sign-up seals it.
    expect(await loadMemberForOpening(nova.id, database)).toMatchObject({
      kind: "member",
      member: { wallet: await fakeTurnkeyWalletDetails(fakeXUserId("nova")) },
    });
    // The pending invite was accepted, not a second one written.
    const invites = await database
      .select({ status: connectionRequests.status })
      .from(connectionRequests)
      .where(eq(connectionRequests.toXUserId, fakeXUserId("nova")));
    expect(invites).toEqual([{ status: "accepted" }]);
    expect(await memberHasConnection(nova.id, database)).toBe(true);

    const again = await connectDevMembers("nova", "MIRA", database);
    expect(again.connection).toBe("existed");
    expect(again.members.map((m) => m.created)).toEqual([false, false]);
    const [{ total }] = await database
      .select({ total: raw<number>`count(*)::int` })
      .from(connections);
    expect(total).toBe(4);
  });

  test("dev trigger: a new pair gets an accepted invite from the first member", async () => {
    const { members, connection } = await connectDevMembers(
      "orla",
      "jonas",
      database
    );
    expect(connection).toBe("created");
    const [invite] = await database
      .select({
        fromUserId: connectionRequests.fromUserId,
        status: connectionRequests.status,
      })
      .from(connectionRequests)
      .where(eq(connectionRequests.toXUserId, fakeXUserId("jonas")))
      .orderBy(raw`${connectionRequests.createdAt} desc`)
      .limit(1);
    expect(invite).toEqual({ fromUserId: members[0].id, status: "accepted" });
    await expect(connectDevMembers("orla", "Orla", database)).rejects.toThrow(
      /themselves/
    );
    await expect(
      connectDevMembers("bad handle!", "orla", database)
    ).rejects.toThrow(/Not an X handle/);
  });
});
