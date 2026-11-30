/**
 * The Bench Concept Paper, as the Docs page shows it (UI round 6,
 * 2026-11-23; since round 8, 2026-11-24, the text of the user's second
 * version): the user's paper, its text word for word as their PDF has it
 * ("keep the text as it is"), but for two figures brought in line with what
 * is built or decided: the least a sale needs to close is 0.001 SOL (the
 * paper says 0.01; the user, asked in round 6: "Fix the two numbers"), and
 * Meteora's part of each fee is 20% (the paper says 10%; the user, round 8:
 * "change the fee to 20% for meteora, we dont use the custom config").
 * Where the paper has a placeholder ("ANSEM VIDEO", "GRAPHIC", "FEE MODEL")
 * the page shows the clip, the graphic and the fee model; its table of
 * contents is the page's left column (CONTENTS), as written, and isn't
 * repeated in the text. The page adds a Trade row under Trust Tokens, a
 * worked example under Trusted Sale, and a small preview of the page under
 * most parts of How it works (docs/previews.tsx, docs/fill-example.tsx).
 */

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
  /** The link the opening asks to share with an agent. */
  | { kind: "file" }
  /** A trust token as the Trade page lists it (the user, round 9: "add a line of a trust token like they are in the trade page"). */
  | { kind: "tradeRow" }
  /** A trusted sale of three orders worked through (the user, round 9: "an example for the trusted sale distribution, with refunds"). */
  | { kind: "fillExample" }
  /** The paper's "ANSEM VIDEO": the clip's first 20 seconds. */
  | { kind: "video" }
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
  { number: "1)", label: "How we got here", id: "how-we-got-here" },
  { number: "2)", label: "Crypto", id: "crypto" },
  { number: "3)", label: "The Holy Grail of Trading", id: "the-holy-grail-of-trading" },
  { number: "4)", label: "The Missing Piece", id: "the-missing-piece" },
  { number: "5)", label: "Preserving Privacy", id: "preserving-privacy" },
  { number: "6)", label: "Trust Tokens (TT)", id: "trust-tokens" },
  { number: "6.1", label: "Trusted Sale", id: "trusted-sale" },
  { number: "6.2", label: "Token Launch Restriction", id: "token-launch-restriction" },
  { number: "6.3", label: "Security", id: "security" },
  { number: "6.4", label: "Fees", id: "fees" },
  { number: "6.5", label: "TT/SOL", id: "tt-sol" },
  { number: "6.6", label: "Who should launch a trust token?", id: "who-should-launch-a-trust-token" },
  { number: "6.7", label: "Why invest in trust tokens?", id: "why-invest-in-trust-tokens" },
  { number: "7)", label: "Design Choices", id: "design-choices" },
  { number: "7.1", label: "Establishing the trust level", id: "establishing-the-trust-level" },
  { number: "7.2", label: "Asset Price equals trust level", id: "asset-price-equals-trust-level" },
  { number: "7.3", label: "Connections", id: "connections" },
  { number: "7.4", label: "Trading & Price Discovery", id: "trading-and-price-discovery" },
  { number: "8)", label: "How it works", id: "how-it-works" },
  { number: "8.1", label: "Signing Up & Deposits", id: "signing-up-and-deposits" },
  { number: "8.2", label: "Connecting with others", id: "connecting-with-others" },
  { number: "8.3", label: "Trade", id: "trade" },
  { number: "8.4", label: "Token Pages", id: "token-pages" },
  { number: "8.5", label: "Leaderboard", id: "leaderboard" },
  { number: "8.6", label: "Profile", id: "profile" },
  { number: "9)", label: "Vision & Product Ideas", id: "vision-and-product-ideas" },
  { number: "9.1", label: "Trust Score & Connection Map", id: "connection-map-and-trust-score" },
  { number: "9.2", label: "Credit System", id: "credit-system" },
  { number: "9.3", label: "Voting Rights", id: "voting-rights" },
  { number: "9.4", label: "A look ahead", id: "a-look-ahead" },
];

