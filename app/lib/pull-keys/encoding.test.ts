/**
 * The browser's pull-key encoders against the program's golden vectors
 * (anchor/programs/bench/tests/fixtures/vectors.json, written by the Rust tests),
 * so both sides produce exactly the same bytes. No network, no database:
 *   bun test app/lib/pull-keys
 */
import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  getClientDataEncoder,
  getPasskeyApprovalEncoder,
  KEY_APPROVAL_DOMAIN as PROGRAM_KEY_APPROVAL_DOMAIN,
  KEY_APPROVAL_FIRST_KEY,
  KEY_APPROVAL_REPLACEMENT,
  MAX_KEY_APPROVAL_LIFETIME as PROGRAM_MAX_KEY_APPROVAL_LIFETIME,
} from "../../generated/bench";
import {
  APPROVAL_LIFETIME,
  approvalExpiry,
  approvalStart,
  base64url,
  bytesToHex,
  CLOCK_TOLERANCE,
  clientDataFormat,
  compressPoint,
  compressSpki,
  decompressKey,
  derToLowS,
  ED25519_PROGRAM_ADDRESS,
  findSigningKey,
  FRAMED_APPROVAL_REFUSAL,
  fromBase64url,
  MAX_APPROVAL_LIFETIME,
  hexToBytes,
  KEY_APPROVAL_DOMAIN,
  KEY_APPROVAL_LIFETIME,
  KEY_APPROVAL_MESSAGE_LENGTH,
  keyApprovalMessage,
  KeyApprovalStep,
  KeyChangeAction,
  keyChangeChallenge,
  keyChangeChallengePreimage,
  MAX_KEY_APPROVAL_LIFETIME,
  readKeyApprovalMessage,
  publicKeyFromAttestationObject,
  pullChallenge,
  pullChallengePreimage,
  pullKeyChallenge,
  pullKeyChallengePreimage,
  secp256r1InstructionData,
  signedMessage,
  toSignedApproval,
  verifyPasskeySignature,
} from "./encoding";

const utf8 = (text: string) => new TextEncoder().encode(text);
const programId = address(vectors.programId);
const owner = address(vectors.owner);
const origin = vectors.origin;
const assertion = vectors.assertion;
const passkey = hexToBytes(vectors.passkey.publicKeyHex);
const proofChallenge = hexToBytes(vectors.pullKeyProof.challengeHex);

test("the vectors are for this program", () => {
  expect(programId).toBe(BENCH_PROGRAM_ADDRESS);
});

describe("keys", () => {
  test("SPKI from getPublicKey() becomes the 33-byte key", () => {
    expect(bytesToHex(compressSpki(hexToBytes(vectors.passkey.spkiHex)))).toBe(
      vectors.passkey.publicKeyHex
    );
  });

  test("a compressed key decompresses to the original point", () => {
    expect(bytesToHex(decompressKey(passkey))).toBe(
      vectors.passkey.uncompressedHex
    );
  });

  test("anything but an uncompressed P-256 SPKI is refused", () => {
    const spki = hexToBytes(vectors.passkey.spkiHex);
    expect(() => compressSpki(spki.slice(0, 90))).toThrow();
    const otherCurve = spki.slice();
    otherCurve[20] ^= 1;
    expect(() => compressSpki(otherCurve)).toThrow();
  });

  test("COSE fallback: the key inside an attestation object", () => {
    const point = hexToBytes(vectors.passkey.uncompressedHex);
    const x = point.slice(1, 33);
    const y = point.slice(33, 65);
    // COSE EC2 key {1: 2, 3: -7, -1: 1, -2: x, -3: y}, CBOR-encoded.
    const cose = Uint8Array.from([
      0xa5,
      0x01,
      0x02,
      0x03,
      0x26,
      0x20,
      0x01,
      0x21,
      0x58,
      0x20,
      ...x,
      0x22,
      0x58,
      0x20,
      ...y,
    ]);
    const credentialId = Uint8Array.from([1, 2, 3, 4]);
    const authData = Uint8Array.from([
      ...new Uint8Array(32), // rpIdHash
      0x45, // user present, user verified, attested credential data
      0,
      0,
      0,
      0, // sign count
      ...new Uint8Array(16), // AAGUID
      0,
      credentialId.length,
      ...credentialId,
      ...cose,
    ]);
    // {"fmt": "none", "attStmt": {}, "authData": <bytes>}
    const attestationObject = Uint8Array.from([
      0xa3,
      0x63,
      ...utf8("fmt"),
      0x64,
      ...utf8("none"),
      0x67,
      ...utf8("attStmt"),
      0xa0,
      0x68,
      ...utf8("authData"),
      0x59,
      authData.length >> 8,
      authData.length & 0xff,
      ...authData,
    ]);
    expect(bytesToHex(publicKeyFromAttestationObject(attestationObject))).toBe(
      vectors.passkey.publicKeyHex
    );
    expect(bytesToHex(compressPoint(x, y))).toBe(vectors.passkey.publicKeyHex);
  });
});

