/**
 * X's login exchanged through Turnkey in two steps (x-oauth.ts), against the
 * fake Turnkey organization and with Turnkey's own encryption: what each step
 * is sent, that a failed one ends the sign-in, and what the log says of it.
 * What the fake refuses, and in which words: fake-turnkey.test.ts.
 */
import "./test-env";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  generateP256KeyPair,
  PRODUCTION_TLS_FETCHER_SIGN_PUBLIC_KEY,
} from "@turnkey/crypto";
import { serverEnv } from "./env";
import {
  FAKE_X_CLIENT_ID,
  FakeTurnkeyError,
  fakeTurnkeyServer,
  fakeXAuthorizationCode,
  fakeXUserId,
  resetFakeTurnkey,
} from "./fake-turnkey.dev";
import { pkcePair, testSessionKey } from "./test-turnkey";
import {
  encryptXLogin,
  type TurnkeyServer,
  type XLoginBundle,
} from "./turnkey-server";
import { TurnkeyBusyError } from "./turnkey-throttle";
import { completeXLogin, exchangeXCode, sessionKeyNonce } from "./x-oauth";

const turnkey = fakeTurnkeyServer();
const credential = {
  organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
  oauth2CredentialId: serverEnv.TURNKEY_X_OAUTH2_CREDENTIAL_ID,
};
const firstStep = {
  ...credential,
  encryptionSuite: "TRANSPORT_ENCRYPTION_SUITE_ENCLAVE_ENCRYPT_V2",
} as const;

/** What the browser brings back from X: a code for `handle`, its verifier and a new session key. */
function fromX(handle = "lena") {
  const pkce = pkcePair();
  return {
    code: fakeXAuthorizationCode({
      handle,
      clientId: FAKE_X_CLIENT_ID,
      redirectUri: serverEnv.X_REDIRECT_URI,
      codeChallenge: pkce.challenge,
      codeChallengeMethod: "S256",
    }),
    codeVerifier: pkce.verifier,
    publicKey: testSessionKey().publicKey,
  };
}

/** The same, as the exchange encrypts it. */
function loginOf({ code, codeVerifier, publicKey } = fromX()): XLoginBundle {
  return {
    ...credential,
    clientId: FAKE_X_CLIENT_ID,
    provider: "OAUTH2_PROVIDER_X",
    authCode: code,
    codeVerifier,
    redirectUri: serverEnv.X_REDIRECT_URI,
    nonce: sessionKeyNonce(publicKey),
    bearerTokenTargetPublicKey: generateP256KeyPair().publicKeyUncompressed,
  };
}

type Steps = Pick<
  TurnkeyServer["api"],
  "initOauth2Authenticate" | "oauth2Authenticate"
> &
  Pick<TurnkeyServer, "encryptXLogin">;

/** The fake organization, with a note of what each step was sent; `otherwise` takes a step's place. */
function noting(otherwise: Partial<Steps> = {}) {
  const steps: Steps = {
    initOauth2Authenticate: turnkey.api.initOauth2Authenticate,
    oauth2Authenticate: turnkey.api.oauth2Authenticate,
    encryptXLogin: turnkey.encryptXLogin,
    ...otherwise,
  };
  const sent: [step: string, input: object][] = [];
  const server: TurnkeyServer = {
    ...turnkey,
    encryptXLogin: steps.encryptXLogin,
    api: {
      ...turnkey.api,
      initOauth2Authenticate: async (input) => {
        sent.push(["key", input]);
        return steps.initOauth2Authenticate(input);
      },
      oauth2Authenticate: async (input) => {
        sent.push(["exchange", input]);
        return steps.oauth2Authenticate(input);
      },
    },
  };
  return { server, sent };
}

beforeEach(() => resetFakeTurnkey());

