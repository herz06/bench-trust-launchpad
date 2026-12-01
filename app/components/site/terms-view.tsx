import type { ReactNode } from "react";
import {
  TERMS,
  TERMS_ARE_A_DRAFT,
  TERMS_INTRO,
  TERMS_UPDATED,
} from "@/app/lib/onboarding/terms";
import { SECURITY_CONTACT } from "@/app/lib/security-contact";
import { ContactLink, LegalPage, List, Section, TextLink } from "./legal-page";

/** How the terms name the way to reach Bench: what `ContactLink` shows. */
const CONTACT_WORDS = "@benchdotmarkets on X";

/** The terms' name for the privacy policy. */
const PRIVACY_WORDS = "Privacy Policy";

/**
 * The words in the terms that the page shows as links. The text itself
 * stays plain (app/lib/onboarding/terms.ts: its version is the hash of its
 * words), so the page finds them: the privacy policy, how to reach Bench,
 * and where to report a security weakness (app/lib/security-contact.ts).
 */
const LINKED_WORDS = [PRIVACY_WORDS, CONTACT_WORDS, SECURITY_CONTACT];

/** `text` in pieces: plain words, and each of the linked words by itself. */
function pieces(text: string): string[] {
  let parts = [text];
  for (const words of LINKED_WORDS)
    parts = parts.flatMap((part) =>
      LINKED_WORDS.includes(part)
        ? [part]
        : part
            .split(words)
            .flatMap((rest, index) => (index === 0 ? [rest] : [words, rest]))
    );
  return parts.filter((part) => part !== "");
}

function linked(text: string): ReactNode[] {
  return pieces(text).map((part, index) => {
    if (part === PRIVACY_WORDS)
      return (
        <TextLink key={index} href="/privacy">
          {part}
        </TextLink>
      );
    if (part === SECURITY_CONTACT)
      return (
        <TextLink key={index} href={`mailto:${SECURITY_CONTACT}`}>
          {part}
        </TextLink>
      );
    if (part === CONTACT_WORDS) return <ContactLink key={index} />;
    return part;
  });
}

/**
 * The terms as a member accepts them (app/lib/onboarding/terms.ts), on a
 * page of their own, laid out as the privacy policy is (legal-page.tsx): the
 * welcome links here (sign-up-gates.tsx), and the page is left out of the
 * sign-up's gates, so it can be read first. The sections are numbered here,
 * in the order the text has them.
 */
export function TermsView() {
  return (
    <LegalPage
      title="Terms of Service"
      updated={TERMS_UPDATED}
      intro={
        <>
          {TERMS_ARE_A_DRAFT &&
            "A draft, until Bench's terms are final: you will be asked again when they are. "}
          {TERMS_INTRO}
        </>
      }
    >
      {TERMS.map((section, index) => (
        <Section
          key={section.heading}
          title={`${index + 1}. ${section.heading}`}
        >
          {section.blocks.map((block, at) =>
            typeof block === "string" ? (
              <p key={at}>{linked(block)}</p>
            ) : (
              <List key={at}>
                {block.list.map((point) => (
                  <li key={point}>{linked(point)}</li>
                ))}
              </List>
            )
          )}
        </Section>
      ))}
    </LegalPage>
  );
}
