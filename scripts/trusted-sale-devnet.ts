/**
 * The trusted sale on a real cluster (devnet), with generated members only
 * (build step 4, round 3): deposits and withdrawals between the connected
 * fake-Turnkey members (`fake_<handle>`) in a local database, through Bench's
 * real prepare and relay code (app/lib/server/trusted-sale-relay.ts) in this
 * process, each member signing as their fake-Turnkey wallet where a browser
 * would sign with its Turnkey session.
 *
 *   npm run trusted-sale:devnet                     the plan below
 *   npm run trusted-sale:devnet -- --fund-from <keypair.json> [--fund <SOL>]
 *                                                   first top up each depositor's wallet to <SOL> (default 0.05)
 *   npm run trusted-sale:devnet -- --close-due      close every empty ticket whose last approval expired
 *
 * The plan, over the connected pairs in which both members are generated
 * (each pair's first member deposits into the second's trusted sale, if that
 * token is open):
 * 1. the first pair: deposit 0.01 SOL, deposit 0.002, take it all back, then
 *    deposit 0.003 at once (a fresh approval, no waiting);
 * 2. the second pair: deposit 0.005 and take it back, leaving an empty ticket
 *    whose approval still lives (close it later with --close-due);
 * 3. every other pair: deposit 0.01;
 * 4. a refusal: a generated member depositing into a generated owner they
 *    aren't connected to.
 *
 * Settings come from .env.local (SOLANA_RPC_URL, BENCH_PAYER_KEYPAIR_PATH,
 * APPROVAL_SIGNER_KEYPAIR_PATH, DATABASE_URL). Dev builds with the fake
 * Turnkey organization only, on a local database: never real members.
 * Prints each step with the members' internal ids and the signatures; these
 * are generated members only.
 */