describe("signatures", () => {
  test("a DER signature becomes r‖s", () => {
    expect(bytesToHex(derToLowS(hexToBytes(assertion.signatureDerHex)))).toBe(
      assertion.signatureHex
    );
  });

  test("a high-S signature is normalized to low-S, which the precompile requires", () => {
    expect(
      bytesToHex(derToLowS(hexToBytes(assertion.highSSignatureDerHex)))
    ).toBe(assertion.signatureHex);
    expect(assertion.highSSignatureHex).not.toBe(assertion.signatureHex);
  });

  test("malformed DER is refused", () => {
    const der = hexToBytes(assertion.signatureDerHex);
    expect(() => derToLowS(der.slice(0, -1))).toThrow();
    expect(() => derToLowS(Uint8Array.from([0x31, ...der.slice(1)]))).toThrow();
    expect(() => derToLowS(Uint8Array.from([...der, 0]))).toThrow();
  });

  test("the signed message is authenticatorData ‖ SHA-256(clientDataJSON)", () => {
    const message = signedMessage(
      hexToBytes(assertion.authenticatorDataHex),
      utf8(assertion.clientDataJSON.standard)
    );
    expect(bytesToHex(message)).toBe(assertion.messageHex);
  });

  test("WebCrypto verifies the passkey signature and finds which key made it", async () => {
    const signature = hexToBytes(assertion.signatureHex);
    const message = hexToBytes(assertion.messageHex);
    expect(await verifyPasskeySignature(passkey, signature, message)).toBe(
      true
    );
    const other = hexToBytes(vectors.keyChange.cancelRecovery.keyHex);
    expect(await verifyPasskeySignature(other, signature, message)).toBe(false);
    expect(await findSigningKey([other, passkey], signature, message)).toEqual(
      passkey
    );
    expect(await findSigningKey([other], signature, message)).toBeNull();
  });
});

describe("secp256r1 instruction", () => {
  test("exactly the program's layout: one signature, everything inside the instruction", () => {
    const data = secp256r1InstructionData({
      publicKey: passkey,
      signature: hexToBytes(assertion.signatureHex),
      message: hexToBytes(assertion.messageHex),
    });
    expect(bytesToHex(data)).toBe(assertion.secp256r1InstructionDataHex);
  });

  test("a wrong key or signature length is refused", () => {
    const message = hexToBytes(assertion.messageHex);
    expect(() =>
      secp256r1InstructionData({
        publicKey: passkey.slice(1),
        signature: new Uint8Array(64),
        message,
      })
    ).toThrow();
    expect(() =>
      secp256r1InstructionData({
        publicKey: passkey,
        signature: new Uint8Array(63),
        message,
      })
    ).toThrow();
  });
});

