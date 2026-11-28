/**
 * Signing with the member's Turnkey wallet (signer.ts), against a fake client:
 * a real version 1 pull-key transaction comes back signed only by the member,
 * and every way Turnkey's answer could be wrong is refused.
 */
import { describe, expect, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  type Address,
  type Transaction,
} from "@solana/kit";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  checkSignedTransaction,
  signTurnkeySolanaTransaction,
  TurnkeySigningError,
  type TurnkeyAccount,
  type TurnkeySigningClient,
} from "./signer";
import { pullKeyTransaction } from "./test-transactions";

const member = await generateKeyPair();
const memberAddress = await getAddressFromPublicKey(member.publicKey);
const payer = await generateKeyPair();
const payerAddress = await getAddressFromPublicKey(payer.publicKey);
const stranger = await generateKeyPair();
const strangerAddress = await getAddressFromPublicKey(stranger.publicKey);

const solana = (address: string): TurnkeyAccount => ({
  address,
  addressFormat: "ADDRESS_FORMAT_SOLANA",
});

/** What a well-behaved Turnkey does: add the wallet's signature, change nothing else. */
async function signAs(keys: CryptoKeyPair, address: Address, hex: string) {
  const transaction = getTransactionDecoder().decode(hexToBytes(hex));
  return {
    ...transaction,
    signatures: {
      ...transaction.signatures,
      [address]: await signBytes(keys.privateKey, transaction.messageBytes),
    },
  } as Transaction;
}
const toHex = (transaction: Transaction) =>
  bytesToHex(new Uint8Array(getTransactionEncoder().encode(transaction)));

function client(
  overrides: Partial<TurnkeySigningClient> = {}
): TurnkeySigningClient & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    getSession: async () => ({
      organizationId: "sub-org",
      expiry: Math.floor(Date.now() / 1000) + 3600,
    }),
    fetchWallets: async () => [{ accounts: [solana(memberAddress)] }],
    signTransaction: async ({ unsignedTransaction, walletAccount }) => {
      sent.push(unsignedTransaction);
      expect(walletAccount.address).toBe(memberAddress);
      return toHex(await signAs(member, memberAddress, unsignedTransaction));
    },
    ...overrides,
  };
}

const register = await pullKeyTransaction(
  "register",
  memberAddress,
  payerAddress
);

describe("signing with the member's Turnkey wallet", () => {
  test("a version 1 pull-key transaction comes back signed by the member only", async () => {
    const turnkey = client();
    const signed = await signTurnkeySolanaTransaction(turnkey, {
      expectedAddress: memberAddress,
      transaction: register,
    });
    // Turnkey got the whole wire transaction, empty slots included, as hex.
    expect(turnkey.sent).toEqual([bytesToHex(register)]);
    const before = getTransactionDecoder().decode(register);
    const after = getTransactionDecoder().decode(signed);
    expect(after.messageBytes).toEqual(before.messageBytes);
    expect(after.signatures[memberAddress]).not.toBeNull();
    expect(after.signatures[payerAddress]).toBeNull();
  });

  test("no session, or an expired one, signs nothing", async () => {
    for (const session of [
      undefined,
      { organizationId: "sub-org", expiry: Math.floor(Date.now() / 1000) - 1 },
    ]) {
      const turnkey = client({ getSession: async () => session });
      await expect(
        signTurnkeySolanaTransaction(turnkey, {
          expectedAddress: memberAddress,
          transaction: register,
        })
      ).rejects.toMatchObject({ code: "no_session" });
      expect(turnkey.sent).toHaveLength(0);
    }
  });

  test("a session that doesn't hold the member's wallet signs nothing", async () => {
    const turnkey = client({
      fetchWallets: async () => [
        {
          accounts: [
            solana(strangerAddress),
            {
              address: memberAddress,
              addressFormat: "ADDRESS_FORMAT_ETHEREUM",
            },
          ],
        },
      ],
    });
    await expect(
      signTurnkeySolanaTransaction(turnkey, {
        expectedAddress: memberAddress,
        transaction: register,
      })
    ).rejects.toMatchObject({ code: "wrong_wallet" });
    expect(turnkey.sent).toHaveLength(0);
  });

  test("Turnkey's answer is checked: changed message, other slots, bad or missing signature", async () => {
    const cases: [string, TurnkeySigningClient["signTransaction"], string][] = [
      [
        "a different message",
        async () =>
          toHex(
            await signAs(
              member,
              memberAddress,
              bytesToHex(
                await pullKeyTransaction(
                  "register",
                  memberAddress,
                  strangerAddress
                )
              )
            )
          ),
        "changed_transaction",
      ],
      [
        "bench_payer's slot filled",
        async ({ unsignedTransaction }) => {
          const signed = await signAs(
            member,
            memberAddress,
            unsignedTransaction
          );
          return toHex(await signAs(payer, payerAddress, toHex(signed)));
        },
        "changed_transaction",
      ],
      [
        "nothing signed",
        async ({ unsignedTransaction }) => unsignedTransaction,
        "bad_signature",
      ],
      [
        "a signature by another key",
        async ({ unsignedTransaction }) => {
          const transaction = getTransactionDecoder().decode(
            hexToBytes(unsignedTransaction)
          );
          return toHex({
            ...transaction,
            signatures: {
              ...transaction.signatures,
              [memberAddress]: await signBytes(
                stranger.privateKey,
                transaction.messageBytes
              ),
            },
          } as Transaction);
        },
        "bad_signature",
      ],
      ["no transaction at all", async () => "", "changed_transaction"],
      ["something that isn't hex", async () => "zz", "changed_transaction"],
      [
        "trailing bytes",
        async ({ unsignedTransaction }) =>
          toHex(await signAs(member, memberAddress, unsignedTransaction)) +
          "00",
        "changed_transaction",
      ],
    ];
    for (const [name, signTransaction, code] of cases) {
      const error = await signTurnkeySolanaTransaction(
        client({ signTransaction }),
        { expectedAddress: memberAddress, transaction: register }
      ).then(
        () => null,
        (reason: unknown) => reason
      );
      // The case's name rides along, so a failure says which one.
      expect({
        name,
        code: error instanceof TurnkeySigningError ? error.code : String(error),
      }).toEqual({ name, code });
    }
  });

  test("a transaction the member doesn't sign can't come back as the member's", async () => {
    // Cancelling a recovery: only bench_payer signs, so Turnkey adds nothing.
    const cancel = await pullKeyTransaction(
      "cancel",
      memberAddress,
      payerAddress
    );
    await expect(
      checkSignedTransaction(cancel, cancel, memberAddress)
    ).rejects.toMatchObject({ code: "changed_transaction" });
  });
});

