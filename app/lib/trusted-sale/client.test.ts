import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
} from "@solana/kit";
import {
  depositIntoTrustedSale,
  memberSigner,
  TrustedSaleRequestError,
  withdrawFromTrustedSale,
  type FetchLike,
} from "./client";

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const PAYER = addressOf(1);
const MEMBER = addressOf(2);
const OTHER = addressOf(3);
const MINT = addressOf(44);

/** An unsigned wire transaction paid by `feePayer`, with `signers` as required signers. */
function wire(feePayer: Address, signers: Address[]): string {
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: addressOf(9) as unknown as Blockhash,
          lastValidBlockHeight: 10n,
        },
        m
      ),
    (m) =>
      appendTransactionMessageInstructions(
        [
          {
            programAddress: addressOf(5),
            accounts: signers.map((address) => ({
              address,
              role: AccountRole.WRITABLE_SIGNER,
            })),
            data: new Uint8Array([1]),
          },
        ],
        m
      )
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

type Call = { path: string; init: RequestInit; body: unknown };

/** A fetch answering prepare and relay in turn, recording each call. */
function fakeFetch(answers: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    calls.push({ path, init, body: JSON.parse(String(init.body)) });
    const answer = answers[calls.length - 1];
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls };
}

describe("the trusted-sale client", () => {
  test("a deposit: prepare, sign, relay", async () => {
    const prepared = wire(PAYER, [MEMBER]);
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: prepared } },
      { status: 200, body: { action: "deposit", signature: "sig1" } },
    ]);
    const signed: string[] = [];
    const result = await depositIntoTrustedSale(MINT, 2_000_000n, {
      fetch,
      signTransaction: async (transaction) => {
        signed.push(transaction);
        return `${transaction}+signed`;
      },
    });
    expect(result).toEqual({ signature: "sig1" });
    expect(signed).toEqual([prepared]);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/trusted-sale/prepare",
      "/api/trusted-sale/relay",
    ]);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].body).toEqual({
      action: "deposit",
      mint: MINT,
      lamports: "2000000",
    });
    expect(calls[1].body).toEqual({ transaction: `${prepared}+signed` });
  });

  test("a withdrawal: prepare, sign, relay", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: "unsigned" } },
      { status: 200, body: { action: "withdraw", signature: "sig2" } },
    ]);
    const result = await withdrawFromTrustedSale(MINT, {
      fetch,
      signTransaction: async () => "signed",
    });
    expect(result).toEqual({ signature: "sig2" });
    expect(calls[0].body).toEqual({ action: "withdraw", mint: MINT });
    expect(calls[1].body).toEqual({ transaction: "signed" });
  });

  test("Bench's refusals arrive with their code, and nothing is signed after a refused prepare", async () => {
    const { fetch, calls } = fakeFetch([
      {
        status: 403,
        body: { error: { code: "not_connected", message: "Only connections" } },
      },
    ]);
    let signedAnything = false;
    const error = await depositIntoTrustedSale(MINT, 2_000_000n, {
      fetch,
      signTransaction: async (transaction) => {
        signedAnything = true;
        return transaction;
      },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TrustedSaleRequestError);
    expect(error).toMatchObject({
      code: "not_connected",
      status: 403,
      message: "Only connections",
    });
    expect(signedAnything).toBe(false);
    expect(calls).toHaveLength(1);

    const relay = fakeFetch([
      { status: 200, body: { transaction: "unsigned" } },
      {
        status: 422,
        body: {
          error: {
            code: "simulation_failed",
            message: "The deposit failed in simulation",
            logs: ["Program log: refused"],
          },
        },
      },
    ]);
    await expect(
      withdrawFromTrustedSale(MINT, {
        fetch: relay.fetch,
        signTransaction: async (transaction) => transaction,
      })
    ).rejects.toMatchObject({
      code: "simulation_failed",
      status: 422,
      logs: ["Program log: refused"],
    });
  });

  test("refuses an amount that isn't positive lamports, before any request", async () => {
    const { fetch, calls } = fakeFetch([]);
    const stages: string[] = [];
    for (const lamports of [0n, -1n]) {
      await expect(
        depositIntoTrustedSale(MINT, lamports, {
          fetch,
          onStage: (stage) => stages.push(stage),
        })
      ).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(calls).toHaveLength(0);
    // No stage began.
    expect(stages).toEqual([]);
  });

  test("says each stage as it begins: before Bench prepares, before the wallet signs, before the relay is asked", async () => {
    const happened: string[] = [];
    const { fetch } = fakeFetch([
      { status: 200, body: { transaction: "unsigned" } },
      { status: 200, body: { action: "deposit", signature: "sig1" } },
    ]);
    await depositIntoTrustedSale(MINT, 2_000_000n, {
      fetch: (path, init) => {
        happened.push(`asked ${path}`);
        return fetch(path, init);
      },
      signTransaction: async () => {
        happened.push("signed");
        return "signed";
      },
      onStage: (stage) => happened.push(stage),
    });
    expect(happened).toEqual([
      "preparing",
      "asked /api/trusted-sale/prepare",
      "signing",
      "signed",
      "confirming",
      "asked /api/trusted-sale/relay",
    ]);
  });

  test("a failed action's last stage is the one it failed in", async () => {
    const refused = { error: { code: "not_connected", message: "No" } };
    const stagesOf = async (
      answers: Array<{ status: number; body: unknown }>,
      signTransaction: (wire: string) => Promise<string>
    ) => {
      const stages: string[] = [];
      await withdrawFromTrustedSale(MINT, {
        fetch: fakeFetch(answers).fetch,
        signTransaction,
        onStage: (stage) => stages.push(stage),
      }).catch(() => {});
      return stages;
    };
    const sign = async (transaction: string) => transaction;
    // Bench refuses to prepare it: nothing was signed.
    expect(await stagesOf([{ status: 403, body: refused }], sign)).toEqual([
      "preparing",
    ]);
    // The wallet doesn't sign: the relay is never asked.
    expect(
      await stagesOf(
        [{ status: 200, body: { transaction: "unsigned" } }],
        async () => {
          throw new Error("no signing session");
        }
      )
    ).toEqual(["preparing", "signing"]);
    // The relay refuses it.
    expect(
      await stagesOf(
        [
          { status: 200, body: { transaction: "unsigned" } },
          { status: 403, body: refused },
        ],
        sign
      )
    ).toEqual(["preparing", "signing", "confirming"]);
  });

  test("the member signs as the transaction's one signer besides Bench's payer", () => {
    expect(memberSigner(wire(PAYER, [MEMBER]))).toBe(MEMBER);
    expect(() => memberSigner(wire(PAYER, [MEMBER, OTHER]))).toThrow(
      TrustedSaleRequestError
    );
    expect(() => memberSigner(wire(PAYER, []))).toThrow(
      TrustedSaleRequestError
    );
    expect(() => memberSigner("not a transaction")).toThrow(
      TrustedSaleRequestError
    );
  });
});
