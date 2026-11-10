/**
 * Creates Bench's durable nonce accounts for `close_sale`
 * (app/lib/server/close-nonces.ts; docs/creator-withdrawal-model.md, Launch
 * reliability, item 1): the missing ones among the pool's first <count>.
 * Account i is `createAccountWithSeed(bench_payer, "close-nonce-<i>")`: owned
 * by the System Program, with bench_payer as its nonce authority. Each one
 * carries one owner's signed close at a time, so <count> is how many closes
 * can be on their way at once.
 *
 *   bun scripts/create-close-nonces.ts <rpc-url> <bench-payer-keypair.json> <count>
 *   bun scripts/create-close-nonces.ts http://localhost:8899 anchor/keys/bench-local-payer-keypair.json 4
 *
 * The keypair file is bench_payer's; it is read, never printed. bench_payer
 * pays each account's rent (80 bytes, about 0.00106 SOL) and a 5,000-lamport
 * fee, in one version 1 transaction per account.
 *
 * Safe to run again: an account that exists is left as it is, so a run that
 * stopped halfway is finished by the next one, and a larger <count> adds to
 * the pool. The app finds the pool by itself; nothing needs configuring.
 * An address that holds something else (lamports someone sent to it, say)
 * can't be created this way: the script says so and exits with 1, and the
 * pool works without that account.
 *
 * Prints every account of the pool's first <count> and what was done.
 */
import {
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Signature,
} from "@solana/kit";
import {
  buildCreateCloseNonceInstructions,
  closeNonceAddress,
  decodeNonceAccount,
  MAX_CLOSE_NONCES,
  NONCE_ACCOUNT_SIZE,
} from "../app/lib/server/close-nonces";
import { loadKeypair } from "./lib/admin-transaction";

const USAGE =
  "usage: bun scripts/create-close-nonces.ts <rpc-url> <bench-payer-keypair.json> <count>";
/** The base fee of a transaction with one signature. */
const FEE_LAMPORTS = 5_000n;

const [rpcUrl, keypairPath, countArgument] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || !countArgument) {
  console.error(USAGE);
  process.exit(1);
}
const count = /^[0-9]+$/.test(countArgument) ? Number(countArgument) : NaN;
if (!Number.isInteger(count) || count < 1 || count > MAX_CLOSE_NONCES) {
  console.error(
    `<count> must be a whole number from 1 to ${MAX_CLOSE_NONCES}\n${USAGE}`
  );
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const payer = await loadKeypair(keypairPath);
const confirmed = { commitment: "confirmed" } as const;

/** The account at `address` as the cluster has it now, or null. */
async function readAccount(address: Address) {
  const { value } = await rpc
    .getAccountInfo(address, { ...confirmed, encoding: "base64" })
    .send();
  if (!value) return null;
  return {
    owner: value.owner,
    data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
  };
}

/**
 * Sends `instructions` as a version 1 transaction paid and signed by
 * bench_payer, and waits until it's confirmed. Both resource limits go in
 * the message config, measured by simulation (on v1 an unset limit is zero,
 * not a default); a failing instruction already fails that simulation, so
 * nothing is sent.
 */
async function send(instructions: readonly Instruction[]): Promise<Signature> {
  // At the RPC's default commitment, like the send's preflight below (and
  // scripts/lib/admin-transaction.ts): a newer blockhash could fail it.
  const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
  const message = await estimateAndSetResourceLimitsFactory(
    estimateResourceLimitsFactory({ rpc })
  )(
    pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
      (m) => fillTransactionMessageProvisoryResourceLimits(m)
    )
  );
  const transaction = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(transaction);
  await rpc
    .sendTransaction(getBase64EncodedWireTransaction(transaction), {
      encoding: "base64",
    })
    .send();
  for (let attempt = 0; attempt < 60; attempt++) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    if (status?.err)
      throw new Error(`transaction failed: ${JSON.stringify(status.err)}`);
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    )
      return signature;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`transaction ${signature} not confirmed`);
}

type Outcome = {
  index: number;
  address: Address;
  status: "exists" | "created" | "unusable";
  /** The account's current nonce value. */
  nonce?: string;
  signature?: Signature;
  reason?: string;
};

// What is there already, before anything is spent.
const pool: Outcome[] = [];
const missing: number[] = [];
for (let index = 0; index < count; index++) {
  const address = await closeNonceAddress(payer.address, index);
  const account = await readAccount(address);
  const nonce = decodeNonceAccount(account);
  if (nonce?.authority === payer.address) {
    pool.push({ index, address, status: "exists", nonce: nonce.nonce });
  } else if (account) {
    pool.push({
      index,
      address,
      status: "unusable",
      reason: nonce
        ? "a nonce account under another authority"
        : "the address holds something else already (lamports someone sent?), so createAccountWithSeed can't create it",
    });
  } else {
    missing.push(index);
  }
}

const rent = await rpc
  .getMinimumBalanceForRentExemption(BigInt(NONCE_ACCOUNT_SIZE), confirmed)
  .send();
const needed = BigInt(missing.length) * (rent + FEE_LAMPORTS);
const { value: balance } = await rpc
  .getBalance(payer.address, confirmed)
  .send();
if (balance < needed)
  throw new Error(
    `bench_payer holds ${balance} lamports; creating ${missing.length} nonce account(s) takes ${needed}`
  );

for (const index of missing) {
  const { address, instructions } = await buildCreateCloseNonceInstructions({
    benchPayer: payer.address,
    index,
    lamports: rent,
  });
  const signature = await send(instructions);
  // Read back: it must be a nonce account under bench_payer now.
  const nonce = decodeNonceAccount(await readAccount(address));
  if (nonce?.authority !== payer.address)
    throw new Error(
      `account ${index} (${address}) isn't a nonce account under bench_payer after ${signature}`
    );
  pool.push({
    index,
    address,
    status: "created",
    nonce: nonce.nonce,
    signature,
  });
}

pool.sort((a, b) => a.index - b.index);
const unusable = pool.filter((account) => account.status === "unusable");
console.log(
  JSON.stringify(
    {
      action: "create_close_nonces",
      benchPayer: payer.address,
      rentLamports: rent.toString(),
      created: missing.length,
      usable: pool.length - unusable.length,
      accounts: pool,
    },
    null,
    2
  )
);
if (unusable.length > 0) {
  console.error(
    `${unusable.length} of the first ${count} addresses can't be used; the pool works without them`
  );
  process.exit(1);
}
