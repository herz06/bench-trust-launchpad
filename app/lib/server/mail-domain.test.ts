import { describe, expect, spyOn, test } from "bun:test";
import "./test-env";
import {
  createMailDomainCheck,
  domainOf,
  MAIL_DOMAIN_KEPT_MS,
  NO_MAIL_SERVER,
  refuseUnmailableAddress,
  serverMailDomainCheck,
  type MailDomainResolver,
} from "./mail-domain";

/**
 * Whether an address's domain takes mail (the verification round's N-06),
 * against a resolver the test scripts: no DNS is asked.
 */

/** A DNS error as node:dns gives it. */
const dnsError = (code: string) =>
  Object.assign(new Error(`queryMx ${code} made-up.example`), { code });

type Records = {
  mx?: { exchange: string; priority: number }[] | string;
  a?: string[] | string;
  aaaa?: string[] | string;
};

/** A resolver answering from `zone`, by domain; a string is the error code it throws; "hang" never answers. */
function resolver(zone: Record<string, Records>) {
  const asked: string[] = [];
  const answer = <T>(value: T | string | undefined, empty: T): Promise<T> => {
    if (value === "hang") return new Promise<T>(() => {});
    if (typeof value === "string") return Promise.reject(dnsError(value));
    return Promise.resolve(value ?? empty);
  };
  const of = (domain: string) =>
    zone[domain] ?? { mx: "ENOTFOUND", a: "ENOTFOUND", aaaa: "ENOTFOUND" };
  const dns: MailDomainResolver = {
    resolveMx: (domain) => {
      asked.push(`mx ${domain}`);
      return answer(of(domain).mx, []);
    },
    resolve4: (domain) => {
      asked.push(`a ${domain}`);
      return answer(of(domain).a, []);
    },
    resolve6: (domain) => {
      asked.push(`aaaa ${domain}`);
      return answer(of(domain).aaaa, []);
    },
  };
  return { dns, asked };
}

const ZONE: Record<string, Records> = {
  "mail.example": { mx: [{ exchange: "mx1.mail.example", priority: 10 }] },
  // RFC 7505's null MX: example.com says it takes no mail.
  "nomail.example": { mx: [{ exchange: ".", priority: 0 }], a: ["192.0.2.1"] },
  "empty-null.example": { mx: [{ exchange: "", priority: 0 }] },
  // No MX records: its own address takes mail.
  "implicit.example": { mx: "ENODATA", a: ["192.0.2.7"], aaaa: "ENODATA" },
  "implicit6.example": { mx: "ENODATA", a: "ENODATA", aaaa: ["2001:db8::7"] },
  // Neither MX nor an address.
  "bare.example": { mx: "ENODATA", a: "ENODATA", aaaa: "ENODATA" },
  // DNS failing, or slow.
  "broken.example": { mx: "ESERVFAIL" },
  "half.example": { mx: "ENODATA", a: "ETIMEOUT", aaaa: "ENODATA" },
  "slow.example": { mx: "hang" },
};

describe("an address's domain", () => {
  test("is what follows the last @, lowercase, without a final dot", () => {
    expect(domainOf("Someone@Mail.Example")).toBe("mail.example");
    expect(domainOf("a@b@mail.example.")).toBe("mail.example");
    expect(domainOf("no-at-sign")).toBeNull();
    expect(domainOf("@mail.example")).toBeNull();
    expect(domainOf("someone@")).toBeNull();
  });
});

describe("whether it takes mail", () => {
  test("MX records say so; the null MX says not; without MX, its own address does", async () => {
    const { dns } = resolver(ZONE);
    const check = createMailDomainCheck({ resolver: dns, timeoutMs: 50 });
    expect(await check("a@mail.example")).toBe("mail");
    expect(await check("a@nomail.example")).toBe("no_mail");
    expect(await check("a@empty-null.example")).toBe("no_mail");
    expect(await check("a@implicit.example")).toBe("mail");
    expect(await check("a@implicit6.example")).toBe("mail");
    expect(await check("a@bare.example")).toBe("no_mail");
    // A name that doesn't exist.
    expect(await check("a@made-up-nowhere.example")).toBe("no_mail");
  });

  test("DNS that fails or doesn't answer says nothing: the address is taken", async () => {
    const { dns } = resolver(ZONE);
    const check = createMailDomainCheck({ resolver: dns, timeoutMs: 20 });
    expect(await check("a@broken.example")).toBe("unknown");
    expect(await check("a@half.example")).toBe("unknown");
    const started = performance.now();
    expect(await check("a@slow.example")).toBe("unknown");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("what DNS said is kept for 10 minutes; what it didn't say is asked again", async () => {
    const { dns, asked } = resolver(ZONE);
    let time = 0;
    const check = createMailDomainCheck({
      resolver: dns,
      timeoutMs: 20,
      now: () => time,
    });
    await check("a@mail.example");
    await check("b@MAIL.example");
    expect(asked).toEqual(["mx mail.example"]);
    time += MAIL_DOMAIN_KEPT_MS;
    await check("c@mail.example");
    expect(asked).toEqual(["mx mail.example", "mx mail.example"]);
    await check("a@broken.example");
    await check("a@broken.example");
    expect(asked.filter((one) => one === "mx broken.example")).toHaveLength(2);
  });

  test("keeps at most so many domains: the oldest goes first", async () => {
    const { dns, asked } = resolver(ZONE);
    const check = createMailDomainCheck({
      resolver: dns,
      timeoutMs: 20,
      maxKept: 2,
    });
    await check("a@mail.example");
    await check("a@nomail.example");
    await check("a@implicit.example");
    await check("a@implicit.example");
    await check("a@mail.example");
    expect(asked.filter((one) => one === "mx mail.example")).toHaveLength(2);
    expect(asked.filter((one) => one === "mx implicit.example")).toHaveLength(
      1
    );
  });
});

describe("refusing an address whose domain has no mail server", () => {
  test("refuses with the caller's refusal for no mail; takes the rest, saying once that one couldn't be checked, without the address", async () => {
    const refusal = () => new Error(NO_MAIL_SERVER);
    const lines: string[] = [];
    const log = spyOn(console, "error").mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      await expect(
        refuseUnmailableAddress("a@x.example", async () => "no_mail", refusal)
      ).rejects.toThrow(NO_MAIL_SERVER);
      await refuseUnmailableAddress("a@x.example", async () => "mail", refusal);
      await refuseUnmailableAddress(
        "secret@private.example",
        async () => "unknown",
        refusal
      );
    } finally {
      log.mockRestore();
    }
    expect(lines).toEqual([
      "[mail-domain] an address's domain couldn't be checked",
    ]);
  });

  test("outside production nothing is asked: tests and dev machines use made-up domains", async () => {
    expect(
      await serverMailDomainCheck()("anyone@made-up-nowhere.example")
    ).toBe("mail");
  });
});
