import "./test-env";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions, propertyTimeout } from "@/app/lib/property-testing";
import { base64url, fromBase64url } from "@/app/lib/pull-keys/encoding";
import {
  createSoftwareCredential,
  type SoftwareCredential,
} from "@/app/lib/pull-keys/software-passkey.dev";
import {
  toAssertionJSON,
  toAttestationJSON,
  type AssertionJSON,
  type AttestationJSON,
} from "@/app/lib/passkeys/wire";
import {
  verifyAssertion,
  verifyAttestation,
  WebAuthnError,
  type Expected,
} from "./webauthn-verify";

const ORIGIN = "http://localhost:3002";
const RP_ID = "localhost";
const challenge = () => crypto.getRandomValues(new Uint8Array(32));
const expectedFor = (bytes: Uint8Array): Expected => ({
  challenge: bytes,
  rpId: RP_ID,
  origin: ORIGIN,
});
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

async function assertionOf(
  credential: SoftwareCredential,
  bytes: Uint8Array
): Promise<AssertionJSON> {
  const parts = await credential.assert(bytes);
  return toAssertionJSON({ credentialId: credential.credentialId, ...parts });
}

async function attestationOf(
  credential: SoftwareCredential,
  bytes: Uint8Array
): Promise<AttestationJSON> {
  const parts = await credential.attest(bytes);
  return toAttestationJSON({ credentialId: credential.credentialId, ...parts });
}

/** An assertion over any client data and authenticator data, signed by the credential. */
async function signedAssertion(
  credential: SoftwareCredential,
  clientData: Uint8Array,
  authenticatorData: Uint8Array
): Promise<AssertionJSON> {
  return toAssertionJSON({
    credentialId: credential.credentialId,
    authenticatorData,
    clientDataJSON: clientData,
    signatureDer: await credential.signRaw(authenticatorData, clientData),
  });
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WebAuthnError) return error.reason;
    throw error;
  }
  throw new Error("expected the passkey's answer to be refused");
}

async function rpIdHash(rpId = RP_ID) {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId))
  );
}

const authData = async (flags = 0x05, rpId = RP_ID, extra: number[] = []) =>
  Uint8Array.from([...(await rpIdHash(rpId)), flags, 0, 0, 0, 0, ...extra]);

