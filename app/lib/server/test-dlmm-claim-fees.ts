/**
 * TESTS ONLY. What test-claim-fees.ts is for DAMM v2, for a token on DLMM
 * Pro: a member whose live token's position owes fees, on the made-up chain,
 * and the claim's dependencies with a fake RPC that records what it is
 * asked. The pool, its two tick arrays and the position are the bytes the
 * real program's recorded claim found (dlmm.vectors.json, `claims[0]`), so
 * what the claim pays is the recorded claim's fees.
 */
import {
  address,
  getBase64Encoder,
  type Address,
  type Signature,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { findBenchFeesPda } from "../../generated/bench";
import { DLMM_POOL_HEADER_SIZE } from "../dlmm/accounts";
import { findDlmmTokenAccounts } from "../dlmm/bench-addresses";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { poolOfTokenState } from "../dlmm/test-pools";
import {
  prepareClaimFees,
  relayClaimFees,
  type ClaimFeesDependencies,
} from "./claim-fees-relay";
import { hold, RENT, SOL } from "./test-claim-fees";
import { liveDlmmToken, recordedAccounts } from "./test-dlmm-pull";
import { SECRET_RPC_URL } from "./test-env";
import { MEMBER, newKeys, signAs, type Keys } from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testBlockhash,
  testPayer,
} from "./test-token-chain";

/** The recorded claim whose pool the made-up chain's token is on. */
export const DLMM_CLAIM = vectors.claims[0];
/** Its token, as the run recorded it. */
export const DLMM_CLAIM_TOKEN = vectors.tokens.find(
  (token) => token.name === DLMM_CLAIM.token
)!;
/** What the recorded claim's position had earned, in lamports. */
export const DLMM_FEES = BigInt(DLMM_CLAIM.feesLamports);

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));

/** Where DLMM Pro marks that the pool's access rule reached its target (app/lib/dlmm/pool.ts: dlmmPoolOpened). */
export const DLMM_OPENED_AT = DLMM_POOL_HEADER_SIZE + 96 + 17;

/**
 * A member whose live token on DLMM Pro owes the recorded claim's fees,
 * bench_payer with 1 SOL, Bench's fee account at its rent minimum, and the
 * claim's dependencies. `opened` writes DLMM Pro's mark that the pool was
 * opened to everyone.
 */
export async function setupDlmmClaim(options: { opened?: boolean } = {}) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  const member = await newKeys();
  const mint = address(DLMM_CLAIM_TOKEN.mint);
  await liveDlmmToken(chain, member.address, mint, {}, DLMM_CLAIM_TOKEN);
  const accounts = await recordedAccounts(DLMM_CLAIM_TOKEN);
  const dlmm = (at: Address, data: Uint8Array) =>
    chain.set({
      address: at,
      owner: DLMM_PRO_PROGRAM_ADDRESS,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
  const bench = await findDlmmTokenAccounts({ owner: member.address, mint });
  const pool = poolOfTokenState(bytes(DLMM_CLAIM.pool), bench.tokenState);
  if (options.opened) pool[DLMM_OPENED_AT] = 1;
  dlmm(accounts.pool, pool);
  dlmm(accounts.tickArrayLower, bytes(DLMM_CLAIM.floorTickArray));
  dlmm(accounts.tickArrayUpper, bytes(DLMM_CLAIM.topTickArray));
  dlmm(accounts.position, bytes(DLMM_CLAIM.position));
  const [benchFees] = await findBenchFeesPda();
  hold(chain, bench.saleVault, RENT);
  hold(chain, benchFees, RENT);
  hold(chain, payer.address, SOL);

  /** Opens the pool, as a buy of the range's last token does on DLMM Pro. */
  const open = () => {
    const now = chain.accounts.get(accounts.pool)!;
    const data = Uint8Array.from(now.data);
    data[DLMM_OPENED_AT] = 1;
    chain.set({ ...now, data });
  };

  const wallets = new Map<string, Address>([[MEMBER, member.address]]);
  const simulated: string[] = [];
  const sent: string[] = [];
  const confirmed: Signature[] = [];
  const state = {
    simulation: {
      err: null as unknown,
      logs: ["Program log: Instruction: DlmmClaimFees"] as string[] | null,
    },
    blockhashes: 0,
    landing: { err: null as unknown } as { err: unknown } | "unseen",
  };
  const deps: ClaimFeesDependencies = {
    accounts: chain.reader,
    memberWallet: async (id) => wallets.get(id) ?? null,
    allow: () => true,
    benchPayer: payer,
    rpc: {
      async latestBlockhash() {
        return {
          blockhash: testBlockhash(state.blockhashes++),
          lastValidBlockHeight: 1_000n,
        };
      },
      async simulate(transaction) {
        simulated.push(transaction);
        if (!state.simulation)
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        return state.simulation;
      },
      async send(transaction) {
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
  return {
    chain,
    payer,
    member,
    mint,
    accounts,
    bench,
    benchFees,
    wallets,
    deps,
    state,
    simulated,
    sent,
    confirmed,
    open,
    prepare,
    claim,
    relay,
  };
}
