import { describe, expect, test } from "bun:test";
import {
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  PRESALE_DEPOSIT_DISCRIMINATOR,
  REGISTER_PULL_KEY_DISCRIMINATOR,
  START_PULL_KEY_RECOVERY_DISCRIMINATOR,
} from "../../generated/bench";
import {
  CERTIFICATES_EVERY_MINUTES,
  DOMAIN_EVERY_MINUTES,
  FAILING_AFTER,
  PULL_ACCOUNTS_A_RUN,
  runWatch,
  weeklyLines,
  type WatchState,
} from "./run";
import {
  GLOBAL,
  globalBytes,
  multisigBytes,
  programDataBytes,
  pullKeysBytes,
  POOL_CONFIG,
  templateBytes,
  testAddress,
} from "./test-accounts";
import {
  CONFIG,
  dnsAnswer,
  issuance,
  MEMBERS,
  MINUTE,
  pageOf,
  T0,
  VAULT,
  world,
} from "./test-world";

/** A world that has been read once: what the watcher keeps, and a way to run it again. */
async function watched() {
  const w = world();
  let state: WatchState = {};
  let minute = 0;
  /** One run, `minutes` after the last (default: the next minute). */
  async function run(minutes = 1) {
    minute += minutes;
    const result = await runWatch(CONFIG, w.deps, state, T0 + minute * MINUTE);
    state = result.state;
    return result.findings;
  }
  const first = await runWatch(CONFIG, w.deps, state, T0);
  state = first.state;
  return { ...w, run, first: first.findings, state: () => state };
}

const PAYER = GLOBAL.benchPayer;
const OWNER = testAddress(80);
const KEYS_A = testAddress(81);
const KEYS_B = testAddress(82);

describe("the watcher's first reading and a quiet minute", () => {
  test("the first reading says nothing and keeps everything", async () => {
    const t = await watched();
    expect(t.first).toEqual([]);
    expect(t.state()).toEqual({
      program: { deploySlot: "100", upgradeAuthority: VAULT },
      settings: expect.objectContaining({
        admin: GLOBAL.admin,
        "Bench's payer": PAYER,
        "launches open": "no",
        "template's startingMarketCap": "100000000000",
      }),
      multisig: {
        threshold: 2,
        transactions: "7",
        members: [...MEMBERS].sort(),
        configAuthority: "11111111111111111111111111111111",
      },
      pullKeys: {},
      pullSeen: {},
      domain: {
        nameServers: ["adam.ns.cloudflare.com", "zoe.ns.cloudflare.com"],
        caa: ["issue letsencrypt.org", "issue pki.goog"],
        dnssec: true,
        outsideCloudflare: [],
        addresses: 3,
      },
      // What was issued before the watcher began is where it begins.
      certificates: { after: "10", expected: [] },
      site: { build: "build-one-1234567" },
    });
  });

  test("a minute in which nothing changed leaves what is kept exactly as it was, and asks the node twice", async () => {
    const t = await watched();
    const before = JSON.stringify(t.state());
    t.out.asked.length = 0;
    expect(await t.run()).toEqual([]);
    expect(JSON.stringify(t.state())).toBe(before);
    // The chain in two requests and the site in one; the domain and the certificates have their own minutes.
    expect(t.out.asked).toEqual([
      "getMultipleAccounts",
      "getProgramAccounts",
      "page https://bench.example/",
    ]);
    // Every fifth minute the domain, with one resolver while nothing differs; every thirtieth the certificate log.
    const asked = async (minutes: number) => {
      t.out.asked.length = 0;
      await t.run(minutes);
      return t.out.asked.filter(
        (question) =>
          !question.startsWith("get") && !question.startsWith("page")
      );
    };
    expect(await asked(DOMAIN_EVERY_MINUTES - 1)).toEqual([
      "dns 0 NS",
      "dns 0 CAA",
      "dns 0 DS",
      "dns 0 A",
      "dns 0 AAAA",
    ]);
    expect(await asked(1)).toEqual([]);
    expect(
      await asked(CERTIFICATES_EVERY_MINUTES - DOMAIN_EVERY_MINUTES - 1)
    ).toEqual([
      "dns 0 NS",
      "dns 0 CAA",
      "dns 0 DS",
      "dns 0 A",
      "dns 0 AAAA",
      "issuances after 10",
    ]);
    expect(JSON.stringify(t.state())).toBe(before);
  });
});

