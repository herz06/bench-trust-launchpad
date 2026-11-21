import {
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  signBytes,
  type Address,
  type Blockhash,
  type Transaction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  getLaunchRecordEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import { findLaunchAddresses } from "../launch-addresses";
import { hexToBytes, type SignedPasskeyApproval } from "../pull-keys/encoding";
import { findPullAccounts } from "../pull/accounts";
import { DEFAULT_TIP_LAMPORTS, JITO_TIP_ACCOUNTS } from "../pull/jito";
import { buildPullTransaction } from "../pull/transactions";
import { relayPull, type PullRelayDependencies } from "./pull-relay";
import type { PullOutcome, PullSubmission } from "./pull-submitter";
import { SECRET_RPC_URL } from "./test-env";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testBlockhash,
  testPayer,
  writeToken,
  type FakeChain,
} from "./test-token-chain";

/**
 * What the pull's server tests share (pull-relay.test.ts,
 * pull-handler.test.ts): a member with a live token on a fake chain, their
 * pull as their browser builds and signs it, and the relay's dependencies
 * with a fake RPC and a fake submitter. The fake RPC's simulation moves
 * bench_payer's lamports by `state.payerMoves` (nothing, as the program
 * does), and gives the balances as Agave does, or, with
 * `state.nodeBalances` off, as Surfpool does: none.
 */

/** Bench's devnet DAMM v2 config: the pool below is the one a launch through it makes. */
export const CONFIG = "63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu" as Address;
export const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
export const MEMBER = "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a11";
export const URI = `https://arweave.net/${"B".repeat(43)}`;
export const BLOCKHASH = testBlockhash(1) as Blockhash;
export const LIFETIME = { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n };
export const TIP = {
  tipAccount: JITO_TIP_ACCOUNTS[2],
  lamports: DEFAULT_TIP_LAMPORTS,
};

/** A passkey signature in transaction form (the fake RPC doesn't run the program, so the bytes needn't verify). */
export const APPROVAL: SignedPasskeyApproval = {
  signature: {
    publicKey: hexToBytes(vectors.passkey.publicKeyHex),
    signature: hexToBytes(vectors.assertion.signatureHex),
    message: hexToBytes(vectors.assertion.messageHex),
  },
  approval: {
    expiresAt: BigInt(vectors.pull.expiresAt),
    clientData: { __kind: "Standard" },
  },
};

export type Keys = { keyPair: CryptoKeyPair; address: Address };
export async function newKeys(): Promise<Keys> {
  const keyPair = await generateKeyPair();
  return { keyPair, address: await getAddressFromPublicKey(keyPair.publicKey) };
}

export function decode(wire: string): Transaction {
  return getTransactionDecoder().decode(getBase64Encoder().encode(wire));
}

/** A transaction's accounts, in its message's order: what a node's balances are indexed by. */
export function accountsOf(wire: string): readonly Address[] {
  return getCompiledTransactionMessageDecoder().decode(
    decode(wire).messageBytes
  ).staticAccounts;
}

/** What bench_payer holds on the fake chain. */
export const PAYER_LAMPORTS = 10_000_000_000n;

/** Adds `signer`'s signature, as the member's browser does (if the transaction asks for it at all). */
export async function signAs(signer: Keys, wire: string): Promise<string> {
  const transaction = decode(wire);
  if (!(signer.address in transaction.signatures)) return wire;
  return getBase64EncodedWireTransaction({
    ...transaction,
    signatures: {
      ...transaction.signatures,
      [signer.address]: await signBytes(
        signer.keyPair.privateKey,
        new Uint8Array(transaction.messageBytes)
      ),
    },
  });
}

