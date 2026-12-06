import "server-only";
import { cookies } from "next/headers";
import { cache } from "react";
import { TERMS_VERSION } from "../onboarding/terms";
import { emailToConfirm } from "./account-settings";
import type { MePayload } from "../session/types";
import { isFounder, isNetworkMember } from "./network";
import { hasAcceptedTerms } from "./onboarding";
import { findSessionUser, getSessionUser, sessionCookieName } from "./session";
import { memberWallet } from "./wallets";

/** The columns of a member's row that the answer is built from. */
export type MeUser = {
  id: string;
  xUserId: string;
  xHandle: string;
  xName: string | null;
  xAvatarUrl: string | null;
  benchHandle: string | null;
  name: string | null;
  tokenNumber: number;
  onboardedAt: Date | null;
  /** When the member published their profile; null while it is private. Only whether it is set is sent. */
  profilePublishedAt: Date | null;
};

export type MeDependencies = {
  sessionUser(): Promise<MeUser | null>;
  memberWallet(userId: string): Promise<string | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** Whether the X account is a founder's (network.ts): only founders see the Map until it opens. */
  isFounder(xUserId: string): boolean;
  /** Whether the member accepted the terms as they stand now. */
  acceptedTerms(userId: string): Promise<boolean>;
  /** Whether the member has finished signing up with no address Bench proved (account-settings.ts). */
  emailToConfirm(userId: string): Promise<boolean>;
};

/**
 * What a member's own browser is told about them
 * (docs/connections-and-approvals.md, Opening tokens safely, Hidden wallets
 * rule 2). Written out field by field: the row also holds the wallet's
 * ciphertext, its lookup hash, the email and its codes, and whatever is added
 * later, and none of that may follow by accident.
 */
export function mePayloadOf(
  user: MeUser,
  extras: {
    wallet: string | null;
    network: boolean;
    founder: boolean;
    terms: boolean;
    emailToConfirm: boolean;
  }
): MePayload {
  return {
    handle: user.benchHandle ?? user.xHandle,
    wallet: extras.wallet,
    xHandle: user.xHandle,
    benchHandle: user.benchHandle,
    name: user.name ?? user.xName,
    avatarUrl: user.xAvatarUrl,
    tokenNumber: user.tokenNumber,
    network: extras.network,
    founder: extras.founder,
    onboarded: user.onboardedAt !== null,
    terms: extras.terms,
    emailToConfirm: extras.emailToConfirm,
    // Whether, not when: the time says nothing the page needs.
    published: user.profilePublishedAt !== null,
  };
}

/** The signed-in member, or null when nobody is signed in. */
export async function readMe(deps: MeDependencies): Promise<MePayload | null> {
  const user = await deps.sessionUser();
  if (!user) return null;
  const [wallet, network, terms, toConfirm] = await Promise.all([
    deps.memberWallet(user.id),
    deps.isNetworkMember({ xUserId: user.xUserId }),
    deps.acceptedTerms(user.id),
    deps.emailToConfirm(user.id),
  ]);
  return mePayloadOf(user, {
    wallet,
    network,
    founder: deps.isFounder(user.xUserId),
    terms,
    emailToConfirm: toConfirm,
  });
}

export const meDependencies: MeDependencies = {
  sessionUser: getSessionUser,
  memberWallet: (userId) => memberWallet(userId),
  isNetworkMember: (member) => isNetworkMember(member),
  isFounder: (xUserId) => isFounder(xUserId),
  acceptedTerms: (userId) => hasAcceptedTerms(userId, TERMS_VERSION),
  emailToConfirm: (userId) => emailToConfirm(userId),
};

/**
 * The member for the site's layout (app/(site)/layout.tsx), read once per
 * request. A page must still render when the database can't be reached, so a
 * failure counts as signed out here. The browser asks again (`GET /api/me`)
 * and loads the page anew if the answer is another one.
 */
export const loadMe = cache(async (): Promise<MePayload | null> => {
  // Outside the `try`: reading the request's cookies is also how Next learns
  // that a page is rendered per request, and it says so with an error of its
  // own, which must reach it.
  const token = (await cookies()).get(sessionCookieName())?.value;
  try {
    return await readMe({
      ...meDependencies,
      sessionUser: () => findSessionUser(token),
    });
  } catch (error) {
    // The kind only: an error's text can name what it failed on.
    const kind = error instanceof Error ? error.name : "unknown error";
    console.error(`[me] could not read the session: ${kind}`);
    return null;
  }
});
