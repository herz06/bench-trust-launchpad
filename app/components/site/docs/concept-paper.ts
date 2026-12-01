/**
 * The Bench Concept Paper, as the Docs page shows it (UI round 6,
 * 2026-11-23; since round 9, 2026-11-30, the text of the user's third
 * version, "Bench Concept Paper (4).pdf"): the user's paper, its text word
 * for word as their PDF has it, with its typos fixed (the user, round 9:
 * "only check for typos, dont change anything else in the text"; the eight
 * fixes are listed in docs/docs-index.md, step 9) and one figure brought in
 * line with what is built: the least a sale needs to close is 0.001 SOL
 * (the paper says 0.01; the user, asked in round 6: "Fix the two numbers").
 * Since 2026-12-01 the page's text is ahead of that PDF: the user's own
 * edits of that day, given as two lists ("here are a few more changes to
 * the docs, just text", then "more changes"), are made here and listed in
 * docs/docs-index.md, step 30: twenty-seven passages reworded or cut
 * short, the first paragraph of Preserving Privacy gone, and Trust Tokens'
 * opening, which now starts with the Trade row and has its two remaining
 * sentences in front of the paragraph under it. The Profile's preview
 * stands at the end of Profile since then, under My Portfolio's text.
 * concept-paper.test.ts holds every one of them.
 * Where the PDF's contents and its headings disagree, the contents take the
 * headings' names (the user, round 9: "actually make it All or Nothing .
 * final decision"): "The Missing Piece" (they said "One Missing Piece") and
 * "All or Nothing" (they said "Asset Price equals trust level").
 * Where the paper has a placeholder ("ANSEM VIDEO", "GRAPHIC", "FEE MODEL")
 * the page shows the clip, the graphic and the fee model; its table of
 * contents is the page's left column (CONTENTS), as written, and isn't
 * repeated in the text. One thing in it isn't as written: the PDF's contents
 * name All or Nothing before Connections, the other way round than its
 * text, and the list follows the text (the user, 2026-12-01: "All or
 * Nothing and Connections are in the wrong place in the table of content
 * and need to be exchnaged"): 7.2 Connections, 7.3 All or Nothing. The page
 * adds a Trade row under Trust Tokens, a
 * worked example under Trusted Sale, a small preview of the page under
 * most parts of How it works (docs/previews.tsx, docs/fill-example.tsx),
 * and, since 2026-12-01, the token lifecycle under Preserving Privacy
 * (docs/token-lifecycle.tsx).
 */

/**
 * The link the opening asks to share with an agent ("share the link below
 * with your clanker"): Bench's public README, in a repository of its own
 * (the user, 2026-12-01: "this is the link for the beginning of the doc").
 * It holds this repository's README.md; read that day, the two were the same
 * byte for byte, and the page answered without a sign-in.
 */
export const README_LINK = "https://github.com/herz06/Bench_README";

/**
 * The words of the paper that are links on the page (the user, 2026-12-01:
 * "cosign.co make this a link"). Each stands once in the paper's text, and
 * its link opens in a new tab.
 */
export const PAPER_LINKS: readonly { words: string; href: string }[] = [
  { words: "cosign.co", href: "https://cosign.co" },
];

/** The pages How it works shows a preview of. */
export type PreviewPage =
  | "connections"
  | "trade"
  | "tokenPage"
  | "leaderboard"
  | "profile";

export type PaperBlock =
  | { kind: "title"; text: string }
  /** A part of the paper, as its table of contents numbers them 1) to 9). */
  | { kind: "section"; id: string; text: string }
  /** A part's part: 6.1, 7.3 and so on. */
  | { kind: "subsection"; id: string; text: string }
  /** A heading inside a part's part ("1) Capital", "My Token"). */
  | { kind: "item"; text: string }
  | { kind: "p"; text: string }
  /** Lines that follow each other without a gap, as the paper sets the two questions under "Why invest in trust tokens?". */
  | { kind: "list"; items: readonly string[] }
  /** The link the opening asks to share with an agent (`README_LINK`; a file until round 9, which the kind's name is from). */
  | { kind: "file" }
  /** A trust token as the Trade page lists it (the user, round 9: "add a line of a trust token like they are in the trade page"). */
  | { kind: "tradeRow" }
  /** A trusted sale of three orders worked through (the user, round 9: "an example for the trusted sale distribution, with refunds"). */
  | { kind: "fillExample" }
  /** The paper's "ANSEM VIDEO": the clip's first 20 seconds. */
  | { kind: "video" }
  /** A launch with a public profile and one with a private profile, side by side (the user, 2026-12-01: under Preserving Privacy, "between following and On Bench"). */
  | { kind: "lifecycle" }
  /** The paper's "GRAPHIC". */
  | { kind: "graphic" }
  /** The paper's "FEE MODEL". */
  | { kind: "fees" }
  | { kind: "preview"; page: PreviewPage };

