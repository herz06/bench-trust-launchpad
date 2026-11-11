import { AppShell } from "@/app/components/site/app-shell";
import { Building } from "@/app/components/site/building";

export const metadata = { title: "Profile" };

export default function Page() {
  return (
    <AppShell view="profile">
      <section role="tabpanel" aria-label="Profile">
        <Building what="The Profile page" />
      </section>
    </AppShell>
  );
}
