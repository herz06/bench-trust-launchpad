import { ProfileView } from "@/app/components/site/profile-view";

export const metadata = { title: "Profile" };

/** The member's profile; `?tab=portfolio` opens it on My Portfolio (profile-view.tsx), where the header's Portfolio and a token page's way back lead. */
export default function Page() {
  return <ProfileView />;
}
