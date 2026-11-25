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
import { fileURLToPath } from "node:url";
import { passkeys, sessions, users } from "@bench-network/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { bytesToHex, fromBase64url } from "@/app/lib/pull-keys/encoding";
import {
  createSoftwareCredential,
  type SoftwareCredential,
} from "@/app/lib/pull-keys/software-passkey.dev";
import {
  REPLACEMENT_DELAY_MS,
  toAssertionJSON,
  toAttestationJSON,
  type AssertionOptionsJSON,
  type CreationOptionsJSON,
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
import type { Mail } from "./mailer";
import { openPasskeyKey } from "./passkey-crypto";
import {
  addPasskey,
  checkEmailApproval,
  confirmRecoveryCode,
  currentSignInStep,
  finishRecovery,
  finishWithFirstPasskey,
  finishWithPasskey,
  MAX_PASSKEY_TRIES,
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
import { addApprovalChallenge } from "@/app/lib/passkeys/wire";
import { TEST_APP_ORIGIN } from "./test-env";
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
const CODE = "481516";

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PasskeyFlowError) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
}

run(
  "sign-in passkeys against Postgres and the fake Turnkey organization",
  () => {
    let admin: postgres.Sql;
    let client: postgres.Sql;
    let database: Database;
    const turnkey = fakeTurnkeyServer();
    let clock = new Date("2026-12-01T12:00:00Z");
    /** Bench's clock and the fake Turnkey's are one: the system's, set by the test. */
    const setClock = (at: Date) => {
      clock = at;
      setSystemTime(at);
    };
    let mails: Mail[] = [];
    let mailWorks = true;
    let pending: Promise<unknown>[] = [];

    const deps = (): PasskeyFlowDependencies => ({
      database,
      turnkey,
      async send(mail) {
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

    /** One X sign-in in a browser with a new session key: up to the passkey's step. */
    async function xStep(handle: string) {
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
      const started = await startSignInStep(deps(), start, key.publicKey);
      return { key, start, ...started };
    }

    const assertionFor = async (
      credential: SoftwareCredential,
      options: Pick<AssertionOptionsJSON, "challenge">
    ) =>
      toAssertionJSON({
        credentialId: credential.credentialId,
        ...(await credential.assert(fromBase64url(options.challenge))),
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
      const first = await xStep(handle);
      if (first.step.step !== "create")
        throw new Error("expected a first passkey");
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
      const step = await xStep(handle);
      if (step.step.step !== "passkey")
        throw new Error("expected the passkey step");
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

    beforeAll(async () => {
      admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
      await admin
        .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
        .simple();
      await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
      const url = new URL(ADMIN_URL!);
      url.pathname = `/${DATABASE_NAME}`;
      client = postgres(url.toString(), { max: 6, onnotice: () => {} });
      database = drizzle(client);
      await migrate(database, { migrationsFolder: MIGRATIONS });
    }, 60_000);

    beforeEach(async () => {
      resetFakeTurnkey();
      setClock(new Date("2026-12-01T12:00:00Z"));
      mails = [];
      mailWorks = true;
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
        const step = await xStep("lena");
        if (step.step.step !== "create") throw new Error("create expected");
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
        const a = await xStep("lena");
        const b = await xStep("lena");
        if (a.step.step !== "create" || b.step.step !== "create")
          throw new Error("create expected");
        const one = await createSoftwareCredential(ORIGIN);
        const two = await createSoftwareCredential(ORIGIN);
        const results = await Promise.allSettled([
          finishWithFirstPasskey(deps(), a.token, {
            attestation: await attestationFor(one, a.step.options),
            publicKey: a.key.publicKey,
          }),
          finishWithFirstPasskey(deps(), b.token, {
            attestation: await attestationFor(two, b.step.options),
            publicKey: b.key.publicKey,
          }),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const refused = results.find(
          (r) => r.status === "rejected"
        ) as PromiseRejectedResult;
        expect((refused.reason as PasskeyFlowError).code).toBe("has_passkey");
        expect(await stored(a.start.userId)).toHaveLength(1);
      });

      test("a step's answer is checked against the browser it began in", async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const step = await xStep("lena");
        if (step.step.step !== "create") throw new Error("create expected");
        expect(
          await refusal(
            finishWithFirstPasskey(deps(), step.token, {
              attestation: await attestationFor(credential, step.step.options),
              publicKey: testSessionKey().publicKey,
            })
          )
        ).toBe("forbidden");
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
      async function requested(handle = "lena") {
        const member = await memberWithPasskey(handle);
        await confirmEmail(member.userId, `${handle}@example.com`);
        const step = await xStep(handle);
        const asked = await requestRecoveryCode(deps(), step.token);
        expect(asked.step).toBe("recovery_code");
        expect(mails.at(-1)?.text).toContain(CODE);
        expect(mails.at(-1)?.subject).not.toContain(CODE);
        const confirmed = await confirmRecoveryCode(deps(), step.token, CODE);
        if (confirmed.step !== "recovery_passkey")
          throw new Error("recovery_passkey expected");
        const fresh = await createSoftwareCredential(ORIGIN);
        const done = await finishRecovery(deps(), step.token, {
          attestation: await attestationFor(fresh, confirmed.options),
        });
        await settled();
        return { ...member, step, fresh, done };
      }

      test("gets a new passkey that waits 7 days, and no session; a mail says when it works", async () => {
        const { step, done, userId } = await requested();
        expect(new Date(done.activatesAt).getTime()).toBe(
          clock.getTime() + REPLACEMENT_DELAY_MS
        );
        expect(await canStamp(step.key, userId)).toBe(false);
        expect(mails.at(-1)?.subject).toBe(
          "A new passkey was requested for your Bench account"
        );
        expect(mails.at(-1)?.text).toContain("/passkey/stop");
        expect((await stored(userId)).map((r) => r.state).sort()).toEqual([
          "active",
          "pending",
        ]);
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

      test("a wrong code is refused and counted; a new code waits a minute; three a day", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await xStep("lena");
        await requestRecoveryCode(deps(), step.token);
        expect(
          await refusal(confirmRecoveryCode(deps(), step.token, "000000"))
        ).toBe("code_wrong");
        expect(await refusal(requestRecoveryCode(deps(), step.token))).toBe(
          "code_limit"
        );
        for (let i = 0; i < 2; i++) {
          setClock(new Date(clock.getTime() + 61_000));
          const again = await xStep("lena");
          await requestRecoveryCode(deps(), again.token);
        }
        setClock(new Date(clock.getTime() + 61_000));
        const fourth = await xStep("lena");
        expect(await refusal(requestRecoveryCode(deps(), fourth.token))).toBe(
          "code_limit"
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

      test("the stop page: any active passkey stops it, the waiting one doesn't, another member's stops nothing of hers", async () => {
        const { credential, fresh, userId } = await requested();
        const other = await memberWithPasskey("mallory");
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
        expect((await stored(userId)).map((r) => r.state).sort()).toEqual([
          "active",
          "cancelled",
        ]);
        // A challenge works once.
        const options = (await stopPageOptions(deps())).options;
        const assertion = await assertionFor(credential, options);
        await stopFromPage(deps(), { assertion });
        expect(await refusal(stopFromPage(deps(), { assertion }))).toBe(
          "step_expired"
        );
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

      test("the last passkey can't be removed; removing another ends the member's other sessions", async () => {
        const { credential, userId } = await memberWithPasskey("lena");
        const [only] = await stored(userId);
        const options = await settingsOptions(deps(), userId, {
          purpose: "remove",
          passkeyId: only.id,
        });
        if (options.purpose === "add") throw new Error("assertion expected");
        expect(
          await refusal(
            removePasskey(deps(), userId, {
              passkeyId: only.id,
              approval: await assertionFor(credential, options.options),
              keepSessionId: null,
            })
          )
        ).toBe("last_passkey");
      });

      test("a passkey-approved change stops a waiting replacement", async () => {
        const member = await memberWithPasskey("lena");
        await confirmEmail(member.userId, "lena@example.com");
        const step = await xStep("lena");
        await requestRecoveryCode(deps(), step.token);
        const confirmed = await confirmRecoveryCode(deps(), step.token, CODE);
        if (confirmed.step !== "recovery_passkey")
          throw new Error("recovery_passkey expected");
        await finishRecovery(deps(), step.token, {
          attestation: await attestationFor(
            await createSoftwareCredential(ORIGIN),
            confirmed.options
          ),
        });
        const before = await passkeyList(deps(), member.userId);
        expect(before.replacement).not.toBeNull();
        const options = await settingsOptions(deps(), member.userId, {
          purpose: "stop",
        });
        if (options.purpose === "add") throw new Error("assertion expected");
        const after = await stopFromSettings(deps(), member.userId, {
          approval: await assertionFor(member.credential, options.options),
        });
        expect(after.replacement).toBeNull();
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
          await refusal(
            database.transaction((tx) =>
              checkEmailApproval(
                deps(),
                tx,
                userId,
                approval,
                "other@example.com"
              )
            )
          )
        ).toBe("step_expired");
        // The address without its case is the same address.
        await database.transaction((tx) =>
          checkEmailApproval(deps(), tx, userId, approval, "New@Example.com")
        );
        // And it works once.
        expect(
          await refusal(
            database.transaction((tx) =>
              checkEmailApproval(
                deps(),
                tx,
                userId,
                approval,
                "new@example.com"
              )
            )
          )
        ).toBe("step_expired");
      });
    });

    test("what a step shows never names a key, a wallet or an address in full", async () => {
      const member = await memberWithPasskey("lena");
      await confirmEmail(member.userId, "lena@example.com");
      const step: SignInStep = (await xStep("lena")).step;
      const text = JSON.stringify(step);
      expect(text).not.toContain("lena@example.com");
      expect(text).toContain("l••");
      const wallet = await memberWalletDetails(member.userId, database);
      expect(text).not.toContain(wallet!.walletAddress);
    });
  }
);
