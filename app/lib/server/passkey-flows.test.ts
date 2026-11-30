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
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  passkeys,
  pendingSignIns,
  recoveryCodeEvents,
  recoveryCodes,
  sessions,
  termsAcceptances,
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
import { passkeySetUpMail, type Mail } from "./mailer";
import { openPasskeyKey, stopChallengeExpiry } from "./passkey-crypto";
import {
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
  requestRecoveryCode,
  settingsOptions,
  startSignInStep,
  stopFromPage,
  stopFromSettings,
  stopPageOptions,
  type PasskeyFlowDependencies,
} from "./passkey-flows";
import { TEST_APP_ORIGIN } from "./test-env";
import { TERMS_VERSION } from "@/app/lib/onboarding/terms";
import {
  accountSettings,
  confirmEmailChange,
  mailEmailChangeCode,
  writeEmailChange,
} from "./account-settings";
import { emailCodeHash, OnboardingError, refusedOver } from "./onboarding";
import {
  confirmationMacOf,
  newRecoveryCode,
  recoveryCodeHash,
  stepIdOf,
} from "./pending-sign-in";
import { emailMacOf } from "./proven-email";
import { pkcePair, testSessionKey, type TestSessionKey } from "./test-turnkey";
import { findSessionUser, insertSession } from "./session";
import { insertPasskey } from "./passkey-store";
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

