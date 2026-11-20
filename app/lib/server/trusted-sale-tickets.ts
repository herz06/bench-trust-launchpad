import "server-only";
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  getCloseTicketInstruction,
} from "../../generated/bench";
import {
  sendBenchTransaction,
  type SendDependencies,
  type SendOptions,
} from "./bench-sender";
import type { AccountReader } from "./token-chain";
import { findTicketAddress, readTicket } from "./trusted-sale-relay";

/**
 * Closing empty tickets (docs/creator-withdrawal-model.md, Presale and
 * launch). A withdrawal leaves its ticket open, empty, while the ticket's last
 * approval is still valid, so that approval can't be used again. Once it has
 * expired, anyone may close the ticket (`close_ticket`); Bench's backend does,
 * and bench_payer, which paid the ticket's rent, gets it back.
 *
 * A Bench-only transaction (bench-sender.ts): bench_payer pays and signs,
 * nobody else signs. Nothing here logs.
 */

/**
 * close_ticket's v1 budget. Measured in LiteSVM on 2026-11-09: 6,119 compute
 * units; loaded data is Bench's program and two small accounts (2 MiB since
 * the program passed 1 MiB, see `MAX_LOADED_ACCOUNTS_DATA_SIZE` in
 * `pull-key-relay.ts`).
 */
export const CLOSE_TICKET_COMPUTE_UNIT_LIMIT = 20_000;
export const CLOSE_TICKET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;

/**
 * Sends close_ticket for an empty ticket whose last approval expired
 * (permissionless; bench_payer gets the rent). "not-due" when the ticket
 * still holds SOL or its last approval is still valid; "no-ticket" when there
 * is none. Throws if the transaction fails.
 */
export async function closeExpiredTicket(
  ticket: { mint: Address; depositor: Address },
  deps: {
    accounts: AccountReader;
    sender: SendDependencies;
    now?: () => bigint;
    programAddress?: Address;
    send?: SendOptions;
  }
): Promise<"closed" | "not-due" | "no-ticket"> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const address = await findTicketAddress(
    ticket.mint,
    ticket.depositor,
    programAddress
  );
  const current = await readTicket(deps.accounts, address, programAddress);
  if (!current) return "no-ticket";
  const now = deps.now?.() ?? BigInt(Math.floor(Date.now() / 1000));
  // The program requires now > last_approval_expires_at.
  if (current.amount > 0n || now <= current.lastApprovalExpiresAt)
    return "not-due";

  const [global] = await findGlobalPda({ programAddress });
  const instruction = getCloseTicketInstruction(
    { global, benchPayer: deps.sender.benchPayer.address, ticket: address },
    { programAddress }
  );
  const outcome = await sendBenchTransaction(
    {
      instructions: [instruction],
      signers: [],
      computeUnitLimit: CLOSE_TICKET_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: CLOSE_TICKET_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      // Closed anyway (another attempt, or a late landing).
      landed: async () =>
        (await readTicket(deps.accounts, address, programAddress)) === null,
    },
    deps.sender,
    deps.send
  );
  if (outcome.status === "failed")
    throw new Error(`close_ticket failed: ${outcome.kind}`);
  return "closed";
}
