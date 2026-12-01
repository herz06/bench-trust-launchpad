/**
 * A stand-in for everything the watcher reads (the node, two resolvers, the
 * site, the certificate log), for its tests: `world()` is what is out
 * there, changed by a test between runs; `deps` reads it as run.ts asks.
 */
import { createHash } from "node:crypto";
import { getBase58Decoder, getBase58Encoder, type Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  SQUADS_PROGRAM,
  UPGRADEABLE_LOADER,
  type RpcTransactionJson,
} from "./chain";
import type { DnsAnswer, DnsType, Issuance } from "./domain";
import type { WatchConfig, WatchDeps } from "./run";
import {
  globalBytes,
  multisigBytes,
  programDataBytes,
  templateBytes,
  testAddress,
} from "./test-accounts";

export const VAULT = testAddress(70);
export const MEMBERS = [testAddress(71), testAddress(72), testAddress(73)];
export const MULTISIG = testAddress(74);
export const CONFIG: WatchConfig = {
  program: BENCH_PROGRAM_ADDRESS,
  multisig: MULTISIG,
  domain: "bench.example",
  siteUrl: "https://bench.example/",
};
/** A Tuesday at 09:00 UTC: a minute in which every kind of reading runs. */
export const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
export const MINUTE = 60_000;

const answer = (type: number, ...data: string[]): DnsAnswer => ({
  Status: 0,
  AD: true,
  Answer: data.map((text) => ({ type, data: text })),
});

/** One resolver's answers for the domain: Cloudflare's name servers and addresses, two authorities, DNSSEC. */
export const dnsAnswers = (): Record<DnsType, DnsAnswer> => ({
  NS: answer(2, "adam.ns.cloudflare.com.", "zoe.ns.cloudflare.com."),
  CAA: answer(257, '0 issue "letsencrypt.org"', '0 issue "pki.goog"'),
  DS: answer(43, "2371 13 2 32996839a6d808afe3eb4a795a0e6a7a"),
  A: answer(1, "104.21.5.7", "172.67.1.2"),
  AAAA: answer(28, "2606:4700:3030::6815:507"),
});
export { answer as dnsAnswer };

export const issuance = (
  id: number,
  caa: string[],
  friendly = "Let's Encrypt"
): Issuance => ({
  id: String(id),
  dns_names: ["bench.example", "www.bench.example"],
  not_before: "2026-12-01T00:00:00Z",
  issuer: { friendly_name: friendly, caa_domains: caa },
});

export const pageOf = (build: string) => ({
  status: 200,
  text: `<html><script>self.__next_f.push([1,"0:{\\"P\\":null,\\"b\\":\\"${build}\\",\\"c\\":[]}"])</script></html>`,
});

export function world() {
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const out = {
    program: programDataBytes(100n, VAULT) as Uint8Array | null,
    global: globalBytes() as Uint8Array | null,
    template: templateBytes() as Uint8Array | null,
    multisig: multisigBytes({
      threshold: 2,
      transactions: 7n,
      members: MEMBERS,
    }) as Uint8Array | null,
    /** By pull-key account: its data. */
    pullKeys: new Map<string, Uint8Array>(),
    /** By address: its transactions, newest first. */
    signatures: new Map<string, { signature: string; err: unknown }[]>(),
    transactions: new Map<string, RpcTransactionJson>(),
    dns: [dnsAnswers(), dnsAnswers()] as [
      Record<DnsType, DnsAnswer>,
      Record<DnsType, DnsAnswer>,
    ],
    page: pageOf("build-one-1234567") as { status: number; text: string },
    /** Every issuance, oldest first. */
    issuances: [issuance(10, ["letsencrypt.org"])] as Issuance[],
    /** Which readings fail now. */
    down: new Set<"rpc" | "dns" | "page" | "issuances">(),
    /** Every question asked, in order. */
    asked: [] as string[],
  };
  const account = (data: Uint8Array | null, owner: string, length: number) =>
    data ? { data: [base64(data.subarray(0, length)), "base64"], owner } : null;
  const deps: WatchDeps = {
    async rpc(method, params) {
      out.asked.push(method);
      if (out.down.has("rpc"))
        throw new Error("https://rpc.example/?api-key=secret");
      switch (method) {
        case "getMultipleAccounts": {
          const { length } = (params[1] as { dataSlice: { length: number } })
            .dataSlice;
          return {
            value: [
              account(out.program, UPGRADEABLE_LOADER, length),
              account(out.global, CONFIG.program, length),
              account(out.template, CONFIG.program, length),
              account(out.multisig, SQUADS_PROGRAM, length),
            ],
          };
        }
        case "getProgramAccounts":
          return [...out.pullKeys].map(([pubkey, data]) => ({
            pubkey,
            account: { data: [base64(data), "base64"] },
          }));
        case "getSignaturesForAddress":
          return (out.signatures.get(params[0] as string) ?? []).slice(
            0,
            (params[1] as { limit: number }).limit
          );
        case "getTransaction":
          return out.transactions.get(params[0] as string) ?? null;
        default:
          throw new Error(`not asked of this world: ${method}`);
      }
    },
    async dns(resolver, _name, type) {
      out.asked.push(`dns ${resolver} ${type}`);
      if (out.down.has("dns")) throw new Error("no resolver");
      return out.dns[resolver][type];
    },
    async page(url) {
      out.asked.push(`page ${url}`);
      if (out.down.has("page")) throw new Error("no site");
      return out.page;
    },
    async issuances(_domain, after) {
      out.asked.push(`issuances after ${after}`);
      if (out.down.has("issuances")) throw new Error("no log");
      // Two to a page, as the log pages its list.
      return out.issuances
        .filter(({ id }) => after === null || BigInt(id) > BigInt(after))
        .slice(0, 2);
    },
    hash: async (bytes) =>
      createHash("sha256").update(bytes).digest("hex").slice(0, 16),
    base58: {
      encode: (bytes) => getBase58Decoder().decode(bytes),
      decode: (text) => new Uint8Array(getBase58Encoder().encode(text)),
    },
    base64: { decode: (text) => new Uint8Array(Buffer.from(text, "base64")) },
  };
  /** A landed transaction calling one of Bench's instructions for a pull-key account, signed by `signers`. */
  function transact(
    pullKeysAccount: string,
    signature: string,
    discriminator: Iterable<number>,
    signers: Address[],
    failed = false
  ) {
    out.transactions.set(signature, {
      meta: {
        err: failed ? { InstructionError: [0, "Custom"] } : null,
        innerInstructions: [],
        loadedAddresses: { writable: [], readonly: [] },
      },
      transaction: {
        message: {
          accountKeys: [...signers, pullKeysAccount, CONFIG.program],
          header: { numRequiredSignatures: signers.length },
          instructions: [
            {
              programIdIndex: signers.length + 1,
              data: getBase58Decoder().decode(
                new Uint8Array([...discriminator, 0])
              ),
            },
          ],
        },
      },
    });
    out.signatures.set(pullKeysAccount, [
      { signature, err: failed ? {} : null },
      ...(out.signatures.get(pullKeysAccount) ?? []),
    ]);
  }
  return { out, deps, transact };
}
