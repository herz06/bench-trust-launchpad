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
} from "../../generated/bench";
import {
  APPROVAL_LIFETIME,
  approvalExpiry,
  base64url,
  bytesToHex,
  clientDataFormat,
  compressPoint,
  compressSpki,
  decompressKey,
  derToLowS,
  findSigningKey,
  FRAMED_APPROVAL_REFUSAL,
  fromBase64url,
  MAX_APPROVAL_LIFETIME,
  hexToBytes,
  KeyChangeAction,
  keyChangeChallenge,
  keyChangeChallengePreimage,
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
    const other = hexToBytes(vectors.keyChange.add.keyHex);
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

  test.each([
    ["add", KeyChangeAction.Add],
    ["remove", KeyChangeAction.Remove],
    ["cancelRecovery", KeyChangeAction.CancelRecovery],
  ] as const)("a key change: %s", (name, action) => {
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
  });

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
});
