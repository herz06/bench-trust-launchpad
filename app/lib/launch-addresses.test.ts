import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import {
  findSaleVaultPda,
  findTokenVaultPda,
  findPoolCreatorPda,
} from "../generated/bench";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
  WSOL_MINT_ADDRESS,
} from "./launch-addresses";

/** Bench's devnet DAMM v2 config. */
const CONFIG = address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
/** TT 10 on devnet. */
const MINT = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");

describe("the launch's addresses", () => {
  test("DAMM v2's addresses match the SDK's", async () => {
    const found = await findLaunchAddresses({ mint: MINT, dammConfig: CONFIG });
    // From @meteora-ag/cp-amm-sdk 1.5.1 (derivePoolAddress, derivePositionAddress,
    // derivePositionNftAccount, deriveTokenVaultAddress, derivePoolAuthority) for
    // this mint, this config and the position NFT mint below.
    expect(found.pool).toBe(
      address("HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC")
    );
    expect(found.position).toBe(
      address("DAj3pw2BfFS4NbK3zV6mQUA44FjzuihgiWV9Wa4aoeRP")
    );
    expect(found.positionNftAccount).toBe(
      address("F6G7kZY16tfaCYoedsrbx7yfNx6CM5k38gQcBgPUHhTX")
    );
    expect(found.dammTokenAVault).toBe(
      address("9T9AXKBb4T929tp2SyKrr59r7rMmGih8jzx5saTGiq7M")
    );
    expect(found.dammTokenBVault).toBe(
      address("1485x1zg62AgqFHojbuHdMbB1LD1GpRVP7cnYbx8vTtc")
    );
    expect(found.poolAuthority).toBe(
      address("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC")
    );
    expect(found.dammEventAuthority).toBe(
      address("3rmHSu74h1ZcmAisVcWerTCiRDQbUrBKmcwptYGjHfet")
    );
  });

  test("Bench's addresses are its program's, seeded by the mint", async () => {
    const found = await findLaunchAddresses({ mint: MINT, dammConfig: CONFIG });
    // Derived independently (web3.js v1) for the devnet program ID.
    expect(found.positionNftMint).toBe(
      address("HEBwiSjpL2Xo6E5h61XcLojrwezU5XL2jLAQtcwq4GTh")
    );
    expect(found.launchRecord).toBe(
      address("AXPd3qn2DegELmqkPdxYG39y9jdqXLzQt4mLiHMyZrzR")
    );
    expect(found.payoutVault).toBe(
      address("3VSpPQdfwvN7327XVGqaS7BweLSMGrgYzvA4MBDEiKgP")
    );
    expect(found.launchPayer).toBe(
      address("35LxExJA4czEoewZfyq7pSuoP8m7rLjzvgFkWDJvd4kf")
    );
    expect(found.launchWsol).toBe(
      address("2iN99soW5woN5qH1p11v2ZfwAkJKqiqCNXvS637nJ52j")
    );
    expect(found.poolCreator).toBe(
      address("5NAH9zuXNgyTFxGutqkHb9JmAhPpKsu5RVAcaAk8ejWR")
    );
    // The same addresses the generated client derives.
    expect(found.poolCreator).toBe((await findPoolCreatorPda())[0]);
    expect(found.tokenVault).toBe((await findTokenVaultPda({ mint: MINT }))[0]);
    expect(found.saleVault).toBe((await findSaleVaultPda({ mint: MINT }))[0]);
  });

  test("the pool's seeds take the pair's larger mint first", async () => {
    // A mint that sorts after wrapped SOL never passes create_token, but the
    // derivation must still be DAMM v2's: the SDK's derivePoolAddress for
    // USDC's mint (first byte 198, wrapped SOL's is 6) and this config.
    const usdc = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const found = await findLaunchAddresses({ mint: usdc, dammConfig: CONFIG });
    expect(found.pool).toBe(
      address("9nafyub1EdMJEm1HUQUCYr2vXxui53xZxf9bbDUo8UwF")
    );
    expect(DAMM_V2_PROGRAM_ADDRESS).not.toBe(WSOL_MINT_ADDRESS);
  });
});
