/**
 * Barring a member (member-bar.ts, scripts/bar-member.ts; the second
 * review's H-02) against a real Postgres, as the app's role (bench_app), in
 * its own database (bench_test_member_bar), created and dropped here, with
 * Turnkey stood in for. Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { users } from "@bench-network/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { Database } from "./db";
import {
  barMember,
  barReport,
  isMemberBarred,
  liftBar,
  masked,
  NoSuchMemberError,
  type BarTurnkey,
} from "./member-bar";
import { currentTurnkeyMember } from "./turnkey-alerts";
import { findSessionUser, insertSession } from "./session";
import { sessionEpochOf } from "./session-epochs";
import { sealWallet } from "./wallet-crypto";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_member_bar";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

const NOW = new Date("2026-11-28T01:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const SUB_ORG = "5f1c2d3e-4b5a-4c6d-8e7f-901234567890";
const TURNKEY_USER = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d";
const WALLET = "LenaWa11etAddress111111111111111111111111111";

/** A session key as Turnkey lists it: made `daysAgo` before NOW, for 30 days. */
const keyOf = (id: string, daysAgo: number) => ({
  apiKeyId: id,
  apiKeyName: "Login Session",
  expirationSeconds: "2592000",
  createdAt: { seconds: String((NOW.getTime() - daysAgo * DAY) / 1000) },
});

/** Turnkey with the parent key, as the test has it answer: what it was asked is noted. */
function turnkeyStub(options: { refuse?: boolean; keys?: unknown[] } = {}) {
  const asked: { name: string; input: unknown }[] = [];
  const turnkey = {
    getUsers: async (input: unknown) => {
      asked.push({ name: "getUsers", input });
      return {
        users: [
          {
            userId: TURNKEY_USER,
            apiKeys: options.keys ?? [
              keyOf("key-live-1", 2),
              keyOf("key-live-2", 1),
              keyOf("key-expired", 40),
            ],
          },
        ],
      };
    },
    deleteApiKeys: async (input: unknown) => {
      asked.push({ name: "deleteApiKeys", input });
      if (options.refuse)
        throw new Error(
          `Turnkey error 7: the API key 03${"ab".repeat(32)} isn't allowed to act in organization ${SUB_ORG} for user ${TURNKEY_USER}`
        );
      return { activity: {} };
    },
  } as unknown as BarTurnkey;
  return { turnkey, asked };
}