describe("the program, the settings and the multisig", () => {
  test("a new deploy, and another upgrade authority, are each said once", async () => {
    const t = await watched();
    t.out.program = programDataBytes(250n, VAULT);
    expect(await t.run()).toEqual([
      "Bench's program was deployed anew: its last deploy was in slot 100, and is now in slot 250.",
    ]);
    expect(await t.run()).toEqual([]);
    t.out.program = programDataBytes(250n, testAddress(90));
    expect(await t.run()).toEqual([
      `The program's upgrade authority changed: from ${VAULT} to ${testAddress(90)}.`,
    ]);
    t.out.program = programDataBytes(250n, null);
    expect(await t.run()).toEqual([
      `The program's upgrade authority changed: from ${testAddress(90)} to nobody.`,
    ]);
  });

  test("every setting that changes is said by its name, with what it was and what it is", async () => {
    const t = await watched();
    t.out.global = globalBytes({
      benchPayer: testAddress(91),
      launchesOpen: true,
    });
    t.out.template = templateBytes({ startingMarketCap: 5n });
    expect(await t.run()).toEqual([
      `A setting changed: Bench's payer, from ${PAYER} to ${testAddress(91)}.`,
      "A setting changed: launches open, from no to yes.",
      "A setting changed: template's startingMarketCap, from 100000000000 to 5.",
    ]);
    expect(await t.run()).toEqual([]);
  });

  test("settings that don't exist yet are read as none, and said field by field when they appear", async () => {
    const w = world();
    w.out.global = null;
    w.out.template = null;
    const first = await runWatch(CONFIG, w.deps, {}, T0);
    expect(first.findings).toEqual([]);
    expect(first.state.settings).toEqual({});
    w.out.global = globalBytes();
    const second = await runWatch(CONFIG, w.deps, first.state, T0 + MINUTE);
    expect(second.findings).toContain(
      `A setting changed: admin, from (not there) to ${GLOBAL.admin}.`
    );
    expect(second.findings).toHaveLength(10);
  });

  test("an account at the settings' address that Bench's program doesn't own is no settings: every one of them is said as gone", async () => {
    const t = await watched();
    const real = t.deps.rpc;
    t.deps.rpc = async (method, params) => {
      const result = (await real(method, params)) as {
        value?: ({ owner: string } | null)[];
      };
      if (method === "getMultipleAccounts" && result.value?.[1])
        result.value[1].owner = testAddress(94);
      return result;
    };
    const said = await t.run();
    expect(said).toContain(
      `A setting changed: admin, from ${GLOBAL.admin} to (not there).`
    );
    expect(said).toHaveLength(10);
    expect(t.state().settings).not.toHaveProperty("admin");
  });

  test("the multisig: a new transaction, another threshold, other members, a config authority", async () => {
    const t = await watched();
    t.out.multisig = multisigBytes({
      threshold: 2,
      transactions: 8n,
      members: MEMBERS,
    });
    expect(await t.run()).toEqual([
      "The multisig has a new transaction: it has had 8, and had 7.",
    ]);
    const others = [MEMBERS[0], MEMBERS[1], testAddress(92)];
    t.out.multisig = multisigBytes({
      threshold: 1,
      transactions: 8n,
      members: others,
      configAuthority: testAddress(93),
    });
    expect(await t.run()).toEqual([
      "The multisig's threshold changed: from 2 to 1.",
      `The multisig's members changed: from ${[...MEMBERS].sort().join(", ")} to ${[...others].sort().join(", ")}.`,
      `The multisig's config authority changed: from 11111111111111111111111111111111 to ${testAddress(93)}.`,
    ]);
  });

  test("an account that is another program's is no reading: nothing is said of its content, and what was read stays", async () => {
    const t = await watched();
    // The multisig's address answers with an account the Squads program doesn't own.
    const real = t.deps.rpc;
    t.deps.rpc = async (method, params) => {
      const result = (await real(method, params)) as {
        value?: ({ owner: string } | null)[];
      };
      if (method === "getMultipleAccounts" && result.value?.[3])
        result.value[3].owner = testAddress(94);
      return result;
    };
    const before = t.state().multisig;
    for (let i = 1; i < FAILING_AFTER; i++) expect(await t.run()).toEqual([]);
    expect(await t.run()).toEqual([
      "The watcher couldn't read Bench's program, settings and multisig 5 times in a row: what it watches there isn't watched until it can.",
    ]);
    expect(t.state().multisig).toEqual(before);
  });
});

