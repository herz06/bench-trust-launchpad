"use client";

import { useTokenHolders } from "@/app/lib/hooks/use-market";
import { shownOfTotal, topHolderRows } from "@/app/lib/market/top-holders";
import type { People } from "@/app/lib/people/join";
import { CopyAddress } from "./bench-ui";

/** The table's columns: what the row that stands for an empty list spans. */
const COLUMNS = 4;

/**
 * A live token's largest holders as the chain has them
 * (GET /api/market/tokens/<number>/holders), kept up to date: each with
 * its place, who it is, its share of the supply and its tokens. A holder
 * is a token number, with the person behind it where the viewer may see
 * them (`people`), or a bare wallet (app/lib/market/top-holders.ts). The
 * table alone: whoever puts it on a page gives it its heading.
 */
export function TopHoldersList({
  number,
  people,
}: {
  number: number;
  people: People;
}) {
  const { list, error } = useTokenHolders(number);
  const rows = list ? topHolderRows(list.holders, people) : null;
  const note = list ? shownOfTotal(list) : null;
  return (
    <>
      <div className="tablewrap">
        <table className="trades top-holders">
          <thead>
            <tr>
              <th>#</th>
              <th>Holder</th>
              <th>Share</th>
              <th>Tokens</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((row) => (
              <tr key={row.key}>
                <td className="num top-rank">{row.rank}</td>
                <td>
                  {"wallet" in row.holder ? (
                    <CopyAddress address={row.holder.wallet} label="Wallet" />
                  ) : (
                    <span className="num">{row.holder.label}</span>
                  )}
                </td>
                <td className="num">{row.share}</td>
                <td className="num">{row.tokens}</td>
              </tr>
            ))}
            {(rows === null || rows.length === 0) && (
              <tr>
                <td
                  colSpan={COLUMNS}
                  style={{
                    textAlign: "center",
                    color: "var(--muted)",
                    padding: 28,
                  }}
                >
                  {rows
                    ? "No holders yet."
                    : error
                      ? "The holders can't be read right now. Trying again."
                      : "Loading…"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {note && <p className="note">{note}</p>}
    </>
  );
}
