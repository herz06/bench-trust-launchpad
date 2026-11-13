/**
 * Jito, as far as the pull's own transaction goes
 * (docs/creator-withdrawal-model.md, Pull without warning 5): the tip that
 * pays for a bundle, and the marker that keeps anyone from bundling a
 * transaction ahead of the pull. Both sit in the pull's transaction, so the
 * owner signs them with the rest, and Bench's relay only checks them.
 *
 * - The tip is a System Program transfer from the owner's wallet (the owner
 *   pays their pull's fee and tip, decided 2026-11-13) to one of Jito's
 *   eight tip accounts, after `withdraw_all`, so what the pull pays can
 *   cover it.
 * - The marker is an account whose address starts with `jitodontfront`,
 *   named read-only on that transfer. It needn't exist. Jito's block engine
 *   refuses a bundle unless the transaction naming it comes first.
 *
 * Verified on mainnet 2026-11-10 with a stand-in
 * (spike/scripts/16-jito-private-path.ts): a version 1 transaction with such
 * a transfer landed as a bundle of one. Jito runs on mainnet and testnet
 * only; on localnet and devnet a pull carries neither tip nor marker.
 *
 * The System Program's transfer is encoded by hand (the app has no client
 * for it); jito.test.ts pins its bytes. No server-only code: the browser
 * builds the pull.
 */
import {
  AccountRole,
  address,
  getStructDecoder,
  getStructEncoder,
  getU32Decoder,
  getU32Encoder,
  getU64Decoder,
  getU64Encoder,
  type Address,
  type Instruction,
} from "@solana/kit";

const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
/** The System Program's instruction 2: Transfer { lamports }. */
const TRANSFER_INSTRUCTION = 2;

/**
 * Jito's tip accounts on mainnet, as its documentation lists them and as its
 * block engine's `getTipAccounts` answered on 2026-11-10. Jito calls them
 * constant, and asks senders to pick one at random.
 */
export const JITO_TIP_ACCOUNTS: readonly Address[] = [
  address("96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5"),
  address("HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe"),
  address("Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY"),
  address("ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49"),
  address("DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh"),
  address("ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt"),
  address("DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL"),
  address("3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT"),
];

/** The marker: any address with this prefix works; this is the one Jito's documentation uses. */
export const JITO_DONT_FRONT_ADDRESS = address(
  "jitodontfront111111111111111111111111111111"
);

/** Jito takes no bundle with a smaller tip. */
export const MIN_TIP_LAMPORTS = 1_000n;
/**
 * The most a pull tips (0.001 SOL). It is the owner's own money, so any
 * amount up to this is theirs to give; the page builds no more, and the
 * relay refuses more, so a wrong setting can't spend an owner's SOL on
 * Jito.
 */
export const MAX_TIP_LAMPORTS = 1_000_000n;
/**
 * What a pull tips unless the page is told otherwise (0.0001 SOL). On
 * 2026-11-10 landed tips were 10,000 lamports at the median and 56,907 at the
 * 95th percentile; a pull that doesn't land needs the passkey again, so it
 * tips well above that.
 */
export const DEFAULT_TIP_LAMPORTS = 100_000n;

/** A pull's tip: which of Jito's accounts, and how much. */
export type PullTip = { tipAccount: Address; lamports: bigint };

/** One of Jito's tip accounts, at random. */
export function pickTipAccount(random: () => number = Math.random): Address {
  const index = Math.min(
    JITO_TIP_ACCOUNTS.length - 1,
    Math.floor(random() * JITO_TIP_ACCOUNTS.length)
  );
  return JITO_TIP_ACCOUNTS[index];
}

const transferData = getStructEncoder([
  ["instruction", getU32Encoder()],
  ["lamports", getU64Encoder()],
]);
const transferDataDecoder = getStructDecoder([
  ["instruction", getU32Decoder()],
  ["lamports", getU64Decoder()],
]);
/** A u32 and a u64. */
const TRANSFER_DATA_SIZE = 12;

/**
 * The tip: `payer` sends `lamports` to `tipAccount`, with the marker as a
 * third, read-only account (the System Program ignores it). Throws for an
 * account that isn't one of Jito's or an amount outside the limits, so a
 * page can't build what the relay would refuse.
 */
export function getTipInstruction(input: {
  payer: Address;
  tipAccount: Address;
  lamports: bigint;
}): Instruction {
  if (!JITO_TIP_ACCOUNTS.includes(input.tipAccount))
    throw new Error("Not one of Jito's tip accounts");
  if (input.lamports < MIN_TIP_LAMPORTS || input.lamports > MAX_TIP_LAMPORTS)
    throw new Error(
      `A tip is between ${MIN_TIP_LAMPORTS} and ${MAX_TIP_LAMPORTS} lamports`
    );
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      { address: input.payer, role: AccountRole.WRITABLE_SIGNER },
      { address: input.tipAccount, role: AccountRole.WRITABLE },
      { address: JITO_DONT_FRONT_ADDRESS, role: AccountRole.READONLY },
    ],
    data: new Uint8Array(
      transferData.encode({
        instruction: TRANSFER_INSTRUCTION,
        lamports: input.lamports,
      })
    ),
  };
}

/**
 * Reads an instruction as a tip, exactly as `getTipInstruction` builds one:
 * the same three accounts with the same roles, one of Jito's tip accounts,
 * an amount within the limits, and no byte more. Null for anything else.
 */
export function parseTipInstruction(
  instruction: Instruction
): { payer: Address; tipAccount: Address; lamports: bigint } | null {
  if (instruction.programAddress !== SYSTEM_PROGRAM_ADDRESS) return null;
  const accounts = instruction.accounts ?? [];
  const data = instruction.data ?? new Uint8Array();
  if (accounts.length !== 3 || data.length !== TRANSFER_DATA_SIZE) return null;
  const [payer, tipAccount, marker] = accounts;
  if (
    payer.role !== AccountRole.WRITABLE_SIGNER ||
    tipAccount.role !== AccountRole.WRITABLE ||
    marker.role !== AccountRole.READONLY ||
    marker.address !== JITO_DONT_FRONT_ADDRESS ||
    !JITO_TIP_ACCOUNTS.includes(tipAccount.address)
  )
    return null;
  const { instruction: kind, lamports } = transferDataDecoder.decode(data);
  if (
    kind !== TRANSFER_INSTRUCTION ||
    lamports < MIN_TIP_LAMPORTS ||
    lamports > MAX_TIP_LAMPORTS
  )
    return null;
  return { payer: payer.address, tipAccount: tipAccount.address, lamports };
}
