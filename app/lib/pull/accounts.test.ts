import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
} from "../../generated/bench";
import { findLaunchAddresses } from "../launch-addresses";
import { findPullAccounts } from "./accounts";

/** Bench's devnet DAMM v2 config. */
const CONFIG = address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
/** TT 10 on devnet, and a wallet standing in for its owner. */
const MINT = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const OWNER = address("GBA9Vags2ze3QMNBL5FoomXwKmAqXmQfXuhmBr51uAC7");

const text = (value: string) => new TextEncoder().encode(value);

describe("the pull's accounts", () => {
  test("the launch's own, for the pool the token launched through", async () => {
    // launch-addresses.test.ts pins these to Meteora's SDK.
    const launch = await findLaunchAddresses({
      mint: MINT,
      dammConfig: CONFIG,
    });
    const pull = await findPullAccounts({
      owner: OWNER,
      mint: MINT,
      pool: launch.pool,
    });
    expect(pull.launchRecord).toBe(launch.launchRecord);
    expect(pull.tokenVault).toBe(launch.tokenVault);
    expect(pull.saleVault).toBe(launch.saleVault);
    expect(pull.position).toBe(launch.position);
    expect(pull.positionNftAccount).toBe(launch.positionNftAccount);
    expect(pull.dammTokenAVault).toBe(launch.dammTokenAVault);
    expect(pull.dammTokenBVault).toBe(launch.dammTokenBVault);
    expect(pull.poolAuthority).toBe(launch.poolAuthority);
    expect(pull.dammEventAuthority).toBe(launch.dammEventAuthority);
  });

  test("the owner's: the settings, their pull keys and their token", async () => {
    const launch = await findLaunchAddresses({
      mint: MINT,
      dammConfig: CONFIG,
    });
    const pull = await findPullAccounts({
      owner: OWNER,
      mint: MINT,
      pool: launch.pool,
    });
    expect(pull.global).toBe((await findGlobalPda())[0]);
    expect(pull.pullKeys).toBe((await findPullKeysPda({ owner: OWNER }))[0]);
    expect(pull.tokenState).toBe(
      (await findTokenStatePda({ owner: OWNER }))[0]
    );
  });

  test("the pull's own: its wrapped-SOL account and Bench's fee account", async () => {
    const launch = await findLaunchAddresses({
      mint: MINT,
      dammConfig: CONFIG,
    });
    const pull = await findPullAccounts({
      owner: OWNER,
      mint: MINT,
      pool: launch.pool,
    });
    // The program's seeds (anchor/programs/bench/src/lib.rs), spelled out.
    const [pullWsol] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [text("pull_wsol"), getAddressEncoder().encode(MINT)],
    });
    const [benchFees] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [text("bench_fees")],
    });
    expect(pull.pullWsol).toBe(pullWsol);
    expect(pull.benchFees).toBe(benchFees);
  });

  test("another pool changes the pool's vaults and nothing else", async () => {
    const launch = await findLaunchAddresses({
      mint: MINT,
      dammConfig: CONFIG,
    });
    const one = await findPullAccounts({
      owner: OWNER,
      mint: MINT,
      pool: launch.pool,
    });
    // The pool of the same token through another config.
    const other = await findLaunchAddresses({
      mint: MINT,
      dammConfig: address("So11111111111111111111111111111111111111112"),
    });
    const two = await findPullAccounts({
      owner: OWNER,
      mint: MINT,
      pool: other.pool,
    });
    expect(two.dammTokenAVault).toBe(other.dammTokenAVault);
    expect(two.dammTokenBVault).toBe(other.dammTokenBVault);
    expect(two.dammTokenAVault).not.toBe(one.dammTokenAVault);
    expect({
      ...two,
      dammTokenAVault: one.dammTokenAVault,
      dammTokenBVault: one.dammTokenBVault,
    }).toEqual(one);
  });

  test("another program address moves Bench's accounts with it", async () => {
    const launch = await findLaunchAddresses({
      mint: MINT,
      dammConfig: CONFIG,
    });
    const programAddress = address(
      "FWKUQ9MJJ9VNcHdMZh1yoTiLgjd9uCwucQaVHwt4gse2"
    );
    const moved = await findPullAccounts(
      { owner: OWNER, mint: MINT, pool: launch.pool },
      { programAddress }
    );
    const here = await findPullAccounts({
      owner: OWNER,
      mint: MINT,
      pool: launch.pool,
    });
    for (const key of [
      "global",
      "pullKeys",
      "tokenState",
      "launchRecord",
      "tokenVault",
      "saleVault",
      "pullWsol",
      "benchFees",
      // The position's NFT mint is Bench's, so DAMM v2's position moves too.
      "position",
      "positionNftAccount",
    ] as const)
      expect(moved[key]).not.toBe(here[key]);
    expect(moved.poolAuthority).toBe(here.poolAuthority);
    expect(moved.dammTokenAVault).toBe(here.dammTokenAVault);
  });
});