describe("an assertion", () => {
  test("by the member's passkey over Bench's challenge passes", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    await verifyAssertion(await assertionOf(credential, bytes), {
      ...expectedFor(bytes),
      publicKey: credential.publicKey,
    });
  });

  test("by another passkey is refused", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const other = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    expect(
      await refusal(
        verifyAssertion(await assertionOf(other, bytes), {
          ...expectedFor(bytes),
          publicKey: credential.publicKey,
        })
      )
    ).toBe("the signature doesn't match the passkey");
  });

  test("over another challenge is refused", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    expect(
      await refusal(
        verifyAssertion(await assertionOf(credential, challenge()), {
          ...expectedFor(challenge()),
          publicKey: credential.publicKey,
        })
      )
    ).toBe("the challenge isn't the one Bench made");
  });

  test("for another origin, or made on another site, is refused", async () => {
    const elsewhere = await createSoftwareCredential(
      "http://evil.localhost:3002"
    );
    const bytes = challenge();
    // Same RP ID hash would be needed too; the origin is checked first.
    expect(
      await refusal(
        verifyAssertion(await assertionOf(elsewhere, bytes), {
          ...expectedFor(bytes),
          publicKey: elsewhere.publicKey,
        })
      )
    ).toBe("the passkey answered for another origin");
  });

  describe("client data that isn't exactly Bench's is refused, signature and all", () => {
    const cases: Array<[string, (bytes: Uint8Array) => unknown, string]> = [
      [
        "the type of a creation",
        (bytes) => ({
          type: "webauthn.create",
          challenge: base64url(bytes),
          origin: ORIGIN,
        }),
        "the client data's type isn't webauthn.get",
      ],
      [
        "no challenge",
        () => ({ type: "webauthn.get", origin: ORIGIN }),
        "the client data has no challenge",
      ],
      [
        "made inside another site's frame",
        (bytes) => ({
          type: "webauthn.get",
          challenge: base64url(bytes),
          origin: ORIGIN,
          crossOrigin: true,
        }),
        "the passkey answered inside another site's frame",
      ],
      [
        "naming a top origin",
        (bytes) => ({
          type: "webauthn.get",
          challenge: base64url(bytes),
          origin: ORIGIN,
          crossOrigin: false,
          topOrigin: "https://evil.example",
        }),
        "the passkey answered inside another site's frame",
      ],
      [
        "an origin with a path",
        (bytes) => ({
          type: "webauthn.get",
          challenge: base64url(bytes),
          origin: `${ORIGIN}/`,
        }),
        "the passkey answered for another origin",
      ],
      [
        "a padded challenge",
        (bytes) => ({
          type: "webauthn.get",
          challenge: `${base64url(bytes)}=`,
          origin: ORIGIN,
        }),
        "the challenge isn't canonical base64url",
      ],
      ["an array", () => [], "the client data isn't an object"],
    ];
    for (const [name, data, reason] of cases) {
      test(name, async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const bytes = challenge();
        const assertion = await signedAssertion(
          credential,
          encode(data(bytes)),
          await authData()
        );
        expect(
          await refusal(
            verifyAssertion(assertion, {
              ...expectedFor(bytes),
              publicKey: credential.publicKey,
            })
          )
        ).toBe(reason);
      });
    }

    test("Chrome's extra member is fine: the data is read as JSON, not matched", async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const data = encode({
        type: "webauthn.get",
        challenge: base64url(bytes),
        origin: ORIGIN,
        crossOrigin: false,
        other_keys_can_be_added_here:
          "do not compare clientDataJSON against a template",
      });
      await verifyAssertion(
        await signedAssertion(credential, data, await authData()),
        {
          ...expectedFor(bytes),
          publicKey: credential.publicKey,
        }
      );
    });

    test("bytes that aren't UTF-8 JSON", async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const assertion = await signedAssertion(
        credential,
        Uint8Array.of(0xff, 0xfe, 0x7b),
        await authData()
      );
      expect(
        await refusal(
          verifyAssertion(assertion, {
            ...expectedFor(bytes),
            publicKey: credential.publicKey,
          })
        )
      ).toBe("the client data isn't JSON");
    });
  });

  describe("authenticator data that isn't Bench's is refused, signature and all", () => {
    const data = (bytes: Uint8Array) =>
      encode({
        type: "webauthn.get",
        challenge: base64url(bytes),
        origin: ORIGIN,
        crossOrigin: false,
      });
    const cases: Array<[string, () => Promise<Uint8Array>, string]> = [
      [
        "another site's RP ID",
        () => authData(0x05, "evil.example"),
        "the passkey belongs to another site (RP ID)",
      ],
      [
        "without user presence",
        () => authData(0x04),
        "the user wasn't present",
      ],
      [
        "without user verification",
        () => authData(0x01),
        "the user wasn't verified (no PIN or biometric)",
      ],
      [
        "carrying a new credential",
        () => authData(0x45),
        "an assertion carries a new credential",
      ],
      [
        "with trailing bytes",
        () => authData(0x05, RP_ID, [0]),
        "the authenticator data has trailing bytes",
      ],
      [
        "too short",
        async () => (await authData()).subarray(0, 36),
        "the authenticator data is too short",
      ],
    ];
    for (const [name, makeAuthData, reason] of cases) {
      test(name, async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const bytes = challenge();
        const assertion = await signedAssertion(
          credential,
          data(bytes),
          await makeAuthData()
        );
        expect(
          await refusal(
            verifyAssertion(assertion, {
              ...expectedFor(bytes),
              publicKey: credential.publicKey,
            })
          )
        ).toBe(reason);
      });
    }

    test("extensions may follow when their flag says so", async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      // 0xa0: an empty CBOR map of extensions.
      const assertion = await signedAssertion(
        credential,
        data(bytes),
        await authData(0x85, RP_ID, [0xa0])
      );
      await verifyAssertion(assertion, {
        ...expectedFor(bytes),
        publicKey: credential.publicKey,
      });
    });
  });

  test("a signature that isn't DER, or a credential id that isn't base64url, is refused", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const good = await assertionOf(credential, bytes);
    const expected = { ...expectedFor(bytes), publicKey: credential.publicKey };
    expect(
      await refusal(
        verifyAssertion(
          { ...good, signature: base64url(new Uint8Array(64).fill(1)) },
          expected
        )
      )
    ).toBe("the signature isn't an ES256 signature");
    expect(
      await refusal(verifyAssertion({ ...good, credentialId: "a+b" }, expected))
    ).toBe("the credential id isn't canonical base64url");
  });

  test(
    "any single byte changed anywhere is refused, as a WebAuthnError and nothing else",
    async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const good = await assertionOf(credential, bytes);
      const expected = {
        ...expectedFor(bytes),
        publicKey: credential.publicKey,
      };
      const fields = [
        "authenticatorData",
        "clientDataJSON",
        "signature",
      ] as const;
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(...fields),
          fc.nat(),
          fc.integer({ min: 1, max: 255 }),
          async (field, at, delta) => {
            const raw = fromBase64url(good[field]);
            const index = at % raw.length;
            raw[index] = (raw[index] + delta) % 256;
            const changed = { ...good, [field]: base64url(raw) };
            const reason = await refusal(verifyAssertion(changed, expected));
            expect(typeof reason).toBe("string");
          }
        ),
        propertyOptions(150)
      );
    },
    propertyTimeout(60_000)
  );
});