/** The mails a member gets about their passkeys, by subject. */
const SUBJECT = {
  code: "Your Bench code to replace your passkey",
  requested: "A new passkey was requested for your Bench account",
  stopped: "The new passkey for your Bench account was stopped",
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

    /**
     * The member's proven address (proven-email.ts), confirmed `ago` before
     * the test's clock: a month by default, past the 7 days a new address
     * waits (R-H-08-V1). At the address's epoch as the row holds it.
     */
    async function confirmEmail(userId: string, email: string, ago = 30 * DAY) {
      const confirmedAt = new Date(clock.getTime() - ago);
      const [{ epoch }] = await database
        .select({ epoch: users.emailEpoch })
        .from(users)
        .where(eq(users.id, userId));
      await database
        .update(users)
        .set({
          email,
          emailVerifiedAt: confirmedAt,
          emailMac: emailMacOf(userId, email, confirmedAt, epoch),
        })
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

    /** Settings' options for a stop or an email change. */
    async function approvalOptions(
      userId: string,
      request: PasskeyOptionsRequest
    ) {
      return (await settingsOptions(deps(), userId, request)).options;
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
      purpose: "stop" | "email",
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
          sql`truncate table passkeys, pending_sign_ins, webauthn_challenges, recovery_code_events, recovery_codes, session_epochs, sessions, wallet_claims, users restart identity cascade`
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

      // ---- the sign-up's form with the first passkey (since 2026-11-30) ----

      const SIGN_UP_CODE = "246810";
      const signUpDeps = (): PasskeyFlowDependencies => ({
        ...deps(),
        newEmailCode: () => SIGN_UP_CODE,
      });
      const signUpForm = (
        changes: Partial<{
          termsVersion: string;
          benchHandle: string;
          name: string;
          email: string;
        }> = {}
      ) => ({
        termsVersion: TERMS_VERSION,
        benchHandle: "lena_b",
        name: "Lena B",
        email: "lena@example.com",
        ...changes,
      });
      /** The form's refusal code; any other error answers its own text. */
      async function formRefusal(promise: Promise<unknown>): Promise<string> {
        try {
          await promise;
        } catch (error) {
          return error instanceof OnboardingError ? error.code : String(error);
        }
        throw new Error("expected a refusal");
      }
      const signUpRow = async (userId: string) =>
        (
          await database
            .select({
              benchHandle: users.benchHandle,
              name: users.name,
              pendingEmail: users.pendingEmail,
              emailCodeHash: users.emailCodeHash,
              onboardedAt: users.onboardedAt,
            })
            .from(users)
            .where(eq(users.id, userId))
        )[0];
      const termsOf = async (userId: string) =>
        (
          await database
            .select({ version: termsAcceptances.version })
            .from(termsAcceptances)
            .where(eq(termsAcceptances.userId, userId))
        ).map((row) => row.version);

      test("a new member's step offers the sign-up's form, filled in from X; a member who finished signing up gets none, only the email field where Bench proved no address", async () => {
        const step = await createStep("lena");
        expect(step.step.signUp).toEqual({
          benchHandle: "lena",
          name: "Fake lena",
        });
        // The same on a reload of the step.
        expect(await currentSignInStep(deps(), step.token)).toMatchObject({
          step: "create",
          signUp: { benchHandle: "lena", name: "Fake lena" },
        });
        expect(step.step.emailToConfirm).toBe(false);
        // A phase-1 member, who has finished, with no address on file: the
        // email field beside the passkey's line (since 2026-11-30).
        await database
          .update(users)
          .set({ onboardedAt: clock })
          .where(eq(users.id, step.start.userId));
        expect((await createStep("lena")).step).toMatchObject({
          signUp: null,
          emailToConfirm: true,
        });
        // With an address phase 1 left, which Bench never proved: the same,
        // and nothing of that address is in the step (T-02-1-V1).
        await database
          .update(users)
          .set({ email: "lena.phase1@example.com", emailVerifiedAt: clock })
          .where(eq(users.id, step.start.userId));
        const phaseOne = await createStep("lena");
        expect(phaseOne.step).toMatchObject({
          signUp: null,
          emailToConfirm: true,
        });
        const again = await currentSignInStep(deps(), phaseOne.token);
        expect(again).toMatchObject({ emailToConfirm: true });
        for (const sent of [phaseOne.step, again]) {
          expect(JSON.stringify(sent)).not.toContain("lena.phase1");
          expect(JSON.stringify(sent)).not.toContain("•••");
        }
        // A proven address: the passkey alone.
        await confirmEmail(step.start.userId, "lena@proven.example");
        expect((await createStep("lena")).step).toMatchObject({
          signUp: null,
          emailToConfirm: false,
        });
      });

      test("with the form: the terms, the handle, the name and the code are written with the passkey, the code mailed, then the session opens", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        const signedIn = await finishWithFirstPasskey(
          signUpDeps(),
          step.token,
          {
            attestation: await attestationFor(credential, step.step.options),
            publicKey: step.key.publicKey,
            signUp: signUpForm(),
          }
        );
        expect(await canStamp(step.key, signedIn.userId)).toBe(true);
        expect(await stored(signedIn.userId)).toHaveLength(1);
        expect(await termsOf(signedIn.userId)).toEqual([TERMS_VERSION]);
        const row = await signUpRow(signedIn.userId);
        expect(row).toMatchObject({
          benchHandle: "lena_b",
          name: "Lena B",
          pendingEmail: "lena@example.com",
          onboardedAt: null,
        });
        // The code is the one mailed, bound to the address it went to.
        expect(row.emailCodeHash).toBe(
          emailCodeHash(signedIn.userId, "lena@example.com", SIGN_UP_CODE)
        );
        const sent = mails.filter((mail) => mail.to === "lena@example.com");
        expect(sent).toHaveLength(1);
        expect(sent[0].text).toContain(SIGN_UP_CODE);
      });

      test("a form Bench refuses writes nothing, the passkey neither; the same passkey goes again with the form put right", async () => {
        // Another member, who has finished, holds the handle.
        const other = await createStep("mira");
        await database
          .update(users)
          .set({
            benchHandle: "lena_b",
            benchHandleAt: clock,
            onboardedAt: clock,
          })
          .where(eq(users.id, other.start.userId));
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        const answer = {
          attestation: await attestationFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        };
        expect(
          await formRefusal(
            finishWithFirstPasskey(signUpDeps(), step.token, {
              ...answer,
              signUp: signUpForm(),
            })
          )
        ).toBe("handle_taken");
        expect(await stored(step.start.userId)).toHaveLength(0);
        expect(await termsOf(step.start.userId)).toEqual([]);
        expect((await signUpRow(step.start.userId)).benchHandle).toBeNull();
        expect(mails).toEqual([]);
        expect(await canStamp(step.key, step.start.userId)).toBe(false);
        // The step and its challenge stay: the same passkey, the form put right.
        expect(await currentSignInStep(deps(), step.token)).toMatchObject({
          step: "create",
        });
        await finishWithFirstPasskey(signUpDeps(), step.token, {
          ...answer,
          signUp: signUpForm({ benchHandle: "lena_c" }),
        });
        expect(await stored(step.start.userId)).toHaveLength(1);
        expect((await signUpRow(step.start.userId)).benchHandle).toBe("lena_c");
      });

      test("the form's own checks come first: new terms, a field that isn't one; nothing is counted or written", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        const answer = {
          attestation: await attestationFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        };
        for (const [form, code] of [
          [signUpForm({ termsVersion: "an-older-version" }), "terms_changed"],
          [signUpForm({ benchHandle: "a" }), "invalid_handle"],
          [signUpForm({ name: "" }), "invalid_name"],
          [signUpForm({ email: "not an address" }), "invalid_email"],
        ] as const)
          expect(
            await formRefusal(
              finishWithFirstPasskey(signUpDeps(), step.token, {
                ...answer,
                signUp: form,
              })
            )
          ).toBe(code);
        expect(await stored(step.start.userId)).toHaveLength(0);
        expect(await termsOf(step.start.userId)).toEqual([]);
        // None of them counted as a wrong passkey: the step takes the form.
        await finishWithFirstPasskey(signUpDeps(), step.token, {
          ...answer,
          signUp: signUpForm(),
        });
        expect(await stored(step.start.userId)).toHaveLength(1);
      });

      test("a passkey Bench refuses, with the form: counted as before, and nothing of the form written", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        expect(
          await refusal(
            finishWithFirstPasskey(signUpDeps(), step.token, {
              attestation: await attestationFor(credential, strayChallenge()),
              publicKey: step.key.publicKey,
              signUp: signUpForm(),
            })
          )
        ).toBe("passkey_refused");
        expect(await termsOf(step.start.userId)).toEqual([]);
        expect((await signUpRow(step.start.userId)).benchHandle).toBeNull();
      });

      test("a code mail that doesn't go out: signed in all the same, the handle kept, and no code waiting", async () => {
        mailWorks = false;
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("lena");
        const signedIn = await finishWithFirstPasskey(
          signUpDeps(),
          step.token,
          {
            attestation: await attestationFor(credential, step.step.options),
            publicKey: step.key.publicKey,
            signUp: signUpForm(),
          }
        );
        expect(signedIn.sessionJwt).toEqual(expect.any(String));
        expect(await signUpRow(signedIn.userId)).toMatchObject({
          benchHandle: "lena_b",
          pendingEmail: null,
          emailCodeHash: null,
        });
      });

      test("a member who has finished signing up and sends the form anyway: refused, nothing written", async () => {
        const first = await createStep("lena");
        await database
          .update(users)
          .set({ onboardedAt: clock })
          .where(eq(users.id, first.start.userId));
        const step = await createStep("lena");
        expect(
          await formRefusal(
            finishWithFirstPasskey(signUpDeps(), step.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                step.step.options
              ),
              publicKey: step.key.publicKey,
              signUp: signUpForm(),
            })
          )
        ).toBe("already_set_up");
        expect(await stored(step.start.userId)).toHaveLength(0);
      });

      // ---- a phase-1 member's typed address with the first passkey (since 2026-11-30) ----

      const phaseOneDeps = (): PasskeyFlowDependencies => ({
        ...signUpDeps(),
        emailChange: { write: writeEmailChange, mail: mailEmailChangeCode },
      });
      /** A member as phase 1 left them (finished signing up, `onFile` never proven, no passkey), at their first passkey's step. */
      async function phaseOneStep(handle: string, onFile: string | null) {
        const first = await createStep(handle);
        await database
          .update(users)
          .set({
            onboardedAt: clock,
            benchHandle: handle,
            email: onFile,
            emailVerifiedAt: onFile ? clock : null,
          })
          .where(eq(users.id, first.start.userId));
        const step = await createStep(handle);
        expect(step.step.emailToConfirm).toBe(true);
        return step;
      }
      const addressRow = async (userId: string) =>
        (
          await database
            .select({
              email: users.email,
              pendingEmail: users.pendingEmail,
              emailCodeHash: users.emailCodeHash,
            })
            .from(users)
            .where(eq(users.id, userId))
        )[0];
      const codeMailsTo = () =>
        mails
          .filter((mail) => mail.text.includes(SIGN_UP_CODE))
          .map((mail) => mail.to);

      test("a phase-1 member's typed address: the passkey, the address waiting and its code are written together, the code mailed to what was typed only, then the session opens; the code proves it", async () => {
        const step = await phaseOneStep("pia", "pia.phase1@example.com");
        const credential = await createSoftwareCredential(ORIGIN);
        mails = [];
        const signedIn = await finishWithFirstPasskey(
          phaseOneDeps(),
          step.token,
          {
            attestation: await attestationFor(credential, step.step.options),
            publicKey: step.key.publicKey,
            email: "pia.phase1@example.com",
          }
        );
        await settled();
        expect(await canStamp(step.key, signedIn.userId)).toBe(true);
        expect(await stored(signedIn.userId)).toHaveLength(1);
        const row = await addressRow(signedIn.userId);
        expect(row).toMatchObject({
          email: "pia.phase1@example.com",
          pendingEmail: "pia.phase1@example.com",
        });
        expect(row.emailCodeHash).toBe(
          emailCodeHash(signedIn.userId, "pia.phase1@example.com", SIGN_UP_CODE)
        );
        // One code, to what was typed: here the same address as on file.
        expect(codeMailsTo()).toEqual(["pia.phase1@example.com"]);
        // The pop-up's code field: the address waiting, Bench's own.
        expect(
          await accountSettings(signedIn.userId, clock, database)
        ).toMatchObject({
          email: null,
          emailProven: false,
          pendingEmail: "pia.phase1@example.com",
        });
        // The code proves it; the address is the one on file, so nobody is told.
        const told: string[] = [];
        expect(
          await confirmEmailChange(
            signedIn.userId,
            SIGN_UP_CODE,
            {
              now: () => clock,
              tellReplaced: async (to) => {
                told.push(to);
                return true;
              },
            },
            database
          )
        ).toEqual({ previousEmail: null, undo: null });
        expect(told).toEqual([]);
        expect(
          await accountSettings(signedIn.userId, clock, database)
        ).toMatchObject({
          email: "pia.phase1@example.com",
          emailProven: true,
        });
      });

      test("another address typed: the code goes to it, never to the address on file, which is told once the code is entered, with no link back", async () => {
        const step = await phaseOneStep("quin", "quin.lookalike@example.com");
        mails = [];
        const signedIn = await finishWithFirstPasskey(
          phaseOneDeps(),
          step.token,
          {
            attestation: await attestationFor(
              await createSoftwareCredential(ORIGIN),
              step.step.options
            ),
            publicKey: step.key.publicKey,
            email: "quin@real.example",
          }
        );
        await settled();
        expect(codeMailsTo()).toEqual(["quin@real.example"]);
        expect(
          mails.some(
            (mail) =>
              mail.to === "quin.lookalike@example.com" &&
              mail.text.includes(SIGN_UP_CODE)
          )
        ).toBe(false);
        const told: { to: string; undo: unknown }[] = [];
        expect(
          await confirmEmailChange(
            signedIn.userId,
            SIGN_UP_CODE,
            {
              now: () => clock,
              tellReplaced: async (to, undo) => {
                told.push({ to, undo });
                return true;
              },
            },
            database
          )
        ).toMatchObject({ previousEmail: "quin.lookalike@example.com" });
        expect(told).toEqual([
          { to: "quin.lookalike@example.com", undo: null },
        ]);
        expect((await addressRow(signedIn.userId)).email).toBe(
          "quin@real.example"
        );
      });

      test("a phase-1 member with no address on file types one the same way", async () => {
        const step = await phaseOneStep("rhea", null);
        mails = [];
        const signedIn = await finishWithFirstPasskey(
          phaseOneDeps(),
          step.token,
          {
            attestation: await attestationFor(
              await createSoftwareCredential(ORIGIN),
              step.step.options
            ),
            publicKey: step.key.publicKey,
            email: "rhea@example.com",
          }
        );
        expect(codeMailsTo()).toEqual(["rhea@example.com"]);
        expect(await addressRow(signedIn.userId)).toMatchObject({
          email: null,
          pendingEmail: "rhea@example.com",
        });
      });

      test("an address the rules refuse: refused before anything is asked, nothing written, the step kept for the same passkey", async () => {
        const step = await phaseOneStep("sana", "sana.phase1@example.com");
        const credential = await createSoftwareCredential(ORIGIN);
        const attestation = await attestationFor(credential, step.step.options);
        mails = [];
        expect(
          await formRefusal(
            finishWithFirstPasskey(phaseOneDeps(), step.token, {
              attestation,
              publicKey: step.key.publicKey,
              email: "not an address",
            })
          )
        ).toBe("invalid_email");
        expect(await stored(step.start.userId)).toHaveLength(0);
        expect(await addressRow(step.start.userId)).toMatchObject({
          pendingEmail: null,
          emailCodeHash: null,
        });
        expect(mails).toEqual([]);
        // The same passkey goes again with the address put right.
        const signedIn = await finishWithFirstPasskey(
          phaseOneDeps(),
          step.token,
          {
            attestation,
            publicKey: step.key.publicKey,
            email: "sana@example.com",
          }
        );
        expect(await stored(signedIn.userId)).toHaveLength(1);
        expect(codeMailsTo()).toEqual(["sana@example.com"]);
      });

      test("an address from a member whose step offers no field is refused, nothing written: a proven address never moves this way", async () => {
        const first = await createStep("tove");
        await database
          .update(users)
          .set({ onboardedAt: clock, benchHandle: "tove" })
          .where(eq(users.id, first.start.userId));
        await confirmEmail(first.start.userId, "tove@proven.example");
        const step = await createStep("tove");
        expect(step.step.emailToConfirm).toBe(false);
        mails = [];
        expect(
          await refusal(
            finishWithFirstPasskey(phaseOneDeps(), step.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                step.step.options
              ),
              publicKey: step.key.publicKey,
              email: "attacker@example.com",
            })
          )
        ).toBe("forbidden");
        expect(await stored(step.start.userId)).toHaveLength(0);
        expect(await addressRow(step.start.userId)).toMatchObject({
          email: "tove@proven.example",
          pendingEmail: null,
          emailCodeHash: null,
        });
        expect(mails).toEqual([]);
        // A new member's step neither: their address comes with the sign-up's form.
        const fresh = await createStep("ulla");
        expect(
          await refusal(
            finishWithFirstPasskey(phaseOneDeps(), fresh.token, {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                fresh.step.options
              ),
              publicKey: fresh.key.publicKey,
              email: "ulla@example.com",
            })
          )
        ).toBe("forbidden");
        expect(await stored(fresh.start.userId)).toHaveLength(0);
      });

      test("the form and an address together are refused before anything is asked; so is an address where no change of address is wired", async () => {
        const step = await phaseOneStep("vera", "vera.phase1@example.com");
        const attestation = await attestationFor(
          await createSoftwareCredential(ORIGIN),
          step.step.options
        );
        expect(
          await formRefusal(
            finishWithFirstPasskey(phaseOneDeps(), step.token, {
              attestation,
              publicKey: step.key.publicKey,
              signUp: signUpForm(),
              email: "vera@example.com",
            })
          )
        ).toContain("both");
        expect(
          await formRefusal(
            finishWithFirstPasskey(signUpDeps(), step.token, {
              attestation,
              publicKey: step.key.publicKey,
              email: "vera@example.com",
            })
          )
        ).toContain("no change of address");
        expect(await stored(step.start.userId)).toHaveLength(0);
      });

      test("a code whose mail doesn't go out is taken back; the passkey stays and the session opens, and the pop-up asks for the address again", async () => {
        const step = await phaseOneStep("wren", "wren.phase1@example.com");
        mailWorks = false;
        try {
          const signedIn = await finishWithFirstPasskey(
            phaseOneDeps(),
            step.token,
            {
              attestation: await attestationFor(
                await createSoftwareCredential(ORIGIN),
                step.step.options
              ),
              publicKey: step.key.publicKey,
              email: "wren@example.com",
            }
          );
          expect(await canStamp(step.key, signedIn.userId)).toBe(true);
          expect(await stored(signedIn.userId)).toHaveLength(1);
          expect(await addressRow(signedIn.userId)).toMatchObject({
            email: "wren.phase1@example.com",
            emailCodeHash: null,
          });
          expect(
            await accountSettings(signedIn.userId, clock, database)
          ).toMatchObject({ pendingEmail: null, emailProven: false });
        } finally {
          mailWorks = true;
        }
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

      test("the code is eight digits; the member's code keeps its keyed hash, never the code or its SHA-256", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await passkeyStep("lena");
        await requestRecoveryCode(deps(), step.token);
        const plain = createHash("sha256").update(CODE).digest("hex");
        const [row] = await database
          .select()
          .from(recoveryCodes)
          .where(eq(recoveryCodes.userId, member.userId));
        expect(row.codeHash).toBe(
          recoveryCodeHash(member.userId, row.sentAt, CODE)
        );
        expect(row.sentAt).toEqual(clock);
        expect(row.codeHash).toStartWith("k1.");
        expect(row.codeHash).not.toContain(CODE);
        expect(row.codeHash).not.toContain(plain);
        // Not the hash an email code of the same digits would have.
        expect(row.codeHash).not.toBe(
          emailCodeHash(member.userId, "lena@example.com", CODE)
        );
        // The step keeps none of it.
        const [kept] = await database
          .select({ codeHash: pendingSignIns.codeHash })
          .from(pendingSignIns)
          .where(eq(pendingSignIns.userId, member.userId));
        expect(kept.codeHash).toBeNull();
        // A code whose hash is the code's plain SHA-256 isn't the code.
        await database
          .update(recoveryCodes)
          .set({ codeHash: plain })
          .where(eq(recoveryCodes.userId, member.userId));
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

      test("a code is the member's, not the step's (N-19): any of their steps takes it, a hash copied onto another member takes no code, and one from an earlier code takes none either", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const other = await memberWithPasskey("mallory");
        await confirmEmail(other.userId, "mallory@example.com");
        // Whoever else holds the X account asks for a code: it is mailed to the member.
        const theirs = await passkeyStep("lena");
        await requestRecoveryCode(deps(), theirs.token);
        expect(subjects()).toEqual([SUBJECT.code]);
        // The member's own step takes that code, and nothing more is mailed.
        const own = await passkeyStep("lena");
        const joined = await requestRecoveryCode(deps(), own.token);
        expect(joined.step).toBe("recovery_code");
        expect(subjects()).toEqual([SUBJECT.code]);
        // Mallory's step, with Lena's code's hash copied onto Mallory's code: no code of hers.
        const hers = await passkeyStep("mallory");
        await requestRecoveryCode(
          { ...deps(), newCode: () => "27182818" },
          hers.token
        );
        const [lenas] = await database
          .select()
          .from(recoveryCodes)
          .where(eq(recoveryCodes.userId, member.userId));
        await database
          .update(recoveryCodes)
          .set({ codeHash: lenas.codeHash, sentAt: lenas.sentAt })
          .where(eq(recoveryCodes.userId, other.userId));
        expect(
          await refusal(confirmRecoveryCode(deps(), hers.token, CODE))
        ).toBe("code_wrong");
        // The member's code, from their own step: taken once.
        expect((await confirmRecoveryCode(deps(), own.token, CODE)).step).toBe(
          "recovery_passkey"
        );
        expect(
          await refusal(confirmRecoveryCode(deps(), theirs.token, CODE))
        ).toBe("code_expired");
        // A hash of an earlier code put back takes no newer code.
        later(61_000);
        const again = await passkeyStep("lena");
        await requestRecoveryCode(
          { ...deps(), newCode: () => "31415926" },
          again.token
        );
        await database
          .update(recoveryCodes)
          .set({ codeHash: lenas.codeHash })
          .where(eq(recoveryCodes.userId, member.userId));
        expect(
          await refusal(confirmRecoveryCode(deps(), again.token, CODE))
        ).toBe("code_wrong");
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
        // "Send a new code", on the code's own step, once a minute.
        for (let i = 0; i < 2; i++) {
          later(61_000);
          await requestRecoveryCode(deps(), step.token);
        }
        expect(subjects()).toEqual([SUBJECT.code, SUBJECT.code, SUBJECT.code]);
        later(61_000);
        // The fourth waits until the first is a day old.
        const limit = await refusalOf(requestRecoveryCode(deps(), step.token));
        expect(limit.code).toBe("code_limit");
        expect(limit.retryAfterSeconds).toBe(
          (firstAt + DAY - clock.getTime()) / 1000
        );
        // Another step takes the code that is still live, and is mailed nothing.
        later(-62_000);
        const another = await xStep("lena");
        expect((await requestRecoveryCode(deps(), another.token)).step).toBe(
          "recovery_code"
        );
        expect(subjects()).toHaveLength(3);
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
        // Nothing waits after a mail that failed: the next step gets a code
        // of its own, mailed, and its "Send a new code" two more.
        const step = await passkeyStep("lena");
        for (let i = 0; i < 3; i++, later(61_000))
          expect((await requestRecoveryCode(deps(), step.token)).step).toBe(
            "recovery_code"
          );
        expect(subjects()).toEqual([SUBJECT.code, SUBJECT.code, SUBJECT.code]);
        expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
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

      test("wrong codes count against the code, whichever of the member's steps typed them: five end it, so guessing stays at 15 a day (N-19)", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        // Whoever else holds the X account: a code, and wrong codes from two steps.
        const first = await passkeyStep("lena");
        await requestRecoveryCode(deps(), first.token);
        const second = await passkeyStep("lena");
        await requestRecoveryCode(deps(), second.token);
        for (const step of [first, second, first, second, first])
          expect(
            await refusal(confirmRecoveryCode(deps(), step.token, WRONG_CODE))
          ).toBe("code_wrong");
        // The code is spent for every step: even the right one is refused,
        // and the member's own step gets a new one only once its minute is over.
        expect(
          await refusal(confirmRecoveryCode(deps(), second.token, CODE))
        ).toBe("code_expired");
        const own = await passkeyStep("lena");
        expect(await refusal(requestRecoveryCode(deps(), own.token))).toBe(
          "code_limit"
        );
        // A new one, a minute later, is the member's: the right one is taken.
        later(61_000);
        await requestRecoveryCode(deps(), own.token);
        expect((await confirmRecoveryCode(deps(), own.token, CODE)).step).toBe(
          "recovery_passkey"
        );
        await settled();
        // Two codes mailed to the member, no pause, and nothing of wrong codes kept but the code's own count.
        expect(subjects()).toEqual([SUBJECT.code, SUBJECT.code]);
        const kinds = await database
          .select({ kind: recoveryCodeEvents.kind })
          .from(recoveryCodeEvents)
          .where(eq(recoveryCodeEvents.userId, member.userId));
        expect(kinds.map((row) => row.kind)).toEqual(["sent", "sent"]);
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
      test("holds for its purpose only: an email change's doesn't stop, a stop's approves no email change", async () => {
        const { credential, userId } = await requested();
        const email = await approvalOptions(userId, {
          purpose: "email",
          email: "new@example.com",
        });
        expect(
          await refusal(
            stopFromSettings(deps(), userId, {
              approval: await assertionFor(credential, email),
            })
          )
        ).toBe("step_expired");
        const stop = await approvalOptions(userId, { purpose: "stop" });
        expect(
          await refusal(
            approveEmail(userId, await assertionFor(credential, stop))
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
    });

    // ---- Settings --------------------------------------------------------------------------------

    describe("Settings", () => {
      test("one passkey per member: Settings shows it, and offers no add or removal", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const list = await passkeyList(deps(), userId);
        expect(list.passkeys.map((summary) => summary.credentialId)).toEqual([
          base64url(credential.credentialId),
        ]);
        expect(Object.keys(list).sort()).toEqual(["passkeys", "replacement"]);
        expect(Object.keys(list.passkeys[0]).sort()).toEqual([
          "activatesAt",
          "createdAt",
          "credentialId",
          "id",
          "lastUsedAt",
          "publicKey",
          "state",
        ]);
        // The database holds it too: a second active passkey is refused (migration 0019).
        const second = await createSoftwareCredential(ORIGIN);
        const refused = await database
          .transaction((tx) =>
            insertPasskey(tx, {
              userId,
              credentialId: base64url(second.credentialId),
              publicKey: second.publicKey,
              transports: [],
              activatesAt: null,
              createdAt: clock,
            })
          )
          .then(
            () => null,
            (error: unknown) => error
          );
        expect(refusedOver(refused, "23505", "passkeys_one_active")).toBe(true);
        expect(await states(userId)).toEqual(["active"]);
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

    // ---- the verification round: a database writer, the proven address, the clock --------------

    describe("a writer of the database without the server's key (the verification round's N-04)", () => {
      test("a planted lost-passkey step, confirmed, is found by no cookie of the writer's, and confirms nothing under a real step's id", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const token = randomBytes(32).toString("base64url");
        const challenge = base64url(randomBytes(32));
        const planted = {
          userId: member.userId,
          sessionPublicKey: `02${"ab".repeat(32)}`,
          step: "recovery",
          challenge,
          codeConfirmedAt: clock,
          expiresAt: new Date(clock.getTime() + 600_000),
        };
        // Under the plain SHA-256 of a token of the writer's: no cookie finds it any more.
        await database.insert(pendingSignIns).values({
          id: createHash("sha256").update(token).digest("hex"),
          ...planted,
        });
        const software = await createSoftwareCredential(ORIGIN);
        const attestation = await attestationFor(software, { challenge });
        expect(stepIdOf(token)).not.toBe(
          createHash("sha256").update(token).digest("hex")
        );
        expect(await refusal(currentSignInStep(deps(), token))).toBe(
          "step_expired"
        );
        expect(
          await refusal(finishRecovery(deps(), token, { attestation }))
        ).toBe("step_expired");
        // Under the keyed id itself (as if the writer had it), without a MAC, or with one
        // copied from a real confirmed step: confirmed by nobody.
        const real = await passkeyStep("lena");
        await requestRecoveryCode(deps(), real.token);
        await confirmRecoveryCode(deps(), real.token, CODE);
        const [confirmed] = await database
          .select()
          .from(pendingSignIns)
          .where(eq(pendingSignIns.id, stepIdOf(real.token)));
        expect(confirmed.confirmationMac).toBe(
          confirmationMacOf(confirmed, confirmed.codeConfirmedAt!)
        );
        for (const confirmationMac of [
          null,
          confirmed.confirmationMac,
          "k1.forged",
        ]) {
          await database
            .delete(pendingSignIns)
            .where(eq(pendingSignIns.id, stepIdOf(token)));
          await database.insert(pendingSignIns).values({
            id: stepIdOf(token),
            ...planted,
            confirmationMac,
          });
          expect(
            await refusal(finishRecovery(deps(), token, { attestation }))
          ).toBe("step_expired");
        }
        expect(await states(member.userId)).toEqual(["active"]);
        expect(subjects()).toEqual([SUBJECT.code]);
      });

      test("one with the member's X who marks their own step's code confirmed gets no new passkey (the review's correction)", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        // The writer's own X sign-in, turned into a lost-passkey request: the code goes to the member.
        const writers = await passkeyStep("lena");
        await requestRecoveryCode(deps(), writers.token);
        const challenge = base64url(randomBytes(32));
        // One update, as the app's role may: confirmed, and a challenge of the writer's.
        await database
          .update(pendingSignIns)
          .set({ codeConfirmedAt: clock, challenge })
          .where(eq(pendingSignIns.id, stepIdOf(writers.token)));
        const software = await createSoftwareCredential(ORIGIN);
        expect(
          await refusal(
            finishRecovery(deps(), writers.token, {
              attestation: await attestationFor(software, { challenge }),
            })
          )
        ).toBe("step_expired");
        // Nor does the step show the new passkey's prompt: it still waits for its code.
        expect((await currentSignInStep(deps(), writers.token)).step).toBe(
          "recovery_code"
        );
        expect(await states(member.userId)).toEqual(["active"]);
      });

      test("a replacement written down as active before its date signs in nobody, until its date", async () => {
        const { credential, fresh, userId } = await requested();
        const replacement = await pendingRowOf(userId);
        // As the app's role may: the passkey in use replaced, the announced replacement made active, days early.
        await database
          .update(passkeys)
          .set({ state: "replaced", endedAt: clock })
          .where(eq(passkeys.id, (await rowOf(userId, credential)).id));
        await database
          .update(passkeys)
          .set({ state: "active" })
          .where(eq(passkeys.id, replacement.id));
        const early = await signIn("lena", fresh);
        expect(await refusal(early.result)).toBe("wrong_passkey");
        expect((await passkeyList(deps(), userId)).passkeys).toEqual([]);
        // At its date it is the member's passkey, as the settlement would have made it.
        later(WEEK);
        const onTime = await signIn("lena", fresh);
        expect((await onTime.result).userId).toBe(userId);
      });
    });

    describe("codes go only to an address Bench proved; a notice, which carries none, to the address on file where Bench proved none (R-H-08, N-04, F-H003-V1)", () => {
      test("an address without a MAC, phase 1's backfill among them, gets no code and is shown as none", async () => {
        const member = await memberWithPasskey("lena");
        await database
          .update(users)
          .set({
            email: "lena@example.com",
            emailVerifiedAt: new Date(clock.getTime() - 60 * DAY),
          })
          .where(eq(users.id, member.userId));
        const step = await passkeyStep("lena");
        expect(step.step.recoveryEmail).toBeNull();
        expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
          "no_email"
        );
        expect(mails).toEqual([]);
      });

      test("an address a writer put in place of the proven one gets no code; a notice, which carries none, goes to the address on file", async () => {
        const { credential, userId } = await requested();
        await database
          .update(users)
          .set({ email: "writer@evil.example" })
          .where(eq(users.id, userId));
        mails = [];
        const stop = await approvalOptions(userId, { purpose: "stop" });
        await stopFromSettings(deps(), userId, {
          approval: await assertionFor(credential, stop),
        });
        await settled();
        expect(mails.map((mail) => [mail.to, mail.subject])).toEqual([
          ["writer@evil.example", SUBJECT.stopped],
        ]);
        mails = [];
        const step = await passkeyStep("lena");
        expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
          "no_email"
        );
        expect(mails).toEqual([]);
      });

      test("an earlier proof of the address, written back once its epoch moved on, gets no code (F-R-H-08-V2)", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const [earlier] = await database
          .select({
            email: users.email,
            emailVerifiedAt: users.emailVerifiedAt,
            emailMac: users.emailMac,
          })
          .from(users)
          .where(eq(users.id, member.userId));
        // A confirmation since moved the address's epoch on, as each does.
        await database
          .update(users)
          .set({ emailEpoch: sql`${users.emailEpoch} + 1` })
          .where(eq(users.id, member.userId));
        await database
          .update(users)
          .set(earlier)
          .where(eq(users.id, member.userId));
        const step = await passkeyStep("lena");
        expect(step.step.recoveryEmail).toBeNull();
        expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
          "no_email"
        );
        expect(mails).toEqual([]);
      });

      test("a first passkey made with X alone is told to the address on file, though Bench never proved it; a code still goes only to a proven one (F-H003-V1, 02-5)", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await createStep("phase_one");
        // Phase 1's address: confirmed back then, with no MAC.
        await database
          .update(users)
          .set({
            email: "phase.one@example.com",
            emailVerifiedAt: new Date(clock.getTime() - 60 * DAY),
          })
          .where(eq(users.id, step.start.userId));
        mails = [];
        await finishWithFirstPasskey(deps(), step.token, {
          attestation: await attestationFor(credential, step.step.options),
          publicKey: step.key.publicKey,
        });
        await settled();
        expect(mails).toEqual([
          passkeySetUpMail({
            to: "phase.one@example.com",
            appUrl: TEST_APP_ORIGIN,
          }),
        ]);
        // No code goes there: "Lost your passkey?" has no address for one.
        mails = [];
        const next = await passkeyStep("phase_one");
        expect(next.step.recoveryEmail).toBeNull();
        expect(await refusal(requestRecoveryCode(deps(), next.token))).toBe(
          "no_email"
        );
        expect(mails).toEqual([]);
      });

      test("a stop is told to the address on file where its proof is gone: from Settings, the stop page and an email change's approval (02-5)", async () => {
        const { credential, userId } = await requested();
        const unproven = () =>
          database
            .update(users)
            .set({ emailMac: null })
            .where(eq(users.id, userId));
        await unproven();
        mails = [];
        const stop = await approvalOptions(userId, { purpose: "stop" });
        await stopFromSettings(deps(), userId, {
          approval: await assertionFor(credential, stop),
        });
        await settled();
        expect(mails.map((mail) => [mail.to, mail.subject])).toEqual([
          ["lena@example.com", SUBJECT.stopped],
        ]);
        // The stop page.
        await confirmEmail(userId, "lena@example.com");
        later(61_000);
        await requestReplacement("lena");
        await unproven();
        mails = [];
        await stopFromPage(deps(), {
          assertion: await assertionFor(
            credential,
            (await stopPageOptions(deps())).options
          ),
        });
        await settled();
        expect(mails.map((mail) => [mail.to, mail.subject])).toEqual([
          ["lena@example.com", SUBJECT.stopped],
        ]);
        // An email change's approval.
        await confirmEmail(userId, "lena@example.com");
        later(61_000);
        await requestReplacement("lena");
        await unproven();
        const told = await approveEmail(
          userId,
          await assertionFor(
            credential,
            await approvalOptions(userId, {
              purpose: "email",
              email: "new@example.com",
            })
          )
        );
        expect(told.stopped).not.toBeNull();
        expect(told.email).toBe("lena@example.com");
      });
    });

    describe("an address confirmed less than 7 days ago (R-H-08-V1)", () => {
      test("gets no code while the member has a passkey, and says until when", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com", 2 * DAY);
        const step = await passkeyStep("lena");
        const refused = await refusalOf(
          requestRecoveryCode(deps(), step.token)
        );
        expect(refused.code).toBe("address_new");
        expect(refused.retryAfterSeconds).toBe((5 * DAY) / 1000);
        expect(mails).toEqual([]);
        // Once its 7 days are over, it does.
        later(5 * DAY);
        const after = await passkeyStep("lena");
        expect((await requestRecoveryCode(deps(), after.token)).step).toBe(
          "recovery_code"
        );
      });

      test("a member with no usable passkey left gets one at once: there is nothing to wait for", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com", DAY);
        // As if their passkey had been ended (by the owner, in a test).
        await database
          .update(passkeys)
          .set({ state: "removed", endedAt: clock })
          .where(eq(passkeys.userId, member.userId));
        const step = await xStep("lena");
        expect(step.step.step).toBe("passkey");
        expect((await requestRecoveryCode(deps(), step.token)).step).toBe(
          "recovery_code"
        );
      });
    });

    describe("the clock (N-19)", () => {
      test("without a clock of their own, the flows take the database's, whatever the server's says", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        // The server's clock is days off.
        setClock(new Date("2027-03-01T00:00:00Z"));
        const { now: _ignored, ...withoutClock } = deps();
        void _ignored;
        const step = await passkeyStep("lena");
        await requestRecoveryCode(withoutClock, step.token);
        const [row] = await database
          .select({ sentAt: recoveryCodes.sentAt })
          .from(recoveryCodes)
          .where(eq(recoveryCodes.userId, member.userId));
        const [{ ms }] = await admin<{ ms: string }[]>`
          select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms`;
        expect(Math.abs(row.sentAt.getTime() - Number(ms))).toBeLessThan(
          60_000
        );
        expect(row.sentAt.getTime()).not.toBe(clock.getTime());
      });
    });

    describe("the end of a sign-in says whether the passkey replaced the one before", () => {
      test("a first passkey's no, a replacement's yes, and a replacement taking effect ends the member's sessions for good (N-24)", async () => {
        const { fresh, userId } = await requested();
        const old = await insertSession(
          userId,
          new Date(clock.getTime() + 30 * DAY),
          database
        );
        const [row] = await database
          .select()
          .from(sessions)
          .where(eq(sessions.userId, userId));
        later(WEEK);
        const { result } = await signIn("lena", fresh);
        expect((await result).replaced).toBe(true);
        // The member's session from before ended, and stays ended when put back as it was.
        expect(await findSessionUser(old, database)).toBeNull();
        await database.insert(sessions).values(row);
        expect(await findSessionUser(old, database)).toBeNull();
        // A first passkey's sign-in says no.
        const first = await createSoftwareCredential(ORIGIN);
        const step = await createStep("mallory");
        const signedIn = await finishWithFirstPasskey(deps(), step.token, {
          attestation: await attestationFor(first, step.step.options),
          publicKey: step.key.publicKey,
        });
        expect(signedIn.replaced).toBe(false);
      });
    });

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
          { purpose: "stop" },
          { purpose: "email", email: "new@example.com" },
        ] as const)
          expect(await refusal(settingsOptions(deps(), userId, request))).toBe(
            "no_passkey"
          );
        expect(await passkeyList(deps(), userId)).toEqual({
          passkeys: [],
          replacement: null,
        });
        const first = await createSoftwareCredential(ORIGIN);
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

      test("new codes asked for at once on the member's steps are counted one after the other: one goes out, the others wait their minute", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const steps = [
          await passkeyStep("lena"),
          await passkeyStep("lena"),
          await passkeyStep("lena"),
        ];
        // The first is mailed a code; the others take it, mailed nothing.
        for (const step of steps) await requestRecoveryCode(deps(), step.token);
        expect(subjects()).toEqual([SUBJECT.code]);
        later(61_000);
        // "Send a new code" on all three at once: they wait for the member's lock, held by the test.
        const results = await atOnce(
          memberLock(member.userId),
          steps.map((step) => () => requestRecoveryCode(deps(), step.token))
        );
        expect(outcomes(results)).toEqual(["code_limit", "code_limit", "done"]);
        expect(subjects()).toEqual([SUBJECT.code, SUBJECT.code]);
      });

      test("codes sent at once on the member's steps: the right one is taken once, and the wrong ones count against it", async () => {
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
        const ended = outcomes(results);
        expect(ended.filter((outcome) => outcome === "done")).toHaveLength(1);
        for (const outcome of ended.filter((outcome) => outcome !== "done"))
          expect(["code_wrong", "code_expired"]).toContain(outcome);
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
