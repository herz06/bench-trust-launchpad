import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  APPROVAL_DOMAIN,
  APPROVAL_MESSAGE_LENGTH,
  approvalMessageOf,
  readApprovalMessage,
} from "./approval";
import { fromHex, toHex } from "./seal";

const golden = vectors.depositApproval;
const goldenData = Uint8Array.from(
  Buffer.from(golden.ed25519InstructionDataHex, "hex")
);
const goldenMessage = Uint8Array.from(Buffer.from(golden.messageHex, "hex"));

/** An Ed25519 instruction's data: `count` signatures, offsets as given, then `body`. */
function precompileData(
  offsets: {
    count?: number;
    signature: [number, number];
    key: [number, number];
    message: [number, number, number];
  },
  body: Uint8Array
): Uint8Array {
  const data = new Uint8Array(16 + body.length);
  const view = new DataView(data.buffer);
  data[0] = offsets.count ?? 1;
  view.setUint16(2, offsets.signature[0], true);
  view.setUint16(4, offsets.signature[1], true);
  view.setUint16(6, offsets.key[0], true);
  view.setUint16(8, offsets.key[1], true);
  view.setUint16(10, offsets.message[0], true);
  view.setUint16(12, offsets.message[1], true);
  view.setUint16(14, offsets.message[2], true);
  data.set(body, 16);
  return data;
}

describe("the approval the program reads", () => {
  test("the golden vector's instruction carries the golden vector's message (anchor/programs/bench/tests/fixtures/vectors.json)", () => {
    expect(toHex(approvalMessageOf(goldenData)!)).toBe(golden.messageHex);
  });

  test("its terms: this program, the wallet, the token, the expiry and the seal", () => {
    expect(readApprovalMessage(goldenMessage)).toEqual({
      programId: BENCH_PROGRAM_ADDRESS,
      wallet: address(golden.wallet),
      mint: address(golden.mint),
      expiresAt: BigInt(golden.expiresAt),
      seal: fromHex(golden.sealHex, 32),
    });
    expect(APPROVAL_MESSAGE_LENGTH).toBe(153);
    expect(APPROVAL_DOMAIN).toBe("bench-approval-v2");
  });

  test("the message is where its offsets say, in any layout, with anything after it", () => {
    const signature = new Uint8Array(64).fill(7);
    const key = new Uint8Array(32).fill(8);
    // The message first, then the key, then the signature, with gaps.
    const body = new Uint8Array(3 + 153 + 5 + 32 + 2 + 64 + 9);
    body.set(goldenMessage, 3);
    body.set(key, 3 + 153 + 5);
    body.set(signature, 3 + 153 + 5 + 32 + 2);
    const data = precompileData(
      {
        message: [16 + 3, 153, 0xffff],
        key: [16 + 3 + 153 + 5, 0xffff],
        signature: [16 + 3 + 153 + 5 + 32 + 2, 0xffff],
      },
      body
    );
    expect(approvalMessageOf(data)).toEqual(goldenMessage);
  });

  test("data the program refuses gives no message", () => {
    const at = (message: [number, number, number]) =>
      precompileData(
        { signature: [48, 0xffff], key: [16, 0xffff], message },
        goldenData.subarray(16)
      );
    // As the golden vector lays it out: read.
    expect(approvalMessageOf(at([112, 153, 0xffff]))).toEqual(goldenMessage);
    const refused = [
      // Shorter than the header.
      goldenData.subarray(0, 15),
      // Two signatures, or none.
      Uint8Array.from(goldenData, (byte, i) => (i === 0 ? 2 : byte)),
      Uint8Array.from(goldenData, (byte, i) => (i === 0 ? 0 : byte)),
      // The message, the key or the signature in another instruction.
      at([112, 153, 0]),
      precompileData(
        { signature: [48, 1], key: [16, 0xffff], message: [112, 153, 0xffff] },
        goldenData.subarray(16)
      ),
      precompileData(
        { signature: [48, 0xffff], key: [16, 2], message: [112, 153, 0xffff] },
        goldenData.subarray(16)
      ),
      // Past the data's end: the message, the key, the signature.
      at([112, 154, 0xffff]),
      precompileData(
        {
          signature: [48, 0xffff],
          key: [goldenData.length - 31, 0xffff],
          message: [112, 153, 0xffff],
        },
        goldenData.subarray(16)
      ),
      precompileData(
        {
          signature: [goldenData.length - 63, 0xffff],
          key: [16, 0xffff],
          message: [112, 153, 0xffff],
        },
        goldenData.subarray(16)
      ),
    ];
    for (const data of refused) expect(approvalMessageOf(data)).toBeNull();
  });

  test("a message of another kind names no terms: v1, another length, another domain", () => {
    // v1: "bench-approval-v1" and 121 bytes, without the seal.
    const v1 = Uint8Array.from(goldenMessage.subarray(0, 121));
    v1.set(new TextEncoder().encode("bench-approval-v1"), 0);
    expect(readApprovalMessage(v1)).toBeNull();
    // v2's domain on v1's length, and v1's domain on v2's length.
    expect(readApprovalMessage(goldenMessage.subarray(0, 121))).toBeNull();
    const oldDomain = Uint8Array.from(goldenMessage);
    oldDomain.set(new TextEncoder().encode("bench-approval-v1"), 0);
    expect(readApprovalMessage(oldDomain)).toBeNull();
    expect(
      readApprovalMessage(Uint8Array.from([...goldenMessage, 0]))
    ).toBeNull();
    expect(readApprovalMessage(goldenMessage.subarray(0, 152))).toBeNull();
  });
});