describe("a new passkey (attestation)", () => {
  test("made over Bench's challenge gives its credential id and key", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const verified = await verifyAttestation(
      await attestationOf(credential, bytes),
      expectedFor(bytes)
    );
    expect(base64url(verified.credentialId)).toBe(
      base64url(credential.credentialId)
    );
    expect(verified.publicKey).toEqual(credential.publicKey);
  });

  test("the same seed makes the same credential, so dev members keep theirs", async () => {
    const one = await createSoftwareCredential(ORIGIN, { seed: "dev-member" });
    const two = await createSoftwareCredential(ORIGIN, { seed: "dev-member" });
    expect(base64url(one.credentialId)).toBe(base64url(two.credentialId));
    expect(one.publicKey).toEqual(two.publicKey);
    const bytes = challenge();
    await verifyAssertion(await assertionOf(two, bytes), {
      ...expectedFor(bytes),
      publicKey: one.publicKey,
    });
  });

  test("over another challenge, for another type or origin, is refused", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const good = await attestationOf(credential, bytes);
    expect(
      await refusal(verifyAttestation(good, expectedFor(challenge())))
    ).toBe("the challenge isn't the one Bench made");
    const asGet = {
      ...good,
      clientDataJSON: base64url(
        encode({
          type: "webauthn.get",
          challenge: base64url(bytes),
          origin: ORIGIN,
        })
      ),
    };
    expect(await refusal(verifyAttestation(asGet, expectedFor(bytes)))).toBe(
      "the client data's type isn't webauthn.create"
    );
    const elsewhere = await attestationOf(
      await createSoftwareCredential("http://localhost:4000"),
      bytes
    );
    expect(
      await refusal(verifyAttestation(elsewhere, expectedFor(bytes)))
    ).toBe("the passkey answered for another origin");
  });

  test("naming another credential id than the one inside is refused", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const good = await attestationOf(credential, bytes);
    expect(
      await refusal(
        verifyAttestation(
          { ...good, credentialId: base64url(new Uint8Array(16).fill(9)) },
          expectedFor(bytes)
        )
      )
    ).toBe("the credential id isn't the one the browser named");
  });

  test("a key that isn't ES256 on P-256, or a point off the curve, is refused", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const good = await attestationOf(credential, bytes);
    const object = fromBase64url(good.attestationObject);
    // The COSE key's algorithm -7 (0x26) becomes -8 (0x27, EdDSA): "3, -7" is 0x03 0x26.
    const algorithm = object.findIndex(
      (byte, i) => byte === 0x03 && object[i + 1] === 0x26
    );
    expect(algorithm).toBeGreaterThan(0);
    const eddsa = object.slice();
    eddsa[algorithm + 1] = 0x27;
    expect(
      await refusal(
        verifyAttestation(
          { ...good, attestationObject: base64url(eddsa) },
          expectedFor(bytes)
        )
      )
    ).toBe("the passkey is not ES256 on P-256");
    // The last byte is the key's y coordinate's last byte: changed, the point is off the curve.
    const offCurve = object.slice();
    offCurve[offCurve.length - 1] ^= 0x01;
    expect(
      await refusal(
        verifyAttestation(
          { ...good, attestationObject: base64url(offCurve) },
          expectedFor(bytes)
        )
      )
    ).toBe("the COSE key is not a point on P-256");
  });

  test("an attestation object that isn't one is refused", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const good = await attestationOf(credential, bytes);
    expect(
      await refusal(
        verifyAttestation(
          { ...good, attestationObject: base64url(Uint8Array.of(1, 2, 3)) },
          expectedFor(bytes)
        )
      )
    ).toBe("the attestation object can't be read");
  });

  test(
    "any single byte changed in the attestation object is refused or still gives exactly the same passkey",
    async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const good = await attestationOf(credential, bytes);
      const object = fromBase64url(good.attestationObject);
      await fc.assert(
        fc.asyncProperty(
          fc.nat(),
          fc.integer({ min: 1, max: 255 }),
          async (at, delta) => {
            const raw = object.slice();
            const index = at % raw.length;
            raw[index] = (raw[index] + delta) % 256;
            try {
              const verified = await verifyAttestation(
                { ...good, attestationObject: base64url(raw) },
                expectedFor(bytes)
              );
              // An attestation's statement and the AAGUID aren't read: a change there may pass, but
              // never with another key or credential.
              expect(verified.publicKey).toEqual(credential.publicKey);
              expect(base64url(verified.credentialId)).toBe(
                base64url(credential.credentialId)
              );
            } catch (error) {
              expect(error).toBeInstanceOf(WebAuthnError);
            }
          }
        ),
        propertyOptions(200)
      );
    },
    propertyTimeout(60_000)
  );
});
