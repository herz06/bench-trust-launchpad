/**
 * Test-only (step 10): what a member's signature would let a transaction do
 * to them, for the properties of the browser's checks of what Bench
 * prepared (trusted-sale, close-sale and claim-fees clients). There the
 * attacker is a wrong or compromised Bench server, and a check must refuse,
 * before the wallet is asked, every transaction that would harm the member.
 *
 * A member's wallet W signs the message as kit splits the wire bytes (what
 * Turnkey is handed). What that signature lets happen to W:
 * - W pays the transaction's fee if it is the fee payer;
 * - every instruction that names W (as an account, or as its program) runs
 *   with W's signature, and can move W's SOL or act for W;
 * - nothing else: an instruction that doesn't name W can't use W's
 *   signature, not even through another program.
 * All of it happens when the transaction lands: within its blockhash's short
 * life, or, on a durable nonce, whenever the nonce's authority likes, for as
 * long as the nonce isn't advanced. That can be long after W signed: after a
 * lapse reopened a sale, say, or after large withdrawals.
 *
 * So a prepared transaction harms the member when W signs it and either W
 * pays, or the instructions that name W aren't exactly the one asked for
 * (its program, its data and its accounts, but for the slots a check names
 * as free and says why), or it runs on a durable nonce the member wasn't
 * asked to sign on: another nonce account than the check names, or another
 * authority. What doesn't harm the member, by the same reading: the budget
 * and priority fee (the fee payer's), other instructions that don't name W
 * (a precompile check's data included), the fee payer's identity while it
 * isn't W, the blockhash and the nonce's value, the roles of accounts (a
 * program writes what its code writes; a role can only make the transaction
 * fail), accounts nothing names, and anything a cluster refuses to run at
 * all.
 *
 * No module of the app imports this.
 */
import { address, type Address } from "@solana/kit";
import {
  addressAt,
  messageAsKitSplitsIt,
  readMessage,
  readOlderMessage,
  type V1,
} from "./v1-wire";

/** An instruction as far as a member is concerned: which program, what data, which accounts. */
export type NamedInstruction = {
  program: Address;
  data: Uint8Array;
  accounts: Address[];
};

export type MemberView = {
  /** W is among the message's signers. */
  signs: boolean;
  /** W is the fee payer. */
  pays: boolean;
  /** The instructions that name W, in order. */
  named: NamedInstruction[];
  /**
   * The durable nonce it runs on, if any: its first instruction is the
   * System Program's AdvanceNonceAccount, as the runtime reads one (data
   * that begins with the u32 4), naming the nonce account first and the
   * nonce's authority third.
   */
  durable: { nonceAccount: Address; authority: Address } | null;
  /** Bytes after the message's last instruction, before the signatures. */
  trailing: number;
};

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
/** AdvanceNonceAccount: the System Program's instruction 4, a u32. */
const ADVANCE_NONCE_ACCOUNT = [4, 0, 0, 0];

/** What the member's signature would authorize; null for bytes no message can be read from. */
export function memberView(
  wire: Uint8Array,
  wallet: Address
): MemberView | null {
  const message = messageAsKitSplitsIt(wire);
  if (!message) return null;
  // A version 1 message, or what a legacy or version 0 one authorizes alike.
  const v1 = readMessage(message);
  const read = v1.ok ? v1 : readOlderMessage(message);
  if (!read.ok) return null;
  const tx: Omit<V1, "signatures"> = read.tx;
  const accounts = tx.accounts.map(addressAt);
  const at = (index: number) => accounts[index] as Address | undefined;
  const named = tx.instructions
    .filter(
      (ix) =>
        at(ix.program) === wallet ||
        ix.accounts.some((index) => at(index) === wallet)
    )
    .map((ix) => ({
      program: (at(ix.program) ?? "out of range") as Address,
      data: ix.data,
      accounts: ix.accounts.map(
        (index) => (at(index) ?? "out of range") as Address
      ),
    }));
  const first = tx.instructions[0];
  const durable =
    first &&
    at(first.program) === SYSTEM_PROGRAM &&
    ADVANCE_NONCE_ACCOUNT.every((byte, i) => first.data[i] === byte)
      ? {
          nonceAccount: (at(first.accounts[0]) ?? "none") as Address,
          authority: (at(first.accounts[2]) ?? "none") as Address,
        }
      : null;
  return {
    signs: accounts.slice(0, tx.header.signers).includes(wallet),
    pays: accounts[0] === wallet,
    named,
    durable,
    trailing: message.length - read.end,
  };
}

/**
 * The one instruction the member asked for. Every account slot must be
 * exactly `accounts`, but for `free` slots, which any address may take (the
 * program refuses all but the one it derives itself), and `notMember` slots,
 * which any address but W's may take. Each check says why its slots are so.
 */
export type Asked = {
  program: Address;
  data: Uint8Array;
  accounts: Address[];
  free: number[];
  notMember: number[];
  /**
   * Where the member asked to sign on a durable nonce: the nonce accounts it
   * may run on, and their authority. Without it the member asked for a
   * transaction that ends with its blockhash, and any durable nonce harms.
   */
  nonce?: { accounts: Address[]; authority: Address };
};

/** Whether signing `wire` could harm the member (see above); "unreadable" when no message can be read. */
export function harms(
  wire: Uint8Array,
  wallet: Address,
  asked: Asked
): string | null {
  const view = memberView(wire, wallet);
  // Kit reads no version 1 message here either, so no check can pass it.
  if (!view) return "unreadable";
  if (!view.signs) return null;
  if (view.pays) return "the member pays the fee";
  if (view.durable) {
    // Whoever its authority is can land it whenever they like, for as long
    // as the nonce isn't advanced.
    if (!asked.nonce) return "a durable nonce";
    if (!asked.nonce.accounts.includes(view.durable.nonceAccount))
      return "another nonce account";
    if (view.durable.authority !== asked.nonce.authority)
      return "another nonce authority";
  }
  if (view.named.length !== 1)
    return `${view.named.length} instructions name the member`;
  const [ix] = view.named;
  if (ix.program !== asked.program) return "another program";
  if (
    ix.data.length !== asked.data.length ||
    ix.data.some((byte, i) => byte !== asked.data[i])
  )
    return "other data";
  if (ix.accounts.length !== asked.accounts.length) return "other accounts";
  for (const [i, account] of ix.accounts.entries()) {
    if (asked.free.includes(i)) continue;
    if (asked.notMember.includes(i)) {
      if (account === wallet) return "the member in another's slot";
      continue;
    }
    if (account !== asked.accounts[i]) return "other accounts";
  }
  return null;
}
