/**
 * Bench's Terms of Service, as a member accepts them (the user, 2026-12-01:
 * "update the terms and privacy policy that both match our build. add that
 * Bench or Opportunity Markets Inc. doesnt take any responsibility in funds
 * lost by users"). They take the place of the short draft that stood here
 * since step 9, and carry on the legal sections of phase 1's terms
 * (Bench-games/frontend_demo, apps/frontend/src/app/terms/page.tsx).
 *
 * - **What the product does is said as the build does it** (README.md;
 *   docs/creator-withdrawal-model.md; docs/connections-and-approvals.md,
 *   sections 1, 6 and 7). No rule is made up here, and nothing is promised
 *   that the docs don't say.
 * - **Two things have to be there.** That a member's trusted sale opens at
 *   their first connection, signing up being the consent to it
 *   (docs/creator-withdrawal-model.md, Token creation and trusted sale
 *   opening, rule 3). And what members trust Bench with
 *   (docs/connections-and-approvals.md, section 6: "Members trust Bench not
 *   to, and Bench's terms say so").
 * - **Lost funds are the member's own risk.** The section the user asked
 *   for names Bench and Opportunity Markets Inc. It says itself that it
 *   holds as far as the law lets such a clause hold: one that claimed more
 *   could fall as a whole where consumer law applies.
 * - **A change of the text is a new version.** A member accepts a version,
 *   and that record is never changed (the `terms_acceptances` table). So
 *   whoever changes a sentence gives `TERMS_VERSION` a new value with it:
 *   everyone is then asked again, and nobody is on record for a text they
 *   didn't see. terms.test.ts holds the two together.
 * - **Written from the build and from phase 1's terms, not by a lawyer.**
 *   The user was told so when they asked for it.
 *
 * Shared with the page: no server-only code.
 */

/**
 * The version a member accepts: what `terms_acceptances.version` holds. It
 * is compared to the letter, so it holds letters: the same in other case is
 * another version, and refused (onboarding-handlers.test.ts).
 */
export const TERMS_VERSION = "terms-2026-12-10";

/** True while the text is a draft that Bench's terms are still to replace: the page then says so. */
export const TERMS_ARE_A_DRAFT = false;

/** When the text was last changed, as the page says it. */
export const TERMS_UPDATED = "10 December 2026";

/** A paragraph, or a list of points under the paragraph before it. */
export type TermsBlock = string | { list: readonly string[] };

export type TermsSection = {
  heading: string;
  blocks: readonly TermsBlock[];
};

/** What the page says before the first section. */
export const TERMS_INTRO =
  'These terms are an agreement between you and Opportunity Markets Inc. ("we", "us"), the company behind Bench. They apply when you use the Bench website and app (the "Service"). By using the Service, you agree to them. If you don\'t agree, please don\'t use it.';

