import "server-only";
import {
  AccountRole,
  createNoopSigner,
  createSolanaRpc,
  getBase58Decoder,
  getBase64Encoder,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  findGlobalPda,
  findTokenStatePda,
  getCloseSaleInstructionAsync,
  getLaunchInstructionAsync,
  getPayoutInstruction,
  getTicketDecoder,
  getTicketSize,
  SalePhase,
  TICKET_DISCRIMINATOR,
} from "../../generated/bench";
import { findLaunchAddresses } from "../launch-addresses";

/**
 * The close, the launch and the payout as instructions
 * (docs/creator-withdrawal-model.md, Closing the trusted sale; Presale and
 * launch 3–4), and what Bench's backend reads to decide which one is due.
 * Nothing here signs or sends: `close_sale` is signed by the owner in their
 * browser and relayed; `launch` and `payout` are permissionless and sent by
 * Bench (bench-sender.ts), or by anyone if Bench is down.
 */

/**
 * The launch's budget, stated in its version 1 message config (on v1 an unset
 * limit means zero). Measured in LiteSVM on 2026-11-09 against mainnet's
 * DAMM v2 build: 188k–201k compute units, 213k with every future address
 * pre-funded (each costs two more calls), 218k against devnet's build.
 */
export const LAUNCH_COMPUTE_UNIT_LIMIT = 400_000;
/**
 * The launch loads DAMM v2 (2.2 MB of program data on mainnet), Token-2022,
 * Bench's program and the SPL Token program.
 */
export const LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 8 * 1024 * 1024;
/**
 * What the payer lends for DAMM v2's new accounts (about 0.0165 SOL of rent);
 * the launch returns whatever isn't used.
 */
export const LAUNCH_RENT_BUDGET_LAMPORTS = 50_000_000n;

/** A sale's phase as the program treats it at `now`: a lapsed close counts as open. */
export function effectivePhase(
  state: { phase: SalePhase; closedAt: bigint },
  now: bigint
): SalePhase {
  return state.phase === SalePhase.Closed && now >= state.closedAt + CLOSE_LAPSE
    ? SalePhase.Open
    : state.phase;
}

/** `close_sale` for the owner's own token. The owner's wallet is its only signer. */
export async function buildCloseSaleInstruction(
  owner: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  return await getCloseSaleInstructionAsync(
    { owner: createNoopSigner(owner) },
    { programAddress }
  );
}

/**
 * `launch` for `owner`'s token `mint`, paid by `payer` (any fee payer: the
 * launch is permissionless). Every account follows from the mint and Bench's
 * DAMM v2 config.
 */
