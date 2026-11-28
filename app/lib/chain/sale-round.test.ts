import { describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import { AccountState, getTokenEncoder } from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  findTokenStatePda,
  findTokenVaultPda,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import { readSaleRound, saleRoundThrough } from "./sale-round";

/**
 * The round of a token's trusted sale as a member's browser reads it (the
 * second review's H-24): from the token's vault to its token state.
 */

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const OWNER = addressOf(7);
const MINT = addressOf(8);
const OTHER_MINT = addressOf(9);

type Account = { owner: Address; data: Uint8Array };

/** A chain where `MINT`'s vault names the token state of `state`, unless a test changes it. */
async function chainOf(
  state: { phase: SalePhase; closedAt: bigint; reopenedAt: bigint },
  options: {
    vaultMint?: Address;
    stateMint?: Address;
    stateOwner?: Address;
    stateAt?: Address;
  } = {}
) {
  const [stateAddress] = await findTokenStatePda({ owner: OWNER });
  const at = options.stateAt ?? stateAddress;
  const [vault] = await findTokenVaultPda({ mint: MINT });
  const accounts = new Map<Address, Account>([
    [
      vault,
      {
        owner: TOKEN_PROGRAM_ADDRESS,
        data: Uint8Array.from(
          getTokenEncoder().encode({
            mint: options.vaultMint ?? MINT,
            owner: at,
            amount: 1n,
            delegate: null,
            state: AccountState.Initialized,
            isNative: null,
            delegatedAmount: 0n,
            closeAuthority: null,
          })
        ),
      },
    ],
    [
      at,
      {
        owner: options.stateOwner ?? BENCH_PROGRAM_ADDRESS,
        data: Uint8Array.from(
          getTokenStateEncoder().encode({
            owner: OWNER,
            mint: options.stateMint ?? MINT,
            number: 31,
            phase: state.phase,
            createdAt: 1_700_000_000n,
            bump: 255,
            tokenVaultBump: 254,
            saleVaultBump: 253,
            presaleTotal: 0n,
            depositors: 0,
            closedAt: state.closedAt,
            reopenedAt: state.reopenedAt,
            reserved: new Uint8Array(36),
          })
        ),
      },
    ],
  ]);
  return {
    account: async (address: Address) => accounts.get(address) ?? null,
    getAccount: async (address: Address) => accounts.get(address) ?? null,
  };
}

const OPEN = { phase: SalePhase.Open, closedAt: 0n, reopenedAt: 0n };

describe("the sale's round, from the chain", () => {
  test("0 for a sale that never reopened; when it last did; a lapsed close the program hasn't settled yet from its lapse", async () => {
    expect(await readSaleRound(await chainOf(OPEN), MINT)).toBe(0n);
    expect(
      await readSaleRound(
        await chainOf({ ...OPEN, reopenedAt: 1_800_604_800n }),
        MINT
      )
    ).toBe(1_800_604_800n);
    expect(
      await readSaleRound(
        await chainOf({
          phase: SalePhase.Closed,
          closedAt: 1_800_000_000n,
          reopenedAt: 0n,
        }),
        MINT
      )
    ).toBe(1_800_000_000n + CLOSE_LAPSE);
  });

  test("null for anything that isn't the token as the program keeps it: no vault, another mint's vault or state, another program's account, a state at another address", async () => {
    expect(await readSaleRound(await chainOf(OPEN), OTHER_MINT)).toBeNull();
    for (const options of [
      { vaultMint: OTHER_MINT },
      { stateMint: OTHER_MINT },
      { stateOwner: addressOf(10) },
      { stateAt: addressOf(11) },
    ])
      expect(
        await readSaleRound(await chainOf(OPEN, options), MINT)
      ).toBeNull();
  });

  test("through the server's reader, for the scripts and tests that act as a browser: a sale that can't be read throws", async () => {
    expect(await saleRoundThrough(await chainOf(OPEN), MINT)).toBe(0n);
    await expect(
      saleRoundThrough(await chainOf(OPEN), OTHER_MINT)
    ).rejects.toThrow("The sale can't be read");
  });
});
