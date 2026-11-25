/**
 * My Portfolio's figures on a real cluster (devnet), for a generated member
 * (build step 9, part 8): what the page's own code works out from the
 * member's wallet, held against a second opinion worked out another way from
 * the same chain (docs/docs-index.md, step 9, part 8).
 *
 *   npm run portfolio:devnet -- <handle>
 *
 * **The page's figures** come from its own code, as the member's browser
 * runs it: what the wallet holds (app/lib/portfolio/holdings.ts) and what
 * each token held cost (app/lib/portfolio/load-costs.ts), here through
 * SOLANA_RPC_URL where a browser uses the trade config's public RPC, and
 * without the browser's store.
 *
 * **The second opinion** decodes no event and no instruction. For each Bench
 * token the member holds, it reads every transaction of the member's token
 * accounts of it in the "jsonParsed" form and goes by balances alone, oldest
 * first:
 * - **a buy**: the member's tokens grew and the pool's SOL vault grew. What
 *   the member paid is what the vault and the treasury's referral account
 *   gained together: the swap's input, the fee included.
 * - **a sale**: the member's tokens shrank and the pool's SOL vault shrank.
 *   What leaves takes its share of the cost (the average cost).
 * - **a payout**: the member's tokens grew by what the sale's payout vault
 *   lost. They cost the deposit the program's formula gives for them, from
 *   the launch record's tokens bought and the token state's total: the one
 *   deposit whose share is those tokens.
 * - anything else that moved the member's tokens: in at no cost (and the
 *   position is marked), out at the average cost.
 * The two must give the same to the lamport, and both must end at what the
 * member holds now.
 *
 * Read-only: it sends nothing. Settings come from .env.local
 * (SOLANA_RPC_URL, DATABASE_URL); generated members only (`dn8` for
 * `fake_dn8`). Nothing here prints an error's own text: the RPC URL may
 * carry an API key.
 */
import {
  createSolanaRpc,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
  type Base58EncodedBytes,
  type Signature,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getLaunchRecordDecoder,
  getTokenStateDecoder,
  getTokenStateSize,
  LAUNCH_SEED,
  SalePhase,
} from "../app/generated/bench";
import { decodeDlmmPool } from "../app/lib/dlmm/accounts";
import {
  createPortfolioReader,
  loadHoldings,
  TOKEN_STATE_MINT_OFFSET,
} from "../app/lib/portfolio/holdings";
import { createTokenHistoryReader } from "../app/lib/portfolio/history";
import { loadTokenCosts } from "../app/lib/portfolio/load-costs";
import { fakeTurnkeyWalletSigner } from "../app/lib/server/fake-turnkey.dev";
import { serverEnv } from "../app/lib/server/env";
import { listSalesInPhase } from "../app/lib/server/launch-chain";
import { createTradeChainReader, loadTreasury } from "../app/lib/trade/chain";
import { findReferralAccount } from "../app/lib/trade/referral";
import {
  generatedMembers,
  generatedMembersOnlyRefusal,
} from "./lib/generated-members";

const TAG = "portfolio:devnet";
const USAGE = "usage: npm run portfolio:devnet -- <handle>";
const say = (line: string) => console.log(`[${TAG}] ${line}`);

function refuse(message: string): never {
  console.error(`[${TAG}] ${message}`);
  process.exit(1);
}

/** A failure in words that can't carry the RPC URL. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

const rpcUrl = serverEnv.SOLANA_RPC_URL;
const rpc = createSolanaRpc(rpcUrl);
const base64 = getBase64Encoder();
const bytes = (data: readonly [string, string]) =>
  new Uint8Array(base64.encode(data[0]));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A token balance in a transaction's metadata, as "jsonParsed" gives it. */
type ParsedBalance = {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
};
type ParsedTransaction = {
  meta: {
    err: unknown;
    preTokenBalances?: ParsedBalance[] | null;
    postTokenBalances?: ParsedBalance[] | null;
  } | null;
  transaction: {
    message: { accountKeys: { pubkey: string }[] };
  };
  slot: bigint;
  blockTime: bigint | null;
};

