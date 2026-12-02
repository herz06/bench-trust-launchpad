"use client";

import { useMemo } from "react";
import useSWR from "swr";
import { fetchMyPeople, fetchPublicPeople } from "../people/client";
import { joinPeople, type People } from "../people/join";
import { useSession } from "../session/session";

/** The public profiles change rarely: a publication, or a first pull. */
const PUBLIC_PEOPLE_REFRESH_MS = 60_000;
/** A member's own people change when a connection is made. */
const MY_PEOPLE_REFRESH_MS = 30_000;

const NOBODY: Readonly<Record<string, number[]>> = {};

/**
 * Who this viewer may see behind the tokens, kept up to date: the public
 * profiles, and for a signed-in member their own people besides. An answer
 * that is about another member than the one signed in is dropped, so one
 * member's people can never show on another's page.
 */
export function usePeople(): {
  people: People;
  /** The numbers of the tokens whose owner's profile everyone may see. */
  publicNumbers: ReadonlySet<number>;
  /** By token number: the numbers of the viewer's connections connected to its owner. */
  mutual: Readonly<Record<string, number[]>>;
  /** By token number: the numbers of the public profiles connected to its owner (2026-12-02). */
  publicConnected: Readonly<Record<string, number[]>>;
  /**
   * Whether the signed-in viewer's own list has come (true for nobody
   * signed in): until it has, a page can't tell the viewer's connections
   * from strangers, and must not say which they are.
   */
  mineLoaded: boolean;
} {
  const { me } = useSession();
  const viewer = me?.tokenNumber ?? null;
  const everyone = useSWR(
    ["people", "public"] as const,
    () => fetchPublicPeople(),
    { refreshInterval: PUBLIC_PEOPLE_REFRESH_MS }
  );
  const mine = useSWR(
    viewer === null ? null : (["people", "me", viewer] as const),
    () => fetchMyPeople(),
    { refreshInterval: MY_PEOPLE_REFRESH_MS }
  );
  const own =
    mine.data && viewer !== null && mine.data.viewer === viewer
      ? mine.data
      : null;
  const publicPeople = everyone.data?.people;
  const mineLoaded = viewer === null || own !== null;
  return useMemo(
    () => ({
      people: joinPeople(publicPeople ?? [], own?.people ?? []),
      publicNumbers: new Set(
        (publicPeople ?? []).map((person) => person.tokenNumber)
      ),
      mutual: own?.mutual ?? NOBODY,
      publicConnected: everyone.data?.connected ?? NOBODY,
      mineLoaded,
    }),
    [publicPeople, everyone.data?.connected, own, mineLoaded]
  );
}
