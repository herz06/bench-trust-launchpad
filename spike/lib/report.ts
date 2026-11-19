import fs from "fs";
import path from "path";
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import { RESULTS_DIR, RPC_URL, rpcLabel } from "./env";

export type Status = "PASS" | "FAIL" | "MEASURED" | "INFO";

export interface Entry {
  /** Checklist item, e.g. "damm 1" or "fee 3"; "setup" for plumbing. */
  item: string;
  check: string;
  status: Status;
  detail: string;
  data?: unknown;
}

/** Collects check results, prints them as a table and saves them to results/<script>.json. */
export class Report {
  readonly entries: Entry[] = [];
  private readonly startedAt = new Date();

  constructor(readonly script: string) {}

  check(
    item: string,
    check: string,
    ok: boolean,
    detail: string,
    data?: unknown
  ): boolean {
    this.add({ item, check, status: ok ? "PASS" : "FAIL", detail, data });
    return ok;
  }

  measure(item: string, check: string, detail: string, data?: unknown): void {
    this.add({ item, check, status: "MEASURED", detail, data });
  }

  info(item: string, check: string, detail: string, data?: unknown): void {
    this.add({ item, check, status: "INFO", detail, data });
  }

  get failed(): boolean {
    return this.entries.some((e) => e.status === "FAIL");
  }

  private add(entry: Entry): void {
    this.entries.push(entry);
    console.log(
      `${entry.status.padEnd(8)} [${entry.item}] ${entry.check}: ${entry.detail}`
    );
  }

  /** Prints the summary table, writes the JSON file and sets the exit code. */
  finish(extra: Record<string, unknown> = {}): void {
    const width = Math.max(
      ...this.entries.map((e) => e.item.length + e.check.length + 3),
      20
    );
    console.log(`\n=== ${this.script}: summary ===`);
    for (const e of this.entries) {
      console.log(
        `${e.status.padEnd(8)} ${`[${e.item}] ${e.check}`.padEnd(width)}  ${e.detail}`
      );
    }
    const counts = this.entries.reduce<Record<string, number>>((acc, e) => {
      acc[e.status] = (acc[e.status] ?? 0) + 1;
      return acc;
    }, {});
    console.log(
      Object.entries(counts)
        .map(([s, n]) => `${n} ${s}`)
        .join(", ")
    );

    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    const file = path.join(RESULTS_DIR, `${this.script}.json`);
    const body = {
      script: this.script,
      rpc: rpcLabel(RPC_URL),
      startedAt: this.startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      counts,
      entries: this.entries,
      ...extra,
    };
    fs.writeFileSync(file, JSON.stringify(plain(body), null, 2) + "\n");
    console.log(`Saved ${path.relative(process.cwd(), file)}`);
    if (this.failed) process.exitCode = 1;
  }
}

/** Deep-converts BN, bigint, PublicKey and byte arrays to JSON-friendly strings. */
export function plain(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (BN.isBN(value)) return (value as BN).toString();
  if (value instanceof PublicKey) return value.toBase58();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        plain(v),
      ])
    );
  }
  return value;
}

/** Runs a script's main function and reports a crash without leaking a stack of noise. */
export function run(main: () => Promise<void>): void {
  main().catch((e) => {
    console.error(
      "\nScript crashed:",
      e instanceof Error ? (e.stack ?? e.message) : e
    );
    process.exitCode = 1;
  });
}
