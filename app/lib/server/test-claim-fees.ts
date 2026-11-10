import type { Address, Signature } from "@solana/kit";
import { poolData, positionData } from "../claim-fees/test-accounts";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
} from "../launch-addresses";
import { findPullAccounts } from "../pull/accounts";
import {
  prepareClaimFees,
  relayClaimFees,
  type ClaimFeesDependencies,
} from "./claim-fees-relay";
import { SECRET_RPC_URL } from "./test-env";
import {
  CONFIG,
  liveToken,
  MEMBER,
  newKeys,
  signAs,
  SYSTEM_PROGRAM,
  type Keys,
} from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testBlockhash,
  testPayer,
  type FakeChain,
} from "./test-token-chain";

/**
 * What the claim's server tests share (claim-fees-relay.test.ts,
 * claim-fees-handlers.test.ts): a member with a live token whose position
 * owes fees, on a fake chain, and the claim's dependencies with a fake RPC
 * that records what it is asked. The fake RPC doesn't run the program: a
 * test changes the chain itself where a landing would.
 */

/** The rent minimum of an account without data. */
export const RENT = rentFor(0);
/** What bench_payer lends a claim: the rent of its wrapped-SOL account. */
export const WSOL_RENT = rentFor(165);
export const SOL = 1_000_000_000n;
/** What the position owes unless a test says otherwise: 6,000,001 lamports for the owner, 6,000,000 for Bench. */
export const FEES = 12_000_001n;

/** A System Program account without data that holds `lamports`. */
export function hold(chain: FakeChain, address: Address, lamports: bigint) {
  chain.set({
    address,
    owner: SYSTEM_PROGRAM,
    lamports,
    executable: false,
    data: new Uint8Array(),
  });
}

/**
 * A live token of `owner` on `chain` whose position owes `pending` lamports
 * of fees, with nothing waiting in its SOL vault.
 */
export async function tokenOwing(
  chain: FakeChain,
  owner: Address,
  pending: bigint
) {
  const mint = (await newKeys()).address;
  const { pool } = await findLaunchAddresses({ mint, dammConfig: CONFIG });
  await liveToken(chain, owner, mint, pool);
  const accounts = await findPullAccounts({ owner, mint, pool });
  const damm = (address: Address, data: Uint8Array) =>
    chain.set({
      address,
      owner: DAMM_V2_PROGRAM_ADDRESS,
      lamports: rentFor(data.length - 8),
      executable: false,
      data,
    });
  damm(pool, poolData(0n));
  /** Sets what the position owes. */
  const owe = (lamports: bigint) =>
    damm(accounts.position, positionData({ pool, pending: lamports }));
  owe(pending);
  hold(chain, accounts.saleVault, RENT);
  return { mint, pool, accounts, owe };
}

/**
 * A member whose live token owes fees, bench_payer with 1 SOL, Bench's fee
 * account at its rent minimum, and the claim's dependencies. The member's
 * wallet holds nothing, as most do.
 */
export async function setup(options: { pending?: bigint } = {}) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  const member = await newKeys();
  const token = await tokenOwing(
    chain,
    member.address,
    options.pending ?? FEES
  );
  hold(chain, token.accounts.benchFees, RENT);
  hold(chain, payer.address, SOL);

  const wallets = new Map<string, Address>([[MEMBER, member.address]]);
  const simulated: string[] = [];
  /** How many messages bench_payer had signed when each simulation ran. */
  const signedAtSimulation: number[] = [];
  const sent: string[] = [];
  const confirmed: Signature[] = [];
  const state = {
    simulation: {
      err: null as unknown,
      logs: ["Program log: Instruction: ClaimFees"] as string[] | null,
    },
    simulateThrows: false,
    blockhashThrows: false,
    /** Blockhashes handed out. */
    blockhashes: 0,
    sendThrows: false,
    /** What became of a sent claim: it landed (with this error, if any), or was never seen. */
    landing: { err: null as unknown } as { err: unknown } | "unseen",
    allowed: true,
  };
  const deps: ClaimFeesDependencies = {
    accounts: chain.reader,
    memberWallet: async (id) => wallets.get(id) ?? null,
    allow: () => state.allowed,
    benchPayer: payer,
    rpc: {
      async latestBlockhash() {
        if (state.blockhashThrows)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        return {
          blockhash: testBlockhash(state.blockhashes++),
          lastValidBlockHeight: 1_000n,
        };
      },
      async simulate(transaction) {
        simulated.push(transaction);
        signedAtSimulation.push(payer.signed.length);
        if (state.simulateThrows)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        return state.simulation;
      },
      async send(transaction) {
        if (state.sendThrows)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        sent.push(transaction);
      },
      async confirm(signature) {
        confirmed.push(signature);
        if (state.landing === "unseen")
          throw new Error("The transaction wasn't confirmed in time");
        return state.landing;
      },
    },
  };

  const prepare = (memberId: string = MEMBER) =>
    prepareClaimFees({ id: memberId }, deps);
  /** The member's claim as their browser sends it: prepared by Bench, signed with their wallet. */
  const claim = async (signer: Keys = member, memberId: string = MEMBER) =>
    signAs(signer, (await prepare(memberId)).transaction);
  const relay = (transaction: string, memberId: string = MEMBER) =>
    relayClaimFees({ id: memberId }, transaction, deps);
  /** Another member, with a live token of their own that owes `pending`. */
  const anotherMember = async (id: string, pending: bigint = FEES) => {
    const keys = await newKeys();
    wallets.set(id, keys.address);
    return { keys, ...(await tokenOwing(chain, keys.address, pending)) };
  };
  return {
    chain,
    payer,
    member,
    ...token,
    deps,
    state,
    simulated,
    signedAtSimulation,
    sent,
    confirmed,
    prepare,
    claim,
    relay,
    anotherMember,
  };
}
