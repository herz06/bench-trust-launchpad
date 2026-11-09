import {
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";

/**
 * Mint address grinding (docs/token-order-requirement.md): every token must be
 * token A against wrapped SOL, so its mint's raw 32 bytes must sort before
 * WSOL's. The program refuses any other mint; this finds one by trying fresh
 * keypairs. WSOL's bytes start with 0x06 0x9b, so about 1 key in 39 qualifies.
 *
 * Raw bytes, not base58 strings: the two orders differ (the ATA program's
 * address sorts before WSOL's as text but after it as bytes).
 */

/** The wrapped SOL mint (classic SPL Token). */
export const WSOL_MINT = address("So11111111111111111111111111111111111111112");

const addressEncoder = getAddressEncoder();
const WSOL_BYTES = addressEncoder.encode(WSOL_MINT);

/** Whether `mint`'s raw bytes sort strictly before WSOL's. */
export function sortsBeforeWsol(mint: Address): boolean {
  const bytes = addressEncoder.encode(mint);
  for (let i = 0; i < 32; i++) {
    if (bytes[i] !== WSOL_BYTES[i]) return bytes[i] < WSOL_BYTES[i];
  }
  return false; // WSOL itself
}

export class MintGrindingError extends Error {
  constructor(attempts: number) {
    super(`No mint sorting before WSOL in ${attempts} attempts`);
    this.name = "MintGrindingError";
  }
}

/**
 * A fresh mint keypair whose address sorts before WSOL. Its private key is
 * non-extractable and lives only in memory: it signs the token's creation
 * (and its resends), and is worthless afterwards.
 *
 * At about 1 in 39, 10,000 attempts fail with a probability far below 1e-100.
 */
export async function grindMint(
  options: {
    maxAttempts?: number;
    /** Tests inject a generator. */
    generate?: () => Promise<KeyPairSigner>;
  } = {}
): Promise<KeyPairSigner> {
  const maxAttempts = options.maxAttempts ?? 10_000;
  const generate = options.generate ?? generateKeyPairSigner;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const signer = await generate();
    if (sortsBeforeWsol(signer.address)) return signer;
  }
  throw new MintGrindingError(maxAttempts);
}
