/**
 * The whole sign-in against a real Postgres and the fake Turnkey organization:
 * sign-up and sign-in (phase 1's rules, open sign-up), the cross-check with
 * Turnkey's record, the browser's signing session, Bench's sessions and the
 * network check. In its own database (bench_test_d), created and dropped here.
 * Needs a superuser URL, and skips without one:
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
  spyOn,
  test,
} from "bun:test";
import { connectionRequests, users, walletClaims } from "@bench-network/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { TEST_FOUNDER_X_USER_ID } from "./test-env";
import type { Database } from "./db";
import { serverEnv } from "./env";
import {
  FAKE_X_CLIENT_ID,
  fakeTurnkeyServer,
  fakeWalletAddress,
  fakeXAuthorizationCode,
  fakeXUserId,
  resetFakeTurnkey,
} from "./fake-turnkey.dev";
import { isNetworkMember } from "./network";
import {
  deleteSession,
  findSessionUser,
  insertSession,
  SESSION_DAYS,
} from "./session";
import { signInWithX } from "./signup";
import { currentTurnkeyMember } from "./turnkey-alerts";
import type { TurnkeyServer } from "./turnkey-server";
import { WalletMismatchError } from "./turnkey-wallet";
import { memberWalletDetails } from "./wallets";
import { openWallet, sealWallet } from "./wallet-crypto";
import {
  beginXSignIn,
  MemberBarredError,
  openSignInSession,
} from "./x-sign-in";

/**
 * X, then the session, in one go: what the passkey's step does around a
 * checked passkey (passkey-flows.test.ts tests the step itself). Here: the
 * member, the wallet and the session the two halves give.
 */