/** A member with a live token on a fake chain, bench_payer, and the relay's dependencies. */
export async function setup(options: { tip?: boolean } = {}) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  chain.set({
    address: payer.address,
    owner: SYSTEM_PROGRAM,
    lamports: PAYER_LAMPORTS,
    executable: false,
    data: new Uint8Array(),
  });
  const member = await newKeys();
  const mint = (await newKeys()).address;
  const { pool } = await findLaunchAddresses({ mint, dammConfig: CONFIG });
  await liveToken(chain, member.address, mint, pool);
  /** The pull's wrapped-SOL account, which a pull closes again. */
  const { pullWsol } = await findPullAccounts({
    owner: member.address,
    mint,
    pool,
  });

  const simulated: string[] = [];
  /** How many messages bench_payer had signed when each simulation ran. */
  const signedAtSimulation: number[] = [];
  /** Whose account each simulation was asked to give after it. */
  const watched: Address[] = [];
  const submissions: PullSubmission[] = [];
  const state = {
    simulation: { err: null as unknown, logs: ["Program log: ok"] as string[] },
    simulateThrows: false,
    outcome: { status: "landed" } as PullOutcome,
    allowed: true,
    /** What the simulated pull does to bench_payer's lamports. */
    payerMoves: 0n,
    /** Whether the node gives every account's balances with a simulation (Agave does, Surfpool doesn't). */
    nodeBalances: true,
    /** Whether the node gives bench_payer's account after the simulation. */
    payerAfterKnown: true,
  };
  const lamportsOf = (address: Address) =>
    chain.accounts.get(address)?.lamports ?? 0n;
  const deps: PullRelayDependencies = {
    accounts: chain.reader,
    memberWallet: async (id) => (id === MEMBER ? member.address : null),
    allow: () => state.allowed,
    benchPayer: payer,
    rpc: {
      async simulate(transaction, benchPayer) {
        simulated.push(transaction);
        signedAtSimulation.push(payer.signed.length);
        watched.push(benchPayer);
        if (state.simulateThrows)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        const accounts = accountsOf(transaction);
        const before = accounts.map(lamportsOf);
        const after = accounts.map((account, i) =>
          account === benchPayer
            ? before[i] + state.payerMoves
            : account === pullWsol
              ? 0n
              : before[i]
        );
        return {
          ...state.simulation,
          balances: state.nodeBalances ? { before, after } : null,
          benchPayerAfter: state.payerAfterKnown
            ? lamportsOf(benchPayer) + state.payerMoves
            : null,
        };
      },
    },
    submitter: {
      async submit(submission) {
        submissions.push(submission);
        return state.outcome;
      },
    },
    tip: options.tip ?? false,
  };
  const context = {
    programId: BENCH_PROGRAM_ADDRESS,
    benchPayer: payer.address,
    owner: member.address,
    mint,
    pool,
    lifetime: LIFETIME,
    tip: options.tip ? TIP : null,
  };
  /** The member's pull as their browser sends it. */
  const pull = async () =>
    signAs(member, await buildPullTransaction(context, APPROVAL));
  const relay = (transaction: string, memberId = MEMBER) =>
    relayPull({ memberId, transaction }, deps);
  return {
    chain,
    payer,
    member,
    mint,
    pool,
    deps,
    state,
    context,
    simulated,
    signedAtSimulation,
    watched,
    submissions,
    pull,
    relay,
  };
}

/** The owner's token as `launch` leaves it: live, with its launch record. */
export async function liveToken(
  chain: FakeChain,
  owner: Address,
  mint: Address,
  pool: Address,
  record: { restartPending?: boolean; phase?: SalePhase } = {}
) {
  await writeToken(chain, { owner, mint, number: 31, uri: URI });
  const a = await findPullAccounts({ owner, mint, pool });
  const state = chain.accounts.get(a.tokenState)!;
  chain.set({
    ...state,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...getTokenStateDecoder().decode(state.data),
        phase: record.phase ?? SalePhase.Live,
      })
    ),
  });
  if ((record.phase ?? SalePhase.Live) !== SalePhase.Live) return;
  chain.set({
    address: a.launchRecord,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(191),
    executable: false,
    data: Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint,
        pool,
        position: a.position,
        launchedAt: 1_800_000_600n,
        tokensBought: 1_000_000n,
        unpaidTickets: 0,
        bump: 255,
        payoutVaultBump: 255,
        positionNftMintBump: 255,
        restartPending: record.restartPending ?? false,
        pulls: 0,
        lastPullAt: 0n,
        amm: 0,
        reserved: new Uint8Array(50),
      })
    ),
  });
}
