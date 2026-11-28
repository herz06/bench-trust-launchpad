/**
 * Runnable checks D7 and D8 of the second security review (2026-11-27; the
 * plan's Verification: after the devnet upgrade): a generated member's token
 * account of a token, and what Bench's program does with it.
 *
 * - `show <handle> <mint>`: the member's wallet, its associated token account
 *   (whether it exists, its tokens, a delegate or a close authority, its
 *   lamports), and the member's ticket in that sale (its amount, and whether
 *   its tokens or its refund wait in it).
 * - `approve <handle> <mint>`: gives a fresh throwaway key a delegate's
 *   right over all of the account's tokens, signed and paid by the member's
 *   wallet. D8 (T1 on a cluster): a payout must then leave the tokens
 *   waiting in the ticket (H-04), not pay them into the account.
 * - `revoke <handle> <mint>`: takes that right away again, so the settle
 *   job's claim can pay the waiting tokens into the account.
 * - `burn-close <handle> <mint>`: burns the account's tokens and closes it,
 *   its rent back to the wallet. D7: the rent the deposit paid comes back
 *   (H-11).
 *
 *   node … scripts/checks/devnet/token-account.ts <command> <handle> <mint>
 *
 * Generated members only (`fake_<handle>`, a dev build with the fake Turnkey
 * organization and a local database: scripts/lib/generated-members.ts), on
 * devnet only. The RPC comes from SOLANA_RPC_URL and is never printed.
 */
import {
  address,
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  fetchMaybeToken,
  findAssociatedTokenPda,
  getApproveInstruction,
  getBurnInstruction,
  getCloseAccountInstruction,
  getRevokeInstruction,
} from "@solana-program/token";
import { getTicketDecoder } from "../../../app/generated/bench";
import {
  refundWaits,
  tokensWaitingIn,
} from "../../../app/lib/chain/ticket-seal";
import { TOKEN_PROGRAM_ADDRESS } from "../../../app/lib/launch-addresses";
import { fakeTurnkeyWalletSigner } from "../../../app/lib/server/fake-turnkey.dev";
import { findTicketAddress } from "../../../app/lib/trusted-sale/ticket";
import {
  generatedMembers,
  generatedMembersOnlyRefusal,
} from "../../lib/generated-members";

const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const U64_MAX = 2n ** 64n - 1n;
const USAGE =
  "usage: node … scripts/checks/devnet/token-account.ts <show|approve|revoke|burn-close> <handle> <mint>";

const url = process.env.SOLANA_RPC_URL;
if (!url) {
  console.error("SOLANA_RPC_URL isn't set.");
  process.exit(2);
}
const rpc = createSolanaRpc(url);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function lamportsOf(account: Address): Promise<bigint> {
  return (await rpc.getBalance(account, { commitment: "confirmed" }).send())
    .value;
}

/** Sends `instructions` paid and signed by `wallet`; waits until it is confirmed. */
async function send(
  wallet: KeyPairSigner,
  instructions: Instruction[]
): Promise<string> {
  const latest = await rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();
  const signed = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(wallet, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latest.value, m),
      (m) => appendTransactionMessageInstructions(instructions, m)
    )
  );
  const signature = getSignatureFromTransaction(signed);
  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(signed), {
      encoding: "base64",
      preflightCommitment: "confirmed",
    })
    .send();
  for (let look = 0; look < 120; look++) {
    const [status] = (await rpc.getSignatureStatuses([signature]).send()).value;
    if (status && status.confirmationStatus !== "processed") {
      if (status.err) throw new Error(`${signature} failed on-chain`);
      return signature;
    }
    await pause(500);
  }
  throw new Error(`${signature} not confirmed within 60 s`);
}

async function show(wallet: Address, mint: Address, account: Address) {
  const token = await fetchMaybeToken(rpc, account, {
    commitment: "confirmed",
  });
  const lamports = await lamportsOf(account);
  console.log(`wallet ${wallet}: ${await lamportsOf(wallet)} lamports`);
  if (!token.exists) console.log(`token account ${account}: none`);
  else {
    const { amount, delegate, delegatedAmount, closeAuthority } = token.data;
    console.log(
      `token account ${account}: ${amount} tokens, ${lamports} lamports, delegate ${delegate.__option === "Some" ? `${delegate.value} (${delegatedAmount})` : "none"}, close authority ${closeAuthority.__option === "Some" ? closeAuthority.value : "none"}`
    );
  }
  const ticket = await findTicketAddress(mint, wallet);
  const info = await rpc
    .getAccountInfo(ticket, { commitment: "confirmed", encoding: "base64" })
    .send();
  if (!info.value) {
    console.log(`ticket ${ticket}: none`);
    return;
  }
  const order = getTicketDecoder().decode(
    Buffer.from(info.value.data[0], "base64")
  );
  const waiting = tokensWaitingIn(order.seal);
  console.log(
    `ticket ${ticket}: amount ${order.amount} lamports; ${waiting !== null ? `${waiting} tokens wait in it` : refundWaits(order.seal) ? "its refund waits in it" : "nothing waits in it"}`
  );
}

async function main() {
  const [command, handle, mintText] = process.argv.slice(2);
  if (!command || !handle || !mintText) {
    console.error(USAGE);
    process.exit(2);
  }
  const refusal = generatedMembersOnlyRefusal();
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS_HASH) {
    console.error("Not devnet: stopping.");
    process.exit(2);
  }
  const member = (await generatedMembers()).find(
    (each) => each.handle === handle
  );
  if (!member) {
    console.error(`${handle} isn't a generated member here`);
    process.exit(2);
  }
  const mint = address(mintText);
  const wallet = await fakeTurnkeyWalletSigner(member.xUserId);
  const [account] = await findAssociatedTokenPda({
    owner: wallet.address,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });

  if (command === "show") return show(wallet.address, mint, account);
  if (command === "approve") {
    const delegate = (await generateKeyPairSigner()).address;
    const signature = await send(wallet, [
      getApproveInstruction({
        source: account,
        delegate,
        owner: wallet,
        amount: U64_MAX,
      }),
    ]);
    console.log(`approved ${delegate} for all tokens: ${signature}`);
    return show(wallet.address, mint, account);
  }
  if (command === "revoke") {
    const signature = await send(wallet, [
      getRevokeInstruction({ source: account, owner: wallet }),
    ]);
    console.log(`revoked: ${signature}`);
    return show(wallet.address, mint, account);
  }
  if (command === "burn-close") {
    const token = await fetchMaybeToken(rpc, account, {
      commitment: "confirmed",
    });
    if (!token.exists) {
      console.error(`${account} doesn't exist`);
      process.exit(1);
    }
    const before = await lamportsOf(wallet.address);
    const rent = await lamportsOf(account);
    const signature = await send(wallet, [
      ...(token.data.amount > 0n
        ? [
            getBurnInstruction({
              account,
              mint,
              authority: wallet,
              amount: token.data.amount,
            }),
          ]
        : []),
      getCloseAccountInstruction({
        account,
        destination: wallet.address,
        owner: wallet,
      }),
    ]);
    const after = await lamportsOf(wallet.address);
    console.log(
      `burned ${token.data.amount} tokens and closed the account: ${signature}; the account held ${rent} lamports, the wallet went from ${before} to ${after} (+${after - before}, the fee taken)`
    );
    return;
  }
  console.error(USAGE);
  process.exit(2);
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(
      `stopped: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
);