async function signInWithXAndTurnkey(
  turnkey: TurnkeyServer,
  input: { code: string; codeVerifier: string; publicKey: string },
  options: { database: Database; now?: number }
) {
  const start = await beginXSignIn(turnkey, input, {
    database: options.database,
  });
  const session = await openSignInSession(
    turnkey,
    {
      userId: start.userId,
      oidcToken: start.oidcToken,
      publicKey: input.publicKey,
    },
    options
  );
  return { userId: start.userId, ...session };
}
import { pkcePair, testSessionKey } from "./test-turnkey";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_d";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("sign-in with X against Postgres and the fake Turnkey organization", () => {
  let admin: postgres.Sql;
  let client: postgres.Sql;
  let database: Database;
  const turnkey = fakeTurnkeyServer();

  /** The browser's side of one sign-in: a new session key and a fake X code. */
  function signInInput(handle: string) {
    const key = testSessionKey();
    const pkce = pkcePair();
    return {
      key,
      input: {
        code: fakeXAuthorizationCode({
          handle,
          clientId: FAKE_X_CLIENT_ID,
          redirectUri: serverEnv.X_REDIRECT_URI,
          codeChallenge: pkce.challenge,
          codeChallengeMethod: "S256",
        }),
        codeVerifier: pkce.verifier,
        publicKey: key.publicKey,
      },
    };
  }

  async function loadUser(id: string) {
    const [row] = await database.select().from(users).where(eq(users.id, id));
    return row;
  }

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    client = postgres(url.toString(), { max: 4, onnotice: () => {} });
    database = drizzle(client);
    await migrate(database, { migrationsFolder: MIGRATIONS });
  }, 60_000);

  beforeEach(async () => {
    resetFakeTurnkey();
    // Connections and invites are permanent by trigger; skip triggers for test resets.
    await database.execute(sql`set session_replication_role = replica`);
    await database.execute(
      sql`truncate table connections, connection_requests, sessions, access_requests, wallet_claims, users restart identity cascade`
    );
    await database.execute(sql`set session_replication_role = default`);
  });

  afterAll(async () => {
    await client?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  });

  test("a new X account signs up: wallet, token number, and a checked signing session", async () => {
    const now = Date.now();
    const { key, input } = signInInput("lena");
    const result = await signInWithXAndTurnkey(turnkey, input, {
      database,
      now,
    });

    const row = await loadUser(result.userId);
    expect(row.xUserId).toBe(fakeXUserId("lena"));
    expect(row.xHandle).toBe("lena");
    expect(row.tokenNumber).toBe(1);
    const wallet = openWallet(row.xUserId, row.walletCiphertext!);
    expect(wallet.walletAddress).toBe(
      await fakeWalletAddress(fakeXUserId("lena"))
    );
    // The database alone can't link the member to the wallet.
    expect(JSON.stringify(row)).not.toContain(wallet.walletAddress);

    expect(await turnkey.verifySessionSignature(result.sessionJwt)).toBe(true);
    const claims = JSON.parse(atob(result.sessionJwt.split(".")[1]));
    expect(claims.public_key).toBe(key.publicKey);
    expect(claims.organization_id).toBe(wallet.turnkeySubOrganizationId);
    const thirtyDays = SESSION_DAYS * 24 * 60 * 60 * 1000;
    expect(
      Math.abs(result.expiresAt.getTime() - (now + thirtyDays))
    ).toBeLessThan(2000);
  });

  test("a barred member is refused at X, and again right before Turnkey opens a session", async () => {
    const first = await signInWithXAndTurnkey(
      turnkey,
      signInInput("lena").input,
      { database }
    );
    // Barred between the X step and the passkey's.
    const { input } = signInInput("lena");
    const start = await beginXSignIn(turnkey, input, { database });
    await database
      .update(users)
      .set({ barredAt: new Date() })
      .where(eq(users.id, first.userId));
    const asked: string[] = [];
    const noting: TurnkeyServer = {
      ...turnkey,
      api: {
        ...turnkey.api,
        oauthLogin: async (args) => {
          asked.push("oauthLogin");
          return turnkey.api.oauthLogin(args);
        },
        getUsers: async (args) => {
          asked.push("getUsers");
          return turnkey.api.getUsers(args);
        },
      },
    };
    await expect(
      openSignInSession(
        noting,
        {
          userId: start.userId,
          oidcToken: start.oidcToken,
          publicKey: input.publicKey,
        },
        { database }
      )
    ).rejects.toBeInstanceOf(MemberBarredError);
    // At X: before anything of Turnkey's record is read.
    await expect(
      beginXSignIn(noting, signInInput("lena").input, { database })
    ).rejects.toBeInstanceOf(MemberBarredError);
    expect(asked).toEqual([]);
    // The bar lifted, the member signs in again.
    await database
      .update(users)
      .set({ barredAt: null })
      .where(eq(users.id, first.userId));
    const again = await signInWithXAndTurnkey(
      turnkey,
      signInInput("lena").input,
      { database }
    );
    expect(again.userId).toBe(first.userId);
  });

  test("a barred member's X step writes nothing: their displayed X profile stays as it was (the verification round's N-26)", async () => {
    const first = await signInWithXAndTurnkey(
      turnkey,
      signInInput("lena").input,
      { database }
    );
    await database
      .update(users)
      .set({ barredAt: new Date(), xHandle: "lena_before", xName: "Before" })
      .where(eq(users.id, first.userId));
    await expect(
      beginXSignIn(turnkey, signInInput("lena").input, { database })
    ).rejects.toBeInstanceOf(MemberBarredError);
    const row = await loadUser(first.userId);
    expect([row.xHandle, row.xName]).toEqual(["lena_before", "Before"]);
  });

  test("barred while Turnkey opened the session: it goes to nobody, no sign-in is written, and an alert says until when its key works (N-26's race)", async () => {
    const first = await signInWithXAndTurnkey(
      turnkey,
      signInInput("lena").input,
      { database }
    );
    const before = (await loadUser(first.userId)).lastLoginAt;
    const { input } = signInInput("lena");
    const start = await beginXSignIn(turnkey, input, { database });
    // The bar commits while Turnkey answers the login.
    const barring: TurnkeyServer = {
      ...turnkey,
      api: {
        ...turnkey.api,
        oauthLogin: async (args) => {
          const answer = await turnkey.api.oauthLogin(args);
          await database
            .update(users)
            .set({ barredAt: new Date() })
            .where(eq(users.id, first.userId));
          return answer;
        },
      },
    };
    const alerts: string[] = [];
    const error = spyOn(console, "error").mockImplementation((line) => {
      alerts.push(String(line));
    });
    try {
      await expect(
        openSignInSession(
          barring,
          {
            userId: start.userId,
            oidcToken: start.oidcToken,
            publicKey: input.publicKey,
          },
          { database }
        )
      ).rejects.toBeInstanceOf(MemberBarredError);
    } finally {
      error.mockRestore();
    }
    expect((await loadUser(first.userId)).lastLoginAt).toEqual(before);
    const wallet = await memberWalletDetails(first.userId, database);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toStartWith(
      "[turnkey-alert] barred while signing in: Turnkey opened a session in that moment, handed to nobody; its key works at Turnkey until 20"
    );
    expect(alerts[0]).toEndWith(
      `; member ${first.userId}, sub-organization ${wallet!.turnkeySubOrganizationId}`
    );
  });

  test("Turnkey's refusals during the X step name the member and their sub-organization once known (N-01)", async () => {
    const first = await signInWithXAndTurnkey(
      turnkey,
      signInInput("lena").input,
      { database }
    );
    const wallet = await memberWalletDetails(first.userId, database);
    const seen: string[] = [];
    const watching: TurnkeyServer = {
      ...turnkey,
      api: {
        ...turnkey.api,
        getUsers: async (args) => {
          const who = currentTurnkeyMember();
          seen.push(`${who.memberId} ${who.subOrganizationId}`);
          return turnkey.api.getUsers(args);
        },
      },
    };
    await beginXSignIn(watching, signInInput("lena").input, { database });
    expect(seen).toEqual([
      `${first.userId} ${wallet!.turnkeySubOrganizationId}`,
    ]);
  });

  test("open sign-up: no invitation needed, and no access request is written", async () => {
    await signInWithXAndTurnkey(turnkey, signInInput("stranger").input, {
      database,
    });
    expect(await database.select().from(users)).toHaveLength(1);
    const [{ count }] = await database.execute<{ count: string }>(
      sql`select count(*)::text as count from access_requests`
    );
    expect(count).toBe("0");
  });

  test("a returning member keeps their account, token and wallet", async () => {
    const first = await signInWithXAndTurnkey(
      turnkey,
      signInInput("lena").input,
      { database }
    );
    await signInWithXAndTurnkey(turnkey, signInInput("mira").input, {
      database,
    });
    const before = await loadUser(first.userId);
    const again = await signInWithXAndTurnkey(
      turnkey,
      signInInput("lena").input,
      { database }
    );
    expect(again.userId).toBe(first.userId);
    const after = await loadUser(first.userId);
    expect(after.tokenNumber).toBe(1);
    expect(after.walletCiphertext).toBe(before.walletCiphertext);
  });

  test("a saved wallet that isn't Turnkey's record of this X login stops the sign-in", async () => {
    const { userId } = await signInWithXAndTurnkey(
      turnkey,
      signInInput("lena").input,
      { database }
    );
    const row = await loadUser(userId);
    const saved = openWallet(row.xUserId, row.walletCiphertext!);
    const other = await fakeWalletAddress(fakeXUserId("mira"));
    // The database refuses to change a saved wallet (migration 0018): here
    // as a database restored wrong, or changed past its triggers, holds it.
    await database.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx
        .update(users)
        .set(sealWallet(row.xUserId, { ...saved, walletAddress: other }))
        .where(eq(users.id, userId));
    });
    await expect(
      signInWithXAndTurnkey(turnkey, signInInput("lena").input, { database })
    ).rejects.toBeInstanceOf(WalletMismatchError);
  });

  test("only one sign-in at a time creates a wallet; a Turnkey failure stops a new sign-up", async () => {
    await database
      .insert(walletClaims)
      .values({ xUserId: fakeXUserId("lena") });
    await expect(
      signInWithXAndTurnkey(turnkey, signInInput("lena").input, { database })
    ).rejects.toThrow("still being created");
    expect(await database.select().from(users)).toHaveLength(0);
    await database.delete(walletClaims);

    const failing: TurnkeyServer = {
      ...turnkey,
      api: {
        ...turnkey.api,
        getSubOrgIds: async () => {
          throw new Error("Turnkey is down");
        },
      },
    };
    await expect(
      signInWithXAndTurnkey(failing, signInInput("lena").input, { database })
    ).rejects.toThrow("Turnkey is down");
    expect(await database.select().from(users)).toHaveLength(0);
    expect(await database.select().from(walletClaims)).toHaveLength(0);
  });

  test("Bench sessions: found while valid, gone when expired or deleted", async () => {
    const { userId } = await signInWithX(
      {
        xUserId: "x-1",
        handle: "one",
        name: null,
        avatarUrl: null,
        oidcToken: "t",
      },
      {
        ...turnkey.api,
        getSubOrgIds: async () => ({ organizationIds: [] }),
        createSubOrganization: async () => ({ subOrganizationId: "org-x1" }),
        getWallets: async () => ({ wallets: [{ walletId: "w-1" }] }),
        getWalletAccounts: async () => ({
          accounts: [
            { addressFormat: "ADDRESS_FORMAT_SOLANA", address: "So1Address" },
          ],
        }),
      } as unknown as TurnkeyServer["api"],
      database
    );
    const token = await insertSession(
      userId,
      new Date(Date.now() + 60_000),
      database
    );
    expect((await findSessionUser(token, database))?.id).toBe(userId);
    expect(await findSessionUser("not-a-token", database)).toBeNull();
    await deleteSession(token, database);
    expect(await findSessionUser(token, database)).toBeNull();
    const expired = await insertSession(
      userId,
      new Date(Date.now() - 1000),
      database
    );
    expect(await findSessionUser(expired, database)).toBeNull();
  });

  test("network members: founders by X account id, and anyone who received an invitation", async () => {
    expect(
      await isNetworkMember({ xUserId: TEST_FOUNDER_X_USER_ID }, database)
    ).toBe(true);
    expect(
      await isNetworkMember({ xUserId: fakeXUserId("lena") }, database)
    ).toBe(false);
    const { userId } = await signInWithXAndTurnkey(
      turnkey,
      signInInput("mira").input,
      { database }
    );
    await database.insert(connectionRequests).values({
      fromUserId: userId,
      toXUserId: fakeXUserId("lena"),
      toXHandle: "lena",
    });
    expect(
      await isNetworkMember({ xUserId: fakeXUserId("lena") }, database)
    ).toBe(true);
  });
});