/** The paper's table of contents, as written, each to its part on the page. */
export const CONTENTS: ReadonlyArray<{
  /** "1)" or "6.1", as the paper numbers it. */
  number: string;
  label: string;
  id: string;
}> = [
  { number: "1)", label: "Introduction", id: "introduction" },
  { number: "2)", label: "Crypto", id: "crypto" },
  { number: "3)", label: "The Holy Grail of Trading", id: "the-holy-grail-of-trading" },
  { number: "4)", label: "The Missing Piece", id: "the-missing-piece" },
  { number: "5)", label: "Preserving Privacy", id: "preserving-privacy" },
  { number: "6)", label: "Trust Tokens (TT)", id: "trust-tokens" },
  { number: "6.1", label: "Infrastructure", id: "infrastructure" },
  { number: "6.2", label: "Trusted Sale", id: "trusted-sale" },
  { number: "6.3", label: "Token Launch Restriction", id: "token-launch-restriction" },
  { number: "6.4", label: "Security", id: "security" },
  { number: "6.5", label: "Fees", id: "fees" },
  { number: "6.6", label: "TT/SOL", id: "tt-sol" },
  { number: "6.7", label: "Who should launch a trust token?", id: "who-should-launch-a-trust-token" },
  { number: "6.8", label: "Why invest in trust tokens?", id: "why-invest-in-trust-tokens" },
  { number: "7)", label: "Design Choices", id: "design-choices" },
  { number: "7.1", label: "Establishing the trust level", id: "establishing-the-trust-level" },
  { number: "7.2", label: "Connections", id: "connections" },
  { number: "7.3", label: "All or Nothing", id: "all-or-nothing" },
  { number: "7.4", label: "Trading & Price Discovery", id: "trading-and-price-discovery" },
  { number: "8)", label: "How it works", id: "how-it-works" },
  { number: "8.1", label: "Sign Up & Deposits", id: "sign-up-and-deposits" },
  { number: "8.2", label: "Connecting with others", id: "connecting-with-others" },
  { number: "8.3", label: "Trade", id: "trade" },
  { number: "8.4", label: "Token Pages", id: "token-pages" },
  { number: "8.5", label: "Leaderboard", id: "leaderboard" },
  { number: "8.6", label: "Profile", id: "profile" },
  { number: "9)", label: "Vision & Product Ideas", id: "vision-and-product-ideas" },
  { number: "9.1", label: "Connection Map", id: "connection-map" },
  { number: "9.2", label: "Trust Score", id: "trust-score" },
  { number: "9.3", label: "Credit System", id: "credit-system" },
  { number: "9.4", label: "Voting Rights", id: "voting-rights" },
  { number: "9.5", label: "Venture Investing", id: "venture-investing" },
  { number: "9.6", label: "A look ahead", id: "a-look-ahead" },
];

