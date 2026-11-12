/**
 * The owner's holders as Bench answers them (GET /api/my-token/holders):
 * the token's holders, the largest first, each a token number or a bare
 * wallet, never a name, with whether they came through the trusted sale or
 * bought on the market. Who is behind a number is for the lists of people
 * to say (app/lib/people/join.ts). No server-only code.
 */

/** One holder: their party, how many tokens (base units, 6 decimals) and how they came by them; `via` is null where Bench couldn't tell. */
export type MyHolder = {
  party: { tt: number } | { wallet: string };
  amount: string;
  via: "trusted_sale" | "market" | null;
};

export type MyHolders = {
  /** Unix seconds, when Bench read them. */
  readAt: number;
  /** How many holders in all. */
  total: number;
  /** The largest first, 100 at the most. */
  holders: MyHolder[];
};

/** A request Bench refused or failed, with its code. */
export class MyHoldersError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(`The holders can't be read: ${code}`);
    this.name = "MyHoldersError";
  }
}

function holderOf(value: unknown): MyHolder | null {
  const row = value as Record<string, unknown> | null;
  if (
    !row ||
    typeof row.amount !== "string" ||
    !/^[0-9]{1,20}$/.test(row.amount)
  )
    return null;
  const party = row.party as Record<string, unknown> | null;
  const tt = party?.tt;
  const wallet = party?.wallet;
  const via = row.via;
  if (
    via !== "trusted_sale" &&
    via !== "market" &&
    via !== null &&
    via !== undefined
  )
    return null;
  if (typeof tt === "number" && Number.isSafeInteger(tt) && tt >= 0)
    return { party: { tt }, amount: row.amount, via: via ?? null };
  if (typeof wallet === "string" && wallet !== "")
    return { party: { wallet }, amount: row.amount, via: via ?? null };
  return null;
}

/** Asks Bench for the signed-in owner's holders; throws `MyHoldersError` for a refusal or an answer that can't be read. */
export async function fetchMyHolders(
  fetchImpl: (input: string, init: RequestInit) => Promise<Response> = (
    input,
    init
  ) => fetch(input, init)
): Promise<MyHolders> {
  let response;
  try {
    response = await fetchImpl("/api/my-token/holders", {
      method: "GET",
      cache: "no-store",
    });
  } catch {
    throw new MyHoldersError("request_failed", 0);
  }
  const body = (await response.json().catch(() => null)) as {
    readAt?: unknown;
    total?: unknown;
    holders?: unknown;
    error?: { code?: unknown };
  } | null;
  if (!response.ok)
    throw new MyHoldersError(
      typeof body?.error?.code === "string"
        ? body.error.code
        : "request_failed",
      response.status
    );
  if (
    typeof body?.readAt !== "number" ||
    typeof body.total !== "number" ||
    !Array.isArray(body.holders)
  )
    throw new MyHoldersError("request_failed", 0);
  const holders = body.holders.map(holderOf);
  if (holders.some((holder) => holder === null))
    throw new MyHoldersError("request_failed", 0);
  return {
    readAt: body.readAt,
    total: body.total,
    holders: holders as MyHolder[],
  };
}