describe("pulls and pull-key changes Bench didn't send", () => {
  test("the accounts there at the first reading are kept, and say nothing", async () => {
    const w = world();
    w.out.pullKeys.set(KEYS_A, pullKeysBytes(OWNER, 0n));
    w.transact(KEYS_A, "sig-old", REGISTER_PULL_KEY_DISCRIMINATOR, [OWNER]);
    const { state, findings } = await runWatch(CONFIG, w.deps, {}, T0);
    expect(findings).toEqual([]);
    expect(Object.keys(state.pullKeys ?? {})).toEqual([KEYS_A]);
    // Nothing of an account was looked into: only the list was read.
    expect(w.out.asked).not.toContain("getSignaturesForAddress");
  });

  test("a pull, a registration or a replacement without Bench's payer among its signers is said; with it, it isn't", async () => {
    const t = await watched();
    // A member registers a key through Bench: the payer signs.
    t.out.pullKeys.set(KEYS_A, pullKeysBytes(OWNER, 0n));
    t.transact(KEYS_A, "sig-1", REGISTER_PULL_KEY_DISCRIMINATOR, [
      OWNER,
      PAYER,
    ]);
    expect(await t.run()).toEqual([]);
    expect(t.state().pullSeen).toEqual({ [KEYS_A]: "sig-1" });
    // A pull through Bench.
    t.out.pullKeys.set(KEYS_A, pullKeysBytes(OWNER, 1n));
    t.transact(KEYS_A, "sig-2", DLMM_WITHDRAW_ALL_DISCRIMINATOR, [
      OWNER,
      PAYER,
    ]);
    expect(await t.run()).toEqual([]);
    // A pull the owner's key sent on its own, and a replacement started the same way.
    t.out.pullKeys.set(KEYS_A, pullKeysBytes(OWNER, 3n));
    t.transact(KEYS_A, "sig-3", DLMM_WITHDRAW_ALL_DISCRIMINATOR, [OWNER]);
    t.transact(KEYS_A, "sig-4", START_PULL_KEY_RECOVERY_DISCRIMINATOR, [
      OWNER,
      testAddress(95),
    ]);
    expect(await t.run()).toEqual([
      `Not sent by Bench: a pull for the pull-key account ${KEYS_A}, in a transaction Bench's payer didn't sign: sig-3.`,
      `Not sent by Bench: a pull key's replacement started for the pull-key account ${KEYS_A}, in a transaction Bench's payer didn't sign: sig-4.`,
    ]);
    // Said once: the account is as it was read, and its transactions were looked at.
    t.out.asked.length = 0;
    expect(await t.run()).toEqual([]);
    expect(t.out.asked).not.toContain("getSignaturesForAddress");
    // The account changes again, through Bench: only the new transaction is read, and the two said before aren't said again.
    t.out.pullKeys.set(KEYS_A, pullKeysBytes(OWNER, 4n));
    t.transact(KEYS_A, "sig-5", DLMM_WITHDRAW_ALL_DISCRIMINATOR, [
      OWNER,
      PAYER,
    ]);
    t.out.asked.length = 0;
    expect(await t.run()).toEqual([]);
    expect(
      t.out.asked.filter((question) => question === "getTransaction")
    ).toHaveLength(1);
  });

  test("a new account whose registration Bench didn't send is said too; other instructions and failed transactions aren't", async () => {
    const t = await watched();
    t.out.pullKeys.set(KEYS_B, pullKeysBytes(OWNER, 0n));
    t.transact(KEYS_B, "sig-a", PRESALE_DEPOSIT_DISCRIMINATOR, [OWNER]);
    t.transact(KEYS_B, "sig-b", REGISTER_PULL_KEY_DISCRIMINATOR, [OWNER], true);
    t.transact(KEYS_B, "sig-c", REGISTER_PULL_KEY_DISCRIMINATOR, [OWNER]);
    expect(await t.run()).toEqual([
      `Not sent by Bench: a pull key registered for the pull-key account ${KEYS_B}, in a transaction Bench's payer didn't sign: sig-c.`,
    ]);
  });

  test("where Bench's payer isn't known there is nothing to compare the signers with, and that is said", async () => {
    const w = world();
    w.out.global = null;
    const first = await runWatch(CONFIG, w.deps, {}, T0);
    w.out.pullKeys.set(KEYS_A, pullKeysBytes(OWNER, 0n));
    w.transact(KEYS_A, "sig-1", REGISTER_PULL_KEY_DISCRIMINATOR, [
      OWNER,
      PAYER,
    ]);
    const second = await runWatch(CONFIG, w.deps, first.state, T0 + MINUTE);
    expect(second.findings).toEqual([
      `a pull key registered for the pull-key account ${KEYS_A}, and Bench's payer isn't known to compare its signers with: transaction sig-1.`,
    ]);
  });

  test("more accounts changing at once than a run looks into: the rest waits for the next run, and none is passed over", async () => {
    const t = await watched();
    const accounts = Array.from({ length: PULL_ACCOUNTS_A_RUN + 2 }, (_, i) =>
      testAddress(100 + i)
    );
    for (const [i, account] of accounts.entries()) {
      t.out.pullKeys.set(account, pullKeysBytes(OWNER, BigInt(i)));
      t.transact(account, `sig-${i}`, DLMM_WITHDRAW_ALL_DISCRIMINATOR, [OWNER]);
    }
    const first = await t.run();
    expect(first).toHaveLength(PULL_ACCOUNTS_A_RUN);
    const second = await t.run();
    expect(second).toHaveLength(2);
    expect(await t.run()).toEqual([]);
    expect(new Set([...first, ...second]).size).toBe(accounts.length);
  });

  test("a transaction the node lists and doesn't serve yet: the account is looked at again next run", async () => {
    const t = await watched();
    t.out.pullKeys.set(KEYS_A, pullKeysBytes(OWNER, 0n));
    t.out.signatures.set(KEYS_A, [{ signature: "sig-late", err: null }]);
    expect(await t.run()).toEqual([]);
    expect(t.state().pullKeys).toEqual({});
    expect(t.state().failing).toEqual({ pulls: 1 });
    t.transact(KEYS_A, "sig-late", DLMM_WITHDRAW_ALL_DISCRIMINATOR, [OWNER]);
    t.out.signatures.set(KEYS_A, [{ signature: "sig-late", err: null }]);
    expect(await t.run()).toHaveLength(1);
    expect(t.state().failing).toBeUndefined();
  });
});