describe("X's login through Turnkey", () => {
  test("asks for a key, then sends the login encrypted to it: nothing of it can be read", async () => {
    const input = fromX("lena");
    const { server, sent } = noting();
    const identity = await completeXLogin(server, input);
    expect(identity).toMatchObject({
      xUserId: fakeXUserId("lena"),
      handle: "lena",
    });
    // Turnkey's token is for this browser's session key alone.
    const { nonce } = JSON.parse(
      Buffer.from(identity.oidcToken.split(".")[1], "base64url").toString()
    );
    expect(nonce).toBe(sessionKeyNonce(input.publicKey));

    expect(sent).toEqual([
      ["key", firstStep],
      [
        "exchange",
        {
          ...credential,
          encryptedMessage: expect.any(String),
          targetPublicKey: expect.any(String),
        },
      ],
    ]);
    const text = JSON.stringify(sent);
    for (const secret of [input.code, input.codeVerifier, nonce]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(Buffer.from(secret).toString("hex"));
    }
  });

  test("every sign-in gets a key of its own", async () => {
    const { server, sent } = noting();
    await completeXLogin(server, fromX("lena"));
    await completeXLogin(server, fromX("tom"));
    const keys = sent.flatMap(([, input]) =>
      "targetPublicKey" in input ? [input.targetPublicKey] : []
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  test("the X credential's id goes out in lower case, however the setting has it", async () => {
    const { server, sent } = noting();
    const login = loginOf();
    const oauth2CredentialId = login.oauth2CredentialId.toUpperCase();
    expect(oauth2CredentialId).not.toBe(login.oauth2CredentialId);
    expect(
      await exchangeXCode(server, { ...login, oauth2CredentialId })
    ).toEqual(expect.any(String));
    expect(sent).toHaveLength(2);
    for (const [, input] of sent) expect(input).toMatchObject(credential);
  });

  test("a failed step ends the sign-in, and the log names it with Turnkey's number: never a code or a verifier", async () => {
    const input = fromX();
    /** An error that repeats what it was sent, as a message may. */
    const telling = (code: number) =>
      new FakeTurnkeyError(code, `${input.code} ${input.codeVerifier}`);
    const cases: [Partial<Steps>, asked: string[], logged: string][] = [
      [
        // Bench's key isn't allowed the new step.
        {
          initOauth2Authenticate: async () => {
            throw telling(7);
          },
        },
        ["key"],
        "asking Turnkey for a key failed: Turnkey error 7",
      ],
      [
        {
          initOauth2Authenticate: async () => {
            throw new TurnkeyBusyError();
          },
        },
        ["key"],
        "asking Turnkey for a key failed: TurnkeyBusyError",
      ],
      [
        // An activity that waits for someone's approval has no key to give.
        {
          initOauth2Authenticate: async () =>
            ({}) as Awaited<ReturnType<Steps["initOauth2Authenticate"]>>,
        },
        ["key"],
        "asking Turnkey for a key failed: Error",
      ],
      [
        // As the live server encrypts: the fake's key isn't Turnkey's.
        { encryptXLogin },
        ["key"],
        "encrypting the login failed: Error",
      ],
      [
        // X refused the code.
        {
          oauth2Authenticate: async () => {
            throw telling(13);
          },
        },
        ["key", "exchange"],
        "exchanging the code failed: Turnkey error 13",
      ],
      [
        {
          oauth2Authenticate: async () =>
            ({}) as Awaited<ReturnType<Steps["oauth2Authenticate"]>>,
        },
        ["key", "exchange"],
        "exchanging the code failed: Error",
      ],
    ];
    for (const [otherwise, asked, logged] of cases) {
      const { server, sent } = noting(otherwise);
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(completeXLogin(server, input)).rejects.toThrow();
        expect(log.mock.calls).toEqual([[`[x-login] ${logged}`]]);
      } finally {
        log.mockRestore();
      }
      expect(sent.map(([step]) => step)).toEqual(asked);
    }
  });
});

describe("what a login is encrypted to", () => {
  test("the live server takes only a key Turnkey's enclave signed", async () => {
    const { enclaveTargetMessage } =
      await turnkey.api.initOauth2Authenticate(firstStep);
    const message = JSON.parse(enclaveTargetMessage);
    await expect(
      encryptXLogin(loginOf(), enclaveTargetMessage)
    ).rejects.toThrow(`signer key from bundle: ${message.enclaveQuorumPublic}`);
    // Nor one that only claims to be signed by it.
    await expect(
      encryptXLogin(
        loginOf(),
        JSON.stringify({
          ...message,
          enclaveQuorumPublic: PRODUCTION_TLS_FETCHER_SIGN_PUBLIC_KEY,
        })
      )
    ).rejects.toThrow("failed to verify enclave signature");
  });

  test("a key made for another organization is refused", async () => {
    const { enclaveTargetMessage } =
      await turnkey.api.initOauth2Authenticate(firstStep);
    await expect(
      turnkey.encryptXLogin(
        { ...loginOf(), organizationId: "another" },
        enclaveTargetMessage
      )
    ).rejects.toThrow("organization id does not match");
  });
});
