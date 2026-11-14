import type { Metadata } from "next";
import {
  ContactLink,
  LegalPage,
  List,
  Section,
  Strong,
  TextLink,
} from "@/app/components/site/legal-page";

export const metadata: Metadata = { title: "Privacy Policy" };

/**
 * Bench's privacy policy: phase 1's, its text as it was there
 * (Bench-games/frontend_demo, apps/frontend/src/app/privacy/page.tsx; the
 * user, 2026-11-14). The footer links here; the sign-up's gates leave it
 * out, so it can be read before the terms are accepted.
 */
export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy Policy"
      updated="2 November 2026"
      intro={
        <>
          This policy explains how Opportunity Markets Inc. (&ldquo;we&rdquo;,
          &ldquo;us&rdquo;), the company behind Bench, collects and uses
          personal data when you use the Bench website and app (the
          &ldquo;Service&rdquo;), and the choices you have. We are the
          controller of this data.
        </>
      }
    >
      <Section title="1. Data we collect">
        <List>
          <li>
            <Strong>From your X account:</Strong> when you sign in, your X user
            ID, handle, display name and profile picture. We use X&apos;s access
            token once to read your profile and don&apos;t store it, and we
            never see your X password.
          </li>
          <li>
            <Strong>What you give us:</Strong> your name, Bench handle and email
            address. We store a hashed, short-lived code while confirming your
            email, not the code itself.
          </li>
          <li>
            <Strong>Your network:</Strong> the invites you send and receive,
            your connections and when they happened.
          </li>
          <li>
            <Strong>People who are invited:</Strong> if a member invites you, we
            store your public X user ID, handle, name and picture so that the
            invite is waiting if you join, even if you haven&apos;t signed up.
          </li>
          <li>
            <Strong>Access attempts:</Strong> if you sign in without an invite,
            we store your X profile details and how often and when you tried.
          </li>
          <li>
            <Strong>Your wallet:</Strong> we create a Solana wallet for each
            member through Turnkey, in preparation for future features, and
            store its public address and Turnkey identifiers in encrypted form.
            We don&apos;t store its private keys. These details aren&apos;t
            shown in the Service, and the wallet isn&apos;t in use yet.
          </li>
          <li>
            <Strong>Account and technical data:</Strong> an internal account
            number, sign-in times, session records and the IP address and
            request information our hosting provider processes when you connect.
          </li>
        </List>
      </Section>

      <Section title="2. How we use data, and why">
        <List>
          <li>
            <Strong>To provide the Service</Strong>, including sign-in,
            profiles, invites, connections, confirming your email and sending
            invitation notices (performance of our contract with you).
          </li>
          <li>
            <Strong>To prepare and later provide wallet features</Strong>{" "}
            (performance of our contract with you, and our legitimate interest
            in building the product).
          </li>
          <li>
            <Strong>To run the invite system</Strong>, including holding invites
            for people not yet on Bench and understanding who has asked to join
            (our legitimate interests).
          </li>
          <li>
            <Strong>To keep the Service secure</Strong>, prevent abuse and
            enforce our <TextLink href="/terms">Terms of Service</TextLink> (our
            legitimate interests).
          </li>
          <li>
            <Strong>To comply with the law</Strong> and respond to lawful
            requests (legal obligation).
          </li>
        </List>
        <p>
          We don&apos;t sell your personal data, use it for advertising, or make
          decisions about you by automated means that have legal or similarly
          significant effects.
        </p>
      </Section>

      <Section title="3. What other people can see">
        <p>
          Members you connect with, and people you invite, can see your Bench
          handle, X handle and profile picture. If you invite someone, you see
          only the X name and handle of that person, and not whether they are on
          Bench. An invitation email doesn&apos;t name the sender. Your email
          address and wallet details aren&apos;t shown to other members.
        </p>
      </Section>

      <Section title="4. Who we share data with">
        <p>
          We share data with service providers who help us run the Service, only
          as needed for that purpose:
        </p>
        <List>
          <li>
            <Strong>Turnkey</Strong>, for X sign-in and wallet infrastructure;
          </li>
          <li>
            <Strong>X</Strong>, for sign-in;
          </li>
          <li>
            <Strong>twitterapi.io</Strong>, to look up public X profiles when
            members search for people to invite;
          </li>
          <li>
            <Strong>Resend</Strong>, to send email;
          </li>
          <li>
            <Strong>Railway</Strong>, for hosting and our database;
          </li>
          <li>
            <Strong>Sentry</Strong>, to receive reports when something breaks,
            with names, emails, tokens and account details removed before they
            are sent;
          </li>
          <li>
            <Strong>Google Fonts</Strong>, which delivers our typefaces, so your
            browser shares your IP address with Google when loading a page.
          </li>
        </List>
        <p>
          We may also disclose data if the law requires it, to protect rights
          and safety, or as part of a merger, acquisition or sale of assets. If
          you follow a link to another service, such as X, Telegram or a booking
          page, its own privacy policy applies.
        </p>
      </Section>

      <Section title="5. Cookies">
        <p>
          We use only the cookies needed to run the Service: a session cookie
          that keeps you signed in for up to 30 days, and a temporary cookie
          that secures the sign-in with X and lasts up to 10 minutes. We
          don&apos;t use analytics or advertising cookies.
        </p>
      </Section>

      <Section title="6. How long we keep data">
        <p>
          We keep account data for as long as your account is open. Email codes
          expire after 10 minutes, and sessions after 30 days. We keep invites
          held for people not on Bench, and records of access attempts, for as
          long as they serve the invite system, and you can ask us to delete
          them. After a deletion request, we delete or anonymize your data
          unless we need to keep it to meet a legal obligation or to resolve a
          dispute.
        </p>
      </Section>

      <Section title="7. Your rights">
        <p>
          Depending on where you live, including in the EU, the UK and some US
          states such as California, you may have the right to:
        </p>
        <List>
          <li>access your personal data and receive a copy of it;</li>
          <li>correct data that is wrong;</li>
          <li>
            delete your data, including your account, invites and connections;
          </li>
          <li>
            object to or restrict how we use your data, and move it to another
            service;
          </li>
          <li>complain to your local data protection authority.</li>
        </List>
        <p>
          To exercise these rights, contact <ContactLink />. These requests
          apply even though invites and connections can&apos;t be undone within
          the product. We won&apos;t treat you differently for using them.
        </p>
      </Section>

      <Section title="8. International transfers">
        <p>
          Our service providers may process data in the United States and other
          countries outside your own, whose data protection laws may differ.
          Where the law requires it, we rely on appropriate safeguards for these
          transfers, such as standard contractual clauses.
        </p>
      </Section>

      <Section title="9. Security">
        <p>
          We use measures such as encrypted connections and hashed session
          tokens to protect your data, but no system is completely secure.
        </p>
      </Section>

      <Section title="10. Children">
        <p>
          Bench is for people aged 18 or over. We don&apos;t knowingly collect
          data from children.
        </p>
      </Section>

      <Section title="11. Changes to this policy">
        <p>
          We may update this policy. We&apos;ll change the date above and, for
          material changes, give reasonable notice in the Service or by email.
        </p>
      </Section>

      <Section title="12. Contact">
        <p>
          Questions or requests about your data? Contact <ContactLink />.
        </p>
      </Section>
    </LegalPage>
  );
}