describe("challenges", () => {
  test("a new key's proof", () => {
    const proof = vectors.pullKeyProof;
    const key = hexToBytes(proof.keyHex);
    const expiresAt = BigInt(proof.expiresAt);
    expect(
      bytesToHex(pullKeyChallengePreimage(programId, owner, key, expiresAt))
    ).toBe(proof.preimageHex);
    const challenge = pullKeyChallenge(programId, owner, key, expiresAt);
    expect(bytesToHex(challenge)).toBe(proof.challengeHex);
    expect(base64url(challenge)).toBe(proof.challengeBase64url);
  });

  // The one key change a registered key approves since 2026-11-28.
  test.each([["cancelRecovery", KeyChangeAction.CancelRecovery]] as const)(
    "a key change: %s",
    (name, action) => {
      const vector = vectors.keyChange[name];
      expect(vector.action).toBe(action);
      const key = hexToBytes(vector.keyHex);
      const counter = BigInt(vector.counter);
      const expiresAt = BigInt(vector.expiresAt);
      expect(
        bytesToHex(
          keyChangeChallengePreimage(
            programId,
            owner,
            action,
            key,
            counter,
            expiresAt
          )
        )
      ).toBe(vector.preimageHex);
      const challenge = keyChangeChallenge(
        programId,
        owner,
        action,
        key,
        counter,
        expiresAt
      );
      expect(bytesToHex(challenge)).toBe(vector.challengeHex);
      expect(base64url(challenge)).toBe(vector.challengeBase64url);
    }
  );

  test("a pull", () => {
    const vector = vectors.pull;
    const mint = address(vector.mint);
    const counter = BigInt(vector.counter);
    const expiresAt = BigInt(vector.expiresAt);
    expect(
      bytesToHex(pullChallengePreimage(programId, mint, counter, expiresAt))
    ).toBe(vector.preimageHex);
    const challenge = pullChallenge(programId, mint, counter, expiresAt);
    expect(bytesToHex(challenge)).toBe(vector.challengeHex);
    expect(base64url(challenge)).toBe(vector.challengeBase64url);
    // Another token, the next counter or another expiry: another challenge.
    expect(
      bytesToHex(pullChallenge(programId, owner, counter, expiresAt))
    ).not.toBe(vector.challengeHex);
    expect(
      bytesToHex(pullChallenge(programId, mint, counter + 1n, expiresAt))
    ).not.toBe(vector.challengeHex);
    expect(
      bytesToHex(pullChallenge(programId, mint, counter, expiresAt + 1n))
    ).not.toBe(vector.challengeHex);
  });

  test("base64url round-trips", () => {
    expect(
      bytesToHex(fromBase64url(vectors.pullKeyProof.challengeBase64url))
    ).toBe(vectors.pullKeyProof.challengeHex);
  });
});

describe("client data formats", () => {
  const encode = (json: string) =>
    bytesToHex(
      new Uint8Array(
        getClientDataEncoder().encode(
          clientDataFormat(utf8(json), proofChallenge, origin)
        )
      )
    );

  test("what browsers produce is a one-byte format code", () => {
    expect(encode(assertion.clientDataJSON.standard)).toBe(
      assertion.clientDataBorshHex.standard
    );
    expect(encode(assertion.clientDataJSON.chromeExtra)).toBe(
      assertion.clientDataBorshHex.chromeExtra
    );
  });

  test("anything else sends the bytes after the challenge", () => {
    const format = clientDataFormat(
      utf8(assertion.clientDataJSON.other),
      proofChallenge,
      origin
    );
    expect(format.__kind).toBe("Raw");
    if (format.__kind === "Raw")
      expect(new TextDecoder().decode(format.fields[0])).toBe(
        assertion.otherSuffix
      );
    expect(encode(assertion.clientDataJSON.other)).toBe(
      assertion.clientDataBorshHex.other
    );
  });

  test("client data from another site, or over another challenge, is refused", () => {
    const json = assertion.clientDataJSON.standard;
    expect(() =>
      clientDataFormat(utf8(json), proofChallenge, "https://bench.markets")
    ).toThrow();
    expect(() =>
      clientDataFormat(
        utf8(json.replace("http://localhost:3000", "http://evil.test")),
        proofChallenge,
        origin
      )
    ).toThrow();
    expect(() =>
      clientDataFormat(utf8(json), new Uint8Array(32), origin)
    ).toThrow();
    expect(() =>
      clientDataFormat(
        utf8(json.replace("webauthn.get", "webauthn.create")),
        proofChallenge,
        origin
      )
    ).toThrow();
  });

  test("an approval made while Bench was shown inside another site is refused, as the program refuses it", () => {
    // What a browser writes for a page in another site's frame: the
    // origin, then crossOrigin true, then the site around it.
    const head = assertion.clientDataJSON.other.slice(
      0,
      assertion.clientDataJSON.other.length - assertion.otherSuffix.length
    );
    const framed = (rest: string) =>
      utf8(`${head}","origin":"${origin}"${rest}`);
    for (const rest of [
      ',"crossOrigin":true,"topOrigin":"https://evil.test"}',
      ',"crossOrigin":true}',
      // Whatever follows the bytes the program looks at.
      ',"crossOrigin":trueish}',
    ])
      expect(() =>
        clientDataFormat(framed(rest), proofChallenge, origin)
      ).toThrow(FRAMED_APPROVAL_REFUSAL);

    // Only right after the origin's closing quote, where the program looks;
    // anything else there stays the program's to judge.
    for (const rest of [
      ',"crossOrigin":false,"topOrigin":"https://evil.test"}',
      ',"crossorigin":true}',
      ', "crossOrigin":true}',
      ',"other":1,"crossOrigin":true}',
      ',"crossOrigin":tru}',
      "}",
    ]) {
      const format = clientDataFormat(framed(rest), proofChallenge, origin);
      expect(format.__kind).toBe("Raw");
    }
    // In plain words a member can act on.
    expect(FRAMED_APPROVAL_REFUSAL).toBe(
      "Passkey approvals for Bench can't be made while Bench is shown inside another website. Open Bench directly, then try again."
    );
  });

  test("the approval argument's Borsh bytes", () => {
    const approval = {
      expiresAt: BigInt(vectors.pullKeyProof.expiresAt),
      clientData: { __kind: "Standard" as const },
    };
    expect(
      bytesToHex(new Uint8Array(getPasskeyApprovalEncoder().encode(approval)))
    ).toBe(vectors.passkeyApprovalBorshHex);
  });
});