import { connections, users } from "@bench-network/db";
import {
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  getU64Encoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  AccountRole,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import { inArray } from "drizzle-orm";
import {
  fetchMaybeTokenState,
  findTokenStatePda,
} from "../app/generated/bench";
import { benchPayer } from "../app/lib/server/bench-payer";
import { createSenderRpc } from "../app/lib/server/bench-sender";
import { areConnected } from "../app/lib/server/connections";
import { db } from "../app/lib/server/db";
import { serverEnv } from "../app/lib/server/env";
import { checkClusterAtStart } from "../app/lib/server/server-keys-start";
import { fakeTurnkeyWalletSigner } from "../app/lib/server/fake-turnkey.dev";
import { saleRoundThrough } from "../app/lib/chain/sale-round";
import { createAccountReader } from "../app/lib/server/token-chain";
import type { DepositRequester } from "../app/lib/server/trusted-sale-access";
import {
  findTicketAddress,
  prepareTrustedSaleTransaction,
  readTicket,
  relayTrustedSaleTransaction,
  TrustedSaleError,
  type PrepareRequest,
  type TrustedSaleDependencies,
} from "../app/lib/server/trusted-sale-relay";
import { createTrustedSaleDependencies } from "../app/lib/server/trusted-sale-runtime";
import { closeExpiredTicket } from "../app/lib/server/trusted-sale-tickets";
import { memberWallet } from "../app/lib/server/wallets";
import {
  NO_LIMIT,
  secretFromSigned,
  secretTransaction,
} from "../app/lib/trusted-sale/seal";
import { readKeypairFileBytes } from "./lib/keypair-file";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const LAMPORTS_PER_SOL = 1_000_000_000n;
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

function refuse(message: string): never {
  console.error(`[trusted-sale:devnet] ${message}`);
  process.exit(2);
}
const say = (line: string) => console.log(`[trusted-sale:devnet] ${line}`);

// ---------------------------------------------------------------- arguments and guards

const args = process.argv.slice(2);
const closeDue = args.includes("--close-due");
const fundFromIndex = args.indexOf("--fund-from");
const fundFrom = fundFromIndex >= 0 ? args[fundFromIndex + 1] : undefined;
const fundIndex = args.indexOf("--fund");
const fundSol = fundIndex >= 0 ? args[fundIndex + 1] : "0.05";
if (fundFromIndex >= 0 && !fundFrom) refuse("--fund-from needs a keypair file");
if (!/^\d+(\.\d{1,9})?$/.test(fundSol ?? ""))
  refuse("--fund needs an amount of SOL");
const known = new Set([
  "--close-due",
  "--fund-from",
  "--fund",
  fundFrom,
  fundSol,
]);
const unknown = args.filter((arg) => !known.has(arg));
if (unknown.length > 0)
  refuse(
    `unknown argument ${unknown[0]}; usage: npm run trusted-sale:devnet -- [--fund-from <keypair.json> [--fund <SOL>]] [--close-due]`
  );

if (process.env.NODE_ENV === "production" || !serverEnv.DEV_MOCKS)
  refuse("dev builds only: needs BENCH_DEV_MOCKS=1");
if (!serverEnv.TURNKEY_FAKE)
  refuse("needs the fake Turnkey organization: TURNKEY_FAKE=1");
let host: string;
try {
  host = new URL(serverEnv.DATABASE_URL).hostname;
} catch {
  refuse("DATABASE_URL isn't a URL");
}
if (!LOCAL_HOSTS.has(host))
  refuse("only a local database: generated members only, never real ones");
// That the RPC is the chain SOLANA_CLUSTER names (since 2026-11-30): this
// script signs as generated members and as Bench's payer.
await checkClusterAtStart();

const solToLamports = (sol: string) => {
  const [whole, fraction = ""] = sol.split(".");
  return BigInt(whole) * LAMPORTS_PER_SOL + BigInt(fraction.padEnd(9, "0"));
};
const formatSol = (value: bigint) =>
  `${value / LAMPORTS_PER_SOL}.${(value % LAMPORTS_PER_SOL).toString().padStart(9, "0").replace(/0+$/, "") || "0"}`;

// ---------------------------------------------------------------- the generated members and their connections

type GeneratedMember = DepositRequester & { xUserId: string };

/** Connected pairs in which both members are generated (`fake_…`), in the database's order. */
async function generatedPairs(): Promise<
  Array<{ depositor: GeneratedMember; owner: GeneratedMember }>
> {
  const rows = await db
    .select({ a: connections.userAId, b: connections.userBId })
    .from(connections)
    .orderBy(connections.createdAt);
  const ids = [...new Set(rows.flatMap((row) => [row.a, row.b]))];
  if (ids.length === 0) return [];
  const found = await db
    .select({
      id: users.id,
      xUserId: users.xUserId,
      onboardedAt: users.onboardedAt,
      walletCiphertext: users.walletCiphertext,
    })
    .from(users)
    .where(inArray(users.id, ids));
  const byId = new Map(found.map((row) => [row.id, row]));
  const pairs: Array<{ depositor: GeneratedMember; owner: GeneratedMember }> =
    [];
  for (const row of rows) {
    const a = byId.get(row.a);
    const b = byId.get(row.b);
    if (a?.xUserId.startsWith("fake_") && b?.xUserId.startsWith("fake_"))
      pairs.push({ depositor: a, owner: b });
  }
  return pairs;
}

// ---------------------------------------------------------------- chain helpers

const rpcUrl = serverEnv.SOLANA_RPC_URL;
const rpc = createSolanaRpc(rpcUrl);
const accounts = createAccountReader(rpcUrl);

/** The member's open token's mint, or null without a token. */
async function mintOf(member: GeneratedMember): Promise<Address | null> {
  const wallet = await memberWallet(member.id);
  if (!wallet) return null;
  const [statePda] = await findTokenStatePda({ owner: wallet });
  const state = await fetchMaybeTokenState(rpc, statePda);
  return state.exists ? state.data.mint : null;
}

/** The depositor's ticket in the mint's trusted sale, or null. */
async function ticketOf(mint: Address, depositor: Address) {
  return readTicket(accounts, await findTicketAddress(mint, depositor));
}

/** A System Program transfer (instruction 2: u32 index, u64 lamports). */
function transferInstruction(
  from: KeyPairSigner,
  to: Address,
  amount: bigint
): Instruction {
  const data = new Uint8Array(12);
  data.set([2, 0, 0, 0], 0);
  data.set(getU64Encoder().encode(amount), 4);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      {
        address: from.address,
        role: AccountRole.WRITABLE_SIGNER,
        signer: from,
      },
      { address: to, role: AccountRole.WRITABLE },
    ],
    data,
  } as Instruction;
}

