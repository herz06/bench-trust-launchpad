/**
 * index-tokens-runtime.ts, `readFinalizedVaults` on DLMM Pro: the two
 * accounts the pull watch follows for a DLMM Pro pool, its reserve of the
 * token and its reserve of wrapped SOL, read out of the pool's account. On
 * pool accounts the real program's recorded run left
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json), held to the
 * reserves the run recorded for each token, and on accounts that are no
 * DLMM Pro pool of a Bench token. No network: the chain's history is a
 * fake.
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  type Address,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { decodeDlmmPool } from "../dlmm/accounts";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
import type { FinalizedAccount } from "./chain-history";
import { readFinalizedVaults } from "./index-tokens-runtime";

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
const key = (data: Uint8Array, at: number) =>
  getAddressDecoder().decode(data.subarray(at, at + 32));

/** The chain's finalized history with `account` at `pool`, and what was asked of it. */
function historyWith(pool: Address, account: FinalizedAccount | null) {
  const asked: Address[] = [];
  return {
    asked,
    account: async (at: Address) => {
      asked.push(at);
      return at === pool ? account : null;
    },
  };
}

/** Each recorded launch's pool, with the token the run recorded it for. */
const launched = vectors.launches.map((launch) => {
  const token = vectors.tokens.find((one) => one.name === launch.token)!;
  return { token, data: bytes(launch.pool), pool: address(token.pool) };
});

describe("a DLMM Pro pool's two accounts, at finalized", () => {
  test("its reserve of the token holds the token, its reserve of wrapped SOL the SOL: as the run recorded them, for every launched pool", async () => {
    expect(launched.length).toBeGreaterThan(3);
    for (const { token, data, pool } of launched) {
      const history = historyWith(pool, {
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        data,
      });
      const vaults = await readFinalizedVaults(history, pool);
      expect(vaults).toEqual({
        tokenVault: address(token.reserveX),
        solVault: address(token.reserveY),
      });
      // Where DLMM Pro's pool account keeps them, read apart from the
      // decoder: the two mints at bytes 8 and 40, their reserves at 72 and
      // 104.
      expect(key(data, 8)).toBe(address(token.mint));
      expect(key(data, 40)).toBe(WSOL_MINT_ADDRESS);
      expect(vaults).toEqual({
        tokenVault: key(data, 72),
        solVault: key(data, 104),
      });
      // One read of the pool's account, and nothing else.
      expect(history.asked).toEqual([pool]);
    }
  });

  test("a pool whose second token isn't wrapped SOL: no pool of a Bench token", async () => {
    const [{ data, pool }] = launched;
    const other = Uint8Array.from(data);
    other.set(getAddressEncoder().encode(TOKEN_PROGRAM_ADDRESS), 40);
    expect(decodeDlmmPool(other).tokenYMint).toBe(TOKEN_PROGRAM_ADDRESS);
    expect(
      await readFinalizedVaults(
        historyWith(pool, { owner: DLMM_PRO_PROGRAM_ADDRESS, data: other }),
        pool
      )
    ).toBeNull();
  });

  test("an account of DLMM Pro that isn't a pool, and a pool's data under another program: null, and nothing thrown", async () => {
    const [{ data, pool }] = launched;
    /** One of the pool's tick arrays, as the run recorded it. */
    const tickArray = bytes(vectors.launches[0].floorTickArray);
    const cases: FinalizedAccount[] = [
      // Another of DLMM Pro's accounts: a pool's bytes with another
      // discriminator.
      {
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        data: Uint8Array.from(data, (byte, at) =>
          at < 8 ? byte ^ 0xff : byte
        ),
      },
      // Without the access rule its header says it has, and cut inside the
      // header; empty.
      { owner: DLMM_PRO_PROGRAM_ADDRESS, data: data.slice(0, 700) },
      { owner: DLMM_PRO_PROGRAM_ADDRESS, data: data.slice(0, 100) },
      { owner: DLMM_PRO_PROGRAM_ADDRESS, data: new Uint8Array(0) },
      // A tick array's bytes under DLMM Pro, and a DLMM Pro pool's under
      // Bench's program or the Token program.
      { owner: DLMM_PRO_PROGRAM_ADDRESS, data: tickArray },
      { owner: BENCH_PROGRAM_ADDRESS, data },
      { owner: TOKEN_PROGRAM_ADDRESS, data },
    ];
    for (const account of cases)
      expect(
        await readFinalizedVaults(historyWith(pool, account), pool)
      ).toBeNull();
    // And no account at all.
    expect(await readFinalizedVaults(historyWith(pool, null), pool)).toBeNull();
  });
});