describe("toSignedApproval", () => {
  const parts = {
    authenticatorData: hexToBytes(assertion.authenticatorDataHex),
    clientDataJSON: utf8(assertion.clientDataJSON.standard),
    signatureDer: hexToBytes(assertion.highSSignatureDerHex),
  };
  const expiresAt = BigInt(vectors.pullKeyProof.expiresAt);

  test("builds both the secp256r1 check and the approval argument", () => {
    const signed = toSignedApproval({
      publicKey: passkey,
      assertion: parts,
      challenge: proofChallenge,
      origin,
      expiresAt,
    });
    expect(bytesToHex(secp256r1InstructionData(signed.signature))).toBe(
      assertion.secp256r1InstructionDataHex
    );
    expect(signed.approval).toEqual({
      expiresAt,
      clientData: { __kind: "Standard" },
    });
  });

  test("an approval without user verification is refused before sending", () => {
    const withoutVerification = parts.authenticatorData.slice();
    withoutVerification[32] = 0x01; // user present only
    expect(() =>
      toSignedApproval({
        publicKey: passkey,
        assertion: { ...parts, authenticatorData: withoutVerification },
        challenge: proofChallenge,
        origin,
        expiresAt,
      })
    ).toThrow(/verify the user/);
  });
});

describe("an approval's expiry", () => {
  test("four minutes after the clock it is given, which Bench's pages take from the chain", () => {
    expect(APPROVAL_LIFETIME).toBe(240);
    expect(approvalExpiry(1_800_000_000n)).toBe(1_800_000_240n);
    // Inside the program's maximum, with a minute to spare for a reading of
    // the clock a little ahead of the cluster.
    expect(MAX_APPROVAL_LIFETIME - APPROVAL_LIFETIME).toBe(60);
  });

  test("without a clock, the device's: for tests and scripts only", () => {
    const before = BigInt(Math.floor(Date.now() / 1000));
    const expiry = approvalExpiry();
    const after = BigInt(Math.floor(Date.now() / 1000));
    expect(expiry >= before + 240n && expiry <= after + 240n).toBe(true);
  });

  // The verification round's N-20: a browser RPC that answers the chain's
  // clock ahead must not make an approval that lands minutes later.
  test("it counts from the earlier of the chain's clock and the device's, and from neither when the chain's is far ahead", () => {
    const device = 1_800_000_000n;
    expect(CLOCK_TOLERANCE).toBe(90);
    // The chain behind the device, or level: the chain's.
    expect(approvalStart(device - 500n, device)).toBe(device - 500n);
    expect(approvalStart(device, device)).toBe(device);
    // Ahead within the tolerance: the device's, so the approval lasts no
    // longer than four minutes from now.
    expect(approvalStart(device + 1n, device)).toBe(device);
    expect(approvalStart(device + 90n, device)).toBe(device);
    // Further ahead: no approval (the device is behind, or the RPC lies).
    expect(approvalStart(device + 91n, device)).toBeNull();
    expect(approvalStart(device + 86_400n, device)).toBeNull();
  });
});

