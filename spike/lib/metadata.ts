import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";

/** Metaplex Token Metadata (same address on devnet and mainnet). */
export const TOKEN_METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);

export function metadataAddress(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [
      Buffer.from("metadata"),
      TOKEN_METADATA_PROGRAM_ID.toBuffer(),
      mint.toBuffer(),
    ],
    TOKEN_METADATA_PROGRAM_ID
  )[0];
}

const borshString = (s: string) => {
  const bytes = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};

/**
 * CreateMetadataAccountV3 (instruction 33), hand-encoded: DataV2 with no creators,
 * collection or uses, and `is_mutable` as given (Bench: false).
 */
export function createMetadataV3Instruction(args: {
  mint: PublicKey;
  mintAuthority: PublicKey;
  payer: PublicKey;
  updateAuthority: PublicKey;
  name: string;
  symbol: string;
  uri: string;
  isMutable: boolean;
}): TransactionInstruction {
  const data = Buffer.concat([
    Buffer.from([33]),
    borshString(args.name),
    borshString(args.symbol),
    borshString(args.uri),
    Buffer.from([0, 0]), // seller_fee_basis_points: u16
    Buffer.from([0]), // creators: None
    Buffer.from([0]), // collection: None
    Buffer.from([0]), // uses: None
    Buffer.from([args.isMutable ? 1 : 0]),
    Buffer.from([0]), // collection_details: None
  ]);
  return new TransactionInstruction({
    programId: TOKEN_METADATA_PROGRAM_ID,
    keys: [
      { pubkey: metadataAddress(args.mint), isSigner: false, isWritable: true },
      { pubkey: args.mint, isSigner: false, isWritable: false },
      { pubkey: args.mintAuthority, isSigner: true, isWritable: false },
      { pubkey: args.payer, isSigner: true, isWritable: true },
      { pubkey: args.updateAuthority, isSigner: true, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/** Reads `is_mutable` from a metadata account (after the variable-length name/symbol/uri and creators). */
export function readIsMutable(data: Buffer): boolean {
  let o = 1 + 32 + 32; // key, update authority, mint
  for (let i = 0; i < 3; i++) o += 4 + data.readUInt32LE(o); // name, symbol, uri
  o += 2; // seller fee
  if (data[o] === 1) {
    const n = data.readUInt32LE(o + 1);
    o += 1 + 4 + n * 34; // creators: pubkey + verified + share
  } else {
    o += 1;
  }
  o += 1; // primary_sale_happened
  return data[o] === 1;
}
