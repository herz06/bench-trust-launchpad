/**
 * The dev page's calls to Bench's backend, as agreed with the relay:
 * - `GET /api/pull-keys/config`: public values (cluster, RPC, program, bench_payer, RP ID, origin)
 * - `GET /api/dev/members`: dev members and their wallets (dev builds only)
 * - `POST /api/pull-keys/relay`: `{ memberId, transaction }` → `{ signature }`
 *
 * Plus this browser's note of which passkeys it created for which dev member
 * (credential id and public key), so prompts can offer the right ones.
 */
import { address, type Address } from "@solana/kit";
import { base64url, bytesToHex } from "../../lib/pull-keys/encoding";
import type { NewPasskey } from "../../lib/pull-keys/webauthn";

export type PullKeysConfig = {
  cluster: "localnet" | "devnet";
  rpcUrl: string;
  programId: Address;
  benchPayer: Address;
  rpId: string;
  origin: string;
};

export type DevMember = { id: string; handle: string; wallet: Address };

export type RelayErrorCode =
  | "bad_request"
  | "unknown_member"
  | "bad_transaction"
  | "wrong_wallet"
  | "rate_limited"
  | "simulation_failed"
  | "send_failed";

export class RelayError extends Error {
  constructor(
    readonly code: RelayErrorCode | "http_error",
    message: string,
    readonly logs: string[] = []
  ) {
    super(message);
    this.name = "RelayError";
  }
}

async function getJson(path: string): Promise<unknown> {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response.json();
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value)
    throw new Error(`The config has no ${name}`);
  return value;
}

export async function fetchConfig(): Promise<PullKeysConfig> {
  const body = (await getJson("/api/pull-keys/config")) as Record<
    string,
    unknown
  >;
  const cluster = body.cluster;
  if (cluster !== "localnet" && cluster !== "devnet")
    throw new Error("The config names no cluster");
  return {
    cluster,
    rpcUrl: text(body.rpcUrl, "RPC URL"),
    programId: address(text(body.programId, "program id")),
    benchPayer: address(text(body.benchPayer, "bench_payer")),
    rpId: text(body.rpId, "RP ID"),
    origin: text(body.origin, "origin"),
  };
}

export async function fetchDevMembers(): Promise<DevMember[]> {
  const body = (await getJson("/api/dev/members")) as { members?: unknown };
  if (!Array.isArray(body.members))
    throw new Error("/api/dev/members sent no member list");
  return body.members.map((member: Record<string, unknown>) => ({
    id: text(member.id, "member id"),
    handle: text(member.handle, "member handle"),
    wallet: address(text(member.wallet, "member wallet")),
  }));
}

/** Sends a built transaction to the relay; returns its signature once it has landed. */
export async function relay(
  memberId: string,
  transaction: string
): Promise<string> {
  const response = await fetch("/api/pull-keys/relay", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ memberId, transaction }),
  });
  const body = (await response.json().catch(() => null)) as {
    signature?: unknown;
    error?: { code?: RelayErrorCode; message?: string; logs?: unknown };
  } | null;
  if (response.ok && typeof body?.signature === "string") return body.signature;
  const error = body?.error;
  throw new RelayError(
    error?.code ?? "http_error",
    error?.message ?? `The relay answered ${response.status}`,
    Array.isArray(error?.logs) ? error.logs.map(String) : []
  );
}

// ---------------------------------------------------------------- passkeys this browser created

export type StoredPasskey = {
  /** base64url */
  credentialId: string;
  /** compressed P-256 key, hex */
  publicKey: string;
  createdAt: string;
};

const storageKey = (memberId: string) => `bench-dev-pull-keys:${memberId}`;

export function loadPasskeys(memberId: string): StoredPasskey[] {
  try {
    const raw = window.localStorage.getItem(storageKey(memberId));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is StoredPasskey =>
            typeof entry?.credentialId === "string" &&
            typeof entry?.publicKey === "string"
        )
      : [];
  } catch {
    return [];
  }
}

export function savePasskey(memberId: string, passkey: NewPasskey): void {
  try {
    const entries = loadPasskeys(memberId);
    entries.push({
      credentialId: base64url(passkey.credentialId),
      publicKey: bytesToHex(passkey.publicKey),
      createdAt: new Date().toISOString(),
    });
    window.localStorage.setItem(storageKey(memberId), JSON.stringify(entries));
  } catch {
    // Storage blocked (private window, site data cleared): the page still works,
    // it just can't narrow passkey prompts to this member's passkeys.
  }
}