describe("Bench's approval of a key", () => {
  const vector = vectors.keyApproval;
  const terms = {
    programId,
    owner: address(vector.owner),
    key: hexToBytes(vector.keyHex),
    expiresAt: BigInt(vector.expiresAt),
  };

  test("the program's constants: its domain, its steps and its longest lifetime", () => {
    expect(utf8(KEY_APPROVAL_DOMAIN)).toEqual(
      Uint8Array.from(PROGRAM_KEY_APPROVAL_DOMAIN)
    );
    expect<number>(KeyApprovalStep.FirstKey).toBe(KEY_APPROVAL_FIRST_KEY);
    expect<number>(KeyApprovalStep.Replacement).toBe(KEY_APPROVAL_REPLACEMENT);
    expect(BigInt(MAX_KEY_APPROVAL_LIFETIME)).toBe(
      PROGRAM_MAX_KEY_APPROVAL_LIFETIME
    );
    // Issued 4 minutes ahead: a minute inside the program's limit.
    expect(KEY_APPROVAL_LIFETIME).toBe(240);
    expect(MAX_KEY_APPROVAL_LIFETIME - KEY_APPROVAL_LIFETIME).toBe(60);
    expect(ED25519_PROGRAM_ADDRESS).toBe(
      address("Ed25519SigVerify111111111111111111111111111")
    );
  });

  test("the vector is of the vectors' owner and passkey", () => {
    expect(vector.owner).toBe(vectors.owner);
    expect(vector.keyHex).toBe(vectors.passkey.publicKeyHex);
  });

  test.each([
    ["firstKey", KeyApprovalStep.FirstKey],
    ["replacement", KeyApprovalStep.Replacement],
  ] as const)(
    "the 126 bytes of the program's golden vector: %s",
    (name, step) => {
      expect(vector[name].step).toBe(step);
      const message = keyApprovalMessage({ ...terms, step });
      expect(message.length).toBe(KEY_APPROVAL_MESSAGE_LENGTH);
      expect(bytesToHex(message)).toBe(vector[name].messageHex);
      // And read back to the same terms.
      expect(readKeyApprovalMessage(message)).toEqual({ ...terms, step });
    }
  );

  test("its layout: the domain, the program, the owner, the key, the step, then expires_at as an i64, little-endian", () => {
    const message = keyApprovalMessage({
      ...terms,
      step: KeyApprovalStep.Replacement,
      expiresAt: -2n,
    });
    expect(new TextDecoder().decode(message.subarray(0, 20))).toBe(
      "bench-keyapproval-v1"
    );
    expect(message.subarray(84, 117)).toEqual(terms.key);
    expect(message[117]).toBe(2);
    expect([...message.subarray(118)]).toEqual([
      0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    ]);
  });

  test("reads nothing that isn't a key approval of either step", () => {
    const message = keyApprovalMessage({
      ...terms,
      step: KeyApprovalStep.FirstKey,
    });
    expect(readKeyApprovalMessage(message.subarray(0, 125))).toBeNull();
    expect(readKeyApprovalMessage(Uint8Array.from([...message, 0]))).toBeNull();
    const domain = message.slice();
    domain[19] ^= 1;
    expect(readKeyApprovalMessage(domain)).toBeNull();
    for (const step of [0, 3, 255]) {
      const other = message.slice();
      other[117] = step;
      expect(readKeyApprovalMessage(other)).toBeNull();
    }
    // A deposit's approval, whatever it names.
    expect(
      readKeyApprovalMessage(hexToBytes(vectors.depositApproval.messageHex))
    ).toBeNull();
  });

  test("refuses to write a key that isn't one, a step the program doesn't know, or an expiry that isn't an i64", () => {
    const step = KeyApprovalStep.FirstKey;
    expect(() =>
      keyApprovalMessage({ ...terms, step, key: terms.key.slice(1) })
    ).toThrow(/33-byte/);
    const uncompressed = terms.key.slice();
    uncompressed[0] = 0x04;
    expect(() =>
      keyApprovalMessage({ ...terms, step, key: uncompressed })
    ).toThrow(/33-byte/);
    expect(() =>
      keyApprovalMessage({ ...terms, step: 3 as KeyApprovalStep })
    ).toThrow(/first key or a replacement/);
    expect(() =>
      keyApprovalMessage({ ...terms, step, expiresAt: 2n ** 63n })
    ).toThrow(/i64/);
    expect(() =>
      keyApprovalMessage({
        ...terms,
        step,
        expiresAt: 1_800_000_120 as unknown as bigint,
      })
    ).toThrow(/i64/);
  });
});
