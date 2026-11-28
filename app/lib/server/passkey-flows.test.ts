import "./test-env";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  passkeys,
  pendingSignIns,
  recoveryCodeEvents,
  sessions,
  users,
  webauthnChallenges,
} from "@bench-network/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import {
  base64url,
  bytesToHex,
  fromBase64url,
} from "@/app/lib/pull-keys/encoding";
import {
  createSoftwareCredential,
  type SoftwareCredential,
} from "@/app/lib/pull-keys/software-passkey.dev";
import {
  addApprovalChallenge,
  PASSKEY_HOLD_MS,
  REPLACEMENT_DELAY_MS,
  toAssertionJSON,
  toAttestationJSON,
  type AssertionJSON,
  type AssertionOptionsJSON,
  type CreationOptionsJSON,
  type PasskeyOptionsRequest,
  type SignInStep,
} from "@/app/lib/passkeys/wire";
import type { Database } from "./db";
import { serverEnv } from "./env";
import {
  FAKE_X_CLIENT_ID,
  fakeTurnkeyServer,
  fakeXAuthorizationCode,
  handleFakeTurnkeyRequest,
  resetFakeTurnkey,
} from "./fake-turnkey.dev";
import { mailTime, type Mail } from "./mailer";
import { openPasskeyKey, stopChallengeExpiry } from "./passkey-crypto";
import {
  addPasskey,
  checkEmailApproval,
  confirmRecoveryCode,
  currentSignInStep,
  emailTarget,
  finishRecovery,
  finishWithFirstPasskey,
  finishWithPasskey,
  maskEmail,
  MAX_PASSKEY_TRIES,
  notifyStopped,
  passkeyList,
  PasskeyFlowError,
  removePasskey,
  requestRecoveryCode,
  settingsOptions,
  startSignInStep,
  stopFromPage,
  stopFromSettings,
  stopPageOptions,
  type PasskeyFlowDependencies,
} from "./passkey-flows";
import { TEST_APP_ORIGIN } from "./test-env";
import { emailCodeHash } from "./onboarding";
import { newRecoveryCode, recoveryCodeHash } from "./pending-sign-in";
import { pkcePair, testSessionKey, type TestSessionKey } from "./test-turnkey";
import { memberWalletDetails } from "./wallets";
import { beginXSignIn } from "./x-sign-in";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_passkey_flows";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;
const ORIGIN = "http://localhost:3002";
const CODE = "48151623";
const WRONG_CODE = "00000000";
const DAY = 24 * 60 * 60_000;
/** A lost passkey's replacement waits this long. */
const WEEK = 7 * DAY;
/** Past a passkey's hold: 6 days after it was added, which is at least a moment after the passkey before it. */
const PAST_HOLD = PASSKEY_HOLD_MS + 1_000;

/** The mails a member gets about their passkeys, by subject. */
const SUBJECT = {
  code: "Your Bench code to replace a lost passkey",
  requested: "A new passkey was requested for your Bench account",
  stopped: "The new passkey for your Bench account was stopped",
  added: "A passkey was added to your Bench account",
  removed: "A passkey was removed from your Bench account",
  paused: "Replacing a passkey on your Bench account is paused",
};

/** The refusal a call ends in; any other end fails the test. */
async function refusalOf(promise: Promise<unknown>): Promise<PasskeyFlowError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PasskeyFlowError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** A refusal's code; any other error answers its own text, so the comparison with a code shows it. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof PasskeyFlowError ? error.code : String(error);
  }
  throw new Error("expected a refusal");
}

/** How calls made at once ended, sorted: "done", a refusal's code, or any other error's message. */
function outcomes(results: PromiseSettledResult<unknown>[]): string[] {
  return results
    .map((result) =>
      result.status === "fulfilled"
        ? "done"
        : result.reason instanceof PasskeyFlowError
          ? result.reason.code
          : String(result.reason)
    )
    .sort();
}

/** A challenge nobody made: 32 random bytes. */
const strayChallenge = () => ({ challenge: base64url(randomBytes(32)) });

describe("an address as a step shows it", () => {
  test("the first letters of the name and the domain, and the domain's ending", () => {
    expect(maskEmail("erik@gmail.com")).toBe("e•••@g•••.com");
    expect(maskEmail("lena@example.com")).toBe("l•••@e•••.com");
    expect(maskEmail("anna.maria@mail.example.co.uk")).toBe("a•••@m•••.uk");
  });

  test("never the name's length, nor the domain", () => {
    expect(maskEmail("e@gmail.com")).toBe(maskEmail("erik.the.red@gmail.com"));
    expect(maskEmail("erik@gmail.com")).toBe(maskEmail("erik@gmx.com"));
    expect(maskEmail("erik@gmail.com")).toBe(maskEmail("erik@googlemail.com"));
  });

  test("whole characters, even where the address starts with an emoji", () => {
    expect(maskEmail("😀x@😀mail.com")).toBe("😀•••@😀•••.com");
  });

  test("odd addresses answer something sensible", () => {
    // No @, or nothing before or after it: nothing to show.
    for (const address of ["", "erik", "@gmail.com", "erik@"])
      expect(maskEmail(address)).toBe("your email");
    // A domain without a dot, or one that ends in it: no ending to show.
    expect(maskEmail("erik@localhost")).toBe("e•••@l•••");
    expect(maskEmail("erik@gmail.")).toBe("e•••@g•••");
    // The last @ is the one before the domain.
    expect(maskEmail("erik@home@gmail.com")).toBe("e•••@g•••.com");
  });
});

