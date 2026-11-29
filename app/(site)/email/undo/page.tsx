import { EmailUndoView } from "@/app/components/site/email-undo-view";

export const metadata = { title: "Change your address back" };

/**
 * Where the mail to a replaced address links to (mailer.ts: emailUndoUrl):
 * it changes the member's address back, for 7 days after the change, and
 * signs every device out (app/lib/passkeys/email-undo.ts). Signed out too.
 */
export default function EmailUndoPage() {
  return <EmailUndoView />;
}