describe("the domain", () => {
  test("a change is said once a second resolver sees it too; what only one resolver says isn't, and nothing is kept of it", async () => {
    const t = await watched();
    const before = JSON.stringify(t.state().domain);
    // One resolver alone answers with other name servers.
    t.out.dns[0].NS = dnsAnswer(
      2,
      "ns1.elsewhere.example.",
      "ns2.elsewhere.example."
    );
    expect(await t.run(DOMAIN_EVERY_MINUTES)).toEqual([]);
    expect(JSON.stringify(t.state().domain)).toBe(before);
    // Both do.
    t.out.dns[1].NS = t.out.dns[0].NS;
    expect(await t.run(DOMAIN_EVERY_MINUTES)).toEqual([
      "The domain's name servers changed: from adam.ns.cloudflare.com, zoe.ns.cloudflare.com to ns1.elsewhere.example, ns2.elsewhere.example.",
    ]);
    expect(await t.run(DOMAIN_EVERY_MINUTES)).toEqual([]);
  });

  test("the CAA records, DNSSEC, an address that isn't Cloudflare's, and no address at all", async () => {
    const t = await watched();
    const both = (change: (answers: (typeof t.out.dns)[0]) => void) =>
      t.out.dns.forEach(change);
    both((answers) => {
      answers.CAA = dnsAnswer(
        257,
        '0 issue "letsencrypt.org"',
        '0 issue "sectigo.com"'
      );
      answers.DS = dnsAnswer(43);
      answers.A = dnsAnswer(1, "104.21.5.7", "203.0.113.9");
    });
    expect(await t.run(DOMAIN_EVERY_MINUTES)).toEqual([
      "The domain's CAA records changed: from issue letsencrypt.org, issue pki.goog to issue letsencrypt.org, issue sectigo.com.",
      "The domain's answers are no longer signed and validated (DNSSEC): its DS record is gone, or resolvers don't validate it.",
      "The site answers from an address that isn't Cloudflare's: 203.0.113.9.",
    ]);
    both((answers) => {
      answers.A = dnsAnswer(1);
      answers.AAAA = dnsAnswer(28);
    });
    expect(await t.run(DOMAIN_EVERY_MINUTES)).toEqual([
      "The site's addresses are all Cloudflare's again.",
      "The domain has no address any more.",
    ]);
  });

  test("addresses that move within Cloudflare's ranges are no change", async () => {
    const t = await watched();
    t.out.dns[0].A = dnsAnswer(1, "104.21.99.99");
    t.out.dns[0].AAAA = dnsAnswer(28);
    t.out.asked.length = 0;
    expect(await t.run(DOMAIN_EVERY_MINUTES)).toEqual([]);
    // Not even the second resolver is asked.
    expect(t.out.asked.filter((q) => q.startsWith("dns 1"))).toEqual([]);
  });
});