export const PAPER: readonly PaperBlock[] = [
  { kind: "title", text: "Bench Concept Paper" },
  { kind: "p", text: "This paper is entirely written by hand. For a polished and interactive introduction to Bench, share the link below with your clanker." },
  { kind: "file" },
  { kind: "section", id: "summary", text: "Summary" },
  { kind: "p", text: "Assets connected to people have immense trading interest, as friend.tech, Believe, Trump Coin, $ANSEM and others have shown. All these assets failed to represent a person beyond the attention they attract, which made them destined to go to zero. Tokens launched on Bench are tied to the value of a person, defined as the amount of money they can be trusted with. This amount is incredibly versatile, as it is influenced by popularity, responsibility, morality, financial access, their network and reputation. The many facets this metric depends on, while being fully backed by capital at risk, makes it the ideal way to represent a person in completion and the perfect foundation for a capital market for people." },
  { kind: "section", id: "introduction", text: "Introduction" },
  { kind: "p", text: "Bench was founded in January 2026 as a protocol for opportunity markets. The easiest way to think of them are prediction markets with gated access to the information they surface. In other words, they are a way to monetize personal insights by turning them into signals for parties interested in them. Throughout the year, Bench won the Solana Privacy Hack, the Colosseum Frontier Hackathon, and brought the model of opportunity markets to life." },
  { kind: "p", text: "The definition of opportunity markets is broad, and broad are the areas where they can be applied. We focused on the recruiting sector with the launch of hiring markets: participants could suggest candidates for a role and back them with capital. The first markets didn't produce meaningful results, and at latest at the launch of Cosign (cosign.co), one flaw of our model became obvious: Where we had an opportunity-first approach, Cosign leads with the network. On Cosign, vouching for another person is permanent and the resulting data can be applied to job openings, which are temporary by nature." },
  { kind: "p", text: "Flipping this script on its head is how we progressed, with a people-first approach. One thing that continued to make sense was vouching for another person with capital to create stronger signals. The most obvious implementation would be vouching for another person by placing money behind them. This risk free use of capital was something that didn’t work well in our previous model, and the more thought that went into it, the more obvious it became that it is an incorrect use of money, opposing its nature and what it should be used for." },
  { kind: "p", text: "The strongest possible way to vouch for somebody is not just by showing it through capital allocation, but by trusting another person with that money, to a degree where they could take it at any given moment. This is not just one of the strongest connections that can exist between two people, but it’s also incredibly versatile in its meaning: there are a ton of reasons why somebody would be willing to trust another person that way. By taking this idea further, adding up all capital that is trusted with a person, the total amount of money a person is trusted with is defined, creating a peer to peer grading of trustworthiness and reputation." },
  { kind: "p", text: "This took us closer to the true trust level of a person, but we were not yet fully there: to get as close as possible to the real trust level of a person, there needed to be a reason for people to surface it. This is where market infrastructure shines, creating a financial incentive to ‘produce’ the true trust level of a person. While we use trust level, since it is the most detailed description of the metric, what is really traded is something different. The trust level depends on the reputation of a person, which depends on a variety of things: a person could get a new job and have significantly more money available as a result, so they can be trusted with more money. Another example could be a whitehat hacker that is choosing to return funds instead of keeping them, and could therefore be trusted with more money. A person could grow influence and responsibility, which could lead to them being a more trustworthy person." },
  { kind: "p", text: "The right amount of money somebody should or could be trusted with can change based on multiple events, making it a complete representation of a person. For that reason, saying that the person itself is traded is an accurate description." },
  { kind: "section", id: "crypto", text: "Crypto" },
  { kind: "p", text: "Blockchain technology enables value creation in digital form. This makes the creation of new asset classes possible, for non-material things of value. Previous cycles were driven by NFTs, representative of online communities, and memecoins, representing the attention of trends. All the above had no place in the current financial system: without crypto, the only way to define the value for non-physical goods is by founding a company, which is limited in its capabilities, dependent on location, comes with large fees and is everything but time efficient." },
  { kind: "p", text: "Cryptocurrencies can be described as a modern version of companies that is superior in every single aspect, but especially where the construct of a company doesn't make sense: it wouldn't make sense to create a company for every new trend or online community, and similarly it doesn't make sense to create a company for every single person." },
  { kind: "p", text: "This makes crypto a way to define and measure value that exists outside of the physical world, value that existing infrastructure cannot capture or serve." },
  { kind: "section", id: "the-holy-grail-of-trading", text: "The Holy Grail of Trading" },
  { kind: "p", text: "Assets representing people are the holy grail of trading. Multiple crypto projects have tried to tie an asset to a person (friend.tech, Believe, Zora, time.fun, Fantasy Top) and have proven that this niche has enormous trading interest. Examples of singular tokens are Trump Coin or $ANSEM, who justified his token launch through a sharp analysis in a recent interview, which is that all successful tokens are tied to a person." },
  { kind: "video" },
  { kind: "p", text: "What's even more interesting is the correct framing that what is traded for these tokens is their attention. It is the exact same thing that is traded for every token launched permissionlessly via bonding curves and the key reason why tokens launched on platforms with that setup have a small lifecycle. Attention starts at zero, whatever coin can gain the most attention wins and becomes the one representing a particular trend. Gaining attention is difficult and competitive by nature, which makes it a great metric to be traded." },
  { kind: "p", text: "Many other projects failed because they were not able to define a similar metric, and attention alone is an incomplete representation of a person. The core of what is traded needs to have real value and must not be easy to manipulate. One negative example is Ethos, where scores are traded that are based on reviews, making it a metric that carries no hard value and is easy to manipulate. time.fun had a promising concept, yet fell for the trap of trying to give utility to their assets. The only use case a tradable asset should have is making money." },
  { kind: "p", text: "Prediction Markets are a great example for a novel capital market. An event is traded, which is either going to happen or not. It's fairly hard to manipulate real-life events, and manipulating them would in most cases cost more than the profit that can be made through trading. Prediction markets create a more accurate image of the future, but positions in the market aren’t good for anything but making money, as it should be." },
  { kind: "section", id: "the-missing-piece", text: "The Missing Piece" },
  { kind: "p", text: "The missing piece for a capital market for people is a hard metric that represents a person in a complete way." },
  { kind: "p", text: "The amount of money somebody should be trusted with is fully backed by capital at risk: in order to manipulate the underlying metric, money needs to be made available to another person, which carries risk and requires capital. The value isn’t dependent on data or something that can be manipulated without cost. It's a metric fully backed by adding risk exposure to capital, making it a hard metric." },
  { kind: "p", text: "Key to making this metric tradable is tying it to an asset, creating a connection between the amount of money a person is trusted with and the price of the token. This is solved by making every dollar that goes into buying that asset directly available to the person whose trust is represented." },
  { kind: "graphic" },
  { kind: "p", text: "The presented solution looks simple, and it is: Every person’s trust is represented by a token. The person whose trust is represented has full access to the liquidity of the token, and every dollar used for buying the token goes into the liquidity pool. The more money goes into buying the token, the more money that person is trusted with, and the higher the token price. When the token gets sold, money goes out of the liquidity pool, the price goes down and the person has access to less money, hence is trusted with less." },
  { kind: "p", text: "This connection is the foundation of the model. It's the missing piece for letting an asset truly represent a person." },
  { kind: "section", id: "preserving-privacy", text: "Preserving Privacy" },
  { kind: "p", text: "Today, the only way to personally launch a token is by doing it publicly and tying it to the attention that person can generate. What follows are the usual requests to try and urge a person to drive attention to the token- which makes sense, since this is ultimately what is traded. Publicly launching a token effectively comes with the obligation to promote it. It’s a terrible experience and excludes anybody who doesn’t have a big following." },
  { kind: "lifecycle" },
  { kind: "p", text: "On Bench, the identity of a person remains hidden by default. Trading decisions happen based on contextual knowledge: who is that person connected to? Are they trustworthy people? How much do they trust that person? This way, buying behavior further shifts from focusing on the attention of a person to their reputation, which aligns the interests of traders and the person whose token is traded. It takes away the need to continuously produce short term attention. Token holders win when the reputation of the person grows, which aligns the interests of both parties." },
  { kind: "p", text: "This model doesn't break either when a person's identity is visible. It simply provides additional, more detailed information to traders which can increase the interest in that person’s token, but what’s traded remains the same. For that reason, we let every person control whether they want their profile to be public or private. Either way, we expect harassment and spam requests to vanish, since it wouldn’t drive the value of the token up. It is more likely to have an opposite effect: somebody who wants to drive short-term attention to their token and pump the price is more likely to be trusted less, since that usually harms their reputation." },
  { kind: "p", text: "The best way to think about launching a token on Bench is to do it once, connect with people you trust, passively earn trading fees and never touch the token again. That’s it. Not a single person outside of your network needs to know that you issued a token or which one represents you. And people inside your network are guaranteed to get the entry price they want." },
  { kind: "section", id: "trust-tokens", text: "Trust Tokens (TT)" },
  { kind: "tradeRow" },
  { kind: "p", text: "Every trust token has a supply of 21 million. The token is not mintable, the liquidity is unlocked. A trust token is minted with a user’s first connection, which automatically opens the trusted sale. The trusted sale is a presale of the token that is limited to the token owner’s connections. It remains open until the token owner decides to close it. The money deposited in it can always be withdrawn and cannot be taken by the token owner. The starting market cap for every token is 100 SOL. A minimum of 0.001 SOL needs to be deposited for the sale to close. When the token goes live, it is publicly tradable for everyone." },
  { kind: "p", text: "The token owner has the possibility to pull the liquidity from their TT. When that happens, the price drops all the way to its starting price. A liquidity pull starts a new cycle, which has thinner liquidity than the first since there are less tokens in the pool, the starting supply minus the amount that was purchased in previous cycles. It should be noted that this isn’t intended to be a common event. The reason for this mechanism is to correctly represent the owner’s trust level after a pull, which is at zero but could potentially rise again." },
  { kind: "subsection", id: "infrastructure", text: "Infrastructure" },
  { kind: "p", text: "Every token has two phases: the first is a presale that is only open to a person’s connections. Capital can be deposited and withdrawn until the token owner closes the sale." },
  { kind: "p", text: "After the close, a Meteora DLMM Pro pool is created. Participants in the trusted sale get their tokens. Adding outside liquidity to the pool is locked to ensure that every dollar that goes into buying the token is available to the token owner. This is crucial to establish the connection between token price and the trust level of that person, and Meteora’s newly released AMM is the first one that allows this setup to exist." },
  { kind: "p", text: "The lack of outside liquidity will become an issue at a certain market cap, since the liquidity will be very thin. As preparation, Bench is building a liquidity vault on top of Meteora with a similar structure as Kamino Liquidity Vaults: a position held by Bench inside the pool that others can add liquidity to, which is protected from liquidity pulls by token owners. This removes the ceiling from trust tokens, while giving LPs a secure way to add liquidity. While this removes the 1:1 connection of money going into a token and the availability to the owner, it secures continued growth and controls the amount of outside liquidity for every token to keep the trust levels comparable at every stage." },
  { kind: "subsection", id: "trusted-sale", text: "Trusted Sale" },
  { kind: "p", text: "The trusted sale is the phase before the token goes live. Only connections can participate. This way, a real connection between token holders and the token owner exists, which lowers the probability of the owner pulling the liquidity. The total amount of qualifying capital in the trusted sale determines the starting price of the token. The presale functions like a Sealed Bid Auction, where every participant commits capital with a price limit equivalent to the total amount of money they trust the owner with. This limit stays hidden to others during the sale. The orders are then filled from the lowest price up, evenly distributed between participants. This way, every connection gets a secured allocation at the amount of money they would trust that person with. Token owners decide when and if they want to close the trusted sale, keeping full control over whether they want to have a live token or not." },
  { kind: "fillExample" },
  { kind: "subsection", id: "token-launch-restriction", text: "Token Launch Restriction" },
  { kind: "p", text: "In the beginning, establishing the right behavior on Bench is crucial. For that reason, only people with at least one existing connection request can launch a token, with the Bench team as starting point. This limits the initial amount of tokens, which protects both traders and token owners: launching a trust token comes with responsibility and we want to make sure that the concept is fully understood by everyone before launching a token." },
  { kind: "p", text: "Sending connection requests is limited to 20 per person per day. While this is still a large amount of connections for a person to add in a day, it leaves room for natural growth." },
  { kind: "p", text: "Everybody can only ever launch one token, and we urge users to be careful who they connect with, since this plays a significant role in the success of the token. Connecting with too many people could lead to a crowded trusted sale and therefore a worse token launch." },
  { kind: "subsection", id: "security", text: "Security" },
  { kind: "p", text: "Launching a trust token carries risks for token holders and owners. Since the liquidity stays unlocked, token owners can take money that they are trusted with at any time. This means token holders can lose their whole investment in the split of a second." },
  { kind: "p", text: "Betraying trust on the other hand, comes with a great loss in reputation, especially since the people that have the most to lose are most likely very close to the token owner. Somebody gaining control over a token owner's account and pulling the liquidity would have terrible consequences. For that reason, every person that enters Bench is required to create a passkey for their account, which is needed for signing up and pulling the liquidity from a token. If somebody with malicious intent were to take control over a Bench account, they would not be able to pull the liquidity of the token. Bench asks everybody who launches a trust token to enable 2FA on their X account." },
  { kind: "subsection", id: "fees", text: "Fees" },
  { kind: "p", text: "Bench has the following fee tiers, dependent on the market cap of the token:" },
  { kind: "fees" },
  { kind: "p", text: "It starts at 1.5% on buys and sells and gradually gets lower. 20% of the fee goes to Meteora, the rest is divided 50/50 between the token owner and Bench. Since other wallets are locked from providing liquidity to the pool, this ensures that every fee generated goes partially to the token owner. This further lowers the temptation of pulling the liquidity, through creation of a strong incentive to keep the token alive." },
  { kind: "p", text: "On average, token owners should be able to make the same amount they would get from pulling the liquidity every 30-60 days through trading fees." },
  { kind: "subsection", id: "tt-sol", text: "TT/SOL" },
  { kind: "p", text: "Every trust token is paired with SOL. We choose SOL over the US-dollar since we expect SOL to significantly outperform the USD over the next few years. While the US-dollar is without a doubt the much stronger and less volatile currency, we expect the Solana ecosystem to have a higher growth rate than the US economy, which the performance of the underlying currency ultimately depends on." },
  { kind: "p", text: "We expect Bench’s capital market for people to be the driver of the next bull market. If this assumption turns out to be true, SOL will greatly profit from it, which further increases the value of trust tokens. It is the same flywheel that was behind the rise of memecoins in the previous cycle." },
  { kind: "subsection", id: "who-should-launch-a-trust-token", text: "Who should launch a trust token?" },
  { kind: "p", text: "In short, everyone. The success of a token is not tied to how many followers a person has, which is the biggest difference from existing creator coin models. We expect tokens of trustworthy people with a strong network to outperform tokens of ‘influencers’. Anybody can launch a token and succeed: a person with a trustworthy network can also be seen as trustworthy. One specific target group are traders with a lot of capital but without a big following, and there are plenty of people on crypto twitter with accounts below one thousand followers that fit that description. Another target group are operators with a strong network who are known to be trustworthy, but have little access to capital. They can make their trust level tradable and earn passively from the trading fees that generates." },
  { kind: "p", text: "Bench ultimately highlights and monetizes networks while making strong connections visible. On Bench, having a trusted network is more meaningful than a large number of followers." },
  { kind: "subsection", id: "why-invest-in-trust-tokens", text: "Why invest in trust tokens?" },
  { kind: "p", text: "To make money. And there are a variety of ways to do that: every trust token represents how much money a person can be trusted with. What the correct amount is, is hard to tell. There are two main questions one should ask before investing in a token:" },
  { kind: "list", items: ["1) At what point is that person going to pull liquidity?", "2) How much do others think that person should be trusted with?"] },
  { kind: "p", text: "An example: toly, the founder of Solana, is rich and has a big standing in the space. He is probably not going to tank his reputation for taking anything up to $10M, or even more realistic: he will never pull the liquidity. Does that mean the price is going to go up forever? No, the constraint is liquidity. Here comes the second question into play: How much do others think he should be trusted with? Knowing that he's rich and a public figure, $5M could be reasonable and leave enough upside to make profit. Those are still speculations and it is the most interesting part of new capital markets: nobody knows what the correct price of an asset is, and price finding mechanisms are yet to happen." },
  { kind: "section", id: "design-choices", text: "Design Choices" },
  { kind: "subsection", id: "establishing-the-trust-level", text: "Establishing the trust level" },
  { kind: "p", text: "Tokens on existing launchpads are openly tradable from the very beginning, which only makes sense when attention is traded: at the moment of token creation the trend has zero attention, hence the starting price. This is different for the trustworthiness of people, since every person already has a certain amount of money they can be trusted with. The people who are most likely to get this trust level right are those that already know that person. For that reason, we only allow people with mutual trust to define the initial trust level of a person. This is the first time where price discovery is happening, in a closed setting. This should get close to the true trust level of a person. Connections know that person best and can in theory set the exact trust level that they think is true. This establishes a first level, and if that were the true one right away, it would leave very little upside potential for outsiders. While it will be an attempt to get the amount of money a person should be trusted with as correct as possible while leaving room for upside, reality looks a lot different because of a few constraints:" },
  { kind: "item", text: "1) Access to Capital" },
  { kind: "p", text: "The direct network of a person could lack access to capital. A person might think that the true trust level of that person is $X, so they should add the same amount of capital as their limit order. That person might not have the full amount of money available, or thinks that a competing trust token has bigger upside, and therefore decides to allocate more capital towards another token." },
  { kind: "item", text: "2) A New Metric" },
  { kind: "p", text: "The amount of money somebody should be trusted with is a completely new way to measure trust. Nobody knows what the correct amount is. This leaves room for a lot of upside while the correct price levels are being discovered." },
  { kind: "item", text: "3) Incomplete Information" },
  { kind: "p", text: "The direct network might have a wrong picture of a person and because of that a wrong picture of how much money that person should be trusted with. Even close friends or family might not know the full network of a person or how much money they have access to, which means that they don’t fully know where the trust level should be at. On top of that, it is likely that everybody has a different amount in their head." },
  { kind: "item", text: "4) Premature Launch" },
  { kind: "p", text: "A person could launch their token early, either before connecting with all the people they would want to see in the trusted sale or before everybody had the chance to add their order, making this the fourth reason why the initial trust level could differ from its true value." },
  { kind: "p", text: "This highlights why trust tokens shouldn't launch from zero and explains why there is still great upside potential at the open market, after the stage of the trusted sale." },
  { kind: "p", text: "We are further testing a model that keeps not only the limit but also the capital commitment hidden to others, to further increase the quality of the price finding mechanism: hiding the amount people commit to a trusted sale from other participants would allow everybody to commit capital at the exact price level that they trust the person with. This gives participants in the trusted sale less contextual information, which leads to better buying opportunities for people at the open market." },
  { kind: "subsection", id: "connections", text: "Connections" },
  { kind: "p", text: "Connections work like friend requests, yet have stronger meaning: they mean a person is ready to trust another person with their money, and are allowing them to exercise targeted buys into their own token in return. This creates mutual, strong connections between people that trust each other on a deeper level. It’s the most powerful feature for users, the part that successfully trading trust tokens depends on: connections are not just the group that establishes the initial trust level of a person, two people that are connected also see which trust token belongs to the other and which other token owners they are connected to. This enables targeted buys and means that connections also make sense past the phase of the trusted sale, when tokens are live on the market." },
  { kind: "p", text: "The third, potentially most important part, is that connections are visible to everyone (without revealing the identity). People can see the connections of a person and make investment decisions based on that. Connections are the core information that investment decisions depend on, making them the most powerful piece of information for traders." },
  { kind: "subsection", id: "all-or-nothing", text: "All or Nothing" },
  { kind: "p", text: "The token owner has access to the liquidity over the token, with one restriction: the token owner is only allowed to take out all the liquidity at once. Otherwise the owner could regulate the amount of money they are trusted with, which would unpeg the asset price from the trust level and would kill any speculative value. When an owner takes out the liquidity, it takes the token back to its starting price, since the amount of money that person is trusted with at that point is 0." },
  { kind: "p", text: "From that point forward, the token could be rebuilt slowly, even though it is very unlikely that this is going to happen: somebody who betrayed the trust of their peers is unlikely to be trusted again, or it would at least take a lot of time. On top of that, existing holders still have their tokens and can sell them into the open market at any time. In theory, the argument can be made that the trust level of that person might not be as high as before, but greater than zero." },
  { kind: "p", text: "Our expectation is that a pull is very rarely going to happen. The token owner profits significantly more from keeping the token alive, through the fee sharing model. The possibility has to be there to give the token its value, but it should rarely be taken advantage of, if ever." },
  { kind: "p", text: "Bench's incentive is aligned with token owners and token holders, earning nothing from a liquidity pull while having an interest in keeping tokens alive." },
  { kind: "subsection", id: "trading-and-price-discovery", text: "Trading & Price Discovery" },
  { kind: "p", text: "An open market always leads to the true price of an asset, in our case equaling the true amount of money a person can be trusted with. This creates a permissionless, free capital market where people can be traded. Not just the attention a person can generate, but the full picture of who they are." },
  { kind: "p", text: "Every trust token is tradable on all major trading terminals." },
  { kind: "p", text: "Risks increase when the token price changes very fast, meaning that new price levels are not tested. Going up, this could mean that the true trust level of a person has been reached and every further price increase is adding risk that the liquidity could be pulled. On the way down, a person could see the money they have access to vanishing, which could result in panic and the pulling of liquidity." },
  { kind: "section", id: "how-it-works", text: "How it works" },
  { kind: "subsection", id: "sign-up-and-deposits", text: "Sign Up & Deposits" },
  { kind: "p", text: "Bench is optimized for a web experience. Signing up is only possible with an X account, powered by Turnkey. Every person that signs up gets their own Solana wallet that takes SOL deposits. SOL is the currency used for buys and sells on Bench. Anybody can sign up and start trading trust tokens on Bench." },
  { kind: "subsection", id: "connecting-with-others", text: "Connecting with others" },
  { kind: "p", text: "For now, finding others happens through X. This grows the network through people that are already connected, and makes invites possible even when the other person is not yet on the platform. This limits the network to people with an X account for now, which is going to change once we start catering for users outside of the crypto space." },
  { kind: "p", text: "For the time being, simply type the person’s X handle in the field and confirm to send a request. Connections are permanent and requests cannot be taken back. This has a practical reason, as it stops whitewashing from connections with people that betrayed their trust." },
  { kind: "p", text: "Active invitations, sent out invites and connections are listed in three tabs below, where investing in trusted sales or trading tokens of connections is directly accessible. Investing in the trusted sales of connections is only possible via the connection tab, not in the trade page." },
  { kind: "preview", page: "connections" },
  { kind: "subsection", id: "trade", text: "Trade" },
  { kind: "p", text: "The trade page lists live tokens and offers all relevant information and data: number of connections (with mutual connections visible), token price, how much money the token owner is trusted with, and 24h and 7d price changes. There are categories for tokens: new, trending and public or anonymous profiles. Another filter is by market cap. This is essentially a leaderboard that shows which token owners are the most trusted. Each token listing leads to their dedicated token page." },
  { kind: "preview", page: "trade" },
  { kind: "subsection", id: "token-pages", text: "Token Pages" },
  { kind: "p", text: "Each token page has more detailed information about the token and connections: the chart, top holders and the buy and sell history and a list of the connections with their trust level visible. Buying and selling tokens is done here." },
  { kind: "preview", page: "tokenPage" },
  { kind: "subsection", id: "leaderboard", text: "Leaderboard" },
  { kind: "p", text: "The leaderboard ranks portfolio value, showing which wallets have the largest positions in trust tokens. It doesn’t show the PnL for a reason, it is supposed to show who is most invested in the model itself and other people. The profiles of connections are visible, wallets that are owned by a person with a trust token show the connected token, outside wallets are only shown by the wallet address and the dollar amount they hold." },
  { kind: "preview", page: "leaderboard" },
  { kind: "subsection", id: "profile", text: "Profile" },
  { kind: "p", text: "The profile shows the stats, balance and portfolio. It is further divided into more detailed sections for the own token and portfolio." },
  { kind: "item", text: "My Token" },
  { kind: "p", text: "Here, the owner can see the address of their token and their token number. Further, the amount of money they are trusted with, the holder count, the token price and its market cap." },
  { kind: "p", text: "The following actions can be initiated here: closing the trusted sale. Once pressed, this transforms into a button to claim trading fees that are generated from people trading the token. Next to it is the button to make the profile public, which is permanent and reveals the token number to everyone. Lastly, a button to signal that the trusted sale is closing soon that then becomes the button to pull the liquidity. Doing that also makes the profile public." },
  { kind: "p", text: "Below that, it shows a list of the holders divided into connections and holders that are not." },
  { kind: "item", text: "My Portfolio" },
  { kind: "p", text: "The portfolio page shows details on open positions, the total amount invested, and the PnL. Token pages of open positions can be accessed right from there." },
  { kind: "preview", page: "profile" },
  { kind: "section", id: "vision-and-product-ideas", text: "Vision and Product Ideas" },
  { kind: "p", text: "Lastly, a few product ideas and a look ahead." },
  { kind: "subsection", id: "connection-map", text: "Connection Map" },
  { kind: "p", text: "This is the most obvious thing to build on top of Bench: a map tracking all connections, highlighting stronger networks and interesting clusters. This is very valuable for finding investment opportunities and people who are undervalued based on the network they have." },
  { kind: "subsection", id: "trust-score", text: "Trust Score" },
  { kind: "p", text: "All available data surrounding a person can be aggregated into a trust score: the connections a person has, how much they are trusted with, by whom, and a variety of other datapoints. This score can then be further integrated into more products, like the ones below." },
  { kind: "subsection", id: "credit-system", text: "Credit System" },
  { kind: "p", text: "Every person that has a trust token on Bench has access to a certain amount of money that they could take at any given time- but they don't. It's like a global, P2P credit score that is fully backed by the risk-taking of others. People could borrow money with the amount they have available on Bench as collateral. Missing payments could lead to a forced pull of liquidity, which would be avoided at all costs. The fees generated every month could be enough to cover the monthly payments: instead of pulling the liquidity from their token, owners could simply borrow against it." },
  { kind: "subsection", id: "voting-rights", text: "Voting Rights" },
  { kind: "p", text: "Each token represents how much a person is trusted. This (or the overall trust score) can be a strong signal that this person should influence important decisions that affect our society. Trust tokens could become a great way to identify and financially reward valuable members of society. Basing decision making power based on it could also be a better solution than birthright voting power or voting power that is solely dependent on money, as proposed in decision markets." },
  { kind: "subsection", id: "venture-investing", text: "Venture Investing" },
  { kind: "p", text: "One issue of venture investing is that investors can get the person right, but at the wrong time. Founders could drive their first company in the ground, earning valuable experience which they use to grow their next company to a unicorn. Investors of the first company are left empty handed, even though they picked the right founder. Bench lets investors take a direct bet on the person: investing in their trust token would drive their trust level up, which would allow them to borrow more money against it, which is then used to build the product. Especially in a world that is becoming more fast-paced, static investing in a single company or idea could quickly become outdated." },
  { kind: "p", text: "This doesn’t just apply to start-ups. Right now, someone who spots a talented musician or athlete early has no way to profit from that. A capital market for people allows betting on others early on." },
  { kind: "subsection", id: "a-look-ahead", text: "A Look Ahead" },
  { kind: "p", text: "Bench monetizes something that wasn't monetizable before: trust in people. When you think somebody will do well in their career, you can buy their trust token. When you think somebody is sociable and will grow a strong network, you can buy their trust token. When you think that somebody will become known to act morally, you can buy their trust token." },
  { kind: "p", text: "Bench enables every person with an internet connection to profit from something they inherently have: trust. Everybody brings their own network and can leverage that to profit either from trading, or passively by allowing their trust level to be traded. Trust tokens create a financial incentive for moral behavior and trustworthiness, something that doesn’t have a monetary reward today." },
  { kind: "p", text: "With the continuous rise of AI, there is a ton of uncertainty about the role humans are going to play in the future, and how we can continue to provide value. To me, one thing is certain: during every big change in history, we have found a way to adapt and find a new way to create and add value. I am very optimistic that people will continue to be able to do that, I see adaptability to new circumstances as our biggest strength. Creating value has always and will always mean the same thing, providing something that is needed or wanted. This can take on multiple forms, and is always changing: actions that secure the growth and existence of human life and our civilization could become increasingly more valuable. Bench could be the cornerstone that makes the shift in what we value expressible." },
  { kind: "p", text: "Trust tokens introduce a way to financially reward behavior. This could be something that becomes increasingly important in a world of abundance, allocating resources towards the people that can lead us into a future we want. Bench is ultimately a social network that rewards a growing reputation, merging financial and social value." },
];
