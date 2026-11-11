import { describe, expect, test } from "bun:test";
import { getAddressEncoder, getBase64Encoder, type Address } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  getGlobalEncoder,
} from "../../generated/bench";
import { decodeDammPool } from "../damm-pool";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  loadTradeState,
  loadTreasury,
  type TradeChainAccount,
  type TradeChainReader,
} from "./chain";
import { findReferralAccount } from "./referral";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const TREASURY = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
/** The member's two token accounts: any two addresses do, the reader is asked for exactly these. */
const TOKENS = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const WSOL = "NtkBENfGUWkvtd4k816B9JYbiG1Xs9NLqc2JxfDr1Ck" as Address;
const POOL = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;

/** A real pool account, as the Rust test recorded it before a trade. */
const poolBytes = new Uint8Array(
  getBase64Encoder().encode(
    golden.vectors.find(
      (one) => one.note === "3.25 SOL in: the most the pool can pay for"
    )!.pool
  )
);
const MINT = decodeDammPool(poolBytes).tokenAMint;

function tokenAccount(fields: {
  mint: Address;
  owner: Address;
  amount?: bigint;
  state?: number;
  size?: number;
  program?: Address;
}): TradeChainAccount {
  const data = new Uint8Array(fields.size ?? 165);
  const key = getAddressEncoder();
  data.set(key.encode(fields.mint), 0);
  data.set(key.encode(fields.owner), 32);
  new DataView(data.buffer).setBigUint64(64, fields.amount ?? 0n, true);
  if (data.length > 108) data[108] = fields.state ?? 1;
  return {
    owner: fields.program ?? TOKEN_PROGRAM_ADDRESS,
    lamports: 2_039_280n,
    data,
  };
}

/** A reader over a map of accounts, which writes down what it was asked. */
function chain(accounts: Record<string, TradeChainAccount | null>) {
  const asked: Address[][] = [];
  const reader: TradeChainReader = {
    async accounts(addresses) {
      asked.push([...addresses]);
      return addresses.map((address) => accounts[address] ?? null);
    },
    async latestBlockhash() {
      throw new Error("not asked for here");
    },
    async minimumBalance() {
      throw new Error("not asked for here");
    },
  };
  return { reader, asked };
}

const poolAccount: TradeChainAccount = {
  owner: DAMM_V2_PROGRAM_ADDRESS,
  lamports: 8_630_400n,
  data: poolBytes,
};
const walletAccount: TradeChainAccount = {
  owner: SYSTEM_PROGRAM,
  lamports: 1_500_000_000n,
  data: new Uint8Array(0),
};
const member = { wallet: WALLET, tokens: TOKENS, wsol: WSOL };

describe("the treasury in Bench's settings", () => {
  const settings = async (treasury: Address) => {
    const [address] = await findGlobalPda({
      programAddress: BENCH_PROGRAM_ADDRESS,
    });
    const data = Uint8Array.from(
      getGlobalEncoder().encode({
        admin: OTHER,
        passkeyOriginLen: 0,
        passkeyOrigin: new Uint8Array(64),
        bump: 255,
        benchPayer: OTHER,
        approvalSigner: OTHER,
        launchesOpen: true,
        templateFrozen: false,
        dammConfig: OTHER,
        startingMarketCap: 50_000_000_000n,
        sqrtMinPrice: 1n,
        launchLiquidity: 1n,
        feeSqrtPriceStepBps: 22_803,
        treasury,
        benchFeesBump: 254,
        reserved: new Uint8Array(81),
      })
    );
    return { address, data };
  };

  test("the one the admin set; none while it is unset", async () => {
    const set = await settings(TREASURY);
    const { reader, asked } = chain({
      [set.address]: {
        owner: BENCH_PROGRAM_ADDRESS,
        lamports: 1n,
        data: set.data,
      },
    });
    expect(await loadTreasury(reader, BENCH_PROGRAM_ADDRESS)).toBe(TREASURY);
    // One request, for the settings account alone.
    expect(asked).toEqual([[set.address]]);

    const unset = await settings(SYSTEM_PROGRAM);
    expect(
      await loadTreasury(
        chain({
          [unset.address]: {
            owner: BENCH_PROGRAM_ADDRESS,
            lamports: 1n,
            data: unset.data,
          },
        }).reader,
        BENCH_PROGRAM_ADDRESS
      )
    ).toBeNull();
  });

  test("none if the settings aren't there or aren't the program's own", async () => {
    const { address, data } = await settings(TREASURY);
    const broken: Array<TradeChainAccount | null> = [
      null,
      { owner: OTHER, lamports: 1n, data },
      { owner: BENCH_PROGRAM_ADDRESS, lamports: 1n, data: data.slice(1) },
      {
        owner: BENCH_PROGRAM_ADDRESS,
        lamports: 1n,
        data: Uint8Array.from(data, (byte, i) => (i === 0 ? byte ^ 1 : byte)),
      },
    ];
    for (const account of broken)
      expect(
        await loadTreasury(
          chain({ [address]: account }).reader,
          BENCH_PROGRAM_ADDRESS
        )
      ).toBeNull();
  });
});

