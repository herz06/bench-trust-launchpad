import "./test-env";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions, propertyTimeout } from "@/app/lib/property-testing";
import {
  authenticatorDataOf,
  base64url,
  decompressKey,
  fromBase64url,
} from "@/app/lib/pull-keys/encoding";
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
  type VerifiedPasskey,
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

/** Client data of a sign-in over `bytes`, padded with Chrome's extra member to exactly `length` bytes. */
function clientDataOfLength(bytes: Uint8Array, length: number): Uint8Array {
  const fields = {
    type: "webauthn.get",
    challenge: base64url(bytes),
    origin: ORIGIN,
    crossOrigin: false,
  };
  const bare = encode({ ...fields, other_keys_can_be_added_here: "" }).length;
  const data = encode({
    ...fields,
    other_keys_can_be_added_here: "x".repeat(length - bare),
  });
  expect(data.length).toBe(length);
  return data;
}

/** A CBOR head (RFC 8949): a major type and a length below 65,536. */
const cborHead = (major: number, length: number): number[] =>
  length < 24
    ? [(major << 5) | length]
    : length < 0x100
      ? [(major << 5) | 24, length]
      : [(major << 5) | 25, length >> 8, length & 0xff];
const cborText = (text: string) => {
  const utf8 = new TextEncoder().encode(text);
  return [...cborHead(3, utf8.length), ...utf8];
};
const cborBytes = (bytes: Uint8Array) => [
  ...cborHead(2, bytes.length),
  ...bytes,
];

/** Extensions (a CBOR map) of exactly `length` bytes, 274 or more: one made-up member padded with zeros. */
function extensionsOfLength(length: number): number[] {
  const key = cborText("bench-padding");
  // 1 byte for the map's head, 3 for the byte string's (it holds 256 bytes or more).
  const extensions = [
    0xa1,
    ...key,
    ...cborBytes(new Uint8Array(length - 1 - key.length - 3)),
  ];
  expect(extensions.length).toBe(length);
  return extensions;
}

/** An attestation object as the software credential makes it (format "none"), around any authenticator data. */
const attestationObjectAround = (authenticatorData: Uint8Array) =>
  Uint8Array.from([
    0xa3,
    ...cborText("fmt"),
    ...cborText("none"),
    ...cborText("attStmt"),
    0xa0,
    ...cborText("authData"),
    ...cborBytes(authenticatorData),
  ]);

/**
 * A new passkey's answer over `bytes` whose authenticator data `change`
 * rewrites. Nothing signs an attestation of format "none", so everything
 * else in it stays valid.
 */
async function attestationWith(
  credential: SoftwareCredential,
  bytes: Uint8Array,
  change: (authenticatorData: Uint8Array) => Uint8Array | Promise<Uint8Array>
): Promise<AttestationJSON> {
  const good = await attestationOf(credential, bytes);
  const authenticatorData = authenticatorDataOf(
    fromBase64url(good.attestationObject)
  ).slice();
  return {
    ...good,
    attestationObject: base64url(
      attestationObjectAround(await change(authenticatorData))
    ),
  };
}