describe("certificates", () => {
  test("one from an authority the CAA records name is kept for the weekly mail; one from another is said", async () => {
    const t = await watched();
    t.out.issuances.push(
      issuance(11, ["pki.goog"], "Google Trust Services"),
      issuance(12, ["sectigo.com", "comodoca.com"], "Sectigo"),
      issuance(13, ["letsencrypt.org"])
    );
    expect(await t.run(CERTIFICATES_EVERY_MINUTES)).toEqual([
      "A certificate for bench.example, www.bench.example was issued by Sectigo, which the domain's CAA records don't name (valid from 2026-12-01T00:00:00Z).",
    ]);
    // Three issuances, two to a page: all were read.
    expect(t.state().certificates).toEqual({
      after: "13",
      expected: ["Google Trust Services", "Let's Encrypt"],
    });
    expect(await t.run(CERTIFICATES_EVERY_MINUTES)).toEqual([]);
  });

  test("while the domain has no CAA records nothing says who may issue: every new certificate is said, and none counts as expected", async () => {
    const w = world();
    w.out.dns.forEach((answers) => {
      answers.CAA = dnsAnswer(257);
    });
    let { state } = await runWatch(CONFIG, w.deps, {}, T0);
    expect(state.domain?.caa).toEqual([]);
    w.out.issuances.push(issuance(11, ["letsencrypt.org"]));
    const next = await runWatch(
      CONFIG,
      w.deps,
      state,
      T0 + CERTIFICATES_EVERY_MINUTES * MINUTE
    );
    state = next.state;
    expect(next.findings).toEqual([
      "A certificate for bench.example, www.bench.example was issued by Let's Encrypt (valid from 2026-12-01T00:00:00Z). The domain has no CAA records, so nothing says who may issue for it: every new certificate is said until it has.",
    ]);
    expect(state.certificates).toEqual({ after: "11", expected: [] });
  });

  test("the log is read every thirty minutes, not in between", async () => {
    const t = await watched();
    t.out.issuances.push(issuance(11, ["sectigo.com"], "Sectigo"));
    expect(await t.run(CERTIFICATES_EVERY_MINUTES - 1)).toEqual([]);
    expect(await t.run(1)).toHaveLength(1);
  });
});

describe("the site", () => {
  test("a new build is said, with the old one's id and the new one's", async () => {
    const t = await watched();
    t.out.page = pageOf("build-two-7654321");
    expect(await t.run()).toEqual([
      "The site was deployed anew: its build was build-one-1234567, and is now build-two-7654321.",
    ]);
    expect(await t.run()).toEqual([]);
  });

  test("a site that doesn't answer, or answers without a build, is said at the fifth minute in a row, and again when it is back", async () => {
    const t = await watched();
    for (const broken of [
      { status: 502, text: "Bad gateway" },
      { status: 200, text: "<html>maintenance</html>" },
      // An error's page is no page of the site, whatever build it names.
      { ...pageOf("build-of-an-error-page"), status: 503 },
    ]) {
      t.out.page = broken;
      for (let i = 1; i < FAILING_AFTER; i++) expect(await t.run()).toEqual([]);
      expect(await t.run()).toEqual([
        "The watcher couldn't read the site 5 times in a row: what it watches there isn't watched until it can.",
      ]);
      // Said once, however long it lasts.
      expect(await t.run()).toEqual([]);
      expect(t.state().site).toEqual({ build: "build-one-1234567" });
      t.out.page = pageOf("build-one-1234567");
      expect(await t.run()).toEqual(["The watcher reads the site again."]);
      expect(t.state().failing).toBeUndefined();
    }
  });
});

