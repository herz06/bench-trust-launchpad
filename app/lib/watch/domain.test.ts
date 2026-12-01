import { describe, expect, test } from "bun:test";
import {
  buildIdOf,
  caaIssuers,
  caaRecord,
  CLOUDFLARE_IPV4,
  CLOUDFLARE_IPV6,
  domainFacts,
  hostName,
  isCloudflareAddress,
  issuedWithinCaa,
  issuerName,
  recordsOf,
  type DnsAnswer,
} from "./domain";

const answer = (type: number, ...data: string[]): DnsAnswer => ({
  Status: 0,
  AD: true,
  Answer: data.map((text) => ({ type, data: text })),
});

describe("whether an address is Cloudflare's", () => {
  test("the ranges are the ones Cloudflare publishes", () => {
    expect(CLOUDFLARE_IPV4).toHaveLength(15);
    expect(CLOUDFLARE_IPV6).toHaveLength(7);
  });

  test("inside a range from its first address to its last, and not a step outside", () => {
    for (const [address, inside] of [
      // 104.16.0.0/13 runs to 104.23.255.255; 104.24.0.0/14 to 104.27.255.255.
      ["104.16.0.0", true],
      ["104.23.255.255", true],
      ["104.24.0.0", true],
      ["104.27.255.255", true],
      ["104.28.0.0", false],
      ["104.15.255.255", false],
      // 173.245.48.0/20 runs to 173.245.63.255.
      ["173.245.48.0", true],
      ["173.245.63.255", true],
      ["173.245.64.0", false],
      ["173.245.47.255", false],
      // 131.0.72.0/22 runs to 131.0.75.255.
      ["131.0.75.255", true],
      ["131.0.76.0", false],
      ["162.159.255.255", true],
      ["162.160.0.0", false],
      ["8.8.8.8", false],
      ["0.0.0.0", false],
      // 2606:4700::/32.
      ["2606:4700::", true],
      ["2606:4700:3030::6815:1", true],
      ["2606:4700:ffff:ffff:ffff:ffff:ffff:ffff", true],
      ["2606:4701::", false],
      ["2606:46ff:ffff:ffff:ffff:ffff:ffff:ffff", false],
      // 2a06:98c0::/29 runs to 2a06:98c7:ffff:…
      ["2a06:98c0::1", true],
      ["2a06:98c7:ffff:ffff:ffff:ffff:ffff:ffff", true],
      ["2a06:98c8::", false],
      ["2A06:98C1:0:0:0:0:0:1", true],
      ["2001:4860:4860::8888", false],
      ["::1", false],
    ] as const)
      expect([address, isCloudflareAddress(address)]).toEqual([
        address,
        inside,
      ]);
  });

  test("what is no address is nobody's", () => {
    for (const text of [
      "",
      "cloudflare.com",
      "104.16.0",
      "104.16.0.0.1",
      "104.16.0.256",
      "104.16.0.-1",
      "2606:4700",
      "2606:4700:::1",
      "2606:4700::1::2",
      "2606:4700:1:2:3:4:5:6:7",
      "2606:4700::g",
      "::ffff:104.16.0.1",
    ])
      expect([text, isCloudflareAddress(text)]).toEqual([text, false]);
  });
});

