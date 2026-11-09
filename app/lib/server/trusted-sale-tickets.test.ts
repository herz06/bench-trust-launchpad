import "./test-env";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  decompileTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  verifySignature,
  type Address,
  type Signature,
  type SignatureBytes,
  type Transaction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_TICKET_DISCRIMINATOR,
  findGlobalPda,
  getTicketEncoder,
  TICKET_SEED,
} from "../../generated/bench";
import type { SenderRpc } from "./bench-sender";
import {
  createFakeChain,
  rentFor,
  testBlockhash,
  testPayer,
  type FakeChain,
} from "./test-token-chain";
import {
  CLOSE_TICKET_COMPUTE_UNIT_LIMIT,
  closeExpiredTicket,
} from "./trusted-sale-tickets";

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const NOW = 1_800_000_000n;
const MINT = addressOf(44);
const DEPOSITOR = addressOf(22);

let chain: FakeChain;
let payer: Awaited<ReturnType<typeof testPayer>>;
let ticket: Address;

/** A ticket as the program writes it. */
async function writeTicket(amount: bigint, lastApprovalExpiresAt: bigint) {
  const encoder = getAddressEncoder();
  const [address, bump] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [TICKET_SEED, encoder.encode(MINT), encoder.encode(DEPOSITOR)],
  });
  chain.set({
    address,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(121),
    executable: false,
    data: Uint8Array.from(
      getTicketEncoder().encode({
        depositor: DEPOSITOR,
        mint: MINT,
        amount,
        lastApprovalExpiresAt,
        bump,
        reserved: new Uint8Array(32),
      })
    ),
  });
  return address;
}

type FakeRpc = SenderRpc & { sends: Transaction[]; simulationError?: unknown };

/** A cluster where close_ticket lands on its first send and removes the ticket. */
function fakeRpc(): FakeRpc {
  let height = 100n;
  const statuses = new Map<Signature, { confirmed: boolean; err: unknown }>();
  const rpc: FakeRpc = {
    sends: [],
    async latestBlockhash() {
      return {
        blockhash: testBlockhash(3),
        lastValidBlockHeight: height + 150n,
      };
    },
    async blockHeight() {
      height += 1n;
      return height;
    },
    async simulate() {
      return rpc.simulationError
        ? {
            err: rpc.simulationError,
            logs: ["Program log: refused"],
            unitsConsumed: 1n,
          }
        : { err: null, logs: [], unitsConsumed: 6_119n };
    },
    async send(wire) {
      const transaction = getTransactionDecoder().decode(
        getBase64Encoder().encode(wire)
      );
      rpc.sends.push(transaction);
      chain.accounts.delete(ticket);
      statuses.set(getSignatureFromTransaction(transaction), {
        confirmed: true,
        err: null,
      });
    },
    async signatureStatus(signature) {
      return statuses.get(signature) ?? null;
    },
  };
  return rpc;
}

let rpc: FakeRpc;

const close = () =>
  closeExpiredTicket(
    { mint: MINT, depositor: DEPOSITOR },
    {
      accounts: chain.reader,
      sender: { rpc, benchPayer: payer },
      now: () => NOW,
      send: { resendIntervalMs: 0, sleep: async () => {} },
    }
  );

beforeEach(async () => {
  chain = createFakeChain();
  payer = await testPayer();
  rpc = fakeRpc();
  const encoder = getAddressEncoder();
  [ticket] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [TICKET_SEED, encoder.encode(MINT), encoder.encode(DEPOSITOR)],
  });
});

describe("closeExpiredTicket", () => {
  test("no ticket: nothing to close, nothing sent", async () => {
    expect(await close()).toBe("no-ticket");
    // Lamports someone sent to the address aren't a ticket either.
    chain.set({
      address: ticket,
      owner: "11111111111111111111111111111111" as Address,
      lamports: 5_000n,
      executable: false,
      data: new Uint8Array(0),
    });
    expect(await close()).toBe("no-ticket");
    expect(rpc.sends).toHaveLength(0);
  });

  test("not due while it holds SOL, or while its last approval is valid", async () => {
    await writeTicket(1_000_000n, NOW - 10n);
    expect(await close()).toBe("not-due");
    // The program closes only once now > last_approval_expires_at.
    await writeTicket(0n, NOW);
    expect(await close()).toBe("not-due");
    expect(rpc.sends).toHaveLength(0);
  });

  test("an empty ticket whose approval expired is closed: Bench's payer pays and gets the rent", async () => {
    await writeTicket(0n, NOW - 1n);
    expect(await close()).toBe("closed");
    expect(chain.accounts.has(ticket)).toBe(false);
    expect(rpc.sends).toHaveLength(1);
    const [sent] = rpc.sends;
    const compiled = getCompiledTransactionMessageDecoder().decode(
      sent.messageBytes
    );
    expect(compiled.staticAccounts[0]).toBe(payer.address);
    if (compiled.version !== 1) throw new Error("Expected a version 1 message");
    const message = decompileTransactionMessage(compiled);
    expect(message.config?.computeUnitLimit).toBe(
      CLOSE_TICKET_COMPUTE_UNIT_LIMIT
    );
    expect(message.instructions).toHaveLength(1);
    const [instruction] = message.instructions;
    expect(instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(
      CLOSE_TICKET_DISCRIMINATOR.every(
        (byte, i) => instruction.data![i] === byte
      )
    ).toBe(true);
    const [global] = await findGlobalPda();
    expect(instruction.accounts!.map((meta) => meta.address)).toEqual([
      global,
      payer.address,
      ticket,
    ]);
    // Only Bench's payer signs.
    expect(Object.keys(sent.signatures)).toEqual([payer.address]);
    expect(
      await verifySignature(
        await getPublicKeyFromAddress(payer.address),
        sent.signatures[payer.address] as SignatureBytes,
        sent.messageBytes
      )
    ).toBe(true);
  });

  test("a close that fails throws", async () => {
    await writeTicket(0n, NOW - 1n);
    rpc.simulationError = { InstructionError: [0, { Custom: 6046 }] };
    await expect(close()).rejects.toThrow(
      "close_ticket failed: simulation-failed"
    );
    expect(rpc.sends).toHaveLength(0);
  });
});
