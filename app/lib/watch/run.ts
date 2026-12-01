/**
 * One run of the watcher that looks at Bench from outside (deploy/watcher/
 * worker.ts; docs/docs-index.md, step 26; docs/connections-and-approvals.md,
 * Keeping Bench's site from being taken over). Every minute it reads what a
 * takeover of the site, of a key or of the domain would change, compares it
 * with what it read last, and says what differs:
 *
 * - **Bench's program:** a new deploy, another upgrade authority.
 * - **The settings:** any change, by its field's name, the launch template's
 *   values included.
 * - **The multisig:** a new transaction, other members, another threshold.
 * - **Pulls and pull-key changes Bench didn't send:** when a member's
 *   pull-key account changes, its newest transactions are read, and a pull,
 *   a registration or a replacement without Bench's payer among its signers
 *   is said. Bench's relays sign every one of them.
 * - **The domain** (every 5 minutes): the name servers, the CAA records,
 *   DNSSEC, and whether the site's addresses are Cloudflare's. A change is
 *   said once a second resolver sees it too.
 * - **Certificates** (every 30 minutes): one issued for the domain by an
 *   authority its CAA records don't name. The others are listed in the
 *   weekly mail. While the domain has no CAA records, every new one is
 *   said: nothing says who may issue.
 * - **The site:** a new build. Every deploy is said: Bench knows its own.
 *
 * What it can't see, said in the docs too: a takeover of Bench's own server
 * that sends through Bench's relays, since those carry the payer's
 * signature; the settings watch and Turnkey's deliveries cover part of
 * that.
 *
 * The first reading of anything is kept and said by nobody: there is
 * nothing to compare it with. A check that can't be read is said once it
 * has failed a few runs in a row, and again when it reads; what it last
 * read is kept meanwhile.
 *
 * Pure: the node, the resolvers, the site and the certificate log are
 * handed in, and so is the state, which the caller keeps (the Worker in its
 * KV, written only when it changed).
 */
import type { Address } from "@solana/kit";
import { findDlmmSettingsPda, findGlobalPda } from "../../generated/bench";
import {
  changedSettings,
  programDataAddress,
  pullKeysFilters,
  readGlobal,
  readMultisig,
  readProgramData,
  readTemplate,
  SQUADS_PROGRAM,
  TEMPLATE_VALUE,
  UPGRADEABLE_LOADER,
  WATCHED_BYTES,
  watchedActions,
  type MultisigFacts,
  type ProgramFacts,
  type RpcTransactionJson,
  type SettingFacts,
} from "./chain";
import {
  buildIdOf,
  caaIssuers,
  domainFacts,
  issuedWithinCaa,
  issuerName,
  type DnsAnswer,
  type DnsType,
  type DomainFacts,
  type Issuance,
} from "./domain";

export type WatchConfig = {
  /** Bench's program. */
  program: Address;
  /** Bench's Squads multisig (the account, not its vault). */
  multisig: string;
  /** The site's domain: bench.markets. */
  domain: string;
  /** A page of the site to read its build from. */
  siteUrl: string;
};

export type WatchDeps = {
  /** One JSON-RPC call to the chain's node: its `result`. Rejects where the node doesn't give one. */
  rpc(method: string, params: unknown[]): Promise<unknown>;
  /** One DNS question to a resolver over HTTPS: the first resolver, or the second. */
  dns(resolver: 0 | 1, name: string, type: DnsType): Promise<DnsAnswer>;
  /** A page's status and text. */
  page(url: string): Promise<{ status: number; text: string }>;
  /** The certificates issued for `domain` and its subdomains after the issuance `after` (null: from the first), oldest first, a page at a time. */
  issuances(domain: string, after: string | null): Promise<Issuance[]>;
  /** A short fingerprint of bytes, as text. */
  hash(bytes: Uint8Array): Promise<string>;
  base58: {
    encode(bytes: Uint8Array): string;
    decode(text: string): Uint8Array;
  };
  base64: { decode(text: string): Uint8Array };
};

