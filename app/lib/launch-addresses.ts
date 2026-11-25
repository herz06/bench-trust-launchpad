/**
 * The addresses every Bench token and its pool are made of, besides
 * Bench's own program addresses (app/lib/dlmm/bench-addresses.ts) and DLMM
 * Pro's (app/lib/dlmm/addresses.ts): wrapped SOL and the two token
 * programs.
 */
import { address } from "@solana/kit";

/** Wrapped SOL: the quote token of every Bench pool. */
export const WSOL_MINT_ADDRESS = address(
  "So11111111111111111111111111111111111111112"
);
/** The classic SPL Token program (Bench's tokens and wrapped SOL). */
export const TOKEN_PROGRAM_ADDRESS = address(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);
/** Token-2022: DLMM Pro's position and order NFTs. */
export const TOKEN_2022_PROGRAM_ADDRESS = address(
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
);
