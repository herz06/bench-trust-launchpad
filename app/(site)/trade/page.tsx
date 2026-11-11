import { AppShell } from "@/app/components/site/app-shell";
import { Building } from "@/app/components/site/building";

export const metadata = { title: "Trade" };

export default function Page() {
  return (
    <AppShell view="trade">
      <section role="tabpanel" aria-label="Trade">
        <Building what="The Trade page" />
      </section>
    </AppShell>
  );
}
