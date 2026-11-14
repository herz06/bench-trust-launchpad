import { TermsView } from "@/app/components/site/terms-view";

export const metadata = { title: "Terms of Service" };

/** Bench's terms, which the welcome links to: readable before they are accepted. */
export default function Page() {
  return <TermsView />;
}