export const PAPER: readonly PaperBlock[] = [
  { kind: "title", text: "Bench Concept Paper" },
  { kind: "p", text: "This paper is entirely written by hand. For a more interactive introduction to Bench, download the file below and feed it to an agent." },
  { kind: "file" },
  { kind: "section", id: "summary", text: "Summary" },
  { kind: "p", text: "Companies, goods, rare metals, and countless other things are already tradable. People however, the core part of our society, are not something that we can directly bet on. Previous protocols have shown the immense interest people as an asset class have, yet none of them were able to define a metric that represents a person beyond the attention they attract. Bench defines this metric as the amount of money a person can be trusted with. This amount is incredibly versatile, as it is influenced by popularity, responsibility, morality, financial access, overall trustworthiness and a person’s actions. The many facets that can influence this metric, while being fully backed by capital at risk, makes this the ideal way to represent the value of a person and the perfect foundation for a capital market for people." },
  { kind: "section", id: "how-we-got-here", text: "How we got here" },
  { kind: "p", text: "Bench was founded in January 2026, building out a version of opportunity markets, based on a concept by Paradigm. The easiest way to think of them are private prediction markets with limited access to the information they produce. In other words, they are a way to monetize personal insights by turning them into signals for parties interested in that information. Throughout the year, we won the Solana Privacy Hack, the Colosseum Frontier Hackathon, and brought our model of opportunity markets to life." },
  { kind: "p", text: "The definition of opportunity markets is very broad, and broad are the areas where they can be applied. We focused on the recruiting sector with the launch of hiring markets: a model where people can suggest candidates for a role and back them with capital to communicate that they could be the right fit. The first few launches didn't produce meaningful results, and at latest at the launch of Cosign, one flaw of our model became obvious: While we went with an opportunity-first approach, Cosign leads with the network. Vouching for another person is permanent and the resulting data can be applied to job openings, which are temporary by nature." },
  { kind: "p", text: "So flipping this script on its head made sense and is how we progressed, with a people-first approach. One thing that continued to make sense is vouching for another person with capital to create stronger signals and to make them quantifiable. The most obvious way that would look like is vouching for another person by placing money behind them. This risk free use of capital was something that didn’t work well in our previous model either, and the more we thought about it, the more certain we were that it is an incorrect use of money, opposing its nature and what it should be used for." },
  { kind: "p", text: "The strongest possible way to vouch for somebody is not just by showcasing it through capital allocation, but by really trusting another person with money, to a degree where they could take it at any given moment. This is not just one of the strongest connections that can exist between two humans, but it is also incredibly versatile in its meaning: there are a ton of different reasons why somebody would be willing to trust another person with money. By taking this idea further, adding up all the people that would trust a person that way, the total amount of money a person is trusted with is defined, a peer to peer grading of trustworthiness." },
  { kind: "p", text: "This metric takes us closer to the true trust level of a person, but we’re not yet fully there: to get as close as possible to the real trust level of a person, a model needs to be created where people can freely trust each other with money. This is where market infrastructure shines, creating a financial incentive to ‘produce’ the true trust level of a person. While we use trust level, since it is the most detailed description of the metric, what is really traded is something different. The trust level depends on the reputation of a person, which depends on a variety of things: a person could get a new job and have significantly more money available as a result, so they can also be trusted with more money. They could be a whitehat hacker that is choosing to return funds instead of the financial upside, and could therefore be trusted with more money. They could grow in influence and responsibility, which could make them seem like a more trustworthy person." },
  { kind: "p", text: "The true amount of money somebody should or could be trusted with can change based on multiple events, which makes it the most complete representation of a person. For that reason, saying that a person as a whole is traded, is an accurate description." },
  { kind: "section", id: "crypto", text: "Crypto" },
  { kind: "p", text: "Cryptocurrencies are unique because they enable value creation in digital form. This enables new asset classes around things that weren’t previously tradable. NFTs, representative of online communities, or memecoins, representing the attention of trends. Blockchain technology enables the permissionless creation of assets that have no place in the current financial system: the only way to define financial value for things that are not physical goods is by founding a company, which is limited in its capabilities, dependent on location, comes with large fees and is everything but time efficient." },
  { kind: "p", text: "Cryptocurrencies can be seen as a modern version of companies that is superior in every single aspect, especially where companies as a construct don't make sense: it wouldn't make sense to create a company for every new trend or online community, and similarly it doesn't make sense to create a company for every single person." },
  { kind: "p", text: "This makes crypto a way to define and measure value that exists outside of the physical world, value that existing infrastructure cannot capture or serve." },
  { kind: "section", id: "the-holy-grail-of-trading", text: "The Holy Grail of Trading" },
  { kind: "p", text: "Assets representing people are the holy grail of trading. Multiple crypto projects have tried to tie an asset to a person (friend.tech, Believe, Zora, time.fun, Fantasy Top) and have successfully proven that this niche has enormous trading interest. Examples of singular tokens are Trump Coin or $ANSEM, who had a surprisingly sharp analysis in a recent interview, which is that all successful tokens are tied to a person." },
  { kind: "video" },
  { kind: "p", text: "What's even more interesting is the correct framing that what is traded for these tokens is their attention. This is the same thing that is traded for tokens launched on pump.fun: the attention of trends, which is the key reason why tokens launched on that platform have a small lifecycle. In its design, pump.fun is perfectly designed for trading assets backed by attention. Attention starts at 0 and whichever coin can gain the most attention wins and becomes the one representing a particular trend. Gaining attention is something that is competitive by nature and hard to get, which makes it a valid metric to be traded." },
  { kind: "p", text: "Many of the other projects failed because they were not able to define such a metric, and attention is an incomplete representation of a person. The core of what is traded needs to have real value and must not be easy to manipulate. One negative example is Ethos, where scores are traded that are based on reviews, making it a metric that carries no hard value and is easy to manipulate. time.fun had a promising concept, yet fell for the trap of trying to give utility to an asset. The only use case of tradable assets should be to make money." },
  { kind: "p", text: "Prediction Markets are a great example. An event is traded, something that is going to happen or not. It's fairly hard to manipulate the weather, large sports- or political events. And manipulating it for profit would in most cases cost more than what can be made through the market. Prediction markets create a more accurate picture of the future, but positions in the market aren’t good for anything but making money, as it should be." },
  { kind: "section", id: "the-missing-piece", text: "The Missing Piece" },
  { kind: "p", text: "The piece that’s missing to create a capital market for people is a hard metric that represents the person in a complete way." },
  { kind: "p", text: "The amount of money somebody should be trusted with is fully backed by capital at risk: in order to manipulate the underlying metric, capital needs to be made available to another person, which carries risk, and capital needs to be used. The value isn’t dependent on data or something that can be manipulated without cost. It's a metric fully backed by adding risk exposure to capital, making it a hard metric." },
  { kind: "p", text: "Key in making it tradable is tying this metric to an asset, creating a connection between the amount of money a person is trusted with and the price of an asset. This is solved by making every dollar that goes into buying that asset directly available to the person whose trust is represented." },
  { kind: "graphic" },
  { kind: "p", text: "The presented solution looks simple, and it is: Every person’s trust is represented by a token. The person whose trust is represented has full access to the liquidity of the token, and every dollar that is used for buying the token goes in the liquidity pool. The more money goes into buying the token, the more money that person is trusted with, and the higher the token price. When the token gets sold, money goes out of the liquidity pool, the price goes down and the person has access to less money, hence is trusted with less." },
  { kind: "p", text: "This connection is the foundation of the model. It's the missing piece for letting an asset truly represent a person." },
  { kind: "section", id: "preserving-privacy", text: "Preserving Privacy" },
  { kind: "p", text: "The big blocker that stops people from having an asset that represents themselves is that it comes with a lot of unwanted attention and responsibility. A person with a decent following can share the image of their cat, and is subsequently spammed with questions about their name- if nice enough to respond, the consequence is 100s of tokens in their cat's name and spam requests to promote it in exchange for a portion of the revenue. Unwillingly having something created for yourself, followed by harassment to promote it, is probably the worst experience ever, and the core part why the crypto industry has the reputation it has today." },
  { kind: "p", text: "Today, the only way to launch a token is by tying it to the attention a person generates. By being publicly available, the name of the person is traded, not what the person represents. What follows are the usual requests to try and urge a person to drive attention to the token- which makes sense, since this is ultimately what is traded. So publicly launching a token effectively comes with the obligation to promote it." },
  { kind: "p", text: "On Bench, the identity of a person remains private by default. Trading decisions happen based on contextual knowledge: who is that person connected to, are they trustworthy people, how much do they trust that person, and more. This way, buying behavior shifts from focusing on the attention of a person to their reputation, which aligns the interests of traders and the person whose token is traded. It takes away the need to continuously produce attention in the short term, which never aligns with a person's long term goals." },
  { kind: "p", text: "This model doesn't break when a person's identity is visible either. It provides additional, more detailed information to traders which can increase the interest in that person’s token, but what’s traded remains the same. For that reason, we let every person control whether they want their profile to be public or private. Either way, we expect harassment and spam requests to vanish, since it wouldn’t drive the value of the token up. It is more likely to have an opposite effect: somebody who wants to drive short-term attention to their token and pump the price is more likely to be trusted less, as it harms their reputation." },
  { kind: "p", text: "The best way to think about launching a token on Bench is to do it once, connect with people you trust and passively earn trading fees. That’s it. Not a single person outside of your network needs to know that you issued a token or which one represents you." },
  { kind: "section", id: "trust-tokens", text: "Trust Tokens (TT)" },
  { kind: "p", text: "Every person signing up on Bench gets a trust token assigned to them. The trust token is numbered in the order that people sign up. Every trust token has a supply of 21 million. The token is not mintable, the liquidity is unlocked." },
  { kind: "tradeRow" },
  { kind: "p", text: "A trust token is minted with a users’ first connection, which automatically opens the trusted sale. The trusted sale is a presale of the token that is limited to the token owners’ connections. It is open from the owners’ first connection until the owner decides to close it. The money deposited in it can always be withdrawn and cannot be taken by the token owner. The starting market cap for every token is 100.02 SOL. A minimum of 0.001 SOL needs to be deposited in the sale to close it. When the token goes live, it is publicly tradable for everyone." },
  { kind: "p", text: "The token owner has the possibility to pull liquidity from their TT. When that happens, the price drops all the way to its starting price. Token holders continue to hold their tokens, and can sell into new buys coming in. A liquidity pull starts a new cycle, which has thinner liquidity than the first since there are less tokens in the pool, the starting supply minus the amount that was purchased in previous cycles." },
  { kind: "subsection", id: "trusted-sale", text: "Trusted Sale" },
  { kind: "p", text: "The Trusted Sale is the phase before the token goes live. Only connections can participate. This ensures that there is a real connection between token holders and the token owner, which lowers the probability of the owner pulling liquidity. The total amount of money in the trusted sale determines the starting price of the token. Everybody who participated gets tokens at the same price. The token owner can decide when and if they want to close the trusted sale. Every person keeps full control over whether they want to have a live token or not." },
  { kind: "fillExample" },
  { kind: "subsection", id: "token-launch-restriction", text: "Token Launch Restriction" },
  { kind: "p", text: "In the beginning, establishing the right behavior is important. For that reason, only people with at least one existing connection request can launch a token. The starting point for that network is the Bench team. This limits the amount of tokens that we are going to see from the start, which protects both traders and token owners: launching a trust token comes with responsibility and we want to make sure that the concept is fully understood by everyone who launches a token. Pulling the liquidity can have catastrophic social and economical consequences." },
  { kind: "p", text: "Sending connection requests is limited to 20 per person per day. While this is still a large amount of connections for a person to add in a day, it leaves room for growth and allows people to test out different strategies." },
  { kind: "p", text: "Everybody can only ever launch one token, and we urge users to be careful who they connect with, since this plays a significant role in the success of the token. Inviting too many people could lead to a crowded trusted sale and therefore a bad token launch." },
  { kind: "p", text: "Allowing people without connection requests to launch tokens would also lead to different clusters of connections, which would make them harder to compare." },
  { kind: "subsection", id: "security", text: "Security" },
  { kind: "p", text: "Launching a trust token carries risks for token holders and owners. Since the liquidity stays unlocked, token owners can take money that they are trusted with at any time. This means token holders can lose their whole investment in the split of a second. Betraying trust on the other hand, comes with a great loss in reputation, especially since the people that have the most to lose are the people closest to that person." },
  { kind: "p", text: "Token owners carry the risk of somebody gaining control over their account. For that reason, every person that launches a token on Bench is required to create a passkey for their account, which is required for pulling the liquidity from a token. If somebody with malicious intent were to take control over a Bench account, they would not be able to pull the liquidity of the token. A new passkey can be generated but takes seven days to activate, and can be cancelled at any time." },
  { kind: "subsection", id: "fees", text: "Fees" },
  { kind: "p", text: "Bench has the following fee tiers, dependent on the market cap of the token:" },
  { kind: "fees" },
  { kind: "p", text: "It starts at 1.5% on buys and sells and gradually gets lower. 20% of the fee goes to Meteora, the rest is divided 50/50 between the token owner and Bench. Other wallets are locked from providing liquidity in the original pool. This ensures that every dollar that goes into buying a person's token is always available for them to pull, which the model depends on. As a second reason, Bench and the token owners are the only parties profiting from fees. This way, the revenue generated through trading goes to the owner, which lowers the temptation of pulling the liquidity, by creating a strong incentive to keep the token alive." },
  { kind: "p", text: "On average, token owners should be able to make the same amount they would get from pulling the liquidity through trading fees every 30-90 days." },
  { kind: "subsection", id: "tt-sol", text: "TT/SOL" },
  { kind: "p", text: "Every trust token is paired with SOL. We choose SOL over the US-dollar because we expect SOL to significantly outperform the USD over the next 5-10 years. While the US-dollar is without a doubt a much stronger and less volatile currency, we expect the Solana ecosystem to have a higher growth rate than the US economy, which the performance of the underlying currency ultimately depends on." },
  { kind: "p", text: "We expect Bench’s capital market for people to be the driver of the next bull market. If this assumption turns out to be true, SOL will greatly profit from it, which would lead to an increase in value of trust tokens, and so on: it is the same flywheel that was behind the rise of memecoins in the previous cycle." },
  { kind: "subsection", id: "who-should-launch-a-trust-token", text: "Who should launch a trust token?" },
  { kind: "p", text: "In short, everyone. The success of a token is not tied to how many followers a person has, which is the biggest difference from existing creator coin models. We expect tokens of trustworthy people with a strong network to outperform tokens of ‘influencers’. Anybody can launch a token and succeed. A person with a trustworthy network can also be seen as trustworthy. Bench highlights and monetizes networks and makes strong connections visible. On Bench, growing a trusted network is more meaningful than a large number of followers." },
  { kind: "subsection", id: "why-invest-in-trust-tokens", text: "Why invest in trust tokens?" },
  { kind: "p", text: "Another short answer: to make money. Every TT represents how much money a person can be trusted with. What the correct amount is, is hard to tell. There are two main questions that one should ask before investing in a token:" },
  { kind: "list", items: ["1) At what point is that person going to pull liquidity?", "2) How much do others think that person should be trusted with?"] },
  { kind: "p", text: "An example: toly, the founder of Solana, is incredibly rich and has a big standing in the space. He is probably not going to tank his reputation for taking anything up to $10M, probably even more. Does that mean the price is going to go up forever until he pulls the liquidity? No, and here comes the second question into play: How much do others think he should be trusted with? Knowing that he's rich and a public figure, $5M could be reasonable and could leave enough upside to make good profit. Those are still speculations and it is the most interesting part of new capital markets: nobody knows what the correct price of an asset is, and price finding mechanisms are yet to happen." },
  { kind: "section", id: "design-choices", text: "Design Choices" },
  { kind: "subsection", id: "establishing-the-trust-level", text: "Establishing the trust level" },
  { kind: "p", text: "Tokens on existing launchpads are openly tradable from the very beginning, which makes sense when attention is traded: at the moment of token creation the trend has zero attention, hence the starting price. This is different for the trustworthiness of people, since every person already has a certain amount of money they can be trusted with. The people who are most likely to get this trust level right are those that already know that person. For that reason, we only allow people with mutual trust define the initial trust level of a person. This is the first time where price discovery is happening, in a closed setting. This should get close to the true trust level of a person. Connections know that person best and can in theory set the exact trust level that they think is true. This establishes a first level, and if that were the true one right away, it would leave very little upside potential for outsiders. While it will be an attempt to get the amount of money a person should be trusted with as correct as possible while leaving room for upside, reality looks a lot different because of a few constraints:" },
  { kind: "item", text: "1) Access to Capital" },
  { kind: "p", text: "The direct network of a person could lack access to capital. A person might think that the true trust level of that person is $X, so they should continue to add capital until $X is committed to the trusted sale. That person might not have the full amount of money available, or thinks that a competing trust token has even bigger upside, and therefore decides to allocate more capital towards that token." },
  { kind: "item", text: "2) A New Metric" },
  { kind: "p", text: "The amount of money somebody should be trusted with is a completely new way to measure trust. Nobody knows what the correct amount is." },
  { kind: "item", text: "3) Incomplete Information" },
  { kind: "p", text: "The direct network might have a wrong picture of a person and because of that a wrong picture of how much money that person should be trusted with. Even close friends or family might not know the full network of a person or how much money they have access to, which means that they don’t fully know where the trust level should be at. On top of that, it is likely that everybody has a different ideal amount in their head." },
  { kind: "item", text: "4) Premature Launch" },
  { kind: "p", text: "A person could launch their token before price discovery has happened, making it the fourth reason why the initial trust level could differ from its true value." },
  { kind: "p", text: "This highlights why assets shouldn't launch from zero and explains why there is still great upside potential at the open market, after the stage of the trusted sale." },
  { kind: "p", text: "We are currently testing a sealed bid auction model that would further increase the quality of this price finding mechanism: hiding the amount people commit to a trusted sale from other participants would allow everybody to commit capital at the exact price level that they trust the person with. This gives participants in the trusted sale less contextual information, which leads to better buying opportunities for people buying from the open market." },
  { kind: "subsection", id: "connections", text: "Connections" },
  { kind: "p", text: "Connections work like friend requests, yet have stronger meaning: they mean you are ready to trust a person with your money, and are allowing them exercise targeted buys in your token. This creates mutual, strong connections between people that trust each other on a deeper level. It’s the most powerful feature for users, the part that successfully trading trust tokens depends on: connections are not just the group that establishes the initial trust level of a person, two people that are connected also see which trust token belongs to the other. This enables targeted buys and means that connections also make sense past the phase of the trusted sale, when tokens are live on the market." },
  { kind: "p", text: "The third, potentially most important part, is that connections are visible to everyone (without revealing the identity). People can see the connections of a person and make investment decisions based on that. Connections are the core information that investment decisions depend on, making them the most powerful piece of information for traders." },
  { kind: "subsection", id: "asset-price-equals-trust-level", text: "Asset Price equals Trust Level" },
  { kind: "p", text: "To give the token its meaning, there needs to be a connection between the asset price and the amount of money that person is trusted with. Doing that requires that no other person is allowed to sell new tokens to others, since that would mean that the money that flows into buying the token is not directly available to the person whose trust is represented. It would weaken the token’s backing." },
  { kind: "p", text: "The token owner has access to the liquidity over the token, with one restriction: the token owner is only allowed to take out all the liquidity at once. Otherwise the owner could regulate the amount of money they are trusted with, which would unpeg the connection between asset price and trust level and would kill any speculative value. When an owner takes out the liquidity, it takes the token price back to its starting price, since the amount of money that person is trusted with at that point is 0." },
  { kind: "p", text: "From that point forward, the token could be rebuilt slowly, even though it is very unlikely that this is going to happen: somebody who betrayed the trust of their peers is unlikely to be trusted again, or it would at least take a lot of time. On top of that, existing holders still have their tokens and can sell them into the open market at any time. But in theory, the argument could be made that the trust level of that person might not be as high as before, but greater than zero." },
  { kind: "p", text: "Our expectation is that a pull is very rarely going to happen. The token owner profits significantly more from keeping the token alive, through the fee sharing model. The possibility has to be there to give the token its value, but it should rarely be taken advantage of." },
  { kind: "p", text: "Bench's incentive is aligned with token owners and token holders, earning nothing from a liquidity pull." },
  { kind: "subsection", id: "trading-and-price-discovery", text: "Trading & Price Discovery" },
  { kind: "p", text: "Every person has power over making their trust level tradable. Deposits into the trusted sale only get transformed into tokens when the owner decides to manually launch. The identity of the person is only visible to their connections. What's visible to everybody else is how much the connections of that person are trusted with, how many there are, and how much they hold. This gives contextual information about where that trust level could be. This open market ultimately leads to the true price of an asset, in our case equaling the true amount of money a person can be trusted with. This creates a permissionless, free capital market where people can be traded. Not just the attention a person can generate, but the complete representation of who they are. It sets the foundation for a long lasting capital market for people." },
  { kind: "p", text: "Every trust token launches on a Meteora DLMM Pro pool and is tradable on all major trading terminals." },
  { kind: "p", text: "One trading risk is when the token price changes very fast, meaning that new price levels are not tested. Going up, this could mean that the true trust level of a person has been reached and every further price increase is adding risk that the liquidity could be pulled. On the way down, a person could see the money they have access to vanishing, which could result in panic and consequently the pulling of liquidity." },
  { kind: "section", id: "how-it-works", text: "How it works" },
  { kind: "subsection", id: "signing-up-and-deposits", text: "Signing Up & Deposits" },
  { kind: "p", text: "Bench is optimized for a web experience. Signing up is only possible with an X account, powered by Turnkey. Every person that signs up gets their own Solana wallet and can deposit SOL into the platform. SOL is the currency used for buys and sells on Bench. Anybody can sign up, which assigns them with a token number and allows them to trade on Bench." },
  { kind: "subsection", id: "connecting-with-others", text: "Connecting with others" },
  { kind: "p", text: "For now, finding others happens through X. This grows the network through people that are already connected, and makes invites possible even when the other person is not yet on the platform. This limits the network to people with an X account for now, which is going to change once we start catering for users outside of the crypto space." },
  { kind: "p", text: "For the time being, simply type the person’s X account in the field and confirm to send a request. Connections are permanent and requests cannot be taken back. This has a practical reason, as it stops whitewashing from connections with people that betrayed their trust." },
  { kind: "p", text: "Active invitations, sent out invites and connections are listed in three tabs below, where investing in trusted sales or trading tokens of connections is directly accessible." },
  { kind: "preview", page: "connections" },
  { kind: "subsection", id: "trade", text: "Trade" },
  { kind: "p", text: "The trade page lists all live tokens and offers all relevant information and data: connections (with mutual connections visible), token price, how much money the token owner is trusted with, and 24h and 7d price changes. There are categories for tokens: new, trending and public or anonymous profiles. Another filter is by market cap. This shows which token owners are the most trusted, essentially a leaderboard for how much people are trusted. Each token listing leads to the dedicated token page." },
  { kind: "preview", page: "trade" },
  { kind: "subsection", id: "token-pages", text: "Token Pages" },
  { kind: "p", text: "Each token page has more detailed information about the token and connections: the chart, top holders and the buy and sell history. Buying and selling tokens is done here." },
  { kind: "preview", page: "tokenPage" },
  { kind: "subsection", id: "leaderboard", text: "Leaderboard" },
  { kind: "p", text: "The leaderboard ranks portfolio value, showing which wallets have the largest positions in trust tokens. It doesn’t show the PnL for a reason, it is supposed to show who is most invested in the model itself and trusts others. The profiles of connections are visible, wallets that are owned by a person with a trust token show the connected token, outside wallets are only shown by the wallet address and the dollar amount they hold." },
  { kind: "preview", page: "leaderboard" },
  { kind: "subsection", id: "profile", text: "Profile" },
  { kind: "p", text: "The profile shows the stats, balance and portfolio. It is further divided into more detailed sections for the own token and portfolio." },
  { kind: "preview", page: "profile" },
  { kind: "item", text: "My Token" },
  { kind: "p", text: "Here, the owner can see the address of their token and their token number. Further, the amount of money they are trusted with, the holder count, the token price and its market cap." },
  { kind: "p", text: "The following actions can be initiated here: closing the trusted sale. Once pressed, this transforms into a button to claim trading fees that are generated from people trading the token. Next to it is the button to make the profile public, which is permanent and reveals the token number to everyone. Lastly, there is the button to pull the liquidity. Doing that also makes the profile public." },
  { kind: "p", text: "Below that, it shows a list of the holders divided into connections and holders that bought on the open market." },
  { kind: "item", text: "My Portfolio" },
  { kind: "p", text: "The portfolio page shows details on open positions, the total amount invested, and the PnL. Token pages of open positions can be accessed right from there." },
  { kind: "section", id: "vision-and-product-ideas", text: "Vision and Product Ideas" },
  { kind: "p", text: "Lastly, a few product ideas and a look ahead." },
  { kind: "subsection", id: "connection-map-and-trust-score", text: "Connection Map & Trust Score" },
  { kind: "p", text: "This is the most obvious thing to build on top of Bench: a map tracking all connections, highlighting stronger networks and interesting clusters. This is very valuable for finding investment opportunities and people who are undervalued based on the network they have." },
  { kind: "p", text: "All available data surrounding a person can be aggregated into a trust score: the connections a person has, how much they are trusted with, by whom, and endless other datapoints. This score can then be further integrated into other products, like the ones below." },
  { kind: "subsection", id: "credit-system", text: "Credit System" },
  { kind: "p", text: "Every person that has a trust token on Bench has access to a certain amount of money that they could take at any given time- but they don't. It's like a global, P2P credit score that is fully backed by risk. People could borrow money with the amount they have available on Bench as collateral. Missing payments could lead to a forced pull of liquidity, which would be avoided at all costs.The fees generated every month could even be able to cover the monthly payments. So instead of pulling the liquidity from their token, users could simply borrow against it." },
  { kind: "subsection", id: "voting-rights", text: "Voting Rights" },
  { kind: "p", text: "Each token represents how much a person is trusted. This ( or the trust score) could be a strong signal which people should influence important decisions that affect our society. Trust tokens could become a great way to identify and financially reward valuable members of society. Basing decision making power based on it could also be a better solution than birthright voting power or voting power that is solely dependent on money, as proposed in decision markets." },
  { kind: "subsection", id: "a-look-ahead", text: "A Look Ahead" },
  { kind: "p", text: "Bench monetizes something that wasn't monetizable before: people. When you think somebody will do well in their career, you can buy their trust token. When you think somebody is sociable and will grow a strong network, you can buy their trust token. When you think that somebody will become known to act morally, you can buy their trust token." },
  { kind: "p", text: "Bench allows every person with an internet connection to profit from something they inherently have: trust. Everybody brings their own network and can leverage that to profit either from trading or passively by allowing your trust level to be traded. Trust tokens create a financial incentive for moral behavior and trustworthiness, something that doesn’t have a monetary reward today." },
  { kind: "p", text: "With the continuous rise of AI, there is a ton of uncertainty about the role humans are going to play in the future, and how we can continue to provide value. To me, one thing is certain: during every big change in history, humans have always found a way to adapt and find a new way to create and add value to this world. I am very optimistic that people will continue to be able to do that, I see adaptability to new circumstances as our biggest strength." },
  { kind: "p", text: "Creating value has always and will always mean the same thing, providing something that others need or want. This can take on multiple forms and is always changing. Given an abundance of things that are produced, social values and actions that secure the growth and existence of human life and human civilization could become increasingly more valuable. Bench could be the cornerstone that makes this shift in what is valued expressible." },
  { kind: "p", text: "In a way, trust tokens introduce a way to financially reward the behavior we want to see. This could be a thing that becomes increasingly important in a world of abundance, allocating resources towards the people that can lead us into a future we want. Bench is ultimately a social network that rewards trustworthiness, merging financial and social values." },
];