run(
  "sign-in passkeys against Postgres and the fake Turnkey organization",
  () => {
    let admin: postgres.Sql;
    let client: postgres.Sql;
    /** A connection of the test's own, to hold a lock while flows run into it. */
    let locker: postgres.Sql;
    let database: Database;
    const turnkey = fakeTurnkeyServer();
    let clock = new Date("2026-12-01T12:00:00Z");
    /** Bench's clock and the fake Turnkey's are one: the system's, set by the test. */
    const setClock = (at: Date) => {
      clock = at;
      setSystemTime(at);
    };
    const later = (ms: number) => setClock(new Date(clock.getTime() + ms));
    let mails: Mail[] = [];
    let mailWorks = true;
    /** A subject: the server stops right before a mail of it would go out (`send` throws). */
    let crashBefore: string | null = null;
    let pending: Promise<unknown>[] = [];

    const deps = (): PasskeyFlowDependencies => ({
      database,
      turnkey,
      async send(mail) {
        if (mail.subject === crashBefore)
          throw new Error("the server stopped before the mail went out");
        if (!mailWorks) return false;
        mails.push(mail);
        return true;
      },
      later(task) {
        pending.push(task());
      },
      allowCodeMail: () => true,
      newCode: () => CODE,
      now: () => clock,
      rpId: "localhost",
      origin: ORIGIN,
      appUrl: TEST_APP_ORIGIN,
    });
    const settled = async () => {
      await Promise.all(pending);
      pending = [];
    };
    const subjects = () => mails.map((mail) => mail.subject);

    /**
     * One X sign-in in a browser with a new session key: up to the passkey's
     * step. `replaces`: the step this browser's cookie named until now.
     */
    async function xStep(handle: string, replaces?: string) {
      const key = testSessionKey();
      const pkce = pkcePair();
      const start = await beginXSignIn(
        turnkey,
        {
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
        { database }
      );
      const started = await startSignInStep(
        deps(),
        start,
        key.publicKey,
        replaces
      );
      return { key, start, ...started };
    }

    /** X's step for a member who has a passkey. */
    async function passkeyStep(handle: string) {
      const step = await xStep(handle);
      if (step.step.step !== "passkey")
        throw new Error("expected the passkey step");
      return { ...step, step: step.step };
    }

    /** X's step for a member who never had a passkey. */
    async function createStep(handle: string) {
      const step = await xStep(handle);
      if (step.step.step !== "create")
        throw new Error("expected a first passkey");
      return { ...step, step: step.step };
    }

    const assertionFor = async (
      credential: SoftwareCredential,
      options: Pick<AssertionOptionsJSON, "challenge">
    ) =>
      toAssertionJSON({
        credentialId: credential.credentialId,
        ...(await credential.assert(fromBase64url(options.challenge))),
      });

    /** An answer that names `named`'s passkey but is signed by `signer`'s key. */
    const forgedAssertion = async (
      named: SoftwareCredential,
      signer: SoftwareCredential,
      options: Pick<AssertionOptionsJSON, "challenge">
    ) =>
      toAssertionJSON({
        credentialId: named.credentialId,
        ...(await signer.assert(fromBase64url(options.challenge))),
      });

    const attestationFor = async (
      credential: SoftwareCredential,
      options: Pick<CreationOptionsJSON, "challenge">
    ) =>
      toAttestationJSON({
        credentialId: credential.credentialId,
        ...(await credential.attest(fromBase64url(options.challenge))),
      });

    /** Whether the browser's key can make a stamped request to the member's Turnkey organization. */
    async function canStamp(key: TestSessionKey, userId: string) {
      const wallet = await memberWalletDetails(userId, database);
      const body = JSON.stringify({
        organizationId: wallet!.turnkeySubOrganizationId,
      });
      const response = await handleFakeTurnkeyRequest(
        "public/v1/query/list_wallets",
        new Request(
          `${TEST_APP_ORIGIN}/api/dev/turnkey/public/v1/query/list_wallets`,
          {
            method: "POST",
            headers: { "x-stamp": key.stamp(body) },
            body,
          }
        )
      );
      return response.ok;
    }

    /** A member who signed up and made their first passkey. */
    async function memberWithPasskey(handle: string) {
      const credential = await createSoftwareCredential(ORIGIN);
      const first = await createStep(handle);
      const signedIn = await finishWithFirstPasskey(deps(), first.token, {
        attestation: await attestationFor(credential, first.step.options),
        publicKey: first.key.publicKey,
      });
      await settled();
      mails = [];
      return { credential, userId: signedIn.userId };
    }

    /** Signs in with a passkey: X, then the passkey step answered. */
    async function signIn(handle: string, credential: SoftwareCredential) {
      const step = await passkeyStep(handle);
      return {
        step,
        result: finishWithPasskey(deps(), step.token, {
          assertion: await assertionFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        }),
      };
    }

    async function confirmEmail(userId: string, email: string) {
      await database
        .update(users)
        .set({ email, emailVerifiedAt: clock })
        .where(eq(users.id, userId));
    }

    async function stored(userId: string) {
      return database
        .select()
        .from(passkeys)
        .where(eq(passkeys.userId, userId));
    }

    /** The states of the member's passkeys, sorted. */
    async function states(userId: string) {
      return (await stored(userId)).map((row) => row.state).sort();
    }

    /** The member's passkey row for a credential. */
    async function rowOf(userId: string, credential: SoftwareCredential) {
      const id = base64url(credential.credentialId);
      const row = (await stored(userId)).find((r) => r.credentialId === id);
      if (!row) throw new Error("no such passkey");
      return row;
    }

    /** The member's one replacement row. */
    async function pendingRowOf(userId: string) {
      const rows = (await stored(userId)).filter((r) => r.state === "pending");
      if (rows.length !== 1) throw new Error("one replacement row expected");
      return rows[0];
    }

    /**
     * A lost-passkey request, for a member with a passkey and a confirmed
     * address: X, a code, the code, then the new passkey (`fresh`).
     */
    async function requestReplacement(
      handle: string,
      fresh?: SoftwareCredential
    ) {
      const step = await passkeyStep(handle);
      const asked = await requestRecoveryCode(deps(), step.token);
      expect(asked.step).toBe("recovery_code");
      expect(mails.at(-1)?.text).toContain(CODE);
      expect(mails.at(-1)?.subject).not.toContain(CODE);
      const confirmed = await confirmRecoveryCode(deps(), step.token, CODE);
      if (confirmed.step !== "recovery_passkey")
        throw new Error("recovery_passkey expected");
      const credential = fresh ?? (await createSoftwareCredential(ORIGIN));
      const done = await finishRecovery(deps(), step.token, {
        attestation: await attestationFor(credential, confirmed.options),
      });
      await settled();
      return { step, confirmed, fresh: credential, done };
    }

    /** A member whose replacement waits: their passkey in use is `credential`, the new one `fresh`. */
    async function requested(handle = "lena") {
      const member = await memberWithPasskey(handle);
      await confirmEmail(member.userId, `${handle}@example.com`);
      return { ...member, ...(await requestReplacement(handle)) };
    }

    /** Enters `count` wrong codes on one new step: five a code, the next code a minute later. */
    async function enterWrongCodes(handle: string, count: number) {
      const step = await passkeyStep(handle);
      for (let entered = 0; entered < count; later(61_000)) {
        await requestRecoveryCode(deps(), step.token);
        for (let i = 0; i < 5 && entered < count; i++, entered++)
          expect(
            await refusal(confirmRecoveryCode(deps(), step.token, WRONG_CODE))
          ).toBe("code_wrong");
      }
    }

    /** Settings' options for an add. */
    async function addOptions(userId: string) {
      const options = await settingsOptions(deps(), userId, { purpose: "add" });
      if (options.purpose !== "add") throw new Error("add expected");
      return options;
    }

    /** Settings' options for a removal, a stop or an email change. */
    async function approvalOptions(
      userId: string,
      request: Exclude<PasskeyOptionsRequest, { purpose: "add" }>
    ) {
      const options = await settingsOptions(deps(), userId, request);
      if (options.purpose === "add") throw new Error("assertion expected");
      return options.options;
    }

    /** An add's approval: `by` signs exactly `added`, over the add's challenge. */
    async function addApproval(
      by: SoftwareCredential,
      creation: Pick<CreationOptionsJSON, "challenge">,
      added: SoftwareCredential
    ) {
      return toAssertionJSON({
        credentialId: by.credentialId,
        ...(await by.assert(
          addApprovalChallenge({
            creationChallenge: fromBase64url(creation.challenge),
            credentialId: added.credentialId,
            publicKey: added.publicKey,
          })
        )),
      });
    }

    /** A new passkey added in Settings, approved by `by`. */
    async function addNew(userId: string, by: SoftwareCredential) {
      const options = await addOptions(userId);
      const added = await createSoftwareCredential(ORIGIN);
      const list = await addPasskey(deps(), userId, {
        attestation: await attestationFor(added, options.creation),
        approval: await addApproval(by, options.creation, added),
      });
      return { added, list };
    }

    /** Removes the member's passkey `target` in Settings, approved by `by`. */
    async function remove(
      userId: string,
      target: SoftwareCredential,
      by: SoftwareCredential,
      keepSessionId: string | null = null
    ) {
      const passkeyId = (await rowOf(userId, target)).id;
      const options = await approvalOptions(userId, {
        purpose: "remove",
        passkeyId,
      });
      return removePasskey(deps(), userId, {
        passkeyId,
        approval: await assertionFor(by, options),
        keepSessionId,
      });
    }

    /** An email change's approval check, in a transaction of its own. */
    const approveEmail = (
      userId: string,
      approval: AssertionJSON | null,
      email = "new@example.com"
    ) =>
      database.transaction((tx) =>
        checkEmailApproval(deps(), tx, userId, approval, email)
      );

    /** A challenge row put in directly: one handed out before a rule, say. */
    async function storedChallenge(
      userId: string,
      purpose: "add" | "email",
      email?: string
    ) {
      const { challenge } = strayChallenge();
      await database.insert(webauthnChallenges).values({
        challenge,
        userId,
        purpose,
        target: email ? emailTarget(email) : null,
        expiresAt: new Date(clock.getTime() + 60_000),
        createdAt: clock,
      });
      return { challenge };
    }

    // ---- calls at once: a lock of the test's own lets them overlap for sure

    /** How many of the test database's connections wait for a lock now. */
    async function waitingForLocks(): Promise<number> {
      const [row] = await admin<{ waiting: number }[]>`
        select count(*)::int as waiting from pg_stat_activity
        where datname = ${DATABASE_NAME} and wait_event_type = 'Lock'`;
      return row.waiting;
    }

    /**
     * Runs `calls` at once, for sure: a transaction of the test holds `lock`
     * until every call waits for a lock or is done, then lets them all go
     * on. So none of them gets past the lock before the others have read
     * what they read up to it, whatever order they run in.
     */
    async function atOnce<T>(
      lock: (tx: postgres.TransactionSql) => Promise<unknown>,
      calls: Array<() => Promise<T>>
    ): Promise<PromiseSettledResult<T>[]> {
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = () => {};
      const isHeld = new Promise<void>((resolve) => {
        held = resolve;
      });
      const holder = locker.begin(async (tx) => {
        await lock(tx);
        held();
        await released;
      });
      await Promise.race([isHeld, holder]);
      let done = 0;
      const results = Promise.allSettled(
        calls.map((call) =>
          call().finally(() => {
            done += 1;
          })
        )
      );
      try {
        for (
          let polls = 0;
          done + (await waitingForLocks()) < calls.length;
          polls++
        ) {
          if (polls === 2000)
            throw new Error("the calls didn't all come to the lock");
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        release();
        await holder;
      }
      return results;
    }

    /** Holds back every insert, update and delete of a table; reads, `for update` ones too, go on. */
    const lockTable =
      (table: "passkeys" | "pending_sign_ins" | "recovery_code_events") =>
      (tx: postgres.TransactionSql) =>
        tx.unsafe(`lock table ${table} in share mode`);

    /** Takes the member's lock, the one Bench's flows take (passkey-store.ts: lockMember). */
    const memberLock = (userId: string) => (tx: postgres.TransactionSql) =>
      tx`select pg_advisory_xact_lock(hashtextextended(${`passkeys:${userId}`}, 0))`;

    beforeAll(async () => {
      admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
      await admin
        .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
        .simple();
      await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
      const url = new URL(ADMIN_URL!);
      url.pathname = `/${DATABASE_NAME}`;
      client = postgres(url.toString(), { max: 10, onnotice: () => {} });
      locker = postgres(url.toString(), { max: 1, onnotice: () => {} });
      database = drizzle(client);
      await migrate(database, { migrationsFolder: MIGRATIONS });
    }, 60_000);

    beforeEach(async () => {
      resetFakeTurnkey();
      setClock(new Date("2026-12-01T12:00:00Z"));
      mails = [];
      mailWorks = true;
      crashBefore = null;
      pending = [];
      await database.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`truncate table passkeys, pending_sign_ins, webauthn_challenges, recovery_code_events, sessions, wallet_claims, users restart identity cascade`
        );
      });
    });

    afterAll(async () => {
      setSystemTime();
      await client?.end();
      await locker?.end();
      await admin
        ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
        .simple();
      await admin?.end();
    });

    // ---- the first passkey ------------------------------------------------------------------------

    describe("a member who never had a passkey", () => {
      test("is asked for a first one after X, and X alone opens no session", async () => {
        const step = await xStep("lena");
        expect(step.step.step).toBe("create");
        // The browser's key isn't registered: nothing can be signed yet.
        expect(await canStamp(step.key, step.start.userId)).toBe(false);
        const [row] = await database
          .select({
            lastLoginAt: users.lastLoginAt,
            createdAt: users.createdAt,
          })
          .from(users)
          .where(eq(users.id, step.start.userId));
        expect(row.lastLoginAt.getTime()).toBeLessThanOrEqual(
          row.createdAt.getTime() + 1000
        );
      });

      test("makes it: the session opens, and the passkey is stored sealed", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        const signedIn = await finishWithFirstPasskey(deps(), step.token, {
          attestation: await attestationFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        });
        expect(signedIn.sessionJwt).toEqual(expect.any(String));
        expect(await canStamp(step.key, signedIn.userId)).toBe(true);
        const [row] = await stored(signedIn.userId);
        expect(row.state).toBe("active");
        // Neither the key itself nor its usual spellings are in the column.
        for (const spelling of [
          bytesToHex(credential.publicKey),
          Buffer.from(credential.publicKey).toString("base64url"),
          Buffer.from(credential.publicKey).toString("base64"),
        ])
          expect(row.keyCiphertext).not.toContain(spelling);
        expect(
          openPasskeyKey(signedIn.userId, row.credentialId, row.keyCiphertext)
        ).toEqual(credential.publicKey);
        // The step is taken: the same answer doesn't work twice.
        expect(
          await refusal(
            finishWithFirstPasskey(deps(), step.token, {
              attestation: await attestationFor(credential, step.step.options),
              publicKey: step.key.publicKey,
            })
          )
        ).toBe("step_expired");
      });

      test("two first passkeys at once: one is kept, the other step is refused", async () => {
        const a = await createStep("lena");
        const b = await createStep("lena");
        // Both answers are made before either is sent.
        const answerA = {
          attestation: await attestationFor(
            await createSoftwareCredential(ORIGIN),
            a.step.options
          ),
          publicKey: a.key.publicKey,
        };
        const answerB = {
          attestation: await attestationFor(
            await createSoftwareCredential(ORIGIN),
            b.step.options
          ),
          publicKey: b.key.publicKey,
        };
        // Neither can store its passkey before both have looked at the member's (or wait for the member's lock).
        const results = await atOnce(lockTable("passkeys"), [
          () => finishWithFirstPasskey(deps(), a.token, answerA),
          () => finishWithFirstPasskey(deps(), b.token, answerB),
        ]);
        expect(outcomes(results)).toEqual(["done", "has_passkey"]);
        expect(await stored(a.start.userId)).toHaveLength(1);
      });

      test("one made after the first, on another step, is refused, and that step ends", async () => {
        const a = await createStep("lena");
        const b = await createStep("lena");
        await finishWithFirstPasskey(deps(), a.token, {
          attestation: await attestationFor(
            await createSoftwareCredential(ORIGIN),
            a.step.options
          ),
          publicKey: a.key.publicKey,
        });
        expect(
          await refusal(
            finishWithFirstPasskey(deps(), b.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                b.step.options
              ),
              publicKey: b.key.publicKey,
            })
          )
        ).toBe("has_passkey");
        expect(await stored(a.start.userId)).toHaveLength(1);
        expect(await refusal(currentSignInStep(deps(), b.token))).toBe(
          "step_expired"
        );
      });

      test("a step's answer is checked against the browser it began in", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        expect(
          await refusal(
            finishWithFirstPasskey(deps(), step.token, {
              attestation: await attestationFor(credential, step.step.options),
              publicKey: testSessionKey().publicKey,
            })
          )
        ).toBe("forbidden");
      });

      test("a first passkey made over another step's challenge is refused; over its own it works", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        const other = await createStep("lena");
        expect(
          await refusal(
            finishWithFirstPasskey(deps(), step.token, {
              attestation: await attestationFor(credential, other.step.options),
              publicKey: step.key.publicKey,
            })
          )
        ).toBe("passkey_refused");
        expect(await stored(step.start.userId)).toHaveLength(0);
        await finishWithFirstPasskey(deps(), step.token, {
          attestation: await attestationFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        });
        expect(await stored(step.start.userId)).toHaveLength(1);
      });

      test("refused first passkeys are counted: the fifth ends the step", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        const refused = async () =>
          refusal(
            finishWithFirstPasskey(deps(), step.token, {
              attestation: await attestationFor(credential, strayChallenge()),
              publicKey: step.key.publicKey,
            })
          );
        for (let attempt = 1; attempt < MAX_PASSKEY_TRIES; attempt++)
          expect(await refused()).toBe("passkey_refused");
        expect(await refused()).toBe("too_many_tries");
        expect(
          await refusal(
            finishWithFirstPasskey(deps(), step.token, {
              attestation: await attestationFor(credential, step.step.options),
              publicKey: step.key.publicKey,
            })
          )
        ).toBe("step_expired");
        expect(await stored(step.start.userId)).toHaveLength(0);
      });
    });

    // ---- signing in with a passkey ----------------------------------------------------------------

    describe("a member with a passkey", () => {
      test("is asked for it after X, and nothing opens before it is checked", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const step = await xStep("lena");
        expect(step.step.step).toBe("passkey");
        if (step.step.step !== "passkey") return;
        expect(step.step.options.allowCredentials.map((d) => d.id)).toEqual([
          (await stored(userId))[0].credentialId,
        ]);
        expect(await canStamp(step.key, userId)).toBe(false);
        const signedIn = await finishWithPasskey(deps(), step.token, {
          assertion: await assertionFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        });
        expect(signedIn.userId).toBe(userId);
        expect(await canStamp(step.key, userId)).toBe(true);
      });

      test("the sign-in takes the step: the same answer again is refused", async () => {
        const { credential } = await memberWithPasskey("lena");
        const step = await passkeyStep("lena");
        const answer = {
          assertion: await assertionFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        };
        await finishWithPasskey(deps(), step.token, answer);
        expect(
          await refusal(finishWithPasskey(deps(), step.token, answer))
        ).toBe("step_expired");
      });

      test("an answer sent with another browser's key is refused, and the step stays for its own", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const step = await passkeyStep("lena");
        const assertion = await assertionFor(credential, step.step.options);
        const other = testSessionKey();
        expect(
          await refusal(
            finishWithPasskey(deps(), step.token, {
              assertion,
              publicKey: other.publicKey,
            })
          )
        ).toBe("forbidden");
        expect(await canStamp(other, userId)).toBe(false);
        const signedIn = await finishWithPasskey(deps(), step.token, {
          assertion,
          publicKey: step.key.publicKey,
        });
        expect(signedIn.userId).toBe(userId);
      });

      test("a sign-in writes down when the passkey was last used", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        expect((await stored(userId))[0].lastUsedAt).toBeNull();
        later(60 * 60_000);
        await (
          await signIn("lena", credential)
        ).result;
        expect((await stored(userId))[0].lastUsedAt).toEqual(clock);
        expect((await passkeyList(deps(), userId)).passkeys[0].lastUsedAt).toBe(
          clock.toISOString()
        );
      });

      test("a passkey step can't make a first passkey", async () => {
        const { userId } = await memberWithPasskey("lena");
        const step = await passkeyStep("lena");
        expect(
          await refusal(
            finishWithFirstPasskey(deps(), step.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                step.step.options
              ),
              publicKey: step.key.publicKey,
            })
          )
        ).toBe("step_expired");
        expect(await stored(userId)).toHaveLength(1);
        expect(await canStamp(step.key, userId)).toBe(false);
      });

      test("another passkey, even of the attacker's own Bench account, is refused; enough of them end the step", async () => {
        const { userId } = await memberWithPasskey("lena");
        const attacker = await memberWithPasskey("mallory");
        const step = await xStep("lena");
        if (step.step.step !== "passkey") throw new Error("passkey expected");
        for (let attempt = 1; attempt < MAX_PASSKEY_TRIES; attempt++) {
          expect(
            await refusal(
              finishWithPasskey(deps(), step.token, {
                assertion: await assertionFor(
                  attacker.credential,
                  step.step.options
                ),
                publicKey: step.key.publicKey,
              })
            )
          ).toBe("wrong_passkey");
        }
        expect(
          await refusal(
            finishWithPasskey(deps(), step.token, {
              assertion: await assertionFor(
                attacker.credential,
                step.step.options
              ),
              publicKey: step.key.publicKey,
            })
          )
        ).toBe("too_many_tries");
        expect(await refusal(currentSignInStep(deps(), step.token))).toBe(
          "step_expired"
        );
        expect(await canStamp(step.key, userId)).toBe(false);
      });

      test("an answer over another challenge is refused", async () => {
        const { credential } = await memberWithPasskey("lena");
        const step = await xStep("lena");
        if (step.step.step !== "passkey") throw new Error("passkey expected");
        const other = await xStep("lena");
        if (other.step.step !== "passkey") throw new Error("passkey expected");
        expect(
          await refusal(
            finishWithPasskey(deps(), step.token, {
              assertion: await assertionFor(credential, other.step.options),
              publicKey: step.key.publicKey,
            })
          )
        ).toBe("wrong_passkey");
      });

      test("a step can be read again after a reload", async () => {
        await memberWithPasskey("lena");
        const step = await xStep("lena");
        const again = await currentSignInStep(deps(), step.token);
        expect(again).toEqual(step.step);
      });
    });

    // ---- a lost passkey ---------------------------------------------------------------------------

    describe("a member who lost every passkey", () => {
      test("gets a new passkey that waits 7 days, and no session; a mail says when it works", async () => {
        const { step, done, userId } = await requested();
        expect(new Date(done.activatesAt).getTime()).toBe(
          clock.getTime() + REPLACEMENT_DELAY_MS
        );
        expect(await canStamp(step.key, userId)).toBe(false);
        expect(mails.at(-1)?.subject).toBe(SUBJECT.requested);
        expect(mails.at(-1)?.text).toContain("/passkey/stop");
        expect(await states(userId)).toEqual(["active", "pending"]);
        // Its mail went out, so it is announced: it waits, and will take effect.
        expect((await pendingRowOf(userId)).announcedAt).toEqual(clock);
      });

      test("until then the old passkey signs in and shows the request; the new one doesn't sign in", async () => {
        const { credential, fresh } = await requested();
        const old = await signIn("lena", credential);
        const signedIn = await old.result;
        expect(signedIn.replacement?.activatesAt).toEqual(expect.any(String));
        const early = await signIn("lena", fresh);
        expect(await refusal(early.result)).toBe("wrong_passkey");
      });

      test("after 7 days the new passkey alone signs in, the old one is replaced and old sessions end", async () => {
        const { credential, fresh, userId } = await requested();
        await (
          await signIn("lena", credential)
        ).result;
        expect(
          await database
            .select()
            .from(sessions)
            .where(eq(sessions.userId, userId))
        ).toHaveLength(0);
        await database.insert(sessions).values({
          id: "old-session",
          userId,
          expiresAt: new Date(clock.getTime() + 30 * 86_400_000),
        });
        setClock(new Date(clock.getTime() + REPLACEMENT_DELAY_MS + 1000));
        expect(await refusal((await signIn("lena", credential)).result)).toBe(
          "wrong_passkey"
        );
        const signedIn = await (await signIn("lena", fresh)).result;
        expect(signedIn.replacement).toBeNull();
        expect((await stored(userId)).map((r) => r.state).sort()).toEqual([
          "active",
          "replaced",
        ]);
        // Writing the replacement down ended the sessions the old passkey opened.
        expect(
          await database
            .select()
            .from(sessions)
            .where(eq(sessions.id, "old-session"))
        ).toHaveLength(0);
      });

      test("X and the code never open a session, and the step can't turn back", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await xStep("lena");
        await requestRecoveryCode(deps(), step.token);
        if (step.step.step !== "passkey") throw new Error("passkey expected");
        expect(
          await refusal(
            finishWithPasskey(deps(), step.token, {
              assertion: await assertionFor(
                member.credential,
                step.step.options
              ),
              publicKey: step.key.publicKey,
            })
          )
        ).toBe("step_expired");
        expect(await canStamp(step.key, member.userId)).toBe(false);
      });

      test("X alone never asks for the new passkey: the code must be confirmed first", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        // Until the code is confirmed, the step's challenge is the one X's step showed.
        expect(
          await refusal(
            finishRecovery(deps(), step.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                step.step.options
              ),
            })
          )
        ).toBe("step_expired");
        expect(await states(member.userId)).toEqual(["active"]);
      });

      test("a first passkey's step can't ask for a code", async () => {
        const step = await createStep("lena");
        await confirmEmail(step.start.userId, "lena@example.com");
        expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
          "bad_request"
        );
        expect(mails).toEqual([]);
        expect(
          (
            await finishWithFirstPasskey(deps(), step.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                step.step.options
              ),
              publicKey: step.key.publicKey,
            })
          ).userId
        ).toBe(step.start.userId);
      });

      test("the code is eight digits; the step keeps its keyed hash, never the code or its SHA-256", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        const plain = createHash("sha256").update(CODE).digest("hex");
        const [row] = await database
          .select({
            id: pendingSignIns.id,
            userId: pendingSignIns.userId,
            codeHash: pendingSignIns.codeHash,
          })
          .from(pendingSignIns)
          .where(eq(pendingSignIns.userId, member.userId));
        expect(row.codeHash).toBe(recoveryCodeHash(row, CODE));
        expect(row.codeHash).toStartWith("k1.");
        expect(row.codeHash).not.toContain(CODE);
        expect(row.codeHash).not.toContain(plain);
        // Not the hash an email code of the same digits would have.
        expect(row.codeHash).not.toBe(emailCodeHash(member.userId, CODE));
        // A step whose hash is the code's plain SHA-256 isn't the code's.
        await database
          .update(pendingSignIns)
          .set({ codeHash: plain })
          .where(eq(pendingSignIns.userId, member.userId));
        expect(
          await refusal(confirmRecoveryCode(deps(), step.token, CODE))
        ).toBe("code_wrong");
        // A code that isn't eight digits is never kept or mailed.
        later(61_000);
        const sent = mails.length;
        expect(
          await refusal(
            requestRecoveryCode(
              { ...deps(), newCode: () => "481516" },
              step.token
            )
          )
        ).toContain("eight digits");
        expect(mails).toHaveLength(sent);
      });

      test("a code's hash is bound to its step and its member: one code, another hash on every step; a hash copied onto another step, or a step moved to another member, takes no code (the passkey review's finding 8)", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const other = await memberWithPasskey("mallory");
        const stepId = (token: string) =>
          createHash("sha256").update(token).digest("hex");
        const codeHashOf = async (token: string) =>
          (
            await database
              .select({ codeHash: pendingSignIns.codeHash })
              .from(pendingSignIns)
              .where(eq(pendingSignIns.id, stepId(token)))
          )[0].codeHash;
        // Two of the member's steps, mailed the same code: two hashes.
        const first = await passkeyStep("lena");
        await requestRecoveryCode(deps(), first.token);
        const second = await passkeyStep("lena");
        await requestRecoveryCode(deps(), second.token);
        expect(await codeHashOf(first.token)).not.toBe(
          await codeHashOf(second.token)
        );
        // A third step, mailed another code: the first step's hash, whose code is known, copied
        // onto it doesn't take that code.
        const third = await passkeyStep("lena");
        await requestRecoveryCode(
          { ...deps(), newCode: () => "27182818" },
          third.token
        );
        await database
          .update(pendingSignIns)
          .set({ codeHash: await codeHashOf(first.token) })
          .where(eq(pendingSignIns.id, stepId(third.token)));
        expect(
          await refusal(confirmRecoveryCode(deps(), third.token, CODE))
        ).toBe("code_wrong");
        // The second step moved to another member (the database refuses the update, so taken out
        // and written again with their id): its own code is no code of theirs.
        const [moved] = await database
          .select()
          .from(pendingSignIns)
          .where(eq(pendingSignIns.id, stepId(second.token)));
        await database
          .delete(pendingSignIns)
          .where(eq(pendingSignIns.id, moved.id));
        await database
          .insert(pendingSignIns)
          .values({ ...moved, userId: other.userId });
        expect(
          await refusal(confirmRecoveryCode(deps(), second.token, CODE))
        ).toBe("code_wrong");
        // The first step, as it was mailed, takes its code.
        expect(
          (await confirmRecoveryCode(deps(), first.token, CODE)).step
        ).toBe("recovery_passkey");
      });

      test("new codes are eight digits, from the whole range, leading zeros kept", () => {
        const codes = Array.from({ length: 2_000 }, () => newRecoveryCode());
        for (const code of codes) expect(code).toMatch(/^[0-9]{8}$/);
        expect(codes.some((code) => code.startsWith("0"))).toBe(true);
        const numbers = codes.map(Number);
        expect(Math.min(...numbers)).toBeLessThan(10_000_000);
        expect(Math.max(...numbers)).toBeGreaterThan(90_000_000);
        expect(new Set(codes).size).toBeGreaterThan(1_990);
      });

      test("once the code is confirmed, the step can't ask for another", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        await confirmRecoveryCode(deps(), step.token, CODE);
        later(61_000);
        expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
          "step_expired"
        );
        expect(subjects()).toEqual([SUBJECT.code]);
        expect((await currentSignInStep(deps(), step.token)).step).toBe(
          "recovery_passkey"
        );
      });

      test("a wrong code is refused and counted; a new code waits a minute; three a day", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const firstAt = clock.getTime();
        const step = await xStep("lena");
        await requestRecoveryCode(deps(), step.token);
        expect(
          await refusal(confirmRecoveryCode(deps(), step.token, WRONG_CODE))
        ).toBe("code_wrong");
        const wait = await refusalOf(requestRecoveryCode(deps(), step.token));
        expect(wait.code).toBe("code_limit");
        expect(wait.retryAfterSeconds).toBe(60);
        for (let i = 0; i < 2; i++) {
          later(61_000);
          const again = await xStep("lena");
          await requestRecoveryCode(deps(), again.token);
        }
        later(61_000);
        const fourth = await xStep("lena");
        // The fourth waits until the first is a day old.
        const limit = await refusalOf(
          requestRecoveryCode(deps(), fourth.token)
        );
        expect(limit.code).toBe("code_limit");
        expect(limit.retryAfterSeconds).toBe(
          (firstAt + DAY - clock.getTime()) / 1000
        );
      });

      test("a code whose mail doesn't go out isn't counted against the day's three", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        mailWorks = false;
        for (let i = 0; i < 3; i++) {
          const step = await passkeyStep("lena");
          expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
            "mail_unavailable"
          );
        }
        mailWorks = true;
        for (let i = 0; i < 3; i++) {
          const step = await passkeyStep("lena");
          expect((await requestRecoveryCode(deps(), step.token)).step).toBe(
            "recovery_code"
          );
        }
        const fourth = await passkeyStep("lena");
        expect(await refusal(requestRecoveryCode(deps(), fourth.token))).toBe(
          "code_limit"
        );
      });

      test("five wrong codes end a code: even the right one is refused after them; a new code works", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        for (let i = 0; i < 5; i++)
          expect(
            await refusal(confirmRecoveryCode(deps(), step.token, WRONG_CODE))
          ).toBe("code_wrong");
        expect(
          await refusal(confirmRecoveryCode(deps(), step.token, CODE))
        ).toBe("code_expired");
        later(61_000);
        await requestRecoveryCode(deps(), step.token);
        expect((await confirmRecoveryCode(deps(), step.token, CODE)).step).toBe(
          "recovery_passkey"
        );
      });

      test("a code lasts ten minutes, even on a step that lasts longer (made by a server whose clock runs ahead)", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const sentAt = clock.getTime();
        setClock(new Date(sentAt + 2 * 60_000));
        const step = await passkeyStep("lena");
        setClock(new Date(sentAt));
        await requestRecoveryCode(deps(), step.token);
        setClock(new Date(sentAt + 10 * 60_000));
        expect(
          await refusal(confirmRecoveryCode(deps(), step.token, CODE))
        ).toBe("code_expired");
        expect((await currentSignInStep(deps(), step.token)).step).toBe(
          "recovery_code"
        );
      });

      test("wrong codes count in their own step only: someone else's never refuse the member's right code, nor pause the codes (T7)", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        // Whoever else holds the X account: two steps, five wrong codes each.
        for (const step of [
          await passkeyStep("lena"),
          await passkeyStep("lena"),
        ]) {
          await requestRecoveryCode(deps(), step.token);
          for (let i = 0; i < 5; i++)
            expect(
              await refusal(confirmRecoveryCode(deps(), step.token, WRONG_CODE))
            ).toBe("code_wrong");
          // Its own code is spent: even the right one is refused there.
          expect(
            await refusal(confirmRecoveryCode(deps(), step.token, CODE))
          ).toBe("code_expired");
        }
        await settled();
        mails = [];
        // The member's own step: the day's third code, and the right one is taken.
        const own = await passkeyStep("lena");
        await requestRecoveryCode(deps(), own.token);
        expect((await confirmRecoveryCode(deps(), own.token, CODE)).step).toBe(
          "recovery_passkey"
        );
        await settled();
        // Nobody is told of a pause: there is none.
        expect(subjects()).toEqual([SUBJECT.code]);
        // Nothing of wrong codes is kept for the member: only the codes sent.
        const kinds = await database
          .select({ kind: recoveryCodeEvents.kind })
          .from(recoveryCodeEvents)
          .where(eq(recoveryCodeEvents.userId, member.userId));
        expect(kinds.map((row) => row.kind)).toEqual(["sent", "sent", "sent"]);
      });

      test("a week of wrong codes on other steps pauses nothing: only the day's three codes do", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        for (let day = 0; day < 7; day++) {
          await enterWrongCodes("lena", 15);
          later(DAY);
        }
        const own = await passkeyStep("lena");
        expect((await requestRecoveryCode(deps(), own.token)).step).toBe(
          "recovery_code"
        );
        expect((await confirmRecoveryCode(deps(), own.token, CODE)).step).toBe(
          "recovery_passkey"
        );
      });

      test("sign-ins in other browsers never end a step whose code was sent (T7)", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const own = await passkeyStep("lena");
        await requestRecoveryCode(deps(), own.token);
        // Whoever else holds the X account signs in again and again, in other browsers.
        for (let i = 0; i < 13; i++) {
          later(1_000);
          await passkeyStep("lena");
        }
        // The code's step stays: the right code moves it on...
        const confirmed = await confirmRecoveryCode(deps(), own.token, CODE);
        if (confirmed.step !== "recovery_passkey")
          throw new Error("recovery_passkey expected");
        // ...and a confirmed one stays through as many more.
        for (let i = 0; i < 13; i++) {
          later(1_000);
          await passkeyStep("lena");
        }
        expect((await currentSignInStep(deps(), own.token)).step).toBe(
          "recovery_passkey"
        );
        // No step was ended to make room: each browser's stays until its 10 minutes are over.
        const live = await database
          .select()
          .from(pendingSignIns)
          .where(eq(pendingSignIns.userId, member.userId));
        expect(live).toHaveLength(1 + 26);
        const done = await finishRecovery(deps(), own.token, {
          attestation: await attestationFor(
            await createSoftwareCredential(ORIGIN),
            confirmed.options
          ),
        });
        expect(done.step).toBe("recovery_requested");
      });

      test("whoever else holds the X account can't end the member's sign-in step with sign-ins of their own, from fresh cookie jars (the passkey review's finding 4)", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        // The member signs in with X: their passkey's step, without a code, waits.
        const own = await passkeyStep("lena");
        // The other holder of the X account: X sign-ins, a second apart, each in a browser with no
        // step cookie, so each is newer than the member's step.
        for (let i = 0; i < 12; i++) {
          later(1_000);
          await passkeyStep("lena");
        }
        // The member's step is there, and their passkey's answer signs them in.
        expect((await currentSignInStep(deps(), own.token)).step).toBe(
          "passkey"
        );
        const signedIn = await finishWithPasskey(deps(), own.token, {
          assertion: await assertionFor(credential, own.step.options),
          publicKey: own.key.publicKey,
        });
        expect(signedIn.userId).toBe(userId);
        // Steps end with their 10 minutes: the next X sign-in takes the expired ones away.
        later(10 * 60_000 + 1_000);
        await passkeyStep("lena");
        expect(
          await database
            .select({ id: pendingSignIns.id })
            .from(pendingSignIns)
            .where(eq(pendingSignIns.userId, userId))
        ).toHaveLength(1);
      });

      test("a new sign-in replaces only the step its own browser held", async () => {
        await memberWithPasskey("lena");
        const first = await passkeyStep("lena");
        const second = await passkeyStep("lena");
        // The first browser signs in again: its cookie named `first`.
        const again = await xStep("lena", first.token);
        expect(await refusal(currentSignInStep(deps(), first.token))).toBe(
          "step_expired"
        );
        expect((await currentSignInStep(deps(), second.token)).step).toBe(
          "passkey"
        );
        expect((await currentSignInStep(deps(), again.token)).step).toBe(
          "passkey"
        );
      });

      test("without a confirmed email there is no way back", async () => {
        await memberWithPasskey("lena");
        const step = await xStep("lena");
        if (step.step.step !== "passkey") throw new Error("passkey expected");
        expect(step.step.recoveryEmail).toBeNull();
        expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
          "no_email"
        );
      });

      test("the new passkey is made over a challenge of its own, not the one X's step showed", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        const confirmed = await confirmRecoveryCode(deps(), step.token, CODE);
        if (confirmed.step !== "recovery_passkey")
          throw new Error("recovery_passkey expected");
        expect(confirmed.options.challenge).not.toBe(
          step.step.options.challenge
        );
        const fresh = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            finishRecovery(deps(), step.token, {
              attestation: await attestationFor(fresh, step.step.options),
            })
          )
        ).toBe("passkey_refused");
        expect(
          (
            await finishRecovery(deps(), step.token, {
              attestation: await attestationFor(fresh, confirmed.options),
            })
          ).step
        ).toBe("recovery_requested");
      });

      test("the request takes the step: another new passkey on it is refused", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const { step, confirmed, fresh } = await requestReplacement("lena");
        expect(
          await refusal(
            finishRecovery(deps(), step.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                confirmed.options
              ),
            })
          )
        ).toBe("step_expired");
        expect(await states(member.userId)).toEqual(["active", "pending"]);
        expect((await pendingRowOf(member.userId)).credentialId).toBe(
          base64url(fresh.credentialId)
        );
      });

      test("asking again replaces the request that waits, and the 7 days start over", async () => {
        const { credential, fresh, userId } = await requested();
        const firstAt = clock.getTime();
        later(60 * 60_000);
        const again = await requestReplacement("lena");
        expect(new Date(again.done.activatesAt).getTime()).toBe(
          clock.getTime() + REPLACEMENT_DELAY_MS
        );
        expect(await states(userId)).toEqual([
          "active",
          "cancelled",
          "pending",
        ]);
        expect((await pendingRowOf(userId)).credentialId).toBe(
          base64url(again.fresh.credentialId)
        );
        expect(
          (await passkeyList(deps(), userId)).replacement?.activatesAt
        ).toBe(again.done.activatesAt);
        // When the first would have taken effect, neither new passkey signs in; the old one does.
        setClock(new Date(firstAt + REPLACEMENT_DELAY_MS + 1000));
        expect(await refusal((await signIn("lena", fresh)).result)).toBe(
          "wrong_passkey"
        );
        expect(await refusal((await signIn("lena", again.fresh)).result)).toBe(
          "wrong_passkey"
        );
        await (
          await signIn("lena", credential)
        ).result;
        // At the second's date it alone signs in; the one stopped before stays as it ended.
        setClock(new Date(new Date(again.done.activatesAt).getTime() + 1000));
        await (
          await signIn("lena", again.fresh)
        ).result;
        expect(await states(userId)).toEqual([
          "active",
          "cancelled",
          "replaced",
        ]);
      });

      test("if the warning mail can't go out, the new passkey is taken back", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await xStep("lena");
        await requestRecoveryCode(deps(), step.token);
        const confirmed = await confirmRecoveryCode(deps(), step.token, CODE);
        if (confirmed.step !== "recovery_passkey")
          throw new Error("recovery_passkey expected");
        mailWorks = false;
        expect(
          await refusal(
            finishRecovery(deps(), step.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                confirmed.options
              ),
            })
          )
        ).toBe("mail_unavailable");
        expect(
          (await stored(member.userId)).map((r) => r.state).sort()
        ).toEqual(["active", "cancelled"]);
      });

      test("a request whose warning mail never went out counts for nothing, and a new request replaces it", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        // The server stops after the request is written, before its mail goes out.
        crashBefore = SUBJECT.requested;
        const lost = await createSoftwareCredential(ORIGIN);
        await expect(requestReplacement("lena", lost)).rejects.toThrow(
          "the server stopped before the mail went out"
        );
        crashBefore = null;
        const unannounced = await pendingRowOf(member.userId);
        expect(unannounced.credentialId).toBe(base64url(lost.credentialId));
        expect(unannounced.announcedAt).toBeNull();
        // Nothing waits: not in Settings, not at sign-in.
        expect(
          (await passkeyList(deps(), member.userId)).replacement
        ).toBeNull();
        expect((await passkeyStep("lena")).step.replacement).toBeNull();
        // A week later it hasn't taken effect: the new passkey doesn't sign in, the old one does.
        later(REPLACEMENT_DELAY_MS + 1000);
        expect(await refusal((await signIn("lena", lost)).result)).toBe(
          "wrong_passkey"
        );
        expect(
          (await (await signIn("lena", member.credential)).result).replacement
        ).toBeNull();
        expect(await states(member.userId)).toEqual(["active", "pending"]);
        // A new request replaces it, and works.
        const again = await requestReplacement("lena");
        expect(
          (await stored(member.userId)).find((r) => r.id === unannounced.id)
            ?.state
        ).toBe("cancelled");
        expect((await pendingRowOf(member.userId)).announcedAt).toEqual(clock);
        later(REPLACEMENT_DELAY_MS + 1000);
        await (
          await signIn("lena", again.fresh)
        ).result;
        expect(await refusal((await signIn("lena", lost)).result)).toBe(
          "wrong_passkey"
        );
        expect(await states(member.userId)).toEqual([
          "active",
          "cancelled",
          "replaced",
        ]);
      });

      test("a new passkey that is already some passkey's is refused as a wrong try, and the request that waits stays as it was", async () => {
        const { credential, fresh, userId } = await requested();
        const waiting = await pendingRowOf(userId);
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        const confirmed = await confirmRecoveryCode(deps(), step.token, CODE);
        if (confirmed.step !== "recovery_passkey")
          throw new Error("recovery_passkey expected");
        mails = [];
        // The passkey in use and the one that waits are both registered already.
        const taken = (attempt: number) => (attempt % 2 ? credential : fresh);
        for (let attempt = 1; attempt < MAX_PASSKEY_TRIES; attempt++) {
          expect(
            await refusal(
              finishRecovery(deps(), step.token, {
                attestation: await attestationFor(
                  taken(attempt),
                  confirmed.options
                ),
              })
            )
          ).toBe("passkey_refused");
          expect(
            (await stored(userId)).filter((r) => r.state === "pending")
          ).toEqual([waiting]);
        }
        expect(
          await refusal(
            finishRecovery(deps(), step.token, {
              attestation: await attestationFor(
                taken(MAX_PASSKEY_TRIES),
                confirmed.options
              ),
            })
          )
        ).toBe("too_many_tries");
        expect(await refusal(currentSignInStep(deps(), step.token))).toBe(
          "step_expired"
        );
        expect(mails).toEqual([]);
        // The request that waited still does, and takes effect at its date.
        expect((await passkeyList(deps(), userId)).replacement).toEqual({
          requestedAt: waiting.createdAt.toISOString(),
          activatesAt: waiting.activatesAt!.toISOString(),
        });
        setClock(new Date(waiting.activatesAt!.getTime() + 1000));
        await (
          await signIn("lena", fresh)
        ).result;
      });
    });

    // ---- the stop page (signed out) ---------------------------------------------------------------

    describe("the stop page", () => {
      test("a stop in the moment between the warning mail and the announcement ends the request: it never waits", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        const confirmed = await confirmRecoveryCode(deps(), step.token, CODE);
        if (confirmed.step !== "recovery_passkey")
          throw new Error("recovery_passkey expected");
        let stopped: unknown = "not yet";
        // The member stops it while the warning mail is on its way.
        const racing: PasskeyFlowDependencies = {
          ...deps(),
          async send(mail: Mail) {
            if (mail.subject === SUBJECT.requested)
              stopped = (
                await stopFromPage(deps(), {
                  assertion: await assertionFor(
                    member.credential,
                    (await stopPageOptions(deps())).options
                  ),
                })
              ).stopped;
            return deps().send(mail);
          },
        };
        expect(
          await refusal(
            finishRecovery(racing, step.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                confirmed.options
              ),
            })
          )
        ).toBe("step_expired");
        expect(stopped).not.toBeNull();
        expect(stopped).not.toBe("not yet");
        expect(
          (await stored(member.userId)).map((row) => row.state).sort()
        ).toEqual(["active", "cancelled"]);
        await settled();
        expect(subjects()).toContain(SUBJECT.stopped);
      });

      test("any active passkey stops it, the waiting one doesn't, another member's stops nothing of hers", async () => {
        const { credential, fresh, userId } = await requested();
        const other = await memberWithPasskey("mallory");
        mails = [];
        const byOther = await stopFromPage(deps(), {
          assertion: await assertionFor(
            other.credential,
            (await stopPageOptions(deps())).options
          ),
        });
        expect(byOther.stopped).toBeNull();
        expect(
          await refusal(
            stopFromPage(deps(), {
              assertion: await assertionFor(
                fresh,
                (await stopPageOptions(deps())).options
              ),
            })
          )
        ).toBe("wrong_passkey");
        const stopped = await stopFromPage(deps(), {
          assertion: await assertionFor(
            credential,
            (await stopPageOptions(deps())).options
          ),
        });
        expect(stopped.stopped?.activatesAt).toEqual(expect.any(String));
        expect(await states(userId)).toEqual(["active", "cancelled"]);
        await settled();
        expect(mails.map((mail) => [mail.to, mail.subject])).toEqual([
          ["lena@example.com", SUBJECT.stopped],
        ]);
        // A challenge works once.
        const options = (await stopPageOptions(deps())).options;
        const assertion = await assertionFor(credential, options);
        await stopFromPage(deps(), { assertion });
        expect(await refusal(stopFromPage(deps(), { assertion }))).toBe(
          "step_expired"
        );
      });

      test("naming the member's passkey isn't enough: its signature is checked", async () => {
        const { credential, userId } = await requested();
        mails = [];
        const forger = await createSoftwareCredential(ORIGIN);
        const options = (await stopPageOptions(deps())).options;
        expect(
          await refusal(
            stopFromPage(deps(), {
              assertion: await forgedAssertion(credential, forger, options),
            })
          )
        ).toBe("wrong_passkey");
        expect((await passkeyList(deps(), userId)).replacement).not.toBeNull();
        expect(await states(userId)).toEqual(["active", "pending"]);
        await settled();
        expect(mails).toEqual([]);
      });
    });

    // ---- a challenge holds for what it was made for -----------------------------------------------

    describe("a challenge made in Settings", () => {
      test("holds for its purpose only: an add's doesn't stop, a stop's doesn't add", async () => {
        const { credential, userId } = await requested();
        const add = await addOptions(userId);
        expect(
          await refusal(
            stopFromSettings(deps(), userId, {
              approval: await assertionFor(credential, add.creation),
            })
          )
        ).toBe("step_expired");
        const stop = await approvalOptions(userId, { purpose: "stop" });
        const second = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(second, stop),
              approval: await addApproval(credential, stop, second),
            })
          )
        ).toBe("step_expired");
        expect(await states(userId)).toEqual(["active", "pending"]);
      });

      test("holds for its member only", async () => {
        const lena = await requested("lena");
        const mallory = await requested("mallory");
        const lenas = await approvalOptions(lena.userId, { purpose: "stop" });
        expect(
          await refusal(
            stopFromSettings(deps(), mallory.userId, {
              approval: await assertionFor(mallory.credential, lenas),
            })
          )
        ).toBe("step_expired");
        expect(
          (await passkeyList(deps(), mallory.userId)).replacement
        ).not.toBeNull();
        // It still holds for her own.
        const list = await stopFromSettings(deps(), lena.userId, {
          approval: await assertionFor(lena.credential, lenas),
        });
        expect(list.replacement).toBeNull();
      });

      test("for a removal, holds for its own passkey only; a stop's removes nothing", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const { added } = await addNew(userId, credential);
        // Past the added one's hold: either may go.
        later(PAST_HOLD);
        const addedId = (await rowOf(userId, added)).id;
        const forFirst = await approvalOptions(userId, {
          purpose: "remove",
          passkeyId: (await rowOf(userId, credential)).id,
        });
        const stop = await approvalOptions(userId, { purpose: "stop" });
        for (const options of [forFirst, stop])
          expect(
            await refusal(
              removePasskey(deps(), userId, {
                passkeyId: addedId,
                approval: await assertionFor(credential, options),
                keepSessionId: null,
              })
            )
          ).toBe("step_expired");
        expect(await states(userId)).toEqual(["active", "active"]);
        const list = await remove(userId, added, credential);
        expect(list.passkeys.map((summary) => summary.id)).toEqual([
          (await rowOf(userId, credential)).id,
        ]);
      });
    });

    // ---- Settings --------------------------------------------------------------------------------

    describe("Settings", () => {
      test("adding needs a usable passkey's approval of exactly the new one", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const options = await settingsOptions(deps(), userId, {
          purpose: "add",
        });
        if (options.purpose !== "add" || !options.approval)
          throw new Error("add expected");
        const second = await createSoftwareCredential(ORIGIN);
        const attestation = await attestationFor(second, options.creation);
        // An approval of another credential doesn't count for this one.
        const wrongChallenge = addApprovalChallenge({
          creationChallenge: fromBase64url(options.creation.challenge),
          credentialId: new Uint8Array(16).fill(1),
          publicKey: second.publicKey,
        });
        const wrong = toAssertionJSON({
          credentialId: credential.credentialId,
          ...(await credential.assert(wrongChallenge)),
        });
        expect(
          await refusal(
            addPasskey(deps(), userId, { attestation, approval: wrong })
          )
        ).toBe("wrong_passkey");
        // Nor does one of the add's challenge alone, which names no passkey.
        const bare = await addOptions(userId);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(second, bare.creation),
              approval: await assertionFor(credential, bare.creation),
            })
          )
        ).toBe("wrong_passkey");
        // The challenge was taken by the refused try: ask again.
        const again = await settingsOptions(deps(), userId, { purpose: "add" });
        if (again.purpose !== "add" || !again.approval)
          throw new Error("add expected");
        const attestation2 = await attestationFor(second, again.creation);
        const right = addApprovalChallenge({
          creationChallenge: fromBase64url(again.creation.challenge),
          credentialId: second.credentialId,
          publicKey: second.publicKey,
        });
        const approval = toAssertionJSON({
          credentialId: credential.credentialId,
          ...(await credential.assert(right)),
        });
        const list = await addPasskey(deps(), userId, {
          attestation: attestation2,
          approval,
        });
        expect(list.passkeys).toHaveLength(2);
        // The new one signs in at once.
        await (
          await signIn("lena", second)
        ).result;
      });

      test("adding without an approval is refused", async () => {
        const { userId } = await memberWithPasskey("lena");
        const options = await addOptions(userId);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                options.creation
              ),
              approval: null,
            })
          )
        ).toBe("wrong_passkey");
        expect(await stored(userId)).toHaveLength(1);
      });

      test("a new passkey can't approve itself", async () => {
        const { userId } = await memberWithPasskey("lena");
        const options = await addOptions(userId);
        const second = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(second, options.creation),
              approval: await addApproval(second, options.creation, second),
            })
          )
        ).toBe("wrong_passkey");
        expect(await stored(userId)).toHaveLength(1);
      });

      test("four passkeys at most: a fifth is refused", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        for (let added = 1; added < 4; added++)
          await addNew(userId, credential);
        const list = await passkeyList(deps(), userId);
        expect(list.passkeys).toHaveLength(4);
        expect(list.canAdd).toBe(false);
        const options = await addOptions(userId);
        const fifth = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(fifth, options.creation),
              approval: await addApproval(credential, options.creation, fifth),
            })
          )
        ).toBe("limit_reached");
        expect(await stored(userId)).toHaveLength(4);
      });

      test("adding a passkey stops a waiting replacement, and the member is told", async () => {
        const { credential, fresh, userId } = await requested();
        const waiting = await pendingRowOf(userId);
        mails = [];
        const { list } = await addNew(userId, credential);
        expect(list.replacement).toBeNull();
        expect(await states(userId)).toEqual(["active", "active", "cancelled"]);
        await settled();
        expect(mails.map((mail) => mail.to)).toEqual([
          "lena@example.com",
          "lena@example.com",
        ]);
        expect(subjects().sort()).toEqual(
          [SUBJECT.added, SUBJECT.stopped].sort()
        );
        expect(
          mails.find((mail) => mail.subject === SUBJECT.stopped)?.text
        ).toContain(mailTime(waiting.createdAt));
        later(REPLACEMENT_DELAY_MS + 1000);
        expect(await refusal((await signIn("lena", fresh)).result)).toBe(
          "wrong_passkey"
        );
      });

      test("removing a passkey stops a waiting replacement, and the member is told", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const { added } = await addNew(userId, credential);
        await confirmEmail(userId, "lena@example.com");
        await requestReplacement("lena");
        mails = [];
        const list = await remove(userId, added, credential);
        expect(list.replacement).toBeNull();
        expect(await states(userId)).toEqual([
          "active",
          "cancelled",
          "removed",
        ]);
        await settled();
        expect(subjects().sort()).toEqual(
          [SUBJECT.removed, SUBJECT.stopped].sort()
        );
      });

      test("the waiting passkey approves nothing", async () => {
        const { fresh, userId } = await requested();
        const stop = await approvalOptions(userId, { purpose: "stop" });
        expect(
          await refusal(
            stopFromSettings(deps(), userId, {
              approval: await assertionFor(fresh, stop),
            })
          )
        ).toBe("wrong_passkey");
        const add = await addOptions(userId);
        const third = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(third, add.creation),
              approval: await addApproval(fresh, add.creation, third),
            })
          )
        ).toBe("wrong_passkey");
        const email = await approvalOptions(userId, {
          purpose: "email",
          email: "new@example.com",
        });
        const approval = await assertionFor(fresh, email);
        expect(await refusal(approveEmail(userId, approval))).toBe(
          "wrong_passkey"
        );
        expect(await states(userId)).toEqual(["active", "pending"]);
        expect((await passkeyList(deps(), userId)).replacement).not.toBeNull();
      });

      test("the last passkey can't be removed", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const [only] = await stored(userId);
        // Said before the prompt...
        expect(
          await refusal(
            settingsOptions(deps(), userId, {
              purpose: "remove",
              passkeyId: only.id,
            })
          )
        ).toBe("last_passkey");
        // ...and at the removal, over a challenge made while there were two.
        const { added } = await addNew(userId, credential);
        later(PAST_HOLD);
        const options = await approvalOptions(userId, {
          purpose: "remove",
          passkeyId: only.id,
        });
        await remove(userId, added, credential);
        expect(
          await refusal(
            removePasskey(deps(), userId, {
              passkeyId: only.id,
              approval: await assertionFor(credential, options),
              keepSessionId: null,
            })
          )
        ).toBe("last_passkey");
        expect(await states(userId)).toEqual(["active", "removed"]);
      });

      test("a removal needs one of the member's own passkeys, which then signs in no more", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const { added } = await addNew(userId, credential);
        await confirmEmail(userId, "lena@example.com");
        const other = await memberWithPasskey("mallory");
        const passkeyId = (await rowOf(userId, added)).id;
        // Another member's passkey, or a signature that isn't her passkey's.
        for (const approval of [
          (options: AssertionOptionsJSON) =>
            assertionFor(other.credential, options),
          (options: AssertionOptionsJSON) =>
            forgedAssertion(credential, other.credential, options),
        ]) {
          const options = await approvalOptions(userId, {
            purpose: "remove",
            passkeyId,
          });
          expect(
            await refusal(
              removePasskey(deps(), userId, {
                passkeyId,
                approval: await approval(options),
                keepSessionId: null,
              })
            )
          ).toBe("wrong_passkey");
        }
        expect(await states(userId)).toEqual(["active", "active"]);
        // In its first 6 days it approves nothing, not even its own removal...
        expect(await refusal(remove(userId, added, added))).toBe(
          "passkey_held"
        );
        expect(await states(userId)).toEqual(["active", "active"]);
        // ...after them, the passkey itself may approve its removal.
        later(PAST_HOLD);
        mails = [];
        const list = await remove(userId, added, added);
        expect(list.passkeys.map((summary) => summary.id)).toEqual([
          (await rowOf(userId, credential)).id,
        ]);
        expect(list.canRemove).toBe(false);
        expect(await states(userId)).toEqual(["active", "removed"]);
        await settled();
        expect(mails.map((mail) => [mail.to, mail.subject])).toEqual([
          ["lena@example.com", SUBJECT.removed],
        ]);
        expect(await refusal((await signIn("lena", added)).result)).toBe(
          "wrong_passkey"
        );
        await (
          await signIn("lena", credential)
        ).result;
      });

      test("a removal ends the member's other Bench sessions and keeps the one it came with", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const { added } = await addNew(userId, credential);
        const other = await memberWithPasskey("mallory");
        const expiresAt = new Date(clock.getTime() + DAY);
        await database.insert(sessions).values([
          { id: "this-session", userId, expiresAt },
          { id: "lena-elsewhere", userId, expiresAt },
          { id: "mallory-session", userId: other.userId, expiresAt },
        ]);
        await remove(userId, added, credential, "this-session");
        expect(
          (await database.select({ id: sessions.id }).from(sessions))
            .map((row) => row.id)
            .sort()
        ).toEqual(["mallory-session", "this-session"]);
      });

      test("a stop needs one of the member's own passkeys; with one it stops, and the member is told", async () => {
        const { credential, userId } = await requested();
        const other = await memberWithPasskey("mallory");
        for (const approval of [
          (options: AssertionOptionsJSON) =>
            assertionFor(other.credential, options),
          (options: AssertionOptionsJSON) =>
            forgedAssertion(credential, other.credential, options),
        ]) {
          const options = await approvalOptions(userId, { purpose: "stop" });
          expect(
            await refusal(
              stopFromSettings(deps(), userId, {
                approval: await approval(options),
              })
            )
          ).toBe("wrong_passkey");
        }
        expect(await states(userId)).toEqual(["active", "pending"]);
        const before = await passkeyList(deps(), userId);
        expect(before.replacement).not.toBeNull();
        mails = [];
        const options = await approvalOptions(userId, { purpose: "stop" });
        const after = await stopFromSettings(deps(), userId, {
          approval: await assertionFor(credential, options),
        });
        expect(after.replacement).toBeNull();
        expect(await states(userId)).toEqual(["active", "cancelled"]);
        await settled();
        expect(mails.map((mail) => [mail.to, mail.subject])).toEqual([
          ["lena@example.com", SUBJECT.stopped],
        ]);
      });

      test("an add's answer works once", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const options = await addOptions(userId);
        const second = await createSoftwareCredential(ORIGIN);
        const answer = {
          attestation: await attestationFor(second, options.creation),
          approval: await addApproval(credential, options.creation, second),
        };
        await addPasskey(deps(), userId, answer);
        expect(await refusal(addPasskey(deps(), userId, answer))).toBe(
          "step_expired"
        );
      });

      test("a stop's answer works once", async () => {
        const { credential, userId } = await requested();
        const options = await approvalOptions(userId, { purpose: "stop" });
        const answer = { approval: await assertionFor(credential, options) };
        await stopFromSettings(deps(), userId, answer);
        expect(await refusal(stopFromSettings(deps(), userId, answer))).toBe(
          "step_expired"
        );
      });

      test("an email change's approval holds for its own address only", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const options = await settingsOptions(deps(), userId, {
          purpose: "email",
          email: "new@example.com",
        });
        if (options.purpose === "add") throw new Error("assertion expected");
        const approval = await assertionFor(credential, options.options);
        // For another address it doesn't count, and the challenge stays for its own.
        expect(
          await refusal(approveEmail(userId, approval, "other@example.com"))
        ).toBe("step_expired");
        // The address without its case is the same address.
        await approveEmail(userId, approval, "New@Example.com");
        // And it works once.
        expect(await refusal(approveEmail(userId, approval))).toBe(
          "step_expired"
        );
      });

      test("an email change needs an approval by one of the member's own passkeys", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const other = await memberWithPasskey("mallory");
        expect(await refusal(approveEmail(userId, null))).toBe("wrong_passkey");
        const options = await approvalOptions(userId, {
          purpose: "email",
          email: "new@example.com",
        });
        // Another member's passkey, or a signature that isn't her passkey's
        // (a refusal hands the challenge back: it is the same one each time).
        for (const approval of [
          await assertionFor(other.credential, options),
          await forgedAssertion(credential, other.credential, options),
        ])
          expect(await refusal(approveEmail(userId, approval))).toBe(
            "wrong_passkey"
          );
        expect(
          await approveEmail(userId, await assertionFor(credential, options))
        ).toEqual({ stopped: null, email: null });
        expect((await stored(userId))[0].lastUsedAt).toEqual(clock);
      });

      test("an email change approved by a passkey stops a waiting replacement, which is mailed once the change is written", async () => {
        const { credential, userId } = await requested();
        const waiting = await pendingRowOf(userId);
        const options = await approvalOptions(userId, {
          purpose: "email",
          email: "new@example.com",
        });
        mails = [];
        const told = await approveEmail(
          userId,
          await assertionFor(credential, options)
        );
        expect(told.stopped?.id).toBe(waiting.id);
        expect(told.email).toBe("lena@example.com");
        expect(await states(userId)).toEqual(["active", "cancelled"]);
        await settled();
        expect(mails).toEqual([]);
        notifyStopped(deps(), told.email, told.stopped);
        await settled();
        expect(mails.map((mail) => [mail.to, mail.subject])).toEqual([
          ["lena@example.com", SUBJECT.stopped],
        ]);
      });
    });

    // ---- a Bench session without a passkey --------------------------------------------------------

    // ---- a passkey added in Settings is held for 6 days (the second review's H-05) -------------------

    describe("a passkey added in Settings, in its first 6 days", () => {
      test("signs in at once, but approves no add, removal, stop or email change; the first passkey approves them all", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        await confirmEmail(userId, "lena@example.com");
        const { added } = await addNew(userId, credential);
        // It signs in at once.
        const signedIn = await (await signIn("lena", added)).result;
        expect(signedIn.sessionJwt).toEqual(expect.any(String));
        // No add, though its answer verified.
        const add = await addOptions(userId);
        const third = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(third, add.creation),
              approval: await addApproval(added, add.creation, third),
            })
          )
        ).toBe("passkey_held");
        // No removal, not even its own.
        expect(await refusal(remove(userId, added, added))).toBe(
          "passkey_held"
        );
        // No email change.
        const email = await approvalOptions(userId, {
          purpose: "email",
          email: "new@example.com",
        });
        expect(
          await refusal(approveEmail(userId, await assertionFor(added, email)))
        ).toBe("passkey_held");
        // No stop in Settings: a replacement waits, and stays.
        await requestReplacement("lena");
        const stop = await approvalOptions(userId, { purpose: "stop" });
        expect(
          await refusal(
            stopFromSettings(deps(), userId, {
              approval: await assertionFor(added, stop),
            })
          )
        ).toBe("passkey_held");
        expect(await states(userId)).toEqual(["active", "active", "pending"]);
        // Each refused answer's challenge is spent: the first passkey needs a new one.
        expect(
          await refusal(
            stopFromSettings(deps(), userId, {
              approval: await assertionFor(credential, stop),
            })
          )
        ).toBe("step_expired");
        // The first passkey approves all of it.
        const list = await stopFromSettings(deps(), userId, {
          approval: await assertionFor(
            credential,
            await approvalOptions(userId, { purpose: "stop" })
          ),
        });
        expect(list.replacement).toBeNull();
        await approveEmail(
          userId,
          await assertionFor(
            credential,
            await approvalOptions(userId, {
              purpose: "email",
              email: "new@example.com",
            })
          )
        );
        expect(
          (await remove(userId, added, credential)).passkeys.map(
            (summary) => summary.id
          )
        ).toEqual([(await rowOf(userId, credential)).id]);
      });

      test("approves like any other once its 6 days are over", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const { added } = await addNew(userId, credential);
        later(PASSKEY_HOLD_MS - 1_000);
        const early = await addOptions(userId);
        const third = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(third, early.creation),
              approval: await addApproval(added, early.creation, third),
            })
          )
        ).toBe("passkey_held");
        later(2_000);
        const { list } = await addNew(userId, added);
        expect(list.passkeys).toHaveLength(3);
      });

      test("Settings shows when it starts to approve, and offers only the passkeys that approve now", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const { added } = await addNew(userId, credential);
        const addedRow = await rowOf(userId, added);
        const list = await passkeyList(deps(), userId);
        expect(
          list.passkeys.map((summary) => [summary.id, summary.approvesFrom])
        ).toEqual([
          [(await rowOf(userId, credential)).id, null],
          [
            addedRow.id,
            new Date(
              addedRow.createdAt.getTime() + PASSKEY_HOLD_MS
            ).toISOString(),
          ],
        ]);
        const offered = (options: AssertionOptionsJSON) =>
          options.allowCredentials.map((descriptor) => descriptor.id);
        const firstId = base64url(credential.credentialId);
        expect(
          offered(await approvalOptions(userId, { purpose: "stop" }))
        ).toEqual([firstId]);
        expect(
          offered(
            await approvalOptions(userId, {
              purpose: "email",
              email: "new@example.com",
            })
          )
        ).toEqual([firstId]);
        expect(
          (await addOptions(userId)).approval?.allowCredentials.map(
            (descriptor) => descriptor.id
          )
        ).toEqual([firstId]);
        // Once it approves, it is offered too, and shown as any other.
        later(PAST_HOLD);
        expect(
          (await passkeyList(deps(), userId)).passkeys.map(
            (summary) => summary.approvesFrom
          )
        ).toEqual([null, null]);
        expect(
          offered(await approvalOptions(userId, { purpose: "stop" })).sort()
        ).toEqual([firstId, base64url(added.credentialId)].sort());
      });

      test("the last passkey that approves can't be removed while the others are held", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const { added: second } = await addNew(userId, credential);
        later(PAST_HOLD);
        const { added: third } = await addNew(userId, credential);
        const firstId = (await rowOf(userId, credential)).id;
        // With the second past its hold, the first may go: a challenge for it.
        const forFirst = await approvalOptions(userId, {
          purpose: "remove",
          passkeyId: firstId,
        });
        // The second goes, approved by the first; the third is in its hold.
        await remove(userId, second, credential);
        // Now the first is the last that approves: refused at the removal...
        expect(
          await refusal(
            removePasskey(deps(), userId, {
              passkeyId: firstId,
              approval: await assertionFor(credential, forFirst),
              keepSessionId: null,
            })
          )
        ).toBe("last_approver");
        // ...and said before the prompt.
        expect(
          await refusal(
            settingsOptions(deps(), userId, {
              purpose: "remove",
              passkeyId: firstId,
            })
          )
        ).toBe("last_approver");
        expect(await states(userId)).toEqual(["active", "active", "removed"]);
        // The held one can still be removed, by the first.
        await remove(userId, third, credential);
        expect(await states(userId)).toEqual(["active", "removed", "removed"]);
      });

      test("the 'passkey added' mail says it approves nothing for 6 days, from when, and how to remove it", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        await confirmEmail(userId, "lena@example.com");
        const { added } = await addNew(userId, credential);
        await settled();
        const [mail] = mails.filter((m) => m.subject === SUBJECT.added);
        const from = new Date(
          (await rowOf(userId, added)).createdAt.getTime() + PASSKEY_HOLD_MS
        );
        expect(mail.to).toBe("lena@example.com");
        expect(mail.text).toContain("for 6 days it approves nothing");
        expect(mail.text).toContain(mailTime(from));
        expect(mail.text).toContain("remove it in Settings");
      });

      test("a replacement approves at once when it takes effect: it waited its own 7 days", async () => {
        const { userId, fresh } = await requested();
        later(WEEK);
        const { list } = await addNew(userId, fresh);
        expect(list.passkeys).toHaveLength(2);
      });

      test("on the stop page it stops nothing; once its 7 days are over it does", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        await confirmEmail(userId, "lena@example.com");
        const { added } = await addNew(userId, credential);
        later(3 * DAY);
        await requestReplacement("lena");
        mails = [];
        const options = (await stopPageOptions(deps())).options;
        const assertion = await assertionFor(added, options);
        expect(await refusal(stopFromPage(deps(), { assertion }))).toBe(
          "passkey_held"
        );
        expect(await states(userId)).toEqual(["active", "active", "pending"]);
        // Its answer verified, so its challenge is spent all the same.
        expect(await refusal(stopFromPage(deps(), { assertion }))).toBe(
          "step_expired"
        );
        later(4 * DAY + 1_000);
        const stopped = await stopFromPage(deps(), {
          assertion: await assertionFor(
            added,
            (await stopPageOptions(deps())).options
          ),
        });
        expect(stopped.stopped).not.toBeNull();
        expect(await states(userId)).toEqual(["active", "active", "cancelled"]);
      });
    });

    // ---- the stop page's challenge is kept nowhere (the second review's H-01) ---------------------

    describe("the stop page's challenge", () => {
      test("is made without a row, and recorded only once an answer over it verified; then it works once", async () => {
        const { credential, userId } = await requested();
        const options = (await stopPageOptions(deps())).options;
        expect(await database.select().from(webauthnChallenges)).toEqual([]);
        // A forged answer writes nothing either.
        const forger = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            stopFromPage(deps(), {
              assertion: await forgedAssertion(credential, forger, options),
            })
          )
        ).toBe("wrong_passkey");
        expect(await database.select().from(webauthnChallenges)).toEqual([]);
        const assertion = await assertionFor(credential, options);
        expect(
          (await stopFromPage(deps(), { assertion })).stopped
        ).not.toBeNull();
        expect(
          (await database.select().from(webauthnChallenges)).map((row) => [
            row.challenge,
            row.purpose,
            row.userId,
          ])
        ).toEqual([[options.challenge, "stop_page", null]]);
        expect(await refusal(stopFromPage(deps(), { assertion }))).toBe(
          "step_expired"
        );
        expect(await states(userId)).toEqual(["active", "cancelled"]);
      });

      /** The other three base64url spellings of a 32-byte challenge: its last character's 2 spare bits set. */
      const otherSpellings = (challenge: string) => {
        const alphabet =
          "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const last = alphabet.indexOf(challenge.at(-1)!);
        expect(last % 4).toBe(0);
        return [1, 2, 3].map(
          (spare) => challenge.slice(0, -1) + alphabet[last + spare]
        );
      };
      /** An answer whose signed client data names the challenge spelled as `spelling`. */
      async function answerSpelled(
        credential: SoftwareCredential,
        spelling: string
      ): Promise<AssertionJSON> {
        const { authenticatorData } = await credential.assert(
          fromBase64url(spelling)
        );
        const clientDataJSON = new TextEncoder().encode(
          JSON.stringify({
            type: "webauthn.get",
            challenge: spelling,
            origin: ORIGIN,
            crossOrigin: false,
          })
        );
        return toAssertionJSON({
          credentialId: credential.credentialId,
          authenticatorData,
          clientDataJSON,
          signatureDer: await credential.signRaw(
            authenticatorData,
            clientDataJSON
          ),
        });
      }

      test("a used challenge stops nothing in its other three spellings (the passkey review's finding 7)", async () => {
        const { credential, userId } = await requested();
        const options = (await stopPageOptions(deps())).options;
        const spellings = otherSpellings(options.challenge);
        // All four spellings are the same 32 bytes.
        for (const spelling of spellings)
          expect(fromBase64url(spelling)).toEqual(
            fromBase64url(options.challenge)
          );
        expect(
          (
            await stopFromPage(deps(), {
              assertion: await assertionFor(credential, options),
            })
          ).stopped
        ).not.toBeNull();
        // A new replacement waits; none of the other spellings stops it.
        await requestReplacement("lena");
        mails = [];
        for (const spelling of spellings) {
          const refused = await refusal(
            stopFromPage(deps(), {
              assertion: await answerSpelled(credential, spelling),
            })
          );
          // Refused before anything is written (webauthn-verify.ts takes only the canonical
          // spelling), or by the record of the challenge's one spelling.
          expect(["wrong_passkey", "step_expired"]).toContain(refused);
        }
        await settled();
        expect(await states(userId)).toEqual([
          "active",
          "cancelled",
          "pending",
        ]);
        expect(subjects()).not.toContain(SUBJECT.stopped);
        expect(
          (await database.select().from(webauthnChallenges)).map(
            (row) => row.challenge
          )
        ).toEqual([options.challenge]);
      });

      test("a used challenge is kept until a minute past its end: a server whose clock runs behind still refuses it (the passkey review's finding 7)", async () => {
        const { credential, userId } = await requested();
        const options = (await stopPageOptions(deps())).options;
        const endsAt = stopChallengeExpiry(
          fromBase64url(options.challenge)
        )!.getTime();
        const assertion = await assertionFor(credential, options);
        expect(
          (await stopFromPage(deps(), { assertion })).stopped
        ).not.toBeNull();
        await requestReplacement("lena");
        // On this server the challenge has run out, and the expired challenges are dropped.
        setClock(new Date(endsAt + 30_000));
        await settingsOptions(deps(), userId, { purpose: "stop" });
        // On a server whose clock runs a minute behind, the same answer is still live: its
        // record refuses it.
        setClock(new Date(endsAt - 30_000));
        expect(await refusal(stopFromPage(deps(), { assertion }))).toBe(
          "step_expired"
        );
        expect(await states(userId)).toEqual([
          "active",
          "cancelled",
          "pending",
        ]);
        // Once no server can take it for live, its record goes too.
        setClock(new Date(endsAt + 60_000 + 1_000));
        await settingsOptions(deps(), userId, { purpose: "stop" });
        expect(
          (await database.select().from(webauthnChallenges))
            .filter((row) => row.purpose === "stop_page")
            .map((row) => row.challenge)
        ).toEqual([]);
      });

      test("one Bench didn't make, one for Settings, or one that ran out stops nothing", async () => {
        const { credential, userId } = await requested();
        expect(
          await refusal(
            stopFromPage(deps(), {
              assertion: await assertionFor(credential, strayChallenge()),
            })
          )
        ).toBe("step_expired");
        const settings = await approvalOptions(userId, { purpose: "stop" });
        expect(
          await refusal(
            stopFromPage(deps(), {
              assertion: await assertionFor(credential, settings),
            })
          )
        ).toBe("step_expired");
        const options = (await stopPageOptions(deps())).options;
        later(5 * 60_000);
        expect(
          await refusal(
            stopFromPage(deps(), {
              assertion: await assertionFor(credential, options),
            })
          )
        ).toBe("step_expired");
        expect(await states(userId)).toEqual(["active", "pending"]);
      });

      test("an answer that doesn't verify waits for no member's lock", async () => {
        const { credential, userId } = await requested();
        const options = (await stopPageOptions(deps())).options;
        const forger = await createSoftwareCredential(ORIGIN);
        const forged = await forgedAssertion(credential, forger, options);
        let release = () => {};
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let held = () => {};
        const isHeld = new Promise<void>((resolve) => {
          held = resolve;
        });
        const holder = locker.begin(async (tx) => {
          await memberLock(userId)(tx);
          held();
          await released;
        });
        await isHeld;
        try {
          // Refused while the member's lock is still held by someone else.
          expect(
            await refusal(stopFromPage(deps(), { assertion: forged }))
          ).toBe("wrong_passkey");
        } finally {
          release();
          await holder;
        }
      });

      test("stops count per passkey once an answer verified; answers that don't verify count for nothing", async () => {
        const { credential, userId } = await requested();
        const counted: string[] = [];
        const allowOnce = (credentialId: string) => {
          counted.push(credentialId);
          return counted.length <= 1;
        };
        const forger = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            stopFromPage(
              deps(),
              {
                assertion: await forgedAssertion(
                  credential,
                  forger,
                  (await stopPageOptions(deps())).options
                ),
              },
              allowOnce
            )
          )
        ).toBe("wrong_passkey");
        expect(counted).toEqual([]);
        await stopFromPage(
          deps(),
          {
            assertion: await assertionFor(
              credential,
              (await stopPageOptions(deps())).options
            ),
          },
          allowOnce
        );
        const options = (await stopPageOptions(deps())).options;
        expect(
          await refusal(
            stopFromPage(
              deps(),
              { assertion: await assertionFor(credential, options) },
              allowOnce
            )
          )
        ).toBe("rate_limited");
        expect(counted).toEqual([
          base64url(credential.credentialId),
          base64url(credential.credentialId),
        ]);
        // Refused for its limit before anything was written: that challenge is unused.
        expect(
          (await database.select().from(webauthnChallenges)).map(
            (row) => row.challenge
          )
        ).not.toContain(options.challenge);
        expect(await states(userId)).toEqual(["active", "cancelled"]);
      });
    });

    // ---- the settlement race (the second review's H-22, INFO), as it is today ---------------------

    describe("a sign-in that the replacement's date overtakes", () => {
      test("a passkey checked a moment before the replacement takes effect still ends in a session (T9)", async () => {
        const { credential, userId } = await requested();
        // A second before the replacement's date, the old passkey signs in...
        later(WEEK - 1_000);
        const step = await passkeyStep("lena");
        let reached = () => {};
        const atTurnkey = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let go = () => {};
        const gate = new Promise<void>((resolve) => {
          go = resolve;
        });
        // ...and Turnkey's login waits, once the step is taken.
        const paused: PasskeyFlowDependencies = {
          ...deps(),
          turnkey: {
            ...turnkey,
            api: new Proxy(turnkey.api, {
              get(target, key, receiver) {
                const value = Reflect.get(target, key, receiver);
                if (typeof value !== "function") return value;
                if (key !== "oauthLogin") return value.bind(target);
                return async (...args: unknown[]) => {
                  reached();
                  await gate;
                  return value.apply(target, args);
                };
              },
            }),
          },
        };
        const signingIn = finishWithPasskey(paused, step.token, {
          assertion: await assertionFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        });
        await atTurnkey;
        // Meanwhile the date passes, and a read writes the replacement down.
        later(2_000);
        await passkeyList(deps(), userId);
        expect(await states(userId)).toEqual(["active", "replaced"]);
        go();
        // Today the sign-in goes on: a session for the passkey just replaced.
        const signedIn = await signingIn;
        expect(signedIn.userId).toBe(userId);
        expect(signedIn.sessionJwt).toEqual(expect.any(String));
        expect((await rowOf(userId, credential)).state).toBe("replaced");
      });
    });

    describe("a member who never made a passkey, with a Bench session", () => {
      test("Settings never sets up a first passkey, nor approves anything", async () => {
        const step = await createStep("lena");
        const userId = step.start.userId;
        await confirmEmail(userId, "lena@example.com");
        for (const request of [
          { purpose: "add" },
          { purpose: "remove", passkeyId: randomUUID() },
          { purpose: "stop" },
          { purpose: "email", email: "new@example.com" },
        ] as const)
          expect(await refusal(settingsOptions(deps(), userId, request))).toBe(
            "no_passkey"
          );
        expect(await passkeyList(deps(), userId)).toEqual({
          passkeys: [],
          replacement: null,
          canAdd: false,
          canRemove: false,
        });
        // Not even with a challenge it got before this rule.
        const first = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            addPasskey(deps(), userId, {
              attestation: await attestationFor(
                first,
                await storedChallenge(userId, "add")
              ),
              approval: null,
            })
          )
        ).toBe("no_passkey");
        // Nor an email change, with an approval or without.
        expect(await refusal(approveEmail(userId, null))).toBe("no_passkey");
        const approval = await assertionFor(
          first,
          await storedChallenge(userId, "email", "new@example.com")
        );
        expect(await refusal(approveEmail(userId, approval))).toBe(
          "no_passkey"
        );
        expect(await stored(userId)).toEqual([]);
        // The first passkey is made at sign-in, after X.
        await finishWithFirstPasskey(deps(), step.token, {
          attestation: await attestationFor(first, step.step.options),
          publicKey: step.key.publicKey,
        });
        expect(await states(userId)).toEqual(["active"]);
      });
    });

    // ---- at once ---------------------------------------------------------------------------------

    describe("calls at once", () => {
      test("passkey answers sent at once on one step: one signs in, the other finds the step taken", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const step = await passkeyStep("lena");
        const answer = {
          assertion: await assertionFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        };
        // Both come to the member's lock, held by the test: by then each has read the step, unless the step's row is locked.
        const results = await atOnce(memberLock(userId), [
          () => finishWithPasskey(deps(), step.token, answer),
          () => finishWithPasskey(deps(), step.token, answer),
        ]);
        expect(outcomes(results)).toEqual(["done", "step_expired"]);
      });

      test("wrong codes sent at once on one step: five tries, no more", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        const results = await atOnce(
          memberLock(member.userId),
          Array.from(
            { length: 6 },
            () => () => confirmRecoveryCode(deps(), step.token, WRONG_CODE)
          )
        );
        expect(outcomes(results)).toEqual([
          "code_expired",
          ...Array(5).fill("code_wrong"),
        ]);
        expect(
          await refusal(confirmRecoveryCode(deps(), step.token, CODE))
        ).toBe("code_expired");
      });

      test("codes asked for at once on the member's steps are counted one after the other: three a day", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const steps = [
          await passkeyStep("lena"),
          await passkeyStep("lena"),
          await passkeyStep("lena"),
        ];
        await requestRecoveryCode(deps(), steps[0].token);
        later(61_000);
        // None writes its code before all three have counted the member's codes (or wait for the member's lock).
        const results = await atOnce(
          lockTable("pending_sign_ins"),
          steps.map((step) => () => requestRecoveryCode(deps(), step.token))
        );
        expect(outcomes(results)).toEqual(["code_limit", "done", "done"]);
        expect(subjects()).toEqual([SUBJECT.code, SUBJECT.code, SUBJECT.code]);
      });

      test("codes sent at once on the member's steps: wrong ones count in their own step, and the right one is taken", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const steps = [
          await passkeyStep("lena"),
          await passkeyStep("lena"),
          await passkeyStep("lena"),
        ];
        for (const step of steps) await requestRecoveryCode(deps(), step.token);
        mails = [];
        const results = await Promise.allSettled([
          confirmRecoveryCode(deps(), steps[0].token, WRONG_CODE),
          confirmRecoveryCode(deps(), steps[1].token, WRONG_CODE),
          confirmRecoveryCode(deps(), steps[2].token, CODE),
        ]);
        expect(outcomes(results)).toEqual(["code_wrong", "code_wrong", "done"]);
        await settled();
        expect(subjects()).toEqual([]);
      });
    });

    test("what a step shows never names a key, a wallet or an address in full", async () => {
      const member = await memberWithPasskey("lena");
      await confirmEmail(member.userId, "lena@example.com");
      const step: SignInStep = (await xStep("lena")).step;
      if (step.step !== "passkey") throw new Error("passkey expected");
      expect(step.recoveryEmail).toBe("l•••@e•••.com");
      const text = JSON.stringify(step);
      expect(text).not.toContain("lena@example.com");
      expect(text).not.toContain("example");
      const wallet = await memberWalletDetails(member.userId, database);
      expect(text).not.toContain(wallet!.walletAddress);
    });
  }
);
