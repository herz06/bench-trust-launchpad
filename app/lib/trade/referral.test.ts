import { describe, expect, test } from "bun:test";
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import { findReferralAccount, isReferralAccount } from "./referral";

/** Devnet's treasury (public: it is in Bench's settings on the chain). */
const TREASURY = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

/** A token account's data: its mint, its owner, its amount and its state. */
function tokenAccount(fields: {
  mint?: Address;
  owner?: Address;
  state?: number;
  size?: number;
}): Uint8Array {
  const data = new Uint8Array(fields.size ?? 165);
  const key = getAddressEncoder();
  data.set(key.encode(fields.mint ?? WSOL_MINT_ADDRESS), 0);
  data.set(key.encode(fields.owner ?? TREASURY), 32);
  if (data.length > 108) data[108] = fields.state ?? 1;
  return data;
}

describe("the account the referral share goes to", () => {
  test("is the treasury's associated wrapped-SOL account", async () => {
    // For devnet's treasury: the address as the Associated Token program's
    // own seeds give it (the wallet, the Token program, the mint), worked
    // out with those seeds and written down.
    expect(await findReferralAccount(TREASURY)).toBe(
      "4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin" as Address
    );
    const [bySeeds] = await getProgramDerivedAddress({
      programAddress: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as Address,
      seeds: [TREASURY, TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS].map((part) =>
        getAddressEncoder().encode(part)
      ),
    });
    expect(await findReferralAccount(TREASURY)).toBe(bySeeds);
    // Another treasury's is another account.
    expect(await findReferralAccount(OTHER)).not.toBe(bySeeds);
  });

  test("counts only if it is there and is what a swap can pay into", () => {
    const good = { owner: TOKEN_PROGRAM_ADDRESS, data: tokenAccount({}) };
    expect(isReferralAccount(good, TREASURY)).toBe(true);

    const not: Array<{ owner: Address; data: Uint8Array } | null> = [
      // Not there.
      null,
      // Another program's, or nobody's.
      { ...good, owner: TOKEN_2022_PROGRAM_ADDRESS },
      { ...good, owner: SYSTEM_PROGRAM },
      // Not a token account's size.
      { ...good, data: tokenAccount({ size: 164 }) },
      { ...good, data: tokenAccount({ size: 82 }) },
      { ...good, data: new Uint8Array(0) },
      // Another token's.
      { ...good, data: tokenAccount({ mint: OTHER }) },
      // Somebody else's wrapped SOL.
      { ...good, data: tokenAccount({ owner: OTHER }) },
      // Not initialized, or frozen.
      { ...good, data: tokenAccount({ state: 0 }) },
      { ...good, data: tokenAccount({ state: 2 }) },
    ];
    for (const account of not)
      expect(isReferralAccount(account, TREASURY)).toBe(false);
    // The treasury it is asked about is the one that must own it.
    expect(isReferralAccount(good, OTHER)).toBe(false);
  });
});