/** Sets the flags byte of authenticator data. */
const flagsTo = (flags: number) => (authenticatorData: Uint8Array) => {
  authenticatorData[32] = flags;
  return authenticatorData;
};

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
        'with crossOrigin as the text "true", not a boolean',
        (bytes) => ({
          type: "webauthn.get",
          challenge: base64url(bytes),
          origin: ORIGIN,
          crossOrigin: "true",
        }),
        "the passkey answered inside another site's frame",
      ],
      [
        "with crossOrigin null: only false, or no member at all, is fine",
        (bytes) => ({
          type: "webauthn.get",
          challenge: base64url(bytes),
          origin: ORIGIN,
          crossOrigin: null,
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

    test("no crossOrigin member is fine too: browsers may leave it out", async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const data = encode({
        type: "webauthn.get",
        challenge: base64url(bytes),
        origin: ORIGIN,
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

  test("checked with a stored key that can't check a signature is refused, never taken as valid", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const good = await assertionOf(credential, bytes);
    // x = 1: x³ - 3x + b has no square root mod p, so no point of P-256 has this x.
    const offCurve = Uint8Array.from([0x02, ...new Uint8Array(31), 0x01]);
    expect(() => decompressKey(offCurve)).toThrow("not a point on P-256");
    const keys = [
      offCurve,
      // An x past the field's prime.
      Uint8Array.from([0x03, ...new Uint8Array(32).fill(0xff)]),
      // 33 bytes, but not a compressed key's prefix.
      Uint8Array.from([0x04, ...credential.publicKey.subarray(1)]),
    ];
    for (const publicKey of keys) {
      expect(
        await refusal(
          verifyAssertion(good, { ...expectedFor(bytes), publicKey })
        )
      ).toBe("the key can't check a signature");
    }
  });

  describe("a part over Bench's size limit is refused; at the limit it passes", () => {
    test("client data of 2,048 bytes passes, of 2,049 is refused", async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const expected = {
        ...expectedFor(bytes),
        publicKey: credential.publicKey,
      };
      await verifyAssertion(
        await signedAssertion(
          credential,
          clientDataOfLength(bytes, 2048),
          await authData()
        ),
        expected
      );
      expect(
        await refusal(
          verifyAssertion(
            await signedAssertion(
              credential,
              clientDataOfLength(bytes, 2049),
              await authData()
            ),
            expected
          )
        )
      ).toBe("the client data has a wrong length");
    });

    test("authenticator data of 1,024 bytes (with extensions) passes, of 1,025 is refused", async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const expected = {
        ...expectedFor(bytes),
        publicKey: credential.publicKey,
      };
      const data = encode({
        type: "webauthn.get",
        challenge: base64url(bytes),
        origin: ORIGIN,
        crossOrigin: false,
      });
      // 0x85: user present and verified, extensions follow the 37 bytes.
      await verifyAssertion(
        await signedAssertion(
          credential,
          data,
          await authData(0x85, RP_ID, extensionsOfLength(1024 - 37))
        ),
        expected
      );
      expect(
        await refusal(
          verifyAssertion(
            await signedAssertion(
              credential,
              data,
              await authData(0x85, RP_ID, extensionsOfLength(1025 - 37))
            ),
            expected
          )
        )
      ).toBe("the authenticator data has a wrong length");
    });

    test("a signature of 72 bytes, the most ES256 takes in DER, passes; the same signature in 73 bytes is refused", async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const good = await assertionOf(credential, bytes);
      const expected = {
        ...expectedFor(bytes),
        publicKey: credential.publicKey,
      };
      // 72 bytes when r and s both need a leading zero byte: one signature in four.
      let longest: Uint8Array = fromBase64url(good.signature);
      for (let tries = 0; longest.length < 72 && tries < 100; tries += 1)
        longest = await credential.signRaw(
          fromBase64url(good.authenticatorData),
          fromBase64url(good.clientDataJSON)
        );
      expect(longest.length).toBe(72);
      await verifyAssertion(
        { ...good, signature: base64url(longest) },
        expected
      );
      // One more leading zero in r: the DER reader still reads the same r and s, so only the length refuses it.
      const padded = Uint8Array.from([
        0x30,
        longest[1] + 1,
        0x02,
        longest[3] + 1,
        0x00,
        ...longest.subarray(4),
      ]);
      expect(padded.length).toBe(73);
      expect(
        await refusal(
          verifyAssertion({ ...good, signature: base64url(padded) }, expected)
        )
      ).toBe("the signature has a wrong length");
    });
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

  describe("authenticator data that isn't Bench's is refused, as for an assertion", () => {
    const cases: Array<
      [
        string,
        (authenticatorData: Uint8Array) => Uint8Array | Promise<Uint8Array>,
        string,
      ]
    > = [
      [
        "another site's RP ID",
        async (authenticatorData) => {
          authenticatorData.set(await rpIdHash("evil.example"));
          return authenticatorData;
        },
        "the passkey belongs to another site (RP ID)",
      ],
      ["without user presence", flagsTo(0x44), "the user wasn't present"],
      [
        "without user verification",
        flagsTo(0x41),
        "the user wasn't verified (no PIN or biometric)",
      ],
      [
        "without the new credential's flag",
        flagsTo(0x05),
        "the new passkey's data has no credential",
      ],
    ];
    for (const [name, change, reason] of cases) {
      test(name, async () => {
        const credential = await createSoftwareCredential(ORIGIN);
        const bytes = challenge();
        expect(
          await refusal(
            verifyAttestation(
              await attestationWith(credential, bytes, change),
              expectedFor(bytes)
            )
          )
        ).toBe(reason);
      });
    }

    test("rebuilt unchanged, the answer is the same bytes and passes: each case changes only what it names", async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const rebuilt = await attestationWith(credential, bytes, (data) => data);
      expect(rebuilt).toEqual(await attestationOf(credential, bytes));
      const verified = await verifyAttestation(rebuilt, expectedFor(bytes));
      expect(verified.publicKey).toEqual(credential.publicKey);
    });
  });

  test("authenticator data of 2,124 bytes (with extensions) passes, of 2,125 is refused", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    // 2,124: an assertion's 1,024 bytes, and 1,100 more for the new credential (its id and key).
    const extendedTo = (length: number) => (authenticatorData: Uint8Array) => {
      authenticatorData[32] |= 0x80; // extensions follow the credential
      return Uint8Array.from([
        ...authenticatorData,
        ...extensionsOfLength(length - authenticatorData.length),
      ]);
    };
    const verified = await verifyAttestation(
      await attestationWith(credential, bytes, extendedTo(2124)),
      expectedFor(bytes)
    );
    expect(verified.publicKey).toEqual(credential.publicKey);
    expect(
      await refusal(
        verifyAttestation(
          await attestationWith(credential, bytes, extendedTo(2125)),
          expectedFor(bytes)
        )
      )
    ).toBe("the authenticator data is too long");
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
    "any single byte changed in the attestation object is refused or still gives exactly the same passkey; in the RP ID hash, or flags without presence, verification or the credential, always refused",
    async () => {
      const credential = await createSoftwareCredential(ORIGIN);
      const bytes = challenge();
      const good = await attestationOf(credential, bytes);
      const object = fromBase64url(good.attestationObject);
      // The authenticator data is the object's last member: its RP ID hash (32 bytes), then its flags.
      const authenticatorData = authenticatorDataOf(object);
      const rpIdHashAt = object.length - authenticatorData.length;
      const flagsAt = rpIdHashAt + 32;
      expect(base64url(object.subarray(rpIdHashAt))).toBe(
        base64url(authenticatorData)
      );
      const flagRefusals = [
        "the user wasn't present",
        "the user wasn't verified (no PIN or biometric)",
        "the new passkey's data has no credential",
      ];
      await fc.assert(
        fc.asyncProperty(
          // A third of the changes anywhere, a third in the RP ID hash, a third in the flags.
          fc.oneof(
            fc.nat().map((at) => at % object.length),
            fc.integer({ min: rpIdHashAt, max: flagsAt - 1 }),
            fc.constant(flagsAt)
          ),
          fc.integer({ min: 1, max: 255 }),
          async (index, delta) => {
            const raw = object.slice();
            raw[index] = (raw[index] + delta) % 256;
            const verify = () =>
              verifyAttestation(
                { ...good, attestationObject: base64url(raw) },
                expectedFor(bytes)
              );
            if (index >= rpIdHashAt && index < flagsAt) {
              expect(await refusal(verify())).toBe(
                "the passkey belongs to another site (RP ID)"
              );
              return;
            }
            // User present (0x01), user verified (0x04), attested credential data (0x40).
            if (index === flagsAt && (raw[index] & 0x45) !== 0x45) {
              expect(flagRefusals).toContain(await refusal(verify()));
              return;
            }
            let verified: VerifiedPasskey;
            try {
              verified = await verify();
            } catch (error) {
              expect(error).toBeInstanceOf(WebAuthnError);
              return;
            }
            // An attestation's statement, the AAGUID, the counter and the other flags aren't read: a
            // change there may pass, but never with another key or credential.
            expect(verified.publicKey).toEqual(credential.publicKey);
            expect(base64url(verified.credentialId)).toBe(
              base64url(credential.credentialId)
            );
          }
        ),
        propertyOptions(200)
      );
    },
    propertyTimeout(60_000)
  );
});

/**
 * What the verifier takes that a stricter one wouldn't, pinned as it is
 * (the second review's T17, on H-36): none of it is a check a remote
 * attacker could use, because every answer is over a challenge Bench made
 * and takes once (passkey-flows.test.ts: each answer works once). A change
 * here is a decision, not a fix.
 */
describe("residuals the verifier takes, pinned (T17)", () => {
  /** A DER sequence of `r` and `s` as 32 bytes each, its length in the long form: not DER's shortest. */
  function laxDer(der: Uint8Array): Uint8Array {
    const ints: Uint8Array[] = [];
    let at = 2;
    for (let n = 0; n < 2; n++) {
      const size = der[at + 1];
      const value = der.subarray(at + 2, at + 2 + size);
      // The value as 32 bytes: a leading zero dropped, short ones padded.
      const fixed = new Uint8Array(32);
      fixed.set(
        value.subarray(Math.max(0, value.length - 32)),
        32 - Math.min(32, value.length)
      );
      ints.push(fixed);
      at += 2 + size;
    }
    return Uint8Array.from([
      0x30,
      0x81,
      68,
      0x02,
      32,
      ...ints[0],
      0x02,
      32,
      ...ints[1],
    ]);
  }

  test("a new passkey of format 'none', or of a format Bench doesn't know, with any statement: the statement isn't read", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const good = await attestationOf(credential, bytes);
    const authenticatorData = authenticatorDataOf(
      fromBase64url(good.attestationObject)
    );
    for (const [format, statement] of [
      ["none", [0xa0]],
      ["packed", [0xa1, ...cborText("alg"), 0x26]],
      [
        "made-up",
        [0xa1, ...cborText("sig"), ...cborBytes(new Uint8Array(70).fill(9))],
      ],
    ] as const) {
      const object = Uint8Array.from([
        0xa3,
        ...cborText("fmt"),
        ...cborText(format),
        ...cborText("attStmt"),
        ...statement,
        ...cborText("authData"),
        ...cborBytes(authenticatorData),
      ]);
      const verified = await verifyAttestation(
        { ...good, attestationObject: base64url(object) },
        expectedFor(bytes)
      );
      expect(verified.publicKey).toEqual(credential.publicKey);
    }
  });

  test("a credential id of one byte (WebAuthn says 16 at the least)", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const good = await attestationOf(credential, bytes);
    const data = authenticatorDataOf(fromBase64url(good.attestationObject));
    // rpIdHash (32), flags (1), counter (4), AAGUID (16), then the id's length (2) and the id.
    const idLength = (data[53] << 8) | data[54];
    const oneByte = Uint8Array.from([
      ...data.subarray(0, 53),
      0,
      1,
      0x07,
      ...data.subarray(55 + idLength),
    ]);
    const verified = await verifyAttestation(
      {
        ...good,
        credentialId: base64url(Uint8Array.of(0x07)),
        attestationObject: base64url(attestationObjectAround(oneByte)),
      },
      expectedFor(bytes)
    );
    expect(verified.credentialId).toEqual(Uint8Array.of(0x07));
    expect(verified.publicKey).toEqual(credential.publicKey);
  });

  test("backed up (BS) without backup eligible (BE): the backup flags aren't read", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const clientData = encode({
      type: "webauthn.get",
      challenge: base64url(bytes),
      origin: ORIGIN,
    });
    // User present, user verified, and BS (0x10) without BE (0x08).
    await verifyAssertion(
      await signedAssertion(credential, clientData, await authData(0x15)),
      { ...expectedFor(bytes), publicKey: credential.publicKey }
    );
  });

  test("extension bytes that aren't CBOR: an assertion's extensions aren't read", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const clientData = encode({
      type: "webauthn.get",
      challenge: base64url(bytes),
      origin: ORIGIN,
    });
    await verifyAssertion(
      await signedAssertion(
        credential,
        clientData,
        await authData(0x85, RP_ID, [0xff, 0x00, 0x13])
      ),
      { ...expectedFor(bytes), publicKey: credential.publicKey }
    );
  });

  test("a signature in DER that isn't DER's shortest: the long form of a length, integers without their sign byte", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const clientData = encode({
      type: "webauthn.get",
      challenge: base64url(bytes),
      origin: ORIGIN,
    });
    const authenticatorData = await authData(0x05);
    const der = await credential.signRaw(authenticatorData, clientData);
    const lax = laxDer(der);
    expect(lax.length).toBe(71);
    expect(base64url(lax)).not.toBe(base64url(der));
    await verifyAssertion(
      toAssertionJSON({
        credentialId: credential.credentialId,
        authenticatorData,
        clientDataJSON: clientData,
        signatureDer: lax,
      }),
      { ...expectedFor(bytes), publicKey: credential.publicKey }
    );
  });

  test("client data naming its origin twice: JSON's last one counts, and it must be Bench's", async () => {
    const credential = await createSoftwareCredential(ORIGIN);
    const bytes = challenge();
    const text = (first: string, last: string) =>
      new TextEncoder().encode(
        `{"type":"webauthn.get","challenge":"${base64url(bytes)}","origin":"${first}","origin":"${last}"}`
      );
    const expected = { ...expectedFor(bytes), publicKey: credential.publicKey };
    await verifyAssertion(
      await signedAssertion(
        credential,
        text("https://evil.example", ORIGIN),
        await authData(0x05)
      ),
      expected
    );
    expect(
      await refusal(
        verifyAssertion(
          await signedAssertion(
            credential,
            text(ORIGIN, "https://evil.example"),
            await authData(0x05)
          ),
          expected
        )
      )
    ).toBe("the passkey answered for another origin");
  });
});
