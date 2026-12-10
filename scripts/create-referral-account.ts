/**
 * Creates the account that receives the referral share of trades made on
 * Bench: the treasury's associated wrapped-SOL account
 * (app/lib/trade/referral.ts; docs/fee-schedule.md, section 4). DLMM Pro
 * pays a fifth of its own share of each trading fee into the referral
 * account a swap names (2% of the fee in a pool through Bench's config). Until the account exists, Bench's pages name none,
 * and that share stays with Meteora.
 *
 *   bun scripts/create-referral-account.ts <rpc-url> <payer-keypair.json>
 *
 * The keypair file is the payer's (bench_payer): it is read, never printed.
 * The payer pays the account's rent (165 bytes: what the cluster asks, on
 * devnet 0.00148844 SOL in November 2026) and the fee. The treasury's own
 * key isn't needed: anyone may create a wallet's associated token account.
 *
 * Safe to run again: an account that exists is left as it is.
 *
 * Prints the treasury, the account and what was done.
 */
import { getCreateAssociatedTokenIdempotentInstructionAsync } from "@solana-program/token";
import { createSolanaRpc, getBase64Encoder } from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../app/lib/launch-addresses";
import {
  findReferralAccount,
  isReferralAccount,
} from "../app/lib/trade/referral";
import {
  loadKeypair,
  readGlobal,
  sendAdminInstruction,
  ZERO_ADDRESS,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";

const [rpcUrl, keypairPath] = process.argv.slice(2);
if (!rpcUrl || !keypairPath) {
  console.error(
    "usage: bun scripts/create-referral-account.ts <rpc-url> <payer-keypair.json>"
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);

const rpc = createSolanaRpc(rpcUrl);
const payer = await loadKeypair(keypairPath);
const { treasury } = await readGlobal(rpc);
if (treasury === ZERO_ADDRESS)
  throw new Error("the treasury isn't set: run scripts/set-treasury.ts first");
const account = await findReferralAccount(treasury);

/** The account as the cluster has it now, or null. */
async function read() {
  const { value } = await rpc
    .getAccountInfo(account, { commitment: "confirmed", encoding: "base64" })
    .send();
  if (!value) return null;
  return {
    owner: value.owner,
    data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
  };
}

const before = await read();
if (before && !isReferralAccount(before, treasury))
  throw new Error(
    `${account} exists and isn't the treasury's wrapped-SOL account`
  );
const signature = before
  ? null
  : await sendAdminInstruction(
      rpc,
      payer,
      await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer,
        owner: treasury,
        mint: WSOL_MINT_ADDRESS,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
    );
const after = signature ? await read() : before;
if (!isReferralAccount(after, treasury))
  throw new Error(`${account} isn't there after its creation`);
console.log(
  JSON.stringify(
    {
      action: signature ? "created" : "exists",
      treasury,
      referralAccount: account,
      signature,
      payer: payer.address,
    },
    null,
    2
  )
);