/** What the watcher read last: kept between runs. */
export type WatchState = {
  program?: ProgramFacts;
  settings?: SettingFacts;
  multisig?: MultisigFacts;
  /** By pull-key account: its data's fingerprint. */
  pullKeys?: Record<string, string>;
  /** By pull-key account: the newest of its transactions looked at. */
  pullSeen?: Record<string, string>;
  domain?: DomainFacts;
  site?: { build: string };
  certificates?: {
    /** The newest issuance looked at. */
    after: string | null;
    /** The authorities that issued within the CAA records since the last weekly mail. */
    expected: string[];
  };
  /** By check: how many of its runs in a row couldn't read. */
  failing?: Record<string, number>;
};

/** How often each kind of reading runs, in minutes. */
export const DOMAIN_EVERY_MINUTES = 5;
export const CERTIFICATES_EVERY_MINUTES = 30;
/** A check is said to fail once this many of its runs in a row couldn't read. */
export const FAILING_AFTER = 5;
/** Pull-key accounts looked into in one run, and transactions read for each. */
export const PULL_ACCOUNTS_A_RUN = 5;
export const PULL_TRANSACTIONS_EACH = 25;
/** Pages of the certificate log read in one run. */
export const ISSUANCE_PAGES_A_RUN = 10;

const FINALIZED = { commitment: "finalized" } as const;

/** What each check is called in a line about it failing. */
const CHECK_NAMES: Record<string, string> = {
  chain: "Bench's program, settings and multisig",
  pulls: "the members' pull-key accounts",
  domain: "the domain's DNS records",
  certificates: "the certificate log",
  site: "the site",
};

type RpcAccount = { data: [string, string]; owner: string } | null;

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const list = (items: readonly string[]) =>
  items.length > 0 ? items.join(", ") : "none";