run("barring a member", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let ownerDb: Database;
  let app: postgres.Sql;
  let appDb: Database;
  let lena: string;
  let mira: string;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    ownerDb = drizzle(owner);
    await migrate(ownerDb, { migrationsFolder: MIGRATIONS });
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await app`set role bench_app`;
    appDb = drizzle(app);
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    await owner`delete from pending_sign_ins`;
    await owner`delete from sessions`;
    await owner.begin(async (tx) => {
      // A wallet is never taken away (migration 0018): a test reset only.
      await tx`set local session_replication_role = replica`;
      await tx`delete from users`;
    });
    const wallet = sealWallet("x-lena", {
      turnkeySubOrganizationId: SUB_ORG,
      turnkeyWalletId: "wallet-lena",
      walletAddress: WALLET,
    });
    [{ id: lena }] = await owner`
      insert into users (x_user_id, x_handle, wallet_ciphertext, wallet_lookup_hash)
      values ('x-lena', 'lena', ${wallet.walletCiphertext}, ${wallet.walletLookupHash}) returning id`;
    [{ id: mira }] =
      await owner`insert into users (x_user_id, x_handle) values ('x-mira', 'mira') returning id`;
  });

  const deps = (turnkey: BarTurnkey | null) => ({
    database: appDb,
    turnkey,
    now: () => NOW,
  });
  /** An open sign-in step of the member's, as the X step leaves one. */
  const openStep = (userId: string, id: string) =>
    owner`
      insert into pending_sign_ins (id, user_id, session_public_key, oidc_token_ciphertext, step, challenge, expires_at)
      values (${id}, ${userId}, ${`02${"ab".repeat(32)}`}, 'sealed', 'passkey', ${"A".repeat(43)}, now() + interval '10 minutes')`;
  const barredAt = async (userId: string) =>
    (
      await ownerDb
        .select({ barredAt: users.barredAt })
        .from(users)
        .where(eq(users.id, userId))
    )[0].barredAt;

  test("a bar ends the member's Bench sessions and open steps, and asks Turnkey to delete their live sessions only", async () => {
    const theirs = await insertSession(lena, new Date(Date.now() + DAY), appDb);
    await insertSession(lena, new Date(Date.now() + DAY), appDb);
    const others = await insertSession(mira, new Date(Date.now() + DAY), appDb);
    await openStep(lena, "step-lena");
    await openStep(mira, "step-mira");
    const { turnkey, asked } = turnkeyStub();

    const result = await barMember(deps(turnkey), lena);
    expect(result).toEqual({
      memberId: lena,
      barredAt: NOW,
      alreadyBarred: false,
      benchSessionsEnded: 2,
      signInStepsEnded: 1,
      turnkey: { kind: "ended", keys: 2 },
    });
    expect(await barredAt(lena)).toEqual(NOW);
    expect(await findSessionUser(theirs, appDb)).toBeNull();
    // For good: the member's session epoch moved on, so no ended row put
    // back opens again (the verification round's N-24); nobody else's.
    expect(await sessionEpochOf(appDb, lena)).toBe(1);
    expect(await sessionEpochOf(appDb, mira)).toBe(0);
    // Nobody else's.
    expect((await findSessionUser(others, appDb))?.id).toBe(mira);
    expect(
      (await owner`select id from pending_sign_ins`).map((row) => row.id)
    ).toEqual(["step-mira"]);
    expect(await barredAt(mira)).toBeNull();
    // In the member's own sub-organization, the two live keys, not the expired one.
    expect(asked).toEqual([
      { name: "getUsers", input: { organizationId: SUB_ORG } },
      {
        name: "deleteApiKeys",
        input: {
          organizationId: SUB_ORG,
          userId: TURNKEY_USER,
          apiKeyIds: ["key-live-1", "key-live-2"],
        },
      },
    ]);
  });

  test("where Turnkey won't let the parent key delete them, the bar still holds, and says what is left until when", async () => {
    await insertSession(lena, new Date(Date.now() + DAY), appDb);
    const { turnkey } = turnkeyStub({ refuse: true });
    const result = await barMember(deps(turnkey), lena);
    expect(result.benchSessionsEnded).toBe(1);
    expect(await barredAt(lena)).toEqual(NOW);
    expect(result.turnkey).toEqual({
      kind: "refused",
      liveKeys: 2,
      // The newer key, made a day ago for 30 days.
      lastEndsAt: new Date(NOW.getTime() + 29 * DAY),
      said: "Turnkey error 7: the API key <key> isn't allowed to act in organization <id> for user <id>",
    });
    const report = barReport(result, false).join("\n");
    expect(report).toContain(
      "2 live signing session(s) left, the last ending 2026-12-27T01:00:00.000Z"
    );
    for (const secret of [SUB_ORG, TURNKEY_USER, WALLET, "ab".repeat(32)])
      expect(report).not.toContain(secret);
  });

  test("a dry run counts and reads, and changes nothing anywhere", async () => {
    const theirs = await insertSession(lena, new Date(Date.now() + DAY), appDb);
    await openStep(lena, "step-lena");
    const { turnkey, asked } = turnkeyStub();
    const result = await barMember(deps(turnkey), lena, { dryRun: true });
    expect(result).toMatchObject({
      alreadyBarred: false,
      benchSessionsEnded: 1,
      signInStepsEnded: 1,
      turnkey: { kind: "refused", liveKeys: 2, said: "not asked: a dry run" },
    });
    expect(await barredAt(lena)).toBeNull();
    expect((await findSessionUser(theirs, appDb))?.id).toBe(lena);
    expect(asked.map((call) => call.name)).toEqual(["getUsers"]);
    expect(barReport(result, true)[0]).toBe(
      `[bar] ${lena}: a dry run, nothing changed`
    );
  });

  test("a second bar keeps the first one's time; a lift lets the member in again, once", async () => {
    await barMember(deps(null), lena);
    const later = { ...deps(null), now: () => new Date(NOW.getTime() + DAY) };
    const again = await barMember(later, lena);
    expect(again).toMatchObject({ alreadyBarred: true, barredAt: NOW });
    expect(await liftBar(appDb, lena)).toEqual({
      memberId: lena,
      wasBarred: true,
      benchSessionsEnded: 0,
      signInStepsEnded: 0,
    });
    expect(await barredAt(lena)).toBeNull();
    const session = await insertSession(
      lena,
      new Date(Date.now() + DAY),
      appDb
    );
    // A member who isn't barred keeps everything: a lift then changes nothing.
    expect(await liftBar(appDb, lena)).toEqual({
      memberId: lena,
      wasBarred: false,
      benchSessionsEnded: 0,
      signInStepsEnded: 0,
    });
    expect((await findSessionUser(session, appDb))?.id).toBe(lena);
  });

  test("a session or a step written in the moment of the bar doesn't come back when the bar is lifted", async () => {
    await barMember(deps(null), lena);
    // Written after the bar's deletions: a sign-in that had passed its checks just before it.
    const inTheMoment = await insertSession(
      lena,
      new Date(Date.now() + DAY),
      appDb
    );
    await openStep(lena, "step-in-the-moment");
    const others = await insertSession(mira, new Date(Date.now() + DAY), appDb);
    // The bar holds it off...
    expect(await findSessionUser(inTheMoment, appDb)).toBeNull();
    // ...and the lift deletes it: it doesn't count again.
    expect(await liftBar(appDb, lena)).toEqual({
      memberId: lena,
      wasBarred: true,
      benchSessionsEnded: 1,
      signInStepsEnded: 1,
    });
    expect(await findSessionUser(inTheMoment, appDb)).toBeNull();
    expect(
      (await owner`select id from pending_sign_ins where user_id = ${lena}`)
        .length
    ).toBe(0);
    // Nobody else's, and a new sign-in's session counts.
    expect((await findSessionUser(others, appDb))?.id).toBe(mira);
    const fresh = await insertSession(lena, new Date(Date.now() + DAY), appDb);
    expect((await findSessionUser(fresh, appDb))?.id).toBe(lena);
  });

  test("without a Turnkey to ask, or a wallet, Turnkey isn't asked, and the report says so", async () => {
    const without = await barMember(deps(null), lena);
    expect(without.turnkey).toEqual({ kind: "not_asked", why: "no_turnkey" });
    const { turnkey, asked } = turnkeyStub();
    const walletless = await barMember(deps(turnkey), mira);
    expect(walletless.turnkey).toEqual({ kind: "not_asked", why: "no_wallet" });
    expect(asked).toEqual([]);
    expect(barReport(walletless, false)).toEqual([
      `[bar] ${mira}: barred at ${NOW.toISOString()}`,
      "[bar] Bench sessions ended: 0; sign-in steps ended: 0",
      "[bar] Turnkey: not asked, the member has no wallet",
    ]);
  });

  test("no live session at Turnkey: nothing is deleted there", async () => {
    const { turnkey, asked } = turnkeyStub({ keys: [keyOf("old", 31)] });
    const result = await barMember(deps(turnkey), lena);
    expect(result.turnkey).toEqual({ kind: "none" });
    expect(asked.map((call) => call.name)).toEqual(["getUsers"]);
  });

  test("whether a member is barred, for the checks that turn their sale and invites away (the verification round's N-26)", async () => {
    expect(await isMemberBarred(lena, appDb)).toBe(false);
    await barMember(deps(null), lena);
    expect(await isMemberBarred(lena, appDb)).toBe(true);
    expect(await isMemberBarred(mira, appDb)).toBe(false);
    for (const id of ["00000000-0000-4000-8000-000000000000", "not-an-id", ""])
      expect(await isMemberBarred(id, appDb)).toBe(false);
    await liftBar(appDb, lena);
    expect(await isMemberBarred(lena, appDb)).toBe(false);
  });

  test("Turnkey's refusals during a bar name the member and their sub-organization (N-01)", async () => {
    const seen: unknown[] = [];
    const watching = {
      getUsers: async () => {
        seen.push(currentTurnkeyMember());
        return { users: [{ userId: TURNKEY_USER, apiKeys: [] }] };
      },
      deleteApiKeys: async () => ({ activity: {} }),
    } as unknown as BarTurnkey;
    await barMember(deps(watching), lena);
    expect(seen).toEqual([{ memberId: lena, subOrganizationId: SUB_ORG }]);
  });

  test("an id that is no member's bars nobody", async () => {
    for (const id of [
      "00000000-0000-4000-8000-000000000000",
      "not-an-id",
      "",
      `${lena}'; drop table users; --`,
    ]) {
      await expect(barMember(deps(null), id)).rejects.toBeInstanceOf(
        NoSuchMemberError
      );
      await expect(liftBar(appDb, id)).rejects.toBeInstanceOf(
        NoSuchMemberError
      );
    }
    expect(await barredAt(lena)).toBeNull();
  });
});

describe("what a bar's report may say of Turnkey's words", () => {
  test("no organization, user, key or wallet", () => {
    expect(
      masked(
        `organization ${SUB_ORG} user ${TURNKEY_USER} key 02${"cd".repeat(32)} wallet ${WALLET} hash ${"ef".repeat(32)}`
      )
    ).toBe("organization <id> user <id> key <key> wallet <address> hash <hex>");
  });
});
