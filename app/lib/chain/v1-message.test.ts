import { beforeAll, describe, expect, test } from "bun:test";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isSolanaError,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  SOLANA_ERROR__TRANSACTION__INVALID_CONFIG_MASK_PRIORITY_FEE_BITS,
  AccountRole,
  type Blockhash,
  type V1CompiledTransactionMessage,
} from "@solana/kit";
import { testKey } from "../testing/relay-harness";
import {
  encodeOlderMessage,
  encodeSignaturesFirst,
  encodeV1,
  LONE_FEE_BIT_VARIANTS,
  parseV1,
  resign,
  withLoneFeeBit,
  type TestKey,
  type V1,
} from "../testing/v1-wire";
import {
  decodeV1Message,
  decodeWireTransaction,
  hasLoneFeeBit,
  malformedV1Message,
  MalformedTransactionError,
  rawConfigMask,
  type RefusalKind,
} from "./v1-message";

/**
 * The shared reader of version 1 transactions (v1-message.ts), and the
 * local part of the second review's T3: a mask with only one of the
 * priority fee's two bits, with 0, 4 or 8 value bytes, through kit 8.6.0's
 * own decoders and through this reader. The relays' and the browser's
 * checks of the same six transactions are in their own tests.
 */

let payer: TestKey;
let member: TestKey;
/** A well-made version 1 transaction both sign: a transfer-shaped instruction and both limits. */
let wire: Uint8Array;
let parsed: V1;

const SYSTEM = address("11111111111111111111111111111111");

beforeAll(async () => {
  payer = await testKey(71);
  member = await testKey(72);
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(createNoopSigner(payer.address), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: address(
            "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi"
          ) as string as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) =>
      appendTransactionMessageInstructions(
        [
          {
            programAddress: SYSTEM,
            accounts: [
              {
                address: member.address,
                role: AccountRole.WRITABLE_SIGNER,
              },
            ],
            data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
          },
        ],
        m
      ),
    (m) =>
      setTransactionMessageConfig(
        { computeUnitLimit: 50_000, loadedAccountsDataSizeLimit: 65_536 },
        m
      )
  );
  const unsigned = Uint8Array.from(
    getBase64Encoder().encode(
      getBase64EncodedWireTransaction(compileTransaction(message))
    )
  );
  const read = parseV1(unsigned);
  if (!read.ok) throw new Error(read.why);
  parsed = await resign(read.tx, [payer, member]);
  wire = encodeV1(parsed);
});

const base64 = (bytes: Uint8Array) => getBase64Decoder().decode(bytes);

/** The refusal's message and kind, through a `refuse` that records them. */
function refusalOf(
  run: (refuse: (m: string, k: RefusalKind) => Error) => void
) {
  let seen: { message: string; kind: RefusalKind } | null = null;
  try {
    run((message, kind) => {
      seen = { message, kind };
      return new Error(message);
    });
  } catch {
    // The recorded refusal says what it was.
  }
  return seen as { message: string; kind: RefusalKind } | null;
}

describe("a well-made version 1 transaction", () => {
  test("is read, and its message is version 1 with both limits", () => {
    const transaction = decodeWireTransaction(base64(wire));
    const compiled = decodeV1Message(transaction);
    expect(compiled.version).toBe(1);
    expect(compiled.staticAccounts[0]).toBe(payer.address);
    expect(malformedV1Message(compiled)).toBeNull();
    expect(rawConfigMask(transaction.messageBytes)).toBe(0b1100);
  });
});