describe("a resolver's answers", () => {
  test("the records of the type asked for, sorted; none where there are none; null where the resolver didn't answer", () => {
    expect(
      recordsOf(
        {
          Status: 0,
          Answer: [
            { type: 2, data: "zoe.ns.cloudflare.com." },
            { type: 5, data: "alias.example." },
            { type: 2, data: "adam.ns.cloudflare.com." },
          ],
        },
        "NS"
      )
    ).toEqual(["adam.ns.cloudflare.com.", "zoe.ns.cloudflare.com."]);
    expect(recordsOf({ Status: 0 }, "CAA")).toEqual([]);
    // No such name is an answer too.
    expect(recordsOf({ Status: 3 }, "A")).toEqual([]);
    // A resolver that failed (SERVFAIL, refused, or nothing readable) isn't.
    for (const failed of [{ Status: 2 }, { Status: 5 }, {}] as DnsAnswer[])
      expect(recordsOf(failed, "NS")).toBeNull();
    expect(hostName(" Adam.NS.Cloudflare.com. ")).toBe(
      "adam.ns.cloudflare.com"
    );
  });

  test("a CAA record as it is compared, from either form a resolver gives", () => {
    expect(caaRecord('0 issue "letsencrypt.org"')).toBe(
      "issue letsencrypt.org"
    );
    expect(caaRecord('0 issuewild "pki.goog; cansignhttpexchanges=yes"')).toBe(
      "issuewild pki.goog; cansignhttpexchanges=yes"
    );
    expect(caaRecord('128 IODEF "mailto:someone@example.com"')).toBe(
      "iodef mailto:someone@example.com"
    );
    expect(caaRecord("0 issue letsencrypt.org")).toBe("issue letsencrypt.org");
    // The wire's bytes: flags 0, a tag of 5 letters, then the value.
    const hex = [0, 5, ...Buffer.from("issueletsencrypt.org")]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(" ");
    expect(caaRecord(`\\# 22 ${hex}`)).toBe("issue letsencrypt.org");
    for (const text of ["", "letsencrypt.org", "\\# 2 00", "issue x"])
      expect([text, caaRecord(text)]).toEqual([text, null]);
  });

  test("the authorities the CAA records let issue, by their CAA names", () => {
    expect(
      caaIssuers([
        "iodef mailto:someone@example.com",
        "issue letsencrypt.org",
        "issue pki.goog; cansignhttpexchanges=yes",
        "issuewild letsencrypt.org",
        "issuewild digicert.com",
        // Nobody may issue wildcards: no name.
        "issuewild ;",
      ])
    ).toEqual(["digicert.com", "letsencrypt.org", "pki.goog"]);
    expect(caaIssuers([])).toEqual([]);
  });

  test("a domain's facts from five answers: name servers, CAA, DNSSEC, and the addresses that aren't Cloudflare's", () => {
    const answers = {
      ns: answer(2, "Zoe.ns.cloudflare.com.", "adam.ns.cloudflare.com."),
      caa: answer(257, '0 issue "letsencrypt.org"', '0 issue "pki.goog"'),
      ds: answer(43, "2371 13 2 32996839a6d808afe3eb4a795a0e6a7a"),
      a: answer(1, "104.21.5.7", "172.67.1.2"),
      aaaa: answer(28, "2606:4700:3030::6815:507"),
    };
    expect(domainFacts(answers)).toEqual({
      nameServers: ["adam.ns.cloudflare.com", "zoe.ns.cloudflare.com"],
      caa: ["issue letsencrypt.org", "issue pki.goog"],
      dnssec: true,
      outsideCloudflare: [],
      addresses: 3,
    });
    // An address of another host's, and DNSSEC lost either way.
    expect(
      domainFacts({ ...answers, a: answer(1, "104.21.5.7", "203.0.113.9") })
        ?.outsideCloudflare
    ).toEqual(["203.0.113.9"]);
    expect(domainFacts({ ...answers, ds: answer(43) })?.dnssec).toBe(false);
    expect(
      domainFacts({ ...answers, ds: { ...answers.ds, AD: false } })?.dnssec
    ).toBe(false);
    // Half a reading is no reading.
    for (const key of ["ns", "caa", "ds", "a", "aaaa"] as const)
      expect(domainFacts({ ...answers, [key]: { Status: 2 } })).toBeNull();
  });
});

describe("certificates", () => {
  const issuance = (caa: string[] | undefined, friendly = "Let's Encrypt") => ({
    id: "1",
    dns_names: ["bench.example"],
    issuer: {
      friendly_name: friendly,
      name: "C=US, O=Example",
      caa_domains: caa,
    },
  });

  test("one from an authority the CAA records name is within them; one from another isn't, nor one that doesn't say", () => {
    const allowed = ["letsencrypt.org", "pki.goog"];
    expect(issuedWithinCaa(issuance(["letsencrypt.org"]), allowed)).toBe(true);
    expect(
      issuedWithinCaa(issuance(["Sectigo.com", "PKI.GOOG"]), allowed)
    ).toBe(true);
    expect(
      issuedWithinCaa(issuance(["sectigo.com", "comodoca.com"]), allowed)
    ).toBe(false);
    expect(issuedWithinCaa(issuance([]), allowed)).toBe(false);
    expect(issuedWithinCaa(issuance(undefined), allowed)).toBe(false);
    expect(issuedWithinCaa({ id: "2" }, allowed)).toBe(false);
    // Without any CAA record every authority may issue.
    expect(issuedWithinCaa(issuance(["sectigo.com"]), [])).toBe(true);
  });

  test("an issuer is named as the log names it", () => {
    expect(issuerName(issuance([]))).toBe("Let's Encrypt");
    expect(issuerName({ id: "1", issuer: { name: "C=US, O=Example" } })).toBe(
      "C=US, O=Example"
    );
    expect(issuerName({ id: "1" })).toBe("an unnamed issuer");
  });
});

describe("the site's build", () => {
  test("is the id Next writes into the data a page starts with, however it is quoted there", () => {
    expect(
      buildIdOf(
        '<script>self.__next_f.push([1,"0:{\\"P\\":null,\\"b\\":\\"kq3vX9_aB-12cDeFgHiJk\\",\\"c\\":[\\"\\"]"])</script>'
      )
    ).toBe("kq3vX9_aB-12cDeFgHiJk");
    expect(buildIdOf('{"P":null,"b":"development","c":[]}')).toBe(
      "development"
    );
    for (const page of [
      "",
      "<html><body>Bad gateway</body></html>",
      '{"b":"ab"}',
      '{"b":"with space in it"}',
      '{"build":"kq3vX9_aB-12cDeFgHiJk"}',
    ])
      expect([page, buildIdOf(page)]).toEqual([page, null]);
  });
});