export async function runWatch(
  config: WatchConfig,
  deps: WatchDeps,
  before: WatchState,
  nowMs: number
): Promise<{ state: WatchState; findings: string[] }> {
  const state: WatchState = structuredClone(before);
  const findings: string[] = [];
  const failing = { ...(state.failing ?? {}) };
  const minute = Math.floor(nowMs / 60_000);

  /** Runs one check: what it finds is said; a read that fails is counted, and said at the fifth in a row. */
  async function check(name: string, read: () => Promise<void>) {
    try {
      await read();
      if ((failing[name] ?? 0) >= FAILING_AFTER)
        findings.push(`The watcher reads ${CHECK_NAMES[name]} again.`);
      delete failing[name];
    } catch {
      // The error's text could quote the node's address with its key: the kind only.
      failing[name] = (failing[name] ?? 0) + 1;
      if (failing[name] === FAILING_AFTER)
        findings.push(
          `The watcher couldn't read ${CHECK_NAMES[name]} ${FAILING_AFTER} times in a row: what it watches there isn't watched until it can.`
        );
    }
  }

  let payer: string | null = state.settings?.["Bench's payer"] ?? null;

  await check("chain", async () => {
    const [globalPda] = await findGlobalPda({ programAddress: config.program });
    const [templatePda] = await findDlmmSettingsPda({
      programAddress: config.program,
    });
    const found = (await deps.rpc("getMultipleAccounts", [
      [
        await programDataAddress(config.program),
        globalPda,
        templatePda,
        config.multisig,
      ],
      {
        ...FINALIZED,
        encoding: "base64",
        dataSlice: { offset: 0, length: WATCHED_BYTES },
      },
    ])) as { value: RpcAccount[] };
    const accounts = found.value;
    if (!Array.isArray(accounts) || accounts.length !== 4)
      throw new Error("not four accounts");
    const bytes = (account: RpcAccount, owner: string) =>
      account && account.owner === owner
        ? deps.base64.decode(account.data[0])
        : null;

    // The program: a deploy, the upgrade authority.
    const programBytes = bytes(accounts[0], UPGRADEABLE_LOADER);
    const program = programBytes ? readProgramData(programBytes) : null;
    if (!program) throw new Error("no program data");
    if (state.program) {
      if (state.program.deploySlot !== program.deploySlot)
        findings.push(
          `Bench's program was deployed anew: its last deploy was in slot ${state.program.deploySlot}, and is now in slot ${program.deploySlot}.`
        );
      if (state.program.upgradeAuthority !== program.upgradeAuthority)
        findings.push(
          `The program's upgrade authority changed: from ${state.program.upgradeAuthority ?? "nobody"} to ${program.upgradeAuthority ?? "nobody"}.`
        );
    }
    state.program = program;

    // The settings: every field by its name.
    const globalBytes = bytes(accounts[1], config.program);
    const templateBytes = bytes(accounts[2], config.program);
    const settings: SettingFacts = {
      ...(globalBytes ? (readGlobal(globalBytes) ?? {}) : {}),
      ...(templateBytes ? (readTemplate(templateBytes) ?? {}) : {}),
    };
    if (state.settings)
      for (const { name, from, to } of changedSettings(
        state.settings,
        settings
      ))
        findings.push(`A setting changed: ${name}, from ${from} to ${to}.`);
    state.settings = settings;
    payer = settings["Bench's payer"] ?? null;

    // The multisig: a new transaction, its members, its threshold.
    const multisigBytes = bytes(accounts[3], SQUADS_PROGRAM);
    const multisig = multisigBytes ? readMultisig(multisigBytes) : null;
    if (!multisig) throw new Error("no multisig");
    if (state.multisig) {
      if (state.multisig.transactions !== multisig.transactions)
        findings.push(
          `The multisig has a new transaction: it has had ${multisig.transactions}, and had ${state.multisig.transactions}.`
        );
      if (state.multisig.threshold !== multisig.threshold)
        findings.push(
          `The multisig's threshold changed: from ${state.multisig.threshold} to ${multisig.threshold}.`
        );
      if (!same(state.multisig.members, multisig.members))
        findings.push(
          `The multisig's members changed: from ${list(state.multisig.members)} to ${list(multisig.members)}.`
        );
      if (state.multisig.configAuthority !== multisig.configAuthority)
        findings.push(
          `The multisig's config authority changed: from ${state.multisig.configAuthority} to ${multisig.configAuthority}.`
        );
    }
    state.multisig = multisig;
  });

  await check("pulls", async () => {
    const accounts = (await deps.rpc("getProgramAccounts", [
      config.program,
      {
        ...FINALIZED,
        encoding: "base64",
        filters: pullKeysFilters(deps.base58.encode),
      },
    ])) as { pubkey: string; account: { data: [string, string] } }[];
    if (!Array.isArray(accounts)) throw new Error("no list");
    const first = state.pullKeys === undefined;
    const known = { ...(state.pullKeys ?? {}) };
    const seen = { ...(state.pullSeen ?? {}) };
    let looked = 0;
    for (const { pubkey, account } of accounts) {
      const fingerprint = await deps.hash(deps.base64.decode(account.data[0]));
      if (known[pubkey] === fingerprint) continue;
      if (first) {
        known[pubkey] = fingerprint;
        continue;
      }
      // The rest of what changed waits for the next run: its fingerprint isn't taken yet.
      if (looked >= PULL_ACCOUNTS_A_RUN) continue;
      looked += 1;
      const signatures = (await deps.rpc("getSignaturesForAddress", [
        pubkey,
        { ...FINALIZED, limit: PULL_TRANSACTIONS_EACH },
      ])) as { signature: string; err: unknown }[];
      const until = signatures.findIndex(
        (entry) => entry.signature === seen[pubkey]
      );
      const fresh = (until < 0 ? signatures : signatures.slice(0, until))
        .filter((entry) => !entry.err)
        .reverse();
      for (const { signature } of fresh) {
        const transaction = (await deps.rpc("getTransaction", [
          signature,
          { ...FINALIZED, encoding: "json", maxSupportedTransactionVersion: 0 },
        ])) as RpcTransactionJson | null;
        if (!transaction) throw new Error("a transaction isn't served yet");
        const { actions, signers } = watchedActions(
          transaction,
          config.program,
          deps.base58.decode
        );
        if (actions.length === 0) continue;
        if (!payer)
          findings.push(
            `${actions.join(" and ")} for the pull-key account ${pubkey}, and Bench's payer isn't known to compare its signers with: transaction ${signature}.`
          );
        else if (!signers.includes(payer))
          findings.push(
            `Not sent by Bench: ${actions.join(" and ")} for the pull-key account ${pubkey}, in a transaction Bench's payer didn't sign: ${signature}.`
          );
      }
      if (signatures.length > 0) seen[pubkey] = signatures[0].signature;
      known[pubkey] = fingerprint;
    }
    state.pullKeys = known;
    state.pullSeen = seen;
  });

  if (minute % DOMAIN_EVERY_MINUTES === 0 || !state.domain)
    await check("domain", async () => {
      const read = async (resolver: 0 | 1) => {
        const [ns, caa, ds, a, aaaa] = await Promise.all(
          (["NS", "CAA", "DS", "A", "AAAA"] as const).map((type) =>
            deps.dns(resolver, config.domain, type)
          )
        );
        const facts = domainFacts({ ns, caa, ds, a, aaaa });
        if (!facts) throw new Error("no answer");
        return facts;
      };
      /** What is compared: the addresses themselves move within Cloudflare's ranges all the time. */
      const compared = (facts: DomainFacts) => ({
        ...facts,
        addresses: facts.addresses > 0,
      });
      const facts = await read(0);
      if (!state.domain) {
        state.domain = facts;
        return;
      }
      if (same(compared(state.domain), compared(facts))) {
        state.domain = facts;
        return;
      }
      // Something differs: only what a second resolver sees too is said.
      const second = await read(1);
      if (!same(compared(second), compared(facts))) return;
      const was = state.domain;
      if (!same(was.nameServers, facts.nameServers))
        findings.push(
          `The domain's name servers changed: from ${list(was.nameServers)} to ${list(facts.nameServers)}.`
        );
      if (!same(was.caa, facts.caa))
        findings.push(
          `The domain's CAA records changed: from ${list(was.caa)} to ${list(facts.caa)}.`
        );
      if (was.dnssec !== facts.dnssec)
        findings.push(
          facts.dnssec
            ? "The domain's answers are signed and validated again (DNSSEC)."
            : "The domain's answers are no longer signed and validated (DNSSEC): its DS record is gone, or resolvers don't validate it."
        );
      if (!same(was.outsideCloudflare, facts.outsideCloudflare))
        findings.push(
          facts.outsideCloudflare.length > 0
            ? `The site answers from an address that isn't Cloudflare's: ${list(facts.outsideCloudflare)}.`
            : "The site's addresses are all Cloudflare's again."
        );
      if (was.addresses > 0 !== facts.addresses > 0)
        findings.push(
          facts.addresses > 0
            ? "The domain has an address again."
            : "The domain has no address any more."
        );
      state.domain = facts;
    });

  if (
    (minute % CERTIFICATES_EVERY_MINUTES === 0 || !state.certificates) &&
    state.domain
  )
    await check("certificates", async () => {
      const first = !state.certificates;
      const allowed = caaIssuers(state.domain!.caa);
      let after = state.certificates?.after ?? null;
      const expected = new Set(state.certificates?.expected ?? []);
      for (let page = 0; page < ISSUANCE_PAGES_A_RUN; page++) {
        const issued = await deps.issuances(config.domain, after);
        if (!Array.isArray(issued)) throw new Error("no list");
        if (issued.length === 0) break;
        for (const issuance of issued) {
          after = issuance.id;
          // What was issued before the watcher began is where it begins.
          if (first) continue;
          if (allowed.length === 0)
            // Nothing says who may issue: the watcher can't tell an
            // expected certificate from another, so it says every one.
            findings.push(
              `A certificate for ${list(issuance.dns_names ?? [])} was issued by ${issuerName(issuance)} (valid from ${issuance.not_before ?? "an unknown day"}). The domain has no CAA records, so nothing says who may issue for it: every new certificate is said until it has.`
            );
          else if (issuedWithinCaa(issuance, allowed))
            expected.add(issuerName(issuance));
          else
            findings.push(
              `A certificate for ${list(issuance.dns_names ?? [])} was issued by ${issuerName(issuance)}, which the domain's CAA records don't name (valid from ${issuance.not_before ?? "an unknown day"}).`
            );
        }
      }
      state.certificates = { after, expected: [...expected].sort() };
    });

  await check("site", async () => {
    const page = await deps.page(config.siteUrl);
    if (page.status !== 200) throw new Error("no page");
    const build = buildIdOf(page.text);
    if (!build) throw new Error("no build id");
    if (state.site && state.site.build !== build)
      findings.push(
        `The site was deployed anew: its build was ${state.site.build}, and is now ${build}.`
      );
    state.site = { build };
  });

  if (Object.keys(failing).length > 0) state.failing = failing;
  else delete state.failing;
  return { state, findings };
}