describe("Turnkey's refusals for its rate or quota (the verification round's N-01)", () => {
  /** As @turnkey/core throws a 429: its own error, the request's as the cause. */
  const refused = (message: string, outer = "Failed to sign transaction") =>
    Object.assign(new Error(outer), {
      code: "SIGN_TRANSACTION_ERROR",
      cause: Object.assign(new Error(`Turnkey error 8: ${message}`), {
        code: 8,
      }),
    });

  test("become a refusal the member can read, and are told to Bench, whichever call Turnkey refused", async () => {
    const cases = [
      {
        turnkey: client({
          fetchWallets: async () => {
            throw refused(
              "Resource exhausted; please wait a minute",
              "Failed to fetch wallets"
            );
          },
        }),
        code: "busy",
        told: ["rate", "fetchWallets"],
        message: "Turnkey is busy right now. Wait a minute, then try again.",
      },
      {
        turnkey: client({
          signTransaction: async () => {
            throw refused(
              "this sub-organization cannot execute activities because its parent is over its allotted quota"
            );
          },
        }),
        code: "quota",
        told: ["quota", "signTransaction"],
        message: "Turnkey isn't signing for Bench right now. Try again later.",
      },
    ] as const;
    for (const { turnkey, code, told, message } of cases) {
      const reports: string[][] = [];
      const error = await signTurnkeySolanaTransaction(turnkey, {
        expectedAddress: memberAddress,
        transaction: register,
        onRefusal: (refusal, call) => reports.push([refusal, call]),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TurnkeySigningError);
      expect(error).toMatchObject({ code, message });
      expect(reports).toEqual([[...told]]);
      // Turnkey's own words, which can name the organization, stay out.
      expect((error as Error).message).not.toContain("sub-organization");
    }
  });

  test("anything else is thrown as it was, and nothing is told; a listener that throws changes nothing", async () => {
    const other = new Error("Failed to sign transaction");
    const reports: string[] = [];
    await expect(
      signTurnkeySolanaTransaction(
        client({
          signTransaction: async () => {
            throw other;
          },
        }),
        {
          expectedAddress: memberAddress,
          transaction: register,
          onRefusal: (refusal) => reports.push(refusal),
        }
      )
    ).rejects.toBe(other);
    expect(reports).toEqual([]);
    await expect(
      signTurnkeySolanaTransaction(
        client({
          fetchWallets: async () => {
            throw refused("Too many requests in a short period of time.");
          },
        }),
        {
          expectedAddress: memberAddress,
          transaction: register,
          onRefusal: () => {
            throw new Error("the report broke");
          },
        }
      )
    ).rejects.toMatchObject({ code: "busy" });
  });
});