describe("what a trade is worked out from", () => {
  test("the pool, the wallet, the member's accounts and the referral account, in one request", async () => {
    const referral = await findReferralAccount(TREASURY);
    const { reader, asked } = chain({
      [POOL]: poolAccount,
      [WALLET]: walletAccount,
      [TOKENS]: tokenAccount({ mint: MINT, owner: WALLET, amount: 123_456n }),
      [referral]: tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY }),
    });
    const state = await loadTradeState(reader, {
      mint: MINT,
      pool: POOL,
      member,
      treasury: TREASURY,
    });
    expect(asked).toEqual([[POOL, WALLET, TOKENS, WSOL, referral]]);
    expect(state?.pool).toEqual(decodeDammPool(poolBytes));
    expect(state?.member).toEqual({
      walletLamports: 1_500_000_000n,
      holding: 123_456n,
      hasTokenAccount: true,
      // A trade creates the wrapped-SOL account and closes it again.
      hasWsolAccount: false,
    });
    expect(state?.referralAccount).toBe(referral);
  });

  test("a visitor: the pool alone", async () => {
    const { reader, asked } = chain({ [POOL]: poolAccount });
    const state = await loadTradeState(reader, {
      mint: MINT,
      pool: POOL,
      member: null,
      treasury: null,
    });
    expect(asked).toEqual([[POOL]]);
    expect(state).toEqual({
      pool: decodeDammPool(poolBytes),
      member: null,
      referralAccount: null,
    });
  });

  test("a member who has never traded: no accounts, nothing held, an empty wallet", async () => {
    const state = await loadTradeState(chain({ [POOL]: poolAccount }).reader, {
      mint: MINT,
      pool: POOL,
      member,
      treasury: null,
    });
    expect(state?.member).toEqual({
      walletLamports: 0n,
      holding: 0n,
      hasTokenAccount: false,
      hasWsolAccount: false,
    });
  });

  test("an account at the member's address counts only if it is their token account for this mint", async () => {
    const not: TradeChainAccount[] = [
      tokenAccount({ mint: OTHER, owner: WALLET, amount: 5n }),
      tokenAccount({ mint: MINT, owner: OTHER, amount: 5n }),
      tokenAccount({ mint: MINT, owner: WALLET, amount: 5n, state: 0 }),
      tokenAccount({ mint: MINT, owner: WALLET, amount: 5n, state: 2 }),
      tokenAccount({ mint: MINT, owner: WALLET, amount: 5n, size: 170 }),
      tokenAccount({
        mint: MINT,
        owner: WALLET,
        amount: 5n,
        program: TOKEN_2022_PROGRAM_ADDRESS,
      }),
      walletAccount,
    ];
    for (const account of not) {
      const state = await loadTradeState(
        chain({ [POOL]: poolAccount, [TOKENS]: account }).reader,
        { mint: MINT, pool: POOL, member, treasury: null }
      );
      expect(state?.member?.holding).toBe(0n);
      expect(state?.member?.hasTokenAccount).toBe(false);
    }
    // The wrapped-SOL account, where it exists and is theirs.
    const wrapped = await loadTradeState(
      chain({
        [POOL]: poolAccount,
        [WSOL]: tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: WALLET }),
      }).reader,
      { mint: MINT, pool: POOL, member, treasury: null }
    );
    expect(wrapped?.member?.hasWsolAccount).toBe(true);
  });

  test("the referral account is named only if it is there and is the treasury's wrapped SOL", async () => {
    const referral = await findReferralAccount(TREASURY);
    const cases: Array<[TradeChainAccount | null, Address | null, boolean]> = [
      [
        tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY }),
        TREASURY,
        true,
      ],
      // Not created yet.
      [null, TREASURY, false],
      // Somebody else's, another token's, or not usable.
      [
        tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: OTHER }),
        TREASURY,
        false,
      ],
      [tokenAccount({ mint: MINT, owner: TREASURY }), TREASURY, false],
      [
        tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY, state: 2 }),
        TREASURY,
        false,
      ],
      // No treasury in the settings: nothing is asked about, and none named.
      [tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY }), null, false],
    ];
    for (const [account, treasury, named] of cases) {
      const { reader, asked } = chain({
        [POOL]: poolAccount,
        [referral]: account,
      });
      const state = await loadTradeState(reader, {
        mint: MINT,
        pool: POOL,
        member: null,
        treasury,
      });
      expect(state?.referralAccount).toBe(named ? referral : null);
      expect(asked[0]).toEqual(treasury ? [POOL, referral] : [POOL]);
    }
  });

  test("no state where the pool isn't the token's pool as a quote needs it", async () => {
    const notThePool: Array<TradeChainAccount | null> = [
      null,
      // Not DAMM v2's.
      { ...poolAccount, owner: OTHER },
      // Not a pool account.
      { ...poolAccount, data: poolBytes.slice(0, 500) },
      { ...poolAccount, data: new Uint8Array(poolBytes.length) },
    ];
    for (const account of notThePool)
      expect(
        await loadTradeState(chain({ [POOL]: account }).reader, {
          mint: MINT,
          pool: POOL,
          member,
          treasury: null,
        })
      ).toBeNull();
    // A real pool, of another token.
    expect(
      await loadTradeState(chain({ [POOL]: poolAccount }).reader, {
        mint: OTHER,
        pool: POOL,
        member,
        treasury: null,
      })
    ).toBeNull();
  });

  test("an answer that doesn't line up with the question is no answer", async () => {
    const short: TradeChainReader = {
      accounts: async () => [poolAccount],
      latestBlockhash: async () => {
        throw new Error("not asked for here");
      },
      minimumBalance: async () => {
        throw new Error("not asked for here");
      },
    };
    await expect(
      loadTradeState(short, { mint: MINT, pool: POOL, member, treasury: null })
    ).rejects.toThrow("don't match");
  });
});