/** The weekly mail's lines: what the watcher sees now, so that a week's quiet can be told from a watcher that stopped. */
export function weeklyLines(config: WatchConfig, state: WatchState): string[] {
  const settings = state.settings ?? {};
  const lines = [
    "Bench's watcher is running. What it sees now:",
    "",
    `Program ${config.program}: last deployed in slot ${state.program?.deploySlot ?? "(not read)"}; upgrade authority ${state.program ? (state.program.upgradeAuthority ?? "nobody") : "(not read)"}.`,
    `Multisig ${config.multisig}: ${state.multisig ? `${state.multisig.threshold} of ${state.multisig.members.length}, ${state.multisig.transactions} transactions so far` : "(not read)"}.`,
    `Settings: ${
      Object.keys(settings).length > 0
        ? Object.entries(settings)
            // The template's values and the bytes no field names are
            // watched, and too long to list every week.
            .filter(
              ([name]) =>
                !name.startsWith(TEMPLATE_VALUE) &&
                name !== "retired and reserved bytes"
            )
            .map(([name, value]) => `${name} ${value || "(empty)"}`)
            .join("; ")
        : "(none read: the settings don't exist yet, or couldn't be read)"
    }.`,
    `Pull-key accounts watched: ${Object.keys(state.pullKeys ?? {}).length}.`,
    `Domain ${config.domain}: name servers ${list(state.domain?.nameServers ?? [])}; CAA ${list(state.domain?.caa ?? [])}; DNSSEC ${state.domain ? (state.domain.dnssec ? "validated" : "NOT validated") : "(not read)"}; addresses outside Cloudflare: ${list(state.domain?.outsideCloudflare ?? [])}.`,
    `Certificates issued since the last weekly mail, by authorities the CAA records name: ${list(state.certificates?.expected ?? [])}.`,
    `Site build: ${state.site?.build ?? "(not read)"}.`,
  ];
  const failing = Object.entries(state.failing ?? {});
  if (failing.length > 0)
    lines.push(
      "",
      `NOT read at the moment: ${failing.map(([name, runs]) => `${CHECK_NAMES[name] ?? name} (${runs} runs)`).join("; ")}.`
    );
  lines.push(
    "",
    "This mail comes every Monday at 08:00 UTC. A week without it means the watcher has stopped."
  );
  return lines;
}
