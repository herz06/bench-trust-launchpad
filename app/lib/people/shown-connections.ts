import type { KnownPerson } from "../identity/types";
import type { People } from "./join";

/** How many of an owner's connections a page draws. */
export const CONNECTIONS_SHOWN = 5;

/**
 * How many plain images follow the `named` connections that are drawn: up
 * to `CONNECTIONS_SHOWN` images in all, and never more than the owner has
 * connections.
 */
export function shownDots(count: number, named: number): number {
  return Math.max(0, Math.min(CONNECTIONS_SHOWN, count) - named);
}

/**
 * An owner's connections as a page draws them: the viewer's own connections
 * among them by name, the others as plain dots, and how many more there are
 * than fit. Who the others are stays private, so not even their token
 * numbers show (docs/README__Bench.md, Trade). Null while the count isn't
 * known.
 */
export function shownConnections(input: {
  /** How many people the owner is connected with; null if Bench can't tell. */
  count: number | null;
  /** The token numbers of the viewer's connections who are connected to the owner. */
  mutual: readonly number[];
  people: People;
}): {
  /** Every one of the viewer's connections among them. */
  mutual: KnownPerson[];
  /** The ones drawn by name: the first few of `mutual`. */
  named: KnownPerson[];
  /** How many plain dots follow them. */
  dots: number;
  /** How many connections are neither named nor a dot. */
  more: number;
} | null {
  const { count, people } = input;
  if (count === null) return null;
  const mutual = input.mutual.flatMap((number) => {
    const person = people.get(number);
    return person ? [person] : [];
  });
  const named = mutual.slice(0, CONNECTIONS_SHOWN);
  const dots = shownDots(count, named.length);
  return {
    mutual,
    named,
    dots,
    more: Math.max(0, count - named.length - dots),
  };
}
