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
 * Bench's privacy policy, brought in line with the build (the user,
 * 2026-12-01: "update the terms and privacy policy that both match our
 * build"). It was phase 1's text until then, which spoke of a wallet "not in
 * use yet" and of services this build doesn't use (Sentry, Google Fonts).
 * Updated 2026-12-03: Cloudflare no longer runs a check at sign-in (the bot
 * check, Turnstile, was removed that day). Updated 2026-12-19: public X
 * profiles are looked up at TwittrAPI (twitterapi.io, named until then,
 * ended its service that day).
 *
 * What it says is what the build does: what the database holds
 * (docs/connections-and-approvals.md, Storage), who sees what
 * (README.md, Privacy), what a browser talks to
 * (app/lib/server/content-security-policy.ts), the cookies
 * (app/lib/server/session.ts, pending-sign-in.ts) and what a browser keeps
 * (app/lib/session/member-notes.ts). Its legal frame is phase 1's
 * (Bench-games/frontend_demo, apps/frontend/src/app/privacy/page.tsx).
 * Written from the build, not by a lawyer.
 *
 * The footer links here; the sign-up's gates leave it out, so it can be
 * read before the terms are accepted.
 */
export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy Policy"
      updated="19 December 2026"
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
            ID, handle, display name and profile picture, read again at every
            sign-in. X&apos;s sign-in token is kept encrypted for a few minutes
            while you finish signing in, then deleted, and we never see your X
            password.
          </li>
          <li>
            <Strong>What you give us:</Strong> your name, Bench handle and email
            address. We store a hashed, short-lived code while confirming your
            email, not the code itself.
          </li>
          <li>
            <Strong>Your passkey:</Strong> its public key and identifier, and
            when it was made, last used or replaced. The passkey itself, and the
            fingerprint, face or PIN that unlocks it, never leave your device.
          </li>
          <li>
            <Strong>Your network:</Strong> the invites you send and receive,
            your connections and when they happened, and when you announced that
            you will close your trusted sale.
          </li>
          <li>
            <Strong>People who are invited:</Strong> if a member invites you, we
            store your public X user ID, handle, name and picture so that the
            invite is waiting if you join, even if you haven&apos;t signed up.
          </li>
          <li>
            <Strong>Your wallet:</Strong> we create a Solana wallet for each
            member through Turnkey, which holds its keys. We store its public
            address and Turnkey identifiers in encrypted form, and we don&apos;t
            hold its private keys.
          </li>
          <li>
            <Strong>Your orders in trusted sales:</Strong> the trust level you
            set and the secret that seals it, encrypted, until the sale has
            launched and paid out. Then we delete them.
          </li>
          <li>
            <Strong>What your wallet does on Solana:</Strong> deposits, trades,
            pulls, fee claims and holdings are public on the blockchain (section
            4). We read them from there to show tokens, holders, portfolios and
            the leaderboard.
          </li>
          <li>
            <Strong>Your choices:</Strong> which version of our terms you
            accepted and when, and whether and when you published your profile.
          </li>
          <li>
            <Strong>Account and technical data:</Strong> an internal account
            number, your token number, sign-in times, session records, security
            records (such as requests to replace a lost passkey, and unusual
            activity that Turnkey reports to us), what we paid in network fees
            for your account over the last week, and the IP address and request
            information our hosting and network providers process when you
            connect. We use IP addresses to limit abuse and don&apos;t keep them
            in our database.
          </li>
        </List>
      </Section>

      <Section title="2. How we use data, and why">
        <List>
          <li>
            <Strong>To provide the Service</Strong>, including sign-in,
            profiles, invites, connections, your wallet, trusted sales, trading
            and payouts, and the emails that go with them: codes, security
            notices, invitation notices and notices about trusted sales you are
            connected to (performance of our contract with you).
          </li>
          <li>
            <Strong>To run the invite system</Strong>, including holding invites
            for people not yet on Bench (our legitimate interests).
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
        <p>Who is behind a token is hidden by default.</p>
        <List>
          <li>
            <Strong>Everyone</Strong> sees every live token by its number, with
            its price, its market cap and what its owner is trusted with; how
            many connections its owner has, and their token numbers; and its
            holders and trades, by wallet address or token number.
          </li>
          <li>
            <Strong>Your connections</Strong> see your Bench handle, X handle,
            name and profile picture, that your token is yours, and which tokens
            you invest in.
          </li>
          <li>
            <Strong>Someone you invite</Strong> sees your picture, your name and
            your X handle, and nothing about your token. You see the public X
            name and handle of the person you invite.
          </li>
          <li>
            <Strong>Everyone, once you publish your profile or pull:</Strong>{" "}
            your name, your picture and your X account with your token, and what
            you invest in. This is permanent.
          </li>
        </List>
        <p>
          An email that tells someone about you, such as an invitation or a
          notice that a connection is closing their trusted sale, doesn&apos;t
          name you. Your email address isn&apos;t shown to other members, and
          neither is an order&apos;s trust level before its sale is closed.
        </p>
      </Section>

      <Section title="4. What is public on Solana">
        <p>
          Bench runs on the Solana blockchain, which is public and permanent.
          Your wallet&apos;s address, its deposits into trusted sales with their
          amounts, its trades, pulls, fee claims and holdings are visible to
          anyone, on Bench and outside it, and neither you nor we can change or
          delete them. An order&apos;s trust level becomes part of that record
          when its sale is closed.
        </p>
        <p>
          Your token is named by its number and carries one image shared by all
          tokens: nothing about you is written on the blockchain. But private by
          default isn&apos;t anonymous. Someone who learns that a wallet is
          yours, through a connection, a published profile or a payment from a
          wallet linked to you, can follow what it does.
        </p>
      </Section>

      <Section title="5. Who we share data with">
        <p>
          We share data with service providers who help us run the Service, only
          as needed for that purpose:
        </p>
        <List>
          <li>
            <Strong>Turnkey</Strong>, for X sign-in, wallets and signing: it
            holds your wallet&apos;s keys and sees what your wallet signs;
          </li>
          <li>
            <Strong>X</Strong>, for sign-in. Your browser also loads
            members&apos; profile pictures from X&apos;s servers;
          </li>
          <li>
            <Strong>TwittrAPI</Strong>, to look up public X profiles when
            members search for people to invite;
          </li>
          <li>
            <Strong>Resend</Strong>, to send email;
          </li>
          <li>
            <Strong>Railway</Strong>, for hosting and our database;
          </li>
          <li>
            <Strong>Cloudflare</Strong>, which carries the traffic to the
            Service;
          </li>
          <li>
            <Strong>Our Solana RPC providers</Strong>, such as Helius and
            Alchemy, through which our servers and your browser read and reach
            Solana: they see your IP address, the wallets you look up and the
            transactions you send;
          </li>
          <li>
            <Strong>GeckoTerminal</Strong> or <Strong>Birdeye</Strong>,
            whichever draws the price chart on a token&apos;s page. The chart is
            a page of theirs in a frame: it sees your IP address and the token
            you are looking at, and may use cookies and analytics of its own;
          </li>
          <li>
            <Strong>Jito</Strong>, through whose block engines large trades and
            pulls are sent to Solana.
          </li>
        </List>
        <p>
          Solana itself, and Meteora, the protocol the pools run on, are public
          networks, not our service providers: what your wallet does there is
          public (section 4).
        </p>
        <p>
          We may also disclose data if the law requires it, to protect rights
          and safety, or as part of a merger, acquisition or sale of assets. If
          you follow a link to another service, such as X or Telegram, its own
          privacy policy applies.
        </p>
      </Section>

      <Section title="6. Cookies and browser storage">
        <p>
          We use only the cookies needed to run the Service: a session cookie
          that keeps you signed in for up to 30 days, and a temporary cookie
          that secures the step between X and your passkey at sign-in and lasts
          up to 10 minutes. Cloudflare may set a cookie of its own to tell
          people from bots. We don&apos;t use analytics or advertising cookies.
        </p>
        <p>
          Your browser also keeps a few things the Service needs: the key your
          signed-in session signs with, which terms you accepted, your theme and
          your slippage setting, which passkeys this browser has used, and a
          cache of what your tokens cost. What names your wallet or your
          passkeys is cleared when you sign out.
        </p>
      </Section>

      <Section title="7. How long we keep data">
        <p>
          We keep account data for as long as your account is open. Email codes
          expire after 10 minutes, and sessions after 30 days. An order&apos;s
          trust level is deleted once its sale has paid out. Daily counts of the
          emails we sent and of the network fees we paid are kept for about a
          week. We keep invites held for people not on Bench for as long as they
          serve the invite system, and you can ask us to delete them. After a
          deletion request, we delete or anonymize your data unless we need to
          keep it to meet a legal obligation or to resolve a dispute. We
          can&apos;t delete or change what is recorded on Solana.
        </p>
      </Section>

      <Section title="8. Your rights">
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
          the product, but they can&apos;t reach what is recorded on Solana. We
          won&apos;t treat you differently for using them.
        </p>
      </Section>

      <Section title="9. International transfers">
        <p>
          Our service providers may process data in the United States and other
          countries outside your own, whose data protection laws may differ.
          Where the law requires it, we rely on appropriate safeguards for these
          transfers, such as standard contractual clauses.
        </p>
      </Section>

      <Section title="10. Security">
        <p>
          We use measures such as encrypted connections, passkeys, hashed
          session tokens and encryption of wallet details and trust levels to
          protect your data, but no system is completely secure.
        </p>
      </Section>

      <Section title="11. Children">
        <p>
          Bench is for people aged 18 or over. We don&apos;t knowingly collect
          data from children.
        </p>
      </Section>

      <Section title="12. Changes to this policy">
        <p>
          We may update this policy. We&apos;ll change the date above and, for
          material changes, give reasonable notice in the Service or by email.
        </p>
      </Section>

      <Section title="13. Contact">
        <p>
          Questions or requests about your data? Contact <ContactLink />.
        </p>
      </Section>
    </LegalPage>
  );
}
