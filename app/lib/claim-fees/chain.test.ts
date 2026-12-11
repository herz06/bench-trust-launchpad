import { describe, expect, test } from "bun:test";
import {
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64Encoder,
  type Address,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { BENCH_PROGRAM_ADDRESS, findBenchFeesPda } from "../../generated/bench";
import {
  dlmmPoolAccountsOf,
  findDlmmTokenAccounts,
} from "../dlmm/bench-addresses";
import { DLMM_ACTION_GROUP } from "../dlmm/circuit-breaker";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import { poolOfTokenState } from "../dlmm/test-pools";
import {
  ALL_GROUPS_OFF,
  groupsOff,
  meteorasSwitchData,
} from "../dlmm/test-switch";
import { loadClaimable, type FeeChainReader } from "./chain";

const RENT = 650_240n;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

type Held = { owner: Address; lamports: bigint; data: Uint8Array };

/** The record's claim made again at once: the program's position has nothing left to claim then. */
const CLAIMED = vectors.claims.find((claim) => claim.feesLamports === "0")!;
const RECORDED = vectors.tokens.find((token) => token.name === CLAIMED.token)!;
const POOL_ACCOUNTS = await dlmmPoolAccountsOf({
  pool: address(RECORDED.pool),
  oracle: address(RECORDED.oracle),
  reserveX: address(RECORDED.reserveX),
  reserveY: address(RECORDED.reserveY),
  position: address(RECORDED.position),
  positionNftAccount: address(RECORDED.positionNftAccount),
  tickArrayLower: address(RECORDED.floorTickArray),
  tickArrayUpper: address(RECORDED.topTickArray),
});
const recordedBytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
/** Where the position's first slot keeps the SOL fees it counted and hasn't paid (dlmm/accounts.ts: `feePendingY`, a u64). */
const PENDING_Y_AT = 144 + 104;

/**
 * The program's position right after that claim, owing `pending` lamports
 * as DLMM Pro counts them: pending in its one slot, nothing earned since
 * its checkpoint (dlmm/fee-read.ts reads exactly that much).
 */
function dlmmPositionOwing(pending: bigint): Uint8Array {
  const data = recordedBytes(CLAIMED.position);
  new DataView(data.buffer).setBigUint64(PENDING_Y_AT, pending, true);
  return data;
}

/**
 * A token on DLMM Pro whose position owes `pending` lamports, on a chain
 * kept in a map: the pool, its two tick arrays and the position as the
 * record left them after its claim, the pool's access rule naming this
 * owner's token state.
 */
async function dlmmTokenOwing(pending: bigint) {
  const owner = (await generateKeyPairSigner()).address;
  const mint = address(RECORDED.mint);
  const token = { owner, mint, pool: POOL_ACCOUNTS.pool, dlmm: POOL_ACCOUNTS };
  const { tokenState, saleVault } = await findDlmmTokenAccounts({
    owner,
    mint,
  });
  const [benchFees] = await findBenchFeesPda();
  const accounts = { position: POOL_ACCOUNTS.position, saleVault, benchFees };
  const chain = new Map<Address, Held>();
  const dlmm = (data: Uint8Array): Held => ({
    owner: DLMM_PRO_PROGRAM_ADDRESS,
    lamports: 1n,
    data,
  });
  const wallet = (lamports: bigint): Held => ({
    owner: SYSTEM_PROGRAM,
    lamports,
    data: new Uint8Array(),
  });
  chain.set(
    POOL_ACCOUNTS.pool,
    dlmm(poolOfTokenState(recordedBytes(CLAIMED.pool), tokenState))
  );
  chain.set(
    POOL_ACCOUNTS.tickArrayLower,
    dlmm(recordedBytes(CLAIMED.floorTickArray))
  );
  chain.set(
    POOL_ACCOUNTS.tickArrayUpper,
    dlmm(recordedBytes(CLAIMED.topTickArray))
  );
  chain.set(accounts.position, dlmm(dlmmPositionOwing(pending)));
  chain.set(saleVault, wallet(RENT));
  chain.set(benchFees, wallet(RENT));
  const asked: Address[][] = [];
  const reader: FeeChainReader = {
    async accounts(addresses) {
      asked.push([...addresses]);
      return addresses.map((at) => chain.get(at) ?? null);
    },
    async rentMinimum() {
      return RENT;
    },
  };
  const load = () => loadClaimable(reader, BENCH_PROGRAM_ADDRESS, token);
  return { token, accounts, chain, dlmm, wallet, asked, load };
}

describe("loadClaimable", () => {
  test("an empty wallet is paid once its payout reaches the rent minimum", async () => {
    const { load, chain, accounts, dlmm } = await dlmmTokenOwing(
      2n * RENT - 2n
    );
    // One lamport short of the minimum for the owner's half.
    expect(await load()).toEqual({
      fees: 2n * RENT - 2n,
      bench: RENT - 1n,
      waiting: 0n,
      owner: RENT - 1n,
      walletLamports: 0n,
      rentMinimum: RENT,
      refusal: "owner_below_rent",
      payable: false,
    });
    chain.set(accounts.position, dlmm(dlmmPositionOwing(2n * RENT)));
    expect(await load()).toMatchObject({
      owner: RENT,
      refusal: null,
      payable: true,
    });
  });

  test("a wallet that holds SOL is paid from the fee Bench pays for a claim on", async () => {
    const { load, chain, accounts, dlmm, token, wallet } =
      await dlmmTokenOwing(20_000n);
    chain.set(token.owner, wallet(5n * RENT));
    expect(await load()).toEqual({
      fees: 20_000n,
      bench: 10_000n,
      waiting: 0n,
      owner: 10_000n,
      walletLamports: 5n * RENT,
      rentMinimum: RENT,
      refusal: null,
      payable: true,
    });
    // One lamport less for the owner: the program would pay it, Bench
    // doesn't relay it.
    chain.set(accounts.position, dlmm(dlmmPositionOwing(19_999n)));
    expect(await load()).toMatchObject({
      owner: 10_000n,
      refusal: null,
    });
    chain.set(accounts.position, dlmm(dlmmPositionOwing(19_998n)));
    expect(await load()).toMatchObject({
      owner: 9_999n,
      refusal: "below_minimum",
      payable: false,
    });
  });

  test("what waits in the token's SOL vault is paid with the fees", async () => {
    const { load, chain, accounts, wallet } = await dlmmTokenOwing(0n);
    chain.set(accounts.saleVault, wallet(RENT + 3n * RENT));
    expect(await load()).toMatchObject({
      fees: 0n,
      bench: 0n,
      waiting: 3n * RENT,
      owner: 3n * RENT,
      refusal: null,
      payable: true,
    });
  });

  test("a wallet that isn't plain any more isn't paid, whatever is owed and whatever it holds: by its program and data", async () => {
    const { load, chain, token, accounts, wallet } =
      await dlmmTokenOwing(20_000_000n);
    chain.set(accounts.saleVault, wallet(RENT + 3n * RENT));
    chain.set(token.owner, wallet(5n * RENT));
    expect(await load()).toMatchObject({ refusal: null, payable: true });
    // The three ways a signature of the wallet's key can change it: handed
    // to another program, given data, made a nonce account.
    for (const changed of [
      {
        owner: BENCH_PROGRAM_ADDRESS,
        lamports: 5n * RENT,
        data: new Uint8Array(),
      },
      { owner: SYSTEM_PROGRAM, lamports: 5n * RENT, data: new Uint8Array(10) },
      { owner: SYSTEM_PROGRAM, lamports: 5n * RENT, data: new Uint8Array(80) },
    ]) {
      chain.set(token.owner, changed);
      expect(await load()).toEqual({
        fees: 20_000_000n,
        bench: 10_000_000n,
        waiting: 3n * RENT,
        owner: 10_000_000n + 3n * RENT,
        walletLamports: 5n * RENT,
        rentMinimum: RENT,
        refusal: "owner_not_wallet",
        payable: false,
      });
    }
  });

  test("nothing owed and nothing waiting isn't payable", async () => {
    const { load, chain, token, wallet } = await dlmmTokenOwing(0n);
    chain.set(token.owner, wallet(RENT));
    expect(await load()).toMatchObject({
      owner: 0n,
      refusal: "nothing_to_claim",
      payable: false,
    });
  });

  test("it asks for the eight accounts in one request: the pool, its two tick arrays, the position, the SOL vault, Bench's fee account, the wallet and Meteora's switch", async () => {
    const { load, asked, token, accounts } = await dlmmTokenOwing(10n);
    await load();
    expect(asked).toEqual([
      [
        POOL_ACCOUNTS.pool,
        POOL_ACCOUNTS.tickArrayLower,
        POOL_ACCOUNTS.tickArrayUpper,
        accounts.position,
        accounts.saleVault,
        accounts.benchFees,
        token.owner,
        DLMM_POOL_AUTHORITY_ADDRESS,
      ],
    ]);
  });

  test("while Meteora's switch over the whole of DLMM Pro has a group a claim needs off, a claim is refused as paused; the figures are read all the same", async () => {
    const { load, chain, wallet, token } = await dlmmTokenOwing(4n * RENT);
    chain.set(token.owner, wallet(RENT));
    const open = await load();
    expect(open?.refusal).toBeNull();
    expect(open?.payable).toBe(true);
    const switchedTo = (off: bigint) =>
      chain.set(DLMM_POOL_AUTHORITY_ADDRESS, {
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        lamports: 1n,
        data: meteorasSwitchData(off),
      });
    const G = DLMM_ACTION_GROUP;
    for (const off of [
      groupsOff(G.claimFee),
      groupsOff(G.maintenance),
      ALL_GROUPS_OFF,
    ]) {
      switchedTo(off);
      expect(await load()).toEqual({
        ...open!,
        refusal: "claims_paused",
        payable: false,
      });
    }
    // Every other group off: a claim needs none of them.
    switchedTo(ALL_GROUPS_OFF & ~groupsOff(G.claimFee, G.maintenance));
    expect(await load()).toEqual(open);
    // On again.
    switchedTo(0n);
    expect(await load()).toEqual(open);
  });

  test("a pool or a position that isn't DLMM Pro's gives nothing to show", async () => {
    const { load, chain, token, accounts, dlmm, wallet } =
      await dlmmTokenOwing(10n);
    const position = chain.get(accounts.position)!;

    chain.delete(accounts.position);
    expect(await load()).toBeNull();
    chain.set(accounts.position, { ...position, owner: SYSTEM_PROGRAM });
    expect(await load()).toBeNull();
    // A position of another pool (its pool at byte 8).
    const elsewhere = dlmmPositionOwing(10n);
    elsewhere.set(
      getAddressEncoder().encode((await generateKeyPairSigner()).address),
      8
    );
    chain.set(accounts.position, dlmm(elsewhere));
    expect(await load()).toBeNull();

    chain.set(accounts.position, position);
    expect(await load()).toMatchObject({ fees: 10n });
    // Without one of the pool's tick arrays its fees can't be read.
    const lower = chain.get(token.dlmm.tickArrayLower)!;
    chain.delete(token.dlmm.tickArrayLower);
    expect(await load()).toBeNull();
    chain.set(token.dlmm.tickArrayLower, lower);
    expect(await load()).not.toBeNull();
    chain.set(token.pool, wallet(RENT));
    expect(await load()).toBeNull();
    chain.delete(token.pool);
    expect(await load()).toBeNull();
  });
});