describe("half a priority fee (the second review's T3, local part)", () => {
  test("the variants: bit 0 alone and bit 1 alone, each with 0, 4 and 8 value bytes", () => {
    expect(LONE_FEE_BIT_VARIANTS).toEqual([
      { bit: 1, valueBytes: 0 },
      { bit: 1, valueBytes: 4 },
      { bit: 1, valueBytes: 8 },
      { bit: 2, valueBytes: 0 },
      { bit: 2, valueBytes: 4 },
      { bit: 2, valueBytes: 8 },
    ]);
  });

  for (const variant of LONE_FEE_BIT_VARIANTS) {
    const name = `bit ${variant.bit === 1 ? 0 : 1} alone, ${variant.valueBytes} value bytes`;

    test(`${name}: kit 8.6.0 splits the wire bytes but refuses the message (what a later kit may change)`, async () => {
      const bytes = encodeV1(
        await resign(withLoneFeeBit(parsed, variant), [payer, member])
      );
      // The message is longer by exactly the value bytes written.
      expect(bytes.length).toBe(wire.length + variant.valueBytes);
      const transaction = getTransactionDecoder().decode(bytes);
      // Kit's transaction decoder reads only the signatures' count and the
      // signers: it takes the message as it is.
      expect(Object.keys(transaction.signatures)).toEqual([
        payer.address,
        member.address,
      ]);
      let refusal: unknown = null;
      try {
        getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
      } catch (error) {
        refusal = error;
      }
      expect(
        isSolanaError(
          refusal,
          SOLANA_ERROR__TRANSACTION__INVALID_CONFIG_MASK_PRIORITY_FEE_BITS
        )
      ).toBe(true);
    });

    test(`${name}: refused by the shared reader before kit reads the config, as malformed`, async () => {
      const bytes = encodeV1(
        await resign(withLoneFeeBit(parsed, variant), [payer, member])
      );
      // The wire transaction itself is read: the refusal is the message's.
      const transaction = decodeWireTransaction(base64(bytes));
      expect(rawConfigMask(transaction.messageBytes)).toBe(
        (0b1100 | variant.bit) >>> 0
      );
      expect(
        refusalOf((refuse) => decodeV1Message(transaction, refuse))
      ).toEqual({
        message: "The transaction's config sets half a priority fee",
        kind: "malformed",
      });
      // By default, its own error.
      expect(() => decodeV1Message(transaction)).toThrow(
        MalformedTransactionError
      );
    });
  }

  test("malformedV1Message refuses a lone fee bit whatever a reader made of the rest, and lets a whole fee through to the budget's check", () => {
    const compiled = decodeV1Message(decodeWireTransaction(base64(wire)));
    const as = (configMask: number): V1CompiledTransactionMessage => ({
      ...compiled,
      configMask,
    });
    for (const bit of [1, 2])
      expect(malformedV1Message(as(compiled.configMask | bit))).toBe(
        "The transaction's config sets half a priority fee"
      );
    // Both bits: a priority fee, which each relay's budget refuses on its own.
    expect(malformedV1Message(as(compiled.configMask | 3))).toBeNull();
    // Bits no setting has come first.
    expect(malformedV1Message(as(compiled.configMask | 1 | (1 << 9)))).toBe(
      "The transaction's config sets bits no setting has"
    );
  });

  test("hasLoneFeeBit: exactly one of bits 0 and 1", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 0b11100].map(hasLoneFeeBit)).toEqual([
      false,
      true,
      true,
      false,
      false,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("what the shared reader refuses besides", () => {
  test("bytes that aren't base64, too many bytes, and a message kit can't read are unreadable", () => {
    expect(
      refusalOf((refuse) => decodeWireTransaction("not base64!", refuse))
    ).toEqual({ message: "The transaction isn't base64", kind: "unreadable" });
    expect(
      refusalOf((refuse) =>
        decodeWireTransaction(base64(new Uint8Array(4097)), refuse)
      )
    ).toEqual({ message: "The transaction is too large", kind: "unreadable" });
    // A byte more: it lands in the message, which then isn't written back.
    const longer = decodeWireTransaction(base64(Uint8Array.from([...wire, 0])));
    expect(refusalOf((refuse) => decodeV1Message(longer, refuse))).toEqual({
      message: "The transaction message has unexpected bytes",
      kind: "unreadable",
    });
  });

  test("a legacy message is another version", () => {
    // The same accounts and instruction as a legacy message, signatures first.
    const legacy = encodeSignaturesFirst(encodeOlderMessage(parsed, false), [
      new Uint8Array(64),
      new Uint8Array(64),
    ]);
    const transaction = decodeWireTransaction(base64(legacy));
    expect(rawConfigMask(transaction.messageBytes)).toBeNull();
    expect(refusalOf((refuse) => decodeV1Message(transaction, refuse))).toEqual(
      {
        message: "Only version 1 transactions are relayed",
        kind: "not_version_1",
      }
    );
  });

  test("an account named twice outside the signers is malformed", async () => {
    const twice: V1 = {
      ...parsed,
      accounts: [...parsed.accounts, parsed.accounts[2]],
      header: {
        ...parsed.header,
        readonlyNonSigners: parsed.header.readonlyNonSigners + 1,
      },
    };
    const transaction = decodeWireTransaction(
      base64(encodeV1(await resign(twice, [payer, member])))
    );
    expect(refusalOf((refuse) => decodeV1Message(transaction, refuse))).toEqual(
      {
        message: "The transaction names an account twice",
        kind: "malformed",
      }
    );
  });
});