/** Every signature of `address`, the oldest first. */
async function signaturesOf(address: Address): Promise<Signature[]> {
  const all: Signature[] = [];
  let before: Signature | undefined;
  for (;;) {
    const page = await rpc
      .getSignaturesForAddress(address, {
        commitment: "confirmed",
        limit: 1000,
        ...(before ? { before } : {}),
      })
      .send();
    all.push(...page.map((entry) => entry.signature));
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  return all.reverse();
}

/** One transaction, "jsonParsed"; null where the node has none. */
async function parsed(signature: Signature): Promise<ParsedTransaction | null> {
  const found = await rpc
    .getTransaction(signature, {
      encoding: "jsonParsed",
      maxSupportedTransactionVersion: 1,
      commitment: "confirmed",
    })
    .send();
  return found as unknown as ParsedTransaction | null;
}

/** What `transaction` changed in the token amount of the accounts `which` picks, by its balances. */
function change(
  transaction: ParsedTransaction,
  which: (account: string, balance: ParsedBalance) => boolean
): bigint {
  const keys = transaction.transaction.message.accountKeys.map(
    (key) => key.pubkey
  );
  const sum = (list: ParsedBalance[] | null | undefined) =>
    (list ?? []).reduce(
      (total, balance) =>
        which(keys[balance.accountIndex], balance)
          ? total + BigInt(balance.uiTokenAmount.amount)
          : total,
      0n
    );
  return (
    sum(transaction.meta?.postTokenBalances) -
    sum(transaction.meta?.preTokenBalances)
  );
}

/** The token state of `mint`'s sale: its total, for the payout formula. */
async function presaleTotalOf(mint: Address): Promise<bigint> {
  const found = await rpc
    .getProgramAccounts(BENCH_PROGRAM_ADDRESS, {
      encoding: "base64",
      commitment: "confirmed",
      filters: [
        { dataSize: BigInt(getTokenStateSize()) },
        {
          memcmp: {
            offset: BigInt(TOKEN_STATE_MINT_OFFSET),
            bytes: mint as string as Base58EncodedBytes,
            encoding: "base58",
          },
        },
      ],
    })
    .send();
  const states = found
    .map(({ account }) => getTokenStateDecoder().decode(bytes(account.data)))
    .filter((state) => state.mint === mint);
  if (states.length !== 1) refuse(`no single token state names ${mint}`);
  return states[0].presaleTotal;
}

/** The second opinion for one mint (see above). */
async function secondOpinion(input: {
  wallet: Address;
  mint: Address;
  accounts: readonly Address[];
  solVault: Address;
  referral: Address | null;
}): Promise<{
  invested: bigint;
  quantity: bigint;
  received: boolean;
  steps: string[];
}> {
  const { wallet, mint } = input;
  const encoder = getAddressEncoder();
  const [[payoutVault], [launchRecord]] = await Promise.all([
    getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: ["payout_vault", encoder.encode(mint)],
    }),
    getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [LAUNCH_SEED, encoder.encode(mint)],
    }),
  ]);
  const record = (
    await rpc
      .getAccountInfo(launchRecord, {
        encoding: "base64",
        commitment: "confirmed",
      })
      .send()
  ).value;
  if (!record) refuse(`no launch record for ${mint}`);
  const tokensBought = getLaunchRecordDecoder().decode(
    bytes(record.data)
  ).tokensBought;
  const presaleTotal = await presaleTotalOf(mint);

  // Every transaction of any of the member's accounts of the mint, once, the oldest first.
  const seen = new Set<string>();
  const signatures: Signature[] = [];
  for (const account of input.accounts)
    for (const signature of await signaturesOf(account))
      if (!seen.has(signature)) {
        seen.add(signature);
        signatures.push(signature);
      }
  const loaded: { signature: Signature; transaction: ParsedTransaction }[] = [];
  for (const signature of signatures) {
    const transaction = await parsed(signature);
    if (!transaction) refuse(`the node has no transaction ${signature}`);
    loaded.push({ signature, transaction });
    await pause(120);
  }
  loaded.sort((a, b) =>
    a.transaction.slot === b.transaction.slot
      ? 0
      : a.transaction.slot < b.transaction.slot
        ? -1
        : 1
  );

  let quantity = 0n;
  let invested = 0n;
  let received = false;
  const steps: string[] = [];
  for (const { signature, transaction } of loaded) {
    if (transaction.meta?.err) continue;
    const mine = change(
      transaction,
      (_account, balance) => balance.mint === mint && balance.owner === wallet
    );
    if (mine === 0n) continue;
    const vault = change(transaction, (account) => account === input.solVault);
    const referral = input.referral
      ? change(transaction, (account) => account === input.referral)
      : 0n;
    const payout = change(transaction, (account) => account === payoutVault);
    const short = `${signature.slice(0, 8)}…`;
    if (mine > 0n && vault > 0n) {
      invested += vault + referral;
      quantity += mine;
      steps.push(`${short} buy ${mine} for ${vault + referral}`);
    } else if (mine > 0n && payout === -mine) {
      // The one deposit whose share is these tokens: floor(d × B / T) = mine.
      const least = (mine * presaleTotal + tokensBought - 1n) / tokensBought;
      if ((least * tokensBought) / presaleTotal !== mine)
        refuse(`the payout ${short} matches no deposit`);
      const next = least + 1n;
      if ((next * tokensBought) / presaleTotal === mine)
        refuse(`the payout ${short} matches more than one deposit`);
      invested += least;
      quantity += mine;
      steps.push(`${short} payout ${mine} for a deposit of ${least}`);
    } else if (mine > 0n) {
      quantity += mine;
      received = true;
      steps.push(`${short} received ${mine}`);
    } else {
      const out = -mine;
      const kept = quantity - out;
      const cost = quantity === 0n ? 0n : (invested * kept) / quantity;
      steps.push(
        `${short} ${vault < 0n ? "sale" : "sent"} ${out}, cost ${invested - cost} out`
      );
      invested = cost;
      quantity = kept;
    }
  }
  return { invested, quantity, received, steps };
}