/** One instruction in a version 1 transaction paid by `signer`, budget measured by simulation. */
async function send(signer: KeyPairSigner, instruction: Instruction) {
  const { value: lifetime } = await rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();
  const message = await estimateAndSetResourceLimitsFactory(
    estimateResourceLimitsFactory({ rpc })
  )(
    pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstruction(instruction, m),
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
  for (let attempt = 0; attempt < 90; attempt++) {
    const {
      value: [status],
    } = await rpc.getSignatureStatuses([signature]).send();
    if (status?.err) throw new Error("the transfer failed on-chain");
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    )
      return signature;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("the transfer wasn't confirmed");
}

// ---------------------------------------------------------------- Bench's code

/** The member signs the prepared transaction with their fake-Turnkey wallet. */
async function signAsMember(member: GeneratedMember, wire: string) {
  const signer = await fakeTurnkeyWalletSigner(member.xUserId);
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(wire)
  );
  const signature = await signBytes(
    signer.keyPair.privateKey,
    new Uint8Array(transaction.messageBytes)
  );
  const signed: Transaction = {
    ...transaction,
    signatures: { ...transaction.signatures, [signer.address]: signature },
  };
  return getBase64Decoder().decode(getTransactionEncoder().encode(signed));
}

let deps: TrustedSaleDependencies;
const done = { deposits: 0, withdrawals: 0, refusals: 0, failures: 0 };

/** A step's request: a deposit's order has no limit unless it names a level. */
type Request =
  | { action: "deposit"; mint: Address; lamports: bigint; level?: bigint }
  | { action: "withdraw"; mint: Address };

/** The prepare request for `request`: a deposit with the secret `member`'s wallet seals its level with. */
async function prepareRequestOf(
  member: GeneratedMember,
  request: Request
): Promise<PrepareRequest> {
  if (request.action === "withdraw") return request;
  const wallet = await memberWallet(member.id);
  if (!wallet) throw new Error("The member has no wallet");
  return {
    ...request,
    level: request.level ?? NO_LIMIT,
    secret: await memberSecret(member, request.mint, wallet),
    typed: null,
  };
}

/**
 * The secret the member's wallet seals its levels with in `mint`'s sale, as
 * their browser derives it (app/lib/trusted-sale/seal.ts): for the sale's
 * round, read from the chain as the browser reads it; the same every time,
 * since Ed25519 signs deterministically.
 */
async function memberSecret(
  member: GeneratedMember,
  mint: Address,
  wallet: Address
): Promise<Uint8Array> {
  const kind = {
    version: 2,
    round: await saleRoundThrough(accounts, mint),
  } as const;
  const signed = await signAsMember(
    member,
    getBase64Decoder().decode(secretTransaction(mint, wallet, kind))
  );
  return secretFromSigned(
    mint,
    wallet,
    getBase64Encoder().encode(signed),
    kind
  );
}

/** Prepare, sign as the member, relay; prints the outcome. */
async function step(
  member: GeneratedMember,
  owner: GeneratedMember,
  request: Request
) {
  const what =
    request.action === "deposit"
      ? `deposit ${formatSol(request.lamports)} SOL`
      : "withdraw";
  try {
    const { transaction } = await prepareTrustedSaleTransaction(
      member,
      await prepareRequestOf(member, request),
      deps
    );
    const result = await relayTrustedSaleTransaction(
      member,
      await signAsMember(member, transaction),
      deps
    );
    if (result.action === "deposit") done.deposits++;
    else done.withdrawals++;
    say(
      `member ${member.id} → sale of member ${owner.id}: ${what}: ${result.signature}`
    );
    return true;
  } catch (error) {
    done.failures++;
    say(
      `member ${member.id} → sale of member ${owner.id}: ${what}: failed (${
        error instanceof TrustedSaleError ? error.code : "error"
      })`
    );
    return false;
  }
}

// ---------------------------------------------------------------- the run

