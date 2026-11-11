import type { KnownPerson } from "../identity/types";

/** The people a page may name, by token number. */
export type People = ReadonlyMap<number, KnownPerson>;

/**
 * The public profiles and the viewer's own people as one list by token
 * number. Where someone is in both, the viewer's own entry stands: it says
 * how they know them.
 */
export function joinPeople(
  everyone: readonly KnownPerson[],
  mine: readonly KnownPerson[]
): Map<number, KnownPerson> {
  const people = new Map<number, KnownPerson>();
  for (const person of everyone) people.set(person.tokenNumber, person);
  for (const person of mine) people.set(person.tokenNumber, person);
  return people;
}

/** The handle a person goes by on Bench: their Bench handle, or their X handle until they have one. */
export function handleOf(person: KnownPerson): string {
  return person.benchHandle ?? person.xHandle;
}

/**
 * A token as a page names it: "TT 5" for everyone, "TT 5 (@lena)" for whoever
 * may see who is behind it.
 */
export function tokenLabel(number: number, person?: KnownPerson): string {
  return person ? `TT ${number} (@${handleOf(person)})` : `TT ${number}`;
}