async function main() {
  const handle = process.argv[2];
  if (!handle || handle.startsWith("-")) refuse(USAGE);
  const refusal = generatedMembersOnlyRefusal();
  if (refusal) refuse(refusal);
  const member = (await generatedMembers()).find(
    (one) => one.handle === handle
  );
  if (!member) refuse(`no generated member is named ${handle}`);
  const wallet = (await fakeTurnkeyWalletSigner(member.xUserId)).address;
  say(`${handle}'s wallet ${wallet} (devnet test member)`);

  const programId = BENCH_PROGRAM_ADDRESS;
  const [holdings, live, treasury] = await Promise.all([
    loadHoldings(createPortfolioReader(rpcUrl), { wallet, programId }),
    listSalesInPhase(rpcUrl, SalePhase.Live),
    loadTreasury(createTradeChainReader(rpcUrl), programId),
  ]);
  const referral = treasury ? await findReferralAccount(treasury) : null;
  say(`SOL in the wallet: ${holdings.lamports} lamports`);
  for (const [mint, deposit] of holdings.deposits)
    say(
      `deposit: ${deposit.lamports} lamports in TT ${deposit.number ?? "?"} (${mint})`
    );

  // The live Bench tokens it holds, with their pools.
  const tokens: {
    number: number;
    mint: Address;
    pool: Address;
    solVault: Address;
    accounts: readonly Address[];
    amount: bigint;
  }[] = [];
  for (const sale of live) {
    const held = holdings.tokens.get(sale.mint);
    if (!held || held.amount === 0n) continue;
    const [launchRecord] = await getProgramDerivedAddress({
      programAddress: programId,
      seeds: [LAUNCH_SEED, getAddressEncoder().encode(sale.mint)],
    });
    const record = (
      await rpc
        .getAccountInfo(launchRecord, {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send()
    ).value;
    if (!record) refuse(`no launch record for TT ${sale.number}`);
    const pool = getLaunchRecordDecoder().decode(bytes(record.data)).pool;
    const poolAccount = (
      await rpc
        .getAccountInfo(pool, { encoding: "base64", commitment: "confirmed" })
        .send()
    ).value;
    if (!poolAccount) refuse(`no pool for TT ${sale.number}`);
    tokens.push({
      number: sale.number,
      mint: sale.mint,
      pool,
      solVault: decodeDlmmPool(bytes(poolAccount.data)).reserveY,
      accounts: held.accounts,
      amount: held.amount,
    });
  }
  if (tokens.length === 0) {
    say("no live Bench token held: nothing to hold against");
    return;
  }

  const page = await loadTokenCosts(
    {
      reader: createTokenHistoryReader(rpcUrl),
      store: null,
      paused: () => false,
    },
    {
      wallet,
      programId,
      tokens: tokens.map(({ mint, pool, accounts, amount }) => ({
        mint,
        pool,
        accounts,
        amount,
      })),
    }
  );
  if (page.stopped) refuse("the page's code stopped without being paused");

  let failures = 0;
  for (const token of tokens) {
    const second = await secondOpinion({
      wallet,
      mint: token.mint,
      accounts: token.accounts,
      solVault: token.solVault,
      referral,
    });
    const mine = page.costs.get(token.mint);
    say(`TT ${token.number}: holds ${token.amount} base units`);
    for (const step of second.steps) say(`  ${step}`);
    const agrees =
      mine !== undefined &&
      mine.invested === second.invested &&
      mine.received === second.received &&
      second.quantity === token.amount;
    if (!agrees) failures += 1;
    say(
      `  invested: page ${mine?.invested ?? "none"}, second opinion ${second.invested}` +
        ` · received: page ${mine?.received ?? "none"}, second opinion ${second.received}` +
        ` · the history ends at ${second.quantity} · ${agrees ? "SAME" : "DIFFERENT"}`
    );
  }
  if (failures > 0) refuse(`${failures} of ${tokens.length} differ`);
  say(`all ${tokens.length} the same`);
}

// The database's pool would keep the process alive: it ends here.
main().then(
  () => process.exit(0),
  (error: unknown) => refuse(`failed: ${reasonOf(error)}`)
);