export async function buildLaunchInstruction(
  input: {
    payer: Address;
    owner: Address;
    mint: Address;
    dammConfig: Address;
    rentBudget?: bigint;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const [tokenState] = await findTokenStatePda(
    { owner: input.owner },
    { programAddress }
  );
  const a = await findLaunchAddresses(
    { mint: input.mint, dammConfig: input.dammConfig },
    { programAddress }
  );
  return await getLaunchInstructionAsync(
    {
      payer: createNoopSigner(input.payer),
      tokenState,
      launchRecord: a.launchRecord,
      mint: input.mint,
      tokenVault: a.tokenVault,
      saleVault: a.saleVault,
      payoutVault: a.payoutVault,
      launchPayer: a.launchPayer,
      launchWsol: a.launchWsol,
      poolCreator: a.poolCreator,
      positionNftMint: a.positionNftMint,
      positionNftAccount: a.positionNftAccount,
      dammConfig: input.dammConfig,
      poolAuthority: a.poolAuthority,
      pool: a.pool,
      position: a.position,
      dammTokenAVault: a.dammTokenAVault,
      dammTokenBVault: a.dammTokenBVault,
      dammEventAuthority: a.dammEventAuthority,
      rentBudget: input.rentBudget ?? LAUNCH_RENT_BUDGET_LAMPORTS,
    },
    { programAddress }
  );
}

/** One depositor's payout: their ticket, and a token account of theirs for this mint. */
export type PayoutPair = { ticket: Address; destination: Address };

/**
 * `payout` for a batch of tickets of `owner`'s token `mint`. Each pair goes
 * in as two writable remaining accounts; the destinations must exist already
 * (the sender adds an idempotent associated-token-account creation each).
 */
export async function buildPayoutInstruction(
  input: {
    benchPayer: Address;
    owner: Address;
    mint: Address;
    dammConfig: Address;
    pairs: readonly PayoutPair[];
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const [global] = await findGlobalPda({ programAddress });
  const [tokenState] = await findTokenStatePda(
    { owner: input.owner },
    { programAddress }
  );
  const a = await findLaunchAddresses(
    { mint: input.mint, dammConfig: input.dammConfig },
    { programAddress }
  );
  const instruction = getPayoutInstruction(
    {
      global,
      benchPayer: input.benchPayer,
      tokenState,
      launchRecord: a.launchRecord,
      payoutVault: a.payoutVault,
      tokenVault: a.tokenVault,
    },
    { programAddress }
  );
  return {
    ...instruction,
    accounts: [
      ...instruction.accounts,
      ...input.pairs.flatMap((pair) => [
        { address: pair.ticket, role: AccountRole.WRITABLE },
        { address: pair.destination, role: AccountRole.WRITABLE },
      ]),
    ],
  };
}

/** A depositor's ticket as the payout needs it. */
export type UnpaidTicket = {
  address: Address;
  depositor: Address;
  /** Lamports deposited. */
  amount: bigint;
};

/** `getMultipleAccounts` takes at most this many addresses. */
const MULTIPLE_ACCOUNTS_LIMIT = 100;

/**
 * The tickets of `mint`'s trusted sale that still hold a deposit, in address
 * order: after the launch, the tickets not paid out yet.
 *
 * One `getProgramAccounts` call filtered by size, discriminator and mint (the
 * mint sits at offset 40 of a ticket) finds the candidates; then each is read
 * again, directly, and only what the account itself says counts. A node's
 * program-account index can trail its accounts, and a local chain that forks
 * a cluster still lists accounts the fork has closed (seen on Surfpool).
 */
export async function listUnpaidTickets(
  rpcUrl: string,
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<UnpaidTicket[]> {
  const rpc = createSolanaRpc(rpcUrl);
  const discriminator = getBase58Decoder().decode(
    TICKET_DISCRIMINATOR
  ) as Base58EncodedBytes;
  const found = await rpc
    .getProgramAccounts(programAddress, {
      encoding: "base64",
      commitment: "confirmed",
      // The addresses are all this call is for.
      dataSlice: { offset: 0, length: 0 },
      filters: [
        { dataSize: BigInt(getTicketSize()) },
        { memcmp: { offset: 0n, bytes: discriminator, encoding: "base58" } },
        // An address is the base58 of its 32 bytes.
        {
          memcmp: {
            offset: 40n,
            bytes: mint as string as Base58EncodedBytes,
            encoding: "base58",
          },
        },
      ],
    })
    .send();
  const candidates = found.map(({ pubkey }) => pubkey);

  const base64 = getBase64Encoder();
  const decoder = getTicketDecoder();
  const tickets: UnpaidTicket[] = [];
  for (let i = 0; i < candidates.length; i += MULTIPLE_ACCOUNTS_LIMIT) {
    const addresses = candidates.slice(i, i + MULTIPLE_ACCOUNTS_LIMIT);
    const { value } = await rpc
      .getMultipleAccounts(addresses, {
        encoding: "base64",
        commitment: "confirmed",
      })
      .send();
    value.forEach((account, index) => {
      if (!account || account.owner !== programAddress) return;
      const data = base64.encode(account.data[0]);
      if (
        data.length !== getTicketSize() ||
        !TICKET_DISCRIMINATOR.every((byte, at) => data[at] === byte)
      )
        return;
      const ticket = decoder.decode(data);
      if (ticket.mint !== mint || ticket.amount === 0n) return;
      tickets.push({
        address: addresses[index],
        depositor: ticket.depositor,
        amount: ticket.amount,
      });
    });
  }
  return tickets.sort((a, b) => (a.address < b.address ? -1 : 1));
}
