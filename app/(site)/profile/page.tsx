import { ProfileView } from "@/app/components/site/profile-view";

export const metadata = { title: "Profile" };

/** The member's profile; `?tab=portfolio` opens it on My Portfolio, where a token page's way back leads. */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const { tab } = await searchParams;
  return <ProfileView tab={tab === "portfolio" ? "portfolio" : undefined} />;
}