describe("a reading that fails", () => {
  test("a node that doesn't answer: nothing is concluded, what was read is kept, and no error's text is said", async () => {
    const t = await watched();
    const before = t.state();
    t.out.down.add("rpc");
    const said: string[] = [];
    for (let i = 0; i < FAILING_AFTER; i++) said.push(...(await t.run()));
    expect(said).toEqual([
      "The watcher couldn't read Bench's program, settings and multisig 5 times in a row: what it watches there isn't watched until it can.",
      "The watcher couldn't read the members' pull-key accounts 5 times in a row: what it watches there isn't watched until it can.",
    ]);
    expect(said.join("\n")).not.toContain("secret");
    expect(t.state().program).toEqual(before.program);
    expect(t.state().failing).toEqual({ chain: 5, pulls: 5 });
    // A change made meanwhile is said when the node is back.
    t.out.program = programDataBytes(300n, VAULT);
    t.out.down.clear();
    expect(await t.run()).toEqual([
      "Bench's program was deployed anew: its last deploy was in slot 100, and is now in slot 300.",
      "The watcher reads Bench's program, settings and multisig again.",
      "The watcher reads the members' pull-key accounts again.",
    ]);
  });

  test("the state a run is given is left as it was: what it read is in the state it returns", async () => {
    const t = await watched();
    const given = t.state();
    const before = structuredClone(given);
    t.out.program = programDataBytes(400n, VAULT);
    t.out.page = pageOf("build-two-7654321");
    t.out.down.add("dns");
    const { state, findings } = await runWatch(
      CONFIG,
      t.deps,
      given,
      T0 + DOMAIN_EVERY_MINUTES * MINUTE
    );
    expect(findings).toHaveLength(2);
    expect(given).toEqual(before);
    expect(state.program?.deploySlot).toBe("400");
    expect(state.failing).toEqual({ domain: 1 });
  });

  test("one reading failing leaves the others running", async () => {
    const t = await watched();
    t.out.down.add("page");
    t.out.program = programDataBytes(400n, VAULT);
    expect(await t.run()).toEqual([
      "Bench's program was deployed anew: its last deploy was in slot 100, and is now in slot 400.",
    ]);
  });
});

describe("the weekly mail", () => {
  test("says what the watcher sees now, and what it can't read at the moment", async () => {
    const t = await watched();
    t.out.pullKeys.set(KEYS_A, pullKeysBytes(OWNER, 0n));
    t.transact(KEYS_A, "sig-1", REGISTER_PULL_KEY_DISCRIMINATOR, [
      OWNER,
      PAYER,
    ]);
    t.out.issuances.push(issuance(11, ["pki.goog"], "Google Trust Services"));
    await t.run(CERTIFICATES_EVERY_MINUTES);
    const lines = weeklyLines(CONFIG, t.state());
    expect(lines[0]).toBe("Bench's watcher is running. What it sees now:");
    expect(lines).toContain(
      `Program ${CONFIG.program}: last deployed in slot 100; upgrade authority ${VAULT}.`
    );
    expect(lines).toContain(
      `Multisig ${CONFIG.multisig}: 2 of 3, 7 transactions so far.`
    );
    expect(lines).toContain("Pull-key accounts watched: 1.");
    expect(lines).toContain(
      "Domain bench.example: name servers adam.ns.cloudflare.com, zoe.ns.cloudflare.com; CAA issue letsencrypt.org, issue pki.goog; DNSSEC validated; addresses outside Cloudflare: none."
    );
    expect(lines).toContain(
      "Certificates issued since the last weekly mail, by authorities the CAA records name: Google Trust Services."
    );
    expect(lines).toContain("Site build: build-one-1234567.");
    const settings = lines.find((line) => line.startsWith("Settings: "))!;
    expect(settings).toContain(`admin ${GLOBAL.admin}; `);
    // Bench's config on DLMM Pro too: every new pool is created through it.
    expect(settings).toContain(
      `launches open no; template frozen no; DLMM Pro config ${POOL_CONFIG}.`
    );
    // Watched, and not listed every week: the template's values and the bytes no field names.
    expect(settings).not.toContain("template's ");
    expect(settings).not.toContain("reserved");
    expect(lines.join("\n")).not.toContain("NOT read");
    expect(lines.at(-1)).toBe(
      "This mail comes every Monday at 08:00 UTC. A week without it means the watcher has stopped."
    );
    // With a reading down, and before anything was read.
    t.out.down.add("page");
    await t.run();
    expect(weeklyLines(CONFIG, t.state())).toContain(
      "NOT read at the moment: the site (1 runs)."
    );
    const empty = weeklyLines(CONFIG, {}).join("\n");
    expect(empty).toContain("last deployed in slot (not read)");
    expect(empty).toContain("DNSSEC (not read)");
  });
});