export const TERMS: readonly TermsSection[] = [
  {
    heading: "What Bench is",
    blocks: [
      "Bench is a network and a market for trust tokens. Every member has one token, named TT and their sign-up number, paired with SOL on the Solana blockchain. Members connect with people they trust, open a trusted sale to their connections and can launch their token for public trading.",
      "The Service lets you sign in with X, set up a profile, invite and connect with people, deposit SOL into your connections' trusted sales and take it back, close your own trusted sale and launch your token, buy and sell live tokens, claim your share of trading fees, send SOL out of your wallet and, as a token's owner, pull all the SOL out of your token's pool.",
      "Trust tokens are a new and experimental kind of asset. Nothing in the Service is investment, financial, legal or tax advice, an offer or solicitation to buy or sell any asset, or a promise of returns. Amounts are shown in dollars by default, converted from SOL, and are estimates.",
    ],
  },
  {
    heading: "Who can use Bench",
    blocks: [
      "To use the Service, you must:",
      {
        list: [
          "be at least 18 years old and able to enter into a binding contract;",
          "not be subject to sanctions, or located in a place where using the Service would be unlawful;",
          "follow the laws that apply to you when you use it, tax laws included.",
        ],
      },
      "Anyone with an X account can sign up and trade live tokens. Connecting with members is invite-only: it takes an invitation from someone already in the network, unless we admitted you ourselves.",
    ],
  },
  {
    heading: "Your account and your passkey",
    blocks: [
      "You sign in with your X account and a passkey that you make at sign-up. Every new sign-in needs both. You are responsible for keeping your X account, your passkey, your email account and your devices secure, and for everything that is done through your account.",
      "Your account is tied to that X account, is personal to you and can't be transferred. The information you give us, including your name, Bench handle and email address, must be accurate and must not impersonate anyone. We may refuse or reclaim a Bench handle, for example if it is reserved or misleading.",
      "A device stays signed in for up to 30 days, and signing in again signs out every other device. A lost passkey is replaced with your X account and a code sent to your confirmed email address. The new passkey starts working only after a waiting period, and your current passkey can stop it. If you lose your X account, your passkey and your email address together, we may not be able to give you back access to your account or your wallet.",
    ],
  },
  {
    heading: "Your wallet",
    blocks: [
      "Every account gets a Solana wallet, created through our infrastructure provider, Turnkey, which holds its keys. Send only SOL on Solana to it: anything else may not be recoverable.",
      "Every transaction from your wallet is signed in your browser by your own signed-in session, and a pull asks for your passkey as well. Our servers never sign for your wallet.",
      "Transactions on Solana are final. Nobody, including us, can reverse, cancel or refund one once it has landed, also where it went to a wrong address.",
    ],
  },
  {
    heading: "Invitations and connections",
    blocks: [
      "Invitations and connections are permanent. Once you send an invitation, you can't withdraw it. Once you accept one, you can't undo the connection. Please invite and connect only with people you trust. Your rights over your personal data are described in the Privacy Policy.",
      "An invitation shows the person you invite your picture, your name and your X handle, and nothing about your token. It may trigger an email to them, which doesn't name you. A connection gives both of you access to each other's trusted sale while it is open, and lets each of you see which token is the other's and which tokens the other invests in.",
    ],
  },
  {
    heading: "Your token and your trusted sale",
    blocks: [
      "Everyone who signs up gets a token number, and each person has one token, for good. Your trusted sale opens at your first connection. Signing up is your consent to that: your token is created on Solana automatically then, and you don't need to do or sign anything.",
      "That launches nothing. Your token goes to the open market only if you close your trusted sale yourself. If you never do, it never launches. To close it, your sale must hold at least one deposit, you must have turned on your passkey for pulls, and launches must be open, which we open once for all tokens. A close can't be undone.",
      "A token's supply is 21,000,000, created once: nobody, including us, can create more. Its owner holds none of it. Its name and image are fixed for good and say nothing about its owner.",
    ],
  },
  {
    heading: "Depositing into a trusted sale",
    blocks: [
      "A trusted sale is open only to its owner's connections. A deposit is an order: an amount of SOL and a trust level, the largest size the sale may reach while your order keeps buying. Until the owner closes the sale you can take your whole deposit back at any time. A sale has no deadline, and its owner can't touch the deposits in it.",
      "When the owner closes the sale, the orders are frozen and filled from zero upward, in equal shares. An order stops when it is full, or when the sale reaches its trust level. What filled buys the token at its launch. Your tokens, and any SOL your order didn't use, are paid to your wallet after the launch. If a launch were held up for 7 days after a close, the sale would reopen and deposits could be taken back again.",
      "Your trust level is hidden from other members until the close. We keep it encrypted until then and reveal it to run the fill. From then on it is part of the sale's public record on Solana. The amount of every deposit is public from the start.",
    ],
  },
  {
    heading: "Trading and fees",
    blocks: [
      "Anyone can buy and sell a live token, on Bench or elsewhere on Solana. The market sets every price: we don't set, guarantee or support the price of any token.",
      "Every buy and sell pays a trading fee, which is part of the token's pool. It starts at 1.5% of the trade and falls in steps to 0.36% as the token's market cap grows. Of every fee, 45% goes to the token's owner, 45% to us and 10% to Meteora, whose protocol the pools run on. The first tokens are the exception: launched before this split applied, they keep the one they launched with, 40% to the owner, 40% to us and 20% to Meteora. The trade box shows the fee before you trade.",
      "A trade carries the slippage limit you set. You pay Solana's network fees for your trades, for sending SOL out of your wallet and, as an owner, for a pull. We pay them for some other actions, within limits, and may change that.",
    ],
  },
  {
    heading: "The pull: a token's owner can take all the money",
    blocks: [
      "The owner of a live token can take all the SOL in their token's pool at once, at any time after its launch and without warning. That is a pull. The price falls back to the starting price and the pool is left with almost no SOL: holders keep their tokens, but can lose almost everything they paid. Money put into a trusted sale buys the token at its launch and can be pulled like the rest from then on.",
      "A pull is its owner's own act. It is built into every token, and the Service says so before you buy. We don't review or approve pulls, have no duty to prevent one, take no share of one, and don't make up for what holders lose by one.",
      "If you own a token: a pull needs your passkey, takes everything at once and can't be undone. From your first pull on, your profile is public for good and your picture carries a red circle. Your own wallet can't trade your token on Bench.",
    ],
  },
  {
    heading: "What others can see",
    blocks: [
      "Who is behind a token is hidden by default. Everyone sees every live token by its number, with its price, its market cap and what its owner is trusted with; how many connections its owner has, and their token numbers; its holders and trades, by wallet address or token number; and every deposit in a trusted sale, with its amount.",
      "Your connections see that your token is yours and which tokens you invest in. Once you publish your profile, or once you have pulled, everyone sees your name, your picture and your X account with your token, and what you invest in. Both are permanent.",
      "Solana is public and permanent, and private by default isn't anonymous: whoever learns that a wallet is yours can follow what it does. The Privacy Policy says more.",
    ],
  },
  {
    heading: "What you trust us and others with",
    blocks: [
      "Bench's program on Solana holds each token's supply, the deposits in its trusted sale and its liquidity. We set that program's settings and can update the program.",
      "For trusted sales we hold every order's hidden trust level until the close, we approve each deposit before it can land, we relay deposits, and we run the fill, the launch and the payouts. Nothing on the blockchain keeps us from misusing that, so you trust us not to: we don't use the hidden levels for ourselves or pass them on, we don't hold back a fill, and payouts follow a fixed, public order.",
      "You also rely on others: Solana; Meteora, for the pools; Turnkey, which holds wallet keys and signs with them; X, for signing in; and the providers through which we and your browser reach Solana and that host the Service. Each sees what its part needs: Turnkey sees what your wallet signs, and our Solana provider sees what we ask it. An outage, a change or a failure at any of them can delay or stop trades, deposits, launches, payouts or pulls.",
      "We can bar an account, which we do only for abuse, to protect the Service or its members, or where the law requires it. A barred member can't sign in, so what their wallet holds and what they deposited stays where it is until the bar is lifted. A bar also stops deposits into that member's trusted sale. Taking a deposit back from it still works.",
    ],
  },
  {
    heading: "Risks",
    blocks: [
      "Using the Service can lose you money. In particular:",
      {
        list: [
          "The owner can take all the money. At any time after launch, even right after it, a token's owner can pull all the SOL in its pool, without warning.",
          "Trusted-sale money is exposed too: it buys the token at launch and can be pulled like the rest from then on.",
          "After a pull the pool holds almost no SOL, and holders can sell only into new buys.",
          "Prices can move fast and far, and a token can go to zero without a pull.",
          "Wallets aren't identities. Nothing on Solana ties a wallet to a person, so an owner could hold their own token through another wallet.",
          "Liquidity that someone adds for a trust token anywhere else collapses with a pull too.",
          "Software can fail. Bench's program, the app, Solana, Meteora and Turnkey can have errors or be attacked, and a takeover of our website, of our servers or of your device could let someone move what your wallet holds.",
          "Rules can change. How the law treats tokens differs from place to place and may change, and you are responsible for the taxes you owe.",
        ],
      },
      "Only put in what you can afford to lose.",
    ],
  },
  {
    heading: "We are not responsible for lost funds",
    blocks: [
      "You use the Service at your own risk. To the fullest extent the law allows, neither Bench nor Opportunity Markets Inc. takes any responsibility for funds or other assets that you lose in connection with the Service, and neither is liable for such a loss, whatever caused it.",
      "That covers, among others, losses caused by:",
      {
        list: [
          "a pull, or anything else a token's owner or another member does;",
          "a fall in a token's price, to zero included;",
          "a trusted sale, its fill, its launch or its payouts;",
          "your own mistakes, such as sending assets to a wrong address or sending anything but SOL to your wallet;",
          "a lost, stolen or compromised X account, passkey, email account or device;",
          "errors, delays, outages or attacks in the Service, in Bench's program, on Solana, at Meteora, at Turnkey or at any other third party.",
        ],
      },
      "We don't hold your funds: they are in your wallet or in programs on Solana. We can't reverse a transaction, and we don't make up for losses. Nothing in this section limits liability that can't be limited by law.",
    ],
  },
  {
    heading: "Acceptable use",
    blocks: [
      "You agree not to:",
      {
        list: [
          "break the law, or infringe anyone else's rights;",
          "harass, threaten, defraud, spam or impersonate anyone;",
          "access accounts or data that aren't yours, or try to bypass the invite system or our limits;",
          "scrape the Service, or use bots or other automated means to access it without our permission;",
          "interfere with the Service, probe it for vulnerabilities without our permission, or reverse engineer it.",
        ],
      },
      "If you find a security weakness, tell us at erik@bench.markets and give us reasonable time to fix it before you tell anyone else.",
    ],
  },
  {
    heading: "Our rights in the Service",
    blocks: [
      "We and our licensors own the Service, including the Bench name, logo, software and design. We give you a personal, limited, non-exclusive, non-transferable and revocable licence to use the Service as these terms allow.",
      "You keep ownership of the information you provide. You allow us to host, use and display it as needed to run the Service, including showing it to other members as described in the Privacy Policy. If you send us feedback, we may use it without any obligation to you.",
    ],
  },
  {
    heading: "Third-party services",
    blocks: [
      "The Service relies on third parties, including X, Turnkey, Solana and Meteora, and links to others. Their terms apply to your use of them, and we aren't responsible for their services or for their availability.",
    ],
  },
  {
    heading: "Suspension and ending your account",
    blocks: [
      "You can stop using the Service at any time and ask us to delete your account by contacting us. We may suspend, bar or close your account, or change or discontinue all or part of the Service, including if you break these terms or if we need to in order to protect the Service, its members or us, or to comply with the law.",
      "What is recorded on Solana stays there whatever becomes of your account. The sections that by their nature should continue, such as those on our rights, lost funds, the disclaimer, liability, indemnity and disputes, survive after your account ends.",
    ],
  },
  {
    heading: "Disclaimer",
    blocks: [
      'To the fullest extent the law allows, the Service is provided "as is" and "as available", without warranties of any kind, whether express or implied, including warranties of merchantability, fitness for a particular purpose and non-infringement. We don\'t promise that the Service will be uninterrupted, secure or error-free. We don\'t verify or vouch for members or their tokens, and you decide for yourself whom to trust.',
    ],
  },
  {
    heading: "Limitation of liability",
    blocks: [
      "To the fullest extent the law allows, we won't be liable for indirect, incidental, special, consequential or punitive damages, or for lost profits, revenue, data or goodwill. Our total liability for all claims relating to the Service is limited to the greater of the amount you paid us in the previous 12 months and USD 100. This comes on top of the section on lost funds.",
      "Nothing in these terms limits liability that can't be limited by law, or takes away mandatory rights you have as a consumer where you live.",
    ],
  },
  {
    heading: "Indemnity",
    blocks: [
      "To the extent the law allows, you agree to cover our reasonable losses and costs from third-party claims caused by your breach of these terms or your misuse of the Service.",
    ],
  },
  {
    heading: "Governing law and disputes",
    blocks: [
      "These terms are governed by the laws of the State of Delaware, where Opportunity Markets Inc. is incorporated, without regard to conflict-of-law rules, and disputes will be resolved in the courts of Delaware. This doesn't affect any right you have under the law where you live to rely on local consumer protections or to bring a claim in your local courts.",
    ],
  },
  {
    heading: "Changes to these terms",
    blocks: [
      "We may update these terms. We'll change the date above, and the Service will ask you to accept the new terms before you go on using it.",
    ],
  },
  {
    heading: "General",
    blocks: [
      "These terms are the whole agreement between you and us about the Service. If part of them can't be enforced, the rest still applies. If we don't enforce a right, we haven't waived it. You can't transfer your rights under these terms without our consent. We may transfer ours as part of a merger, acquisition or sale of assets.",
    ],
  },
  {
    heading: "Contact",
    blocks: ["Questions about these terms? Contact @benchdotmarkets on X."],
  },
];