try {
  const pairs = await generatedPairs();
  say(`connected pairs of generated members: ${pairs.length}`);
  const withTokens: Array<{
    depositor: GeneratedMember;
    owner: GeneratedMember;
    mint: Address;
  }> = [];
  for (const pair of pairs) {
    const mint = await mintOf(pair.owner);
    if (mint) withTokens.push({ ...pair, mint });
  }
  say(`whose owner's trusted sale is open: ${withTokens.length}`);

  if (closeDue) {
    // Every empty ticket whose last approval expired, refunding Bench's payer.
    const payer = await benchPayer();
    const sender = { rpc: createSenderRpc(rpcUrl), benchPayer: payer };
    const counts = { closed: 0, "not-due": 0, "no-ticket": 0 };
    // A connection goes both ways: either member may have deposited into the
    // other's sale, so each pair's other direction is looked at too.
    const bothWays = [...withTokens];
    for (const pair of pairs) {
      const mint = await mintOf(pair.depositor);
      if (mint)
        bothWays.push({ depositor: pair.owner, owner: pair.depositor, mint });
    }
    for (const { depositor, owner, mint } of bothWays) {
      const wallet = await memberWallet(depositor.id);
      if (!wallet) continue;
      const ticket = await ticketOf(mint, wallet);
      if (!ticket || ticket.amount > 0n) continue;
      const outcome = await closeExpiredTicket(
        { mint, depositor: wallet },
        { accounts, sender }
      );
      counts[outcome]++;
      say(
        `ticket of member ${depositor.id} in the sale of member ${owner.id}: ${outcome}`
      );
    }
    say(
      `closed ${counts.closed}, not yet due ${counts["not-due"]}, no ticket ${counts["no-ticket"]}`
    );
    process.exit(0);
  }

  if (withTokens.length < 2)
    refuse(
      "needs at least two connected pairs of generated members whose owners' tokens are open (npm run dev:connect, npm run open-tokens)"
    );

  if (fundFrom) {
    // Each depositor's wallet topped up to the --fund amount: generated
    // members hold no SOL until someone sends them some.
    const funder = await createKeyPairSignerFromBytes(
      readKeypairFileBytes(fundFrom)
    );
    const target = solToLamports(fundSol);
    const depositors = new Map(
      withTokens.map(({ depositor }) => [depositor.id, depositor])
    );
    for (const depositor of depositors.values()) {
      const wallet = await memberWallet(depositor.id);
      if (!wallet) continue;
      const { value } = await rpc
        .getBalance(wallet, { commitment: "confirmed" })
        .send();
      if (value >= target) continue;
      const signature = await send(
        funder,
        transferInstruction(funder, wallet, target - value)
      );
      say(
        `funded member ${depositor.id} with ${formatSol(target - value)} SOL: ${signature}`
      );
    }
  }

  // As the routes wire it (no rate limit for this script).
  deps = await createTrustedSaleDependencies(() => true);
  const [first, second, ...rest] = withTokens;

  // 1. Deposit, deposit again, take it all back, deposit again at once.
  for (const request of [
    { action: "deposit", mint: first.mint, lamports: solToLamports("0.01") },
    { action: "deposit", mint: first.mint, lamports: solToLamports("0.002") },
    { action: "withdraw", mint: first.mint },
    { action: "deposit", mint: first.mint, lamports: solToLamports("0.003") },
  ] satisfies Request[])
    await step(first.depositor, first.owner, request);

  // 2. Deposit and take it back: the ticket stays empty until its approval expires.
  await step(second.depositor, second.owner, {
    action: "deposit",
    mint: second.mint,
    lamports: solToLamports("0.005"),
  });
  await step(second.depositor, second.owner, {
    action: "withdraw",
    mint: second.mint,
  });

  // 3. Every other pair deposits once.
  for (const pair of rest)
    await step(pair.depositor, pair.owner, {
      action: "deposit",
      mint: pair.mint,
      lamports: solToLamports("0.01"),
    });

  // 4. A refusal: a generated member and a generated owner who aren't connected.
  let refused = false;
  outer: for (const { depositor } of withTokens) {
    for (const { owner, mint } of withTokens) {
      if (owner.id === depositor.id) continue;
      if (await areConnected(depositor.id, owner.id)) continue;
      try {
        await prepareTrustedSaleTransaction(
          depositor,
          await prepareRequestOf(depositor, {
            action: "deposit",
            mint,
            lamports: solToLamports("0.001"),
          }),
          deps
        );
        say(
          `member ${depositor.id} → sale of member ${owner.id}: NOT refused although they aren't connected`
        );
        done.failures++;
      } catch (error) {
        done.refusals++;
        say(
          `member ${depositor.id} → sale of member ${owner.id}: refused (${
            error instanceof TrustedSaleError ? error.code : "error"
          })`
        );
      }
      refused = true;
      break outer;
    }
  }
  if (!refused)
    say("no pair of unconnected generated members to try a refusal");

  say(
    `deposits ${done.deposits}, withdrawals ${done.withdrawals}, refusals ${done.refusals}, failures ${done.failures}`
  );
  process.exit(done.failures === 0 ? 0 : 1);
} catch (error) {
  // Names no wallet; the RPC URL stays out (it may carry an API key).
  console.error(
    `[trusted-sale:devnet] stopped: ${error instanceof Error ? error.name : "error"}${
      error instanceof Error && !/https?:\/\//i.test(error.message)
        ? `: ${error.message}`
        : ""
    }`
  );
  process.exit(1);
}
