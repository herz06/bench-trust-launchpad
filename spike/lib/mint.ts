import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  AuthorityType,
  MINT_SIZE,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Ctx, Sent, sendIxs } from "./tx";

/** Raw 32-byte comparison against WSOL (docs/token-order-requirement.md). Not base58. */
export function sortsBeforeWsol(key: PublicKey): boolean {
  return Buffer.compare(key.toBuffer(), NATIVE_MINT.toBuffer()) < 0;
}

/** Generates mint keypairs until one sorts before WSOL, as token creation will. */
export function grindMint(maxAttempts = 1_000_000): {
  keypair: Keypair;
  attempts: number;
} {
  for (let attempts = 1; attempts <= maxAttempts; attempts++) {
    const keypair = Keypair.generate();
    if (sortsBeforeWsol(keypair.publicKey)) return { keypair, attempts };
  }
  throw new Error(`No mint below WSOL after ${maxAttempts} attempts`);
}

/** The opposite: a mint that sorts after WSOL, to see how DAMM v2 assigns A and B. */
export function mintSortingAfterWsol(): Keypair {
  for (;;) {
    const keypair = Keypair.generate();
    if (!sortsBeforeWsol(keypair.publicKey)) return keypair;
  }
}

/**
 * Creates a classic SPL mint like Bench's token creation: 6 decimals, no freeze
 * authority, full supply minted to `recipient`, mint authority revoked, all in
 * one transaction.
 */
export async function createTestToken(
  ctx: Ctx,
  args: {
    mint: Keypair;
    recipient: PublicKey;
    supply: bigint;
    decimals?: number;
    label: string;
  }
): Promise<{ mint: PublicKey; recipientAta: PublicKey; sent: Sent }> {
  const { connection, payer } = ctx;
  const mint = args.mint.publicKey;
  const recipientAta = getAssociatedTokenAddressSync(
    mint,
    args.recipient,
    true
  );
  const rent = await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
  const sent = await sendIxs(
    ctx,
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: mint,
        lamports: rent,
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(
        mint,
        args.decimals ?? 6,
        payer.publicKey,
        null
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        payer.publicKey,
        recipientAta,
        args.recipient,
        mint
      ),
      createMintToInstruction(mint, recipientAta, payer.publicKey, args.supply),
      createSetAuthorityInstruction(
        mint,
        payer.publicKey,
        AuthorityType.MintTokens,
        null
      ),
    ],
    [payer, args.mint],
    args.label
  );
  return { mint, recipientAta, sent };
}
