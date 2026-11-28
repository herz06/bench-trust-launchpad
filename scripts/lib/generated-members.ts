/**
 * For dev scripts that act as generated members on a real cluster
 * (close-and-launch-devnet.ts): the guards that keep such a script to dev
 * builds, the fake Turnkey organization and a local database, and the
 * generated members (`fake_<handle>`) with the connections among them.
 * Never real members: a real member's wallet signs only in their browser.
 */
import { connections, users } from "@bench-network/db";
import {
  getBase64Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  type Address,
  type Transaction,
} from "@solana/kit";
import { db } from "../../app/lib/server/db";
import { serverEnv } from "../../app/lib/server/env";
import {
  fakeTurnkeyWalletSigner,
  fakeXUserId,
} from "../../app/lib/server/fake-turnkey.dev";
import type { DepositRequester } from "../../app/lib/server/trusted-sale-access";
import {
  secretFromSigned,
  secretTransaction,
} from "../../app/lib/trusted-sale/seal";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const GENERATED_PREFIX = fakeXUserId("");

/** A generated member: a `users` row whose X account id the fake organization made. */
export type GeneratedMember = DepositRequester & {
  xUserId: string;
  /** The X id without its `fake_` prefix: what the scripts' arguments name. */
  handle: string;
};

/** Why a script acting as generated members may not run here; null if it may. */
export function generatedMembersOnlyRefusal(): string | null {
  if (process.env.NODE_ENV === "production" || !serverEnv.DEV_MOCKS)
    return "dev builds only: needs BENCH_DEV_MOCKS=1";
  if (!serverEnv.TURNKEY_FAKE)
    return "needs the fake Turnkey organization: TURNKEY_FAKE=1";
  let host: string;
  try {
    host = new URL(serverEnv.DATABASE_URL).hostname;
  } catch {
    return "DATABASE_URL isn't a URL";
  }
  if (!LOCAL_HOSTS.has(host))
    return "only a local database: generated members only, never real ones";
  return null;
}

/** Every generated member, by handle. */
export async function generatedMembers(): Promise<GeneratedMember[]> {
  const rows = await db
    .select({
      id: users.id,
      xUserId: users.xUserId,
      onboardedAt: users.onboardedAt,
      walletCiphertext: users.walletCiphertext,
    })
    .from(users);
  return rows
    .filter((row) => row.xUserId.startsWith(GENERATED_PREFIX))
    .map((row) => ({
      ...row,
      handle: row.xUserId.slice(GENERATED_PREFIX.length),
    }))
    .sort((a, b) => a.handle.localeCompare(b.handle, "en", { numeric: true }));
}

/** For each of `members`, the others among them they're connected to. */
export async function generatedConnections(
  members: readonly GeneratedMember[]
): Promise<Map<string, GeneratedMember[]>> {
  const byId = new Map(members.map((member) => [member.id, member]));
  const connected = new Map<string, GeneratedMember[]>(
    members.map((member) => [member.id, []])
  );
  const rows = await db
    .select({ a: connections.userAId, b: connections.userBId })
    .from(connections);
  for (const row of rows) {
    const a = byId.get(row.a);
    const b = byId.get(row.b);
    if (!a || !b) continue;
    connected.get(a.id)?.push(b);
    connected.get(b.id)?.push(a);
  }
  return connected;
}

/**
 * The member signs a prepared transaction with their fake-Turnkey wallet,
 * where a member's browser would sign with its Turnkey session: only their
 * signature is added. Takes and returns the wire transaction in base64.
 */
export async function signAsMember(
  member: GeneratedMember,
  wire: string
): Promise<string> {
  const signer = await fakeTurnkeyWalletSigner(member.xUserId);
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(wire)
  );
  const signature = await signBytes(
    signer.keyPair.privateKey,
    new Uint8Array(transaction.messageBytes)
  );
  const signed: Transaction = {
    ...transaction,
    signatures: { ...transaction.signatures, [signer.address]: signature },
  };
  return getBase64Decoder().decode(getTransactionEncoder().encode(signed));
}

/**
 * The secret `member`'s wallet makes its trust-level seals with in `mint`'s
 * sale (app/lib/trusted-sale/seal.ts), as their browser derives it: their
 * signature of the fixed transaction for the sale's `round`
 * (app/lib/chain/sale-round.ts: readSaleRound), hashed. The same every time,
 * since Ed25519 signs deterministically.
 */
export async function memberSecret(
  member: GeneratedMember,
  mint: Address,
  wallet: Address,
  round: bigint
): Promise<Uint8Array> {
  const kind = { version: 2, round } as const;
  const wire = getBase64Decoder().decode(secretTransaction(mint, wallet, kind));
  const signed = await signAsMember(member, wire);
  return secretFromSigned(
    mint,
    wallet,
    getBase64Encoder().encode(signed),
    kind
  );
}
