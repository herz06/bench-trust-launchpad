/**
 * Test-only (step 10): what the relays' property tests share besides the
 * wire format and the catalogue of changes: keys made from fixed seeds (so a
 * run with a fixed fast-check seed is the same run every time), Anchor's
 * instruction discriminators worked out from their names, and a relay's
 * outcome read as accepted, refused or crashed.
 *
 * No module of the app imports this.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import {
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase64Encoder,
  getPublicKeyFromAddress,
  signBytes,
  verifySignature,
  type Address,
  type SignatureBytes,
} from "@solana/kit";
import type { MessageSigner } from "@/app/lib/server/bench-payer";
import { addressesOf, parseV1, sameBytes, type TestKey } from "./v1-wire";

/** An Ed25519 key from a seed number: the same key in every run. */
export async function testKey(seed: number): Promise<TestKey> {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, seed);
  bytes[31] = 0xbe;
  const keys = await createKeyPairFromPrivateKeyBytes(bytes);
  return { address: await getAddressFromPublicKey(keys.publicKey), keys };
}

/** A signer that records every message it signs, as bench_payer or the approval key. */
export function recordingSigner(
  key: TestKey
): MessageSigner & { signed: Uint8Array[] } {
  const signed: Uint8Array[] = [];
  return {
    address: key.address,
    signed,
    sign: (message) => {
      signed.push(Uint8Array.from(message));
      return signBytes(key.keys.privateKey, message);
    },
  };
}

/** Anchor's discriminator of an instruction: the first 8 bytes of SHA-256("global:<name>"). */
export function anchorDiscriminator(snakeName: string): Uint8Array {
  return sha256(new TextEncoder().encode(`global:${snakeName}`)).slice(0, 8);
}

/** Whether `signature` is `signer`'s over `message`; false for anything that isn't one. */
export async function signedBy(
  signer: Address,
  signature: Uint8Array | undefined,
  message: Uint8Array
): Promise<boolean> {
  if (!signature || signature.length !== 64) return false;
  try {
    return await verifySignature(
      await getPublicKeyFromAddress(signer),
      signature as SignatureBytes,
      message
    );
  } catch {
    return false;
  }
}

export type Outcome<T> =
  | { kind: "accepted"; value: T }
  | { kind: "refused"; code: string; status: number; message: string }
  | { kind: "crashed"; error: unknown };

/** How a relay call ended: its result, one of its own refusals, or anything else. */
export async function outcomeOf<T>(
  run: () => Promise<T>,
  isRefusal: (error: unknown) => error is Error & {
    code: string;
    status: number;
  }
): Promise<Outcome<T>> {
  try {
    return { kind: "accepted", value: await run() };
  } catch (error) {
    if (isRefusal(error))
      return {
        kind: "refused",
        code: error.code,
        status: error.status,
        message: error.message,
      };
    return { kind: "crashed", error };
  }
}

/** One line about an outcome, for a failing case's report. */
export function describeOutcome(outcome: Outcome<unknown>): string {
  if (outcome.kind === "accepted") return "accepted";
  if (outcome.kind === "refused")
    return `refused ${outcome.status} ${outcome.code}: ${outcome.message}`;
  const error = outcome.error;
  return `crashed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
}

export type Verdict = { allowed: boolean; why: string };

/**
 * Holds a relay's outcome against the statement's verdict: no crash; a
 * refusal is a 4xx with nothing signed or sent; accepted exactly when
 * allowed. Returns what is wrong, or null.
 */
export function judge(
  verdict: Verdict,
  outcome: Outcome<unknown>,
  touched: { signed: number; simulated: number; sent: number }
): string | null {
  if (outcome.kind === "crashed") return "crashed";
  if (outcome.kind === "refused") {
    if (outcome.status < 400 || outcome.status > 499)
      return `refused with ${outcome.status}`;
    if (touched.signed || touched.simulated || touched.sent)
      return "refused after something was signed or sent";
  }
  if ((outcome.kind === "accepted") !== verdict.allowed)
    return verdict.allowed ? "refused what is allowed" : "accepted what isn't";
  return null;
}

/**
 * RELAY_SURVEY=1: a property notes every disagreement instead of stopping at
 * the first, and prints them grouped at the end. For looking, never for CI.
 */
export const SURVEY = process.env.RELAY_SURVEY === "1";

export function createSurvey(name: string) {
  const seen = new Map<string, { count: number; example: string }>();
  const tally = new Map<string, number>();
  return {
    note(group: string, example: string) {
      const entry = seen.get(group);
      if (entry) entry.count += 1;
      else seen.set(group, { count: 1, example });
    },
    /** Counts the statement's verdicts, to see that the cases reach every rule. */
    count(label: string) {
      if (SURVEY) tally.set(label, (tally.get(label) ?? 0) + 1);
    },
    print() {
      if (!SURVEY) return;
      const lines = [...seen.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .map(
          ([group, { count, example }]) =>
            `  ${count}× ${group}\n      e.g. ${example}`
        );
      const counts = [...tally.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([label, count]) => `${count}× ${label}`);
      console.log(
        `[survey] ${name}: ${seen.size} kinds of disagreement\n${lines.join("\n")}\n  verdicts: ${counts.join(", ")}`
      );
    },
  };
}

/**
 * What an accepted transaction must have become: sent as the member sent it,
 * message and every other slot unchanged, with Bench's payer's valid
 * signature in its slot. Returns what is wrong, or null.
 */
export async function sentAsSigned(
  sent: readonly string[],
  wire: Uint8Array,
  payer: Address
): Promise<string | null> {
  if (sent.length !== 1) return `sent ${sent.length} times`;
  const bytes = Uint8Array.from(getBase64Encoder().encode(sent[0]));
  const parsed = parseV1(bytes);
  const before = parseV1(wire);
  if (!parsed.ok || !before.ok) return "sent bytes that can't be read";
  const message = bytes.subarray(0, parsed.messageLength);
  if (!sameBytes(message, wire.subarray(0, before.messageLength)))
    return "sent another message";
  const accounts = addressesOf(parsed.tx);
  for (let slot = 0; slot < parsed.tx.signatures.length; slot++) {
    if (accounts[slot] === payer) {
      if (!(await signedBy(payer, parsed.tx.signatures[slot], message)))
        return "without Bench's payer's signature";
    } else if (
      !sameBytes(parsed.tx.signatures[slot], before.tx.signatures[slot])
    )
      return "with another signature changed";
  }
  return null;
}

/** Bun's limit for one property test: room for a long PROPERTY_RUNS. */
export const PROPERTY_TIMEOUT_MS = 600_000;

/**
 * `derive` worked out once per key: program addresses take milliseconds
 * each, and a property asks for the same few again and again.
 */
export function remembered<A extends unknown[], R>(
  derive: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
  const known = new Map<string, Promise<R>>();
  return (...args: A) => {
    const key = JSON.stringify(args);
    let found = known.get(key);
    if (!found) {
      found = derive(...args);
      known.set(key, found);
    }
    return found;
  };
}
