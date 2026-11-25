import { SignInStepsView } from "@/app/components/site/sign-in-steps-view";

export const metadata = { title: "Sign in" };

/**
 * X sends the member back here (phase 1's callback path, registered with the
 * X app). The page finishes X's part in the browser, then asks for the
 * member's passkey, or a first one, before Bench opens the signing session
 * (app/lib/passkeys/sign-in-steps.ts); then it loads the page the member
 * started from, so that page is rendered for them from the start.
 */
export default function TurnkeyCallbackPage() {
  return <SignInStepsView />;
}
