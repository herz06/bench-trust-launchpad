import { TERMS, TERMS_ARE_A_DRAFT } from "@/app/lib/onboarding/terms";
import { AppShell } from "./app-shell";

/**
 * The terms as a member accepts them (app/lib/onboarding/terms.ts), on a
 * page of their own: the welcome links here (sign-up-gates.tsx), and the
 * page is left out of the sign-up's gates, so it can be read first.
 */
export function TermsView() {
  return (
    <AppShell view="terms">
      <article className="terms">
        <h1>Terms of Service</h1>
        {TERMS_ARE_A_DRAFT && (
          <p className="note">
            A short draft, until Bench&apos;s terms are final. You will be asked
            again when they are.
          </p>
        )}
        {TERMS.map((section) => (
          <section key={section.heading}>
            <h2>{section.heading}</h2>
            <p>{section.text}</p>
          </section>
        ))}
      </article>
    </AppShell>
  );
}
