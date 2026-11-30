# Bench: a capital market for people

On Bench, every member has a numbered **trust token**. Every SOL that buys a token goes into the token's pool, and once the token is live, its owner can take all of it out at any time. So a token's price shows how much money its owner is trusted with by the people who buy it.

Bench runs on Solana. You sign in with X, you get a Solana wallet, and a passkey protects your account. Tokens are paired with SOL and trade in Meteora DLMM Pro pools.

**Bench in three steps**, as the app's own guide puts it:

1. **Trust someone.** Connect with people you trust, put money into their trusted sale and let them put money into yours.
2. **Your network is traded.** Your token goes to the open market. Who is behind it stays hidden from outsiders unless you publish your profile or pull its liquidity.
3. **Keep your trust.** Leave the money you're trusted with untouched, grow your trust, and earn a share of the fee on every trade.

> **The main risk, up front:** the owner of a live token can take all the SOL in its pool at once, at any time, without warning. Holders keep their tokens but can lose almost everything they paid. See [Risks](#risks).

## Why Bench

Tokens tied to people draw a lot of trading interest. Most of them trade one thing: **attention**. Attention starts at zero, has to be fed all the time, and fades. It is an incomplete picture of a person, so these tokens tend to go to zero.

Bench trades a different measure: **the amount of money a person is trusted with.** Many things shape it: popularity, reputation, network, responsibility, morality and access to money. And it is backed by capital at risk: to move it, someone has to put real money where the person could take it. That makes it hard to fake.

The link between that measure and a price is simple. Every SOL used to buy a person's token goes into the token's pool, and the person can take all of it. More buying means a higher price and more money the person is trusted with. Selling lowers both.

This also changes what owning a personal token is like:

- **No pressure to promote.** Launching a personal token in public usually comes with pressure to keep producing attention, and with spam and harassment. On Bench your identity is hidden by default. Traders decide on context instead: who you are connected to, and how much those people are trusted with.
- **Launch once, then leave it.** The intended way to own a token: connect with people you trust, let them set your first price in your trusted sale, earn your share of trading fees, and never touch the money.
- **Followers don't decide.** A trusted network counts for more than a large audience. People with capital but a small following, and people known to be reliable who have little capital, can do as well as public figures.

Bench started in January 2026 as a protocol for opportunity markets. Its people-first model grew from one idea: the strongest way to vouch for someone is to trust them with money they could take at any moment.

## Trust tokens

|                     |                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------- |
| Name                | TT and the member's sign-up number: TT 1, TT 2, TT 45 …                                       |
| Supply              | 21,000,000, minted once when the token is created. Nobody, Bench included, can ever mint more |
| Paired with         | SOL                                                                                           |
| Starting market cap | 100 SOL for every token                                                                       |
| Tokens per person   | One, for good                                                                                 |
| The owner's tokens  | None: no allocation at launch, and no tokens from fees or pulls                               |
| Liquidity           | Unlocked: all of it is the owner's to take, all at once                                       |
| On-chain details    | Name, symbol and one shared image, fixed for good, and nothing about the person               |

**One curve for every token.** There is no bonding curve and nothing to "graduate" from: the token's pool is the curve. Every token starts from the same point, so the same SOL in two pools means the same price, until a token's first pull. With S SOL in the pool, the market cap is 100 × (1 + S / 100)² SOL:

| SOL in the pool | Market cap |
| --------------- | ---------- |
| 0               | 100 SOL    |
| 50              | 225 SOL    |
| 100             | 400 SOL    |
| 1,000           | 12,100 SOL |

**"Trusted with"** is the SOL the owner's pull would take out of the pool right now: about the SOL in the pool. Every token shows it, next to its price and market cap.

## How a token's life goes

1. **Sign up.** Sign in with X and make a passkey right away, with one touch on your phone or computer. Accept the terms, choose your Bench handle and confirm an email address. You get a Solana wallet for SOL and your token number. Anyone with an X account can sign up and trade live tokens.
2. **Join the network.** Connecting is invite-only. Your first invitation from someone already in the network unlocks the Connections page for good. Bench's founders started the network.
3. **Connect.** Invite people by their X handle, up to 20 invitations a day. They don't need to be on Bench yet. Invitations and connections are permanent: nothing can be withdrawn or removed, so broken trust can't be washed away later.
4. **Your trusted sale opens.** At your first connection your token is created on-chain and your trusted sale opens. This is automatic: you sign nothing and need no SOL, as the terms you accepted say.
5. **The trusted sale.** Your connections deposit SOL as orders, each with a hidden trust level. They can withdraw in full until you close the sale. You can't touch their money. There is no time limit.
6. **Close and launch.** When you choose, you close the sale with one signature. Within seconds the orders fill, your token's pool is created and the sale's money buys the first tokens. Depositors' tokens, and any SOL their orders didn't use, are paid out right after.
7. **Live trading.** Anyone can buy and sell your token. Every trade pays a fee, and your share builds up in SOL for you to claim.
8. **The pull.** From launch on, you can take all the SOL in your token's pool at once, at any time. A pull betrays the trust placed in you: the price falls back to where it started, and your profile becomes public for good.

## Connections

A connection is a mutual statement of trust: one person invites, the other accepts. It gives both people the same three things:

- **Access to each other's trusted sale** while it is open.
- **Knowing whose token the other's is.** Everyone else sees only a number, unless the owner has gone public.
- **Seeing which tokens the other invests in**, by token number.

After a sale has closed, a connection still matters: knowing whose token it is lets you make a **targeted buy** on the open market. Connections can be made at any time, before or after either token launches.

An invitation shows who sent it (picture, name, X handle) and nothing about their token. You can accept it or leave it. Be careful whom you connect with: it shapes your token's success, and too many connections can crowd your trusted sale.

## The trusted sale in detail

### Orders and trust levels

Each deposit is an **order**: an amount of SOL and a **trust level**.

- The trust level is the most you would trust the owner with: the largest size the sale may reach while your order keeps buying. It is "No limit" unless you set one. You type it in dollars, and it is fixed in SOL when you deposit.
- The smallest deposit is 0.001 SOL. You have one order per sale: more deposits add to it, and its level is the one you set last. You can also change your level without adding SOL.
- Withdrawing returns your whole deposit, and you can deposit again afterwards.
- Your level is hidden: no other member ever sees it. Bench keeps it encrypted until the close, then reveals it to run the fill. From then on it is part of the sale's public on-chain record.
- While the sale runs, its page shows the total committed, the number of depositors, the largest deposits, and the opening market cap and share of the supply **at most**: these assume that every order fills completely.

### The fill: bottom-up, in equal shares

When the owner closes the sale:

1. The orders are frozen and their levels are revealed.
2. The sale fills from zero upward. Each new SOL is split equally among the orders still buying.
3. An order stops when it is full, or when the sale's total reaches its trust level.
4. The launch buys with the total that filled. What an order didn't buy comes back to its depositor in SOL right after the launch.

Everyone buys the cheapest part of the curve together. A large order can make the sale bigger, but it can't drag the others along: each order stops buying once the sale passes its level. Orders that stop earlier pay a lower average price.

### A worked example

Three connections place orders. The levels are in SOL here to keep it simple; the app takes them in dollars.

| Depositor | Order  | Trust level |
| --------- | ------ | ----------- |
| Ben       | 4 SOL  | 100 SOL     |
| Ana       | 20 SOL | 30 SOL      |
| Cleo      | 40 SOL | 80 SOL      |

- **0 to 12 SOL:** all three buy equally, 4 SOL each. Ben's order is now full.
- **12 to 30 SOL:** Ana and Cleo buy 9 SOL each. At 30 SOL the sale reaches Ana's level, and her order stops with 13 SOL bought.
- **30 to 57 SOL:** Cleo buys alone, 27 SOL more, until her 40 SOL order is full. Her level of 80 SOL is never reached.

| Depositor | Buys   | Back after the launch | Average price per token, as a multiple of the starting price |
| --------- | ------ | --------------------- | ------------------------------------------------------------ |
| Ben       | 4 SOL  | nothing               | 1.14×                                                        |
| Ana       | 13 SOL | 7 SOL                 | 1.35×                                                        |
| Cleo      | 40 SOL | nothing               | 1.75×                                                        |

The launch buys with 57 SOL and pays the 1.5% trading fee like any buy (the average prices include it), so about 56 SOL reaches the pool. The token opens at a market cap of about 244 SOL, and the three depositors hold about 36% of the supply.

### Closing the sale

- The sale has no deadline. The owner decides when to close it, and whether to close it at all. Until then, depositors can leave at any time.
- To close, the sale must hold at least one deposit, and the owner must first turn on their passkey for pulls in Settings. Closing is possible once Bench has opened launches, a single step for all tokens at once that can't be reversed.
- Whatever is in the sale when the close lands is what fills. Deposits and withdrawals after it are refused.
- Before closing, the owner can press **Announce Close**. Each connection then gets an email that names nobody ("a connection is closing their trusted sale soon"), and sees a green circle around the owner's picture for 3 days. Nothing changes on-chain.
- If a launch were ever held up for 7 days after a close, for example by an outage, the sale would reopen and deposits could be withdrawn again.

What depositors are told before they deposit:

> "Your SOL is used to buy at launch. You can withdraw it until the owner closes the trusted sale. Your order buys from the sale's start until it is full or the sale reaches your trust level, and what it doesn't buy comes back to you after the launch. The creator can withdraw all SOL in the pool right after launch, which drops the price to near zero. You keep your tokens."

## Trading

- Live tokens are public: anyone can buy and sell them, connected or not. Trusted sales are never on the open market.
- On a token's page you type amounts in dollars, and the box shows the SOL, the tokens, the fee and the share of the supply. You set your own slippage limit.
- Before every buy, a pop-up states what the owner can do: _"The creator can withdraw all SOL in the pool at once, which drops the price to near zero, and can claim trading fees in SOL. The creator holds no tokens, and nobody can mint new tokens."_
- Only Bench's program can add liquidity or place orders in a token's pool. Everyone else can only trade, so every SOL in the pool is the owner's to pull.
- The owner's own wallet can't trade their token on Bench.

A token's price rests on two questions that nobody can answer for sure: would the owner ever pull, and at what point? And how much do other people think the owner should be trusted with? Nobody yet knows what the right price for a person is: that is what the market finds out.

## Fees

Every buy and sell pays a fee. It starts at 1.5% and falls as the token's market cap grows, in 19 steps of 0.06%, down to 0.36%. Market caps below are in SOL and rounded.

| Market cap from | Fee   | Market cap from | Fee   |
| --------------- | ----- | --------------- | ----- |
| start (100)     | 1.50% | 28,800          | 0.90% |
| 674             | 1.44% | 34,500          | 0.84% |
| 1,760           | 1.38% | 40,700          | 0.78% |
| 3,350           | 1.32% | 47,400          | 0.72% |
| 5,460           | 1.26% | 54,600          | 0.66% |
| 8,070           | 1.20% | 62,300          | 0.60% |
| 11,200          | 1.14% | 70,500          | 0.54% |
| 14,800          | 1.08% | 79,200          | 0.48% |
| 19,000          | 1.02% | 88,500          | 0.42% |
| 23,600          | 0.96% | 98,200 and up   | 0.36% |

Every fee is split the same way at every step:

| Who         | Share of each fee | At a 1.50% fee     | At a 0.36% fee |
| ----------- | ----------------- | ------------------ | -------------- |
| Token owner | 40%               | 0.60% of the trade | 0.144%         |
| Bench       | 40%               | 0.60%              | 0.144%         |
| Meteora     | 20%               | 0.30%              | 0.072%         |

- The fee is part of the pool itself, so it applies to every trade, whether it is made on Bench or elsewhere. It is paid in SOL.
- The fee depends only on the price compared with the starting price. After a pull, it is back at 1.5%.
- The owner claims their share whenever they like, from My Token. Bench collects its own share separately.
- Since nobody else can provide liquidity, every trade pays the owner. That gives owners a strong reason to keep their token alive.

**Network costs.** Bench pays Solana's network costs where a member may hold no SOL: opening a token, trusted-sale deposits and withdrawals, closing and launching, payouts, and fee claims. Members pay for their own trades and for sending SOL out, and owners pay for their pulls. A first deposit into a sale, or a first buy of a token, also sets aside a small, refundable amount of SOL for the token account it opens.

## The pull: all or nothing

The owner of a live token can take out its liquidity, but only all of it at once.

**What a pull does:**

- The owner gets all the SOL in the pool (what "trusted with" shows), plus their unclaimed share of fees.
- The price falls back to the starting price, a market cap of about 100 SOL. The pool is left with almost no SOL, so holders can only sell into new buys.
- Holders keep their tokens, and the token keeps trading. A new cycle starts, with thinner liquidity: only the tokens nobody bought are back in the pool, so the same SOL moves the price more than before.
- The owner's profile becomes public for good, and their picture carries a red circle ("Rugged once", darker from a second pull).
- If money comes back in, the owner could pull again.

**How it is guarded:**

- Every pull needs the owner's passkey, checked on-chain by Bench's program. A signed-in session alone can't pull, and neither can someone who only has the owner's X account.
- Bench's program, not the owner, holds the liquidity position. There are no partial withdrawals and no token payouts.
- Nothing about a pull is visible, on Bench or on-chain, until it has landed, so holders can't see it coming and sell first. For holders, this also means a pull comes without warning.

**Why all or nothing.** If an owner could take out part of the money, they could set their own trust level, and the price would stop meaning anything. A pull takes the token to where its owner's trust now stands: zero. People who betrayed their peers are unlikely to be trusted again soon, though in theory a token can be rebuilt.

**Incentives.** Owners earn 40% of every fee for as long as their token lives. Bench takes no share of a pull, and its interest is aligned with owners and holders in keeping tokens alive. The pull has to be possible to give the price its meaning, but it is meant to be rare.

## Privacy

Who is behind a token is hidden by default.

| Who                                              | What they see                                                                                                                                                                                                                                      |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Everyone                                         | Every live token by number, its price, market cap and "trusted with"; how many connections its owner has, and their token numbers; holders and trades, by token number or wallet address; on-chain, every deposit in a trusted sale and its amount |
| Your connections                                 | That the token is yours, and which tokens you invest in (by number)                                                                                                                                                                                |
| Someone you invite                               | Your picture, name and X handle, and nothing of your token until they accept                                                                                                                                                                       |
| Everyone, after you publish your profile or pull | Your name, picture and X account with your token, and what you invest in                                                                                                                                                                           |

- **Publishing your profile is permanent.** The app asks twice before it publishes.
- **Your token carries no personal data on-chain.** It is named by its number, with one image shared by every token.
- **Private by default, not anonymous.** Solana is public: anyone can see a wallet's token number, deposits and trades. What stays private is the person behind the number. Whoever knows it is you (your connections, or everyone once you are public) can follow your wallet on-chain. A connection, a published profile or SOL sent from a wallet linked to you can tie your wallet to you.

## Security for members

- **Passkey.** You make one at sign-up. Every new sign-in needs your X account and your passkey: an X account alone doesn't get into Bench. The passkey is asked for again for every pull and for an email change. Your signed-in session signs everything else, including sending SOL out of your wallet.
- **Sessions.** A device stays signed in for up to 30 days. Signing in again, on any device, signs out every other one.
- **A lost passkey** is replaced with your X account and a code sent to your confirmed email. The new passkey only starts working after a waiting period: Bench emails you when one is requested, and your current passkey can stop it.
- **Your signature.** Every transaction from your wallet is signed in your browser by your own session. Bench's server never signs for you.
- **Trusted-sale deposits** are held by Bench's program, not by the owner. They can be withdrawn in full until the close, and the owner's only way to the money is the pull, after launch.
- **A fixed token.** The supply is minted once, nobody can mint more, and the token's name and image can't be changed.
- **A fair launch.** Before launch, no token exists outside Bench's program, so nobody can trade early. Only Bench's program can create a token's pool, and the trusted sale's buy goes in before anyone can trade. The first public buyers pay the opening price, with no edge over the trusted sale.
- **Advice for owners:** turn on two-factor authentication for your X account.

## The app's pages

- **Connections** (the home page when signed in): invite people by X handle, and three tabs: Invites received, Invites sent, Connections. Each connection shows their Bench and X handles, whether their token is live or in its trusted sale, what each of you holds of the other's token, and a button to Deposit or Trade. A "How it works" guide is one click away. People outside the network see that it is invite-only.
- **Trade:** every live token, with totals for the number of live tokens, their combined market cap, the total they are trusted with, and 24-hour volume. Filters: Trending (by 24-hour volume, the default), Top market cap, New, Public profiles and Anonymous; search by @handle or TT number. Each row shows the token (and its owner, where you may see them), its connections (yours by name), a 7-day price line, price, 24-hour change, market cap, "trusted with" and 24-hour volume.
- **Token page:** one page per token for its whole life. During the trusted sale it shows your deposit, the total committed, depositors, the opening market cap and share of the supply at most, the participants, and the box to deposit or withdraw with your trust level. Once live: price, 24-hour change, market cap, "trusted with", holders, volume, a chart, the trade box, the owner's connections by token number, and tabs for trades and top holders.
- **Leaderboard:** ranks wallets by portfolio value in dollars: live tokens at the market price, and open trusted-sale deposits at what was deposited. Rows show the person where you may see them, otherwise the wallet address, plus its own token number and "trusted with". Your own row is pinned on top. It shows no profit and loss, on purpose: it shows who is most invested in people.
- **Profile:** your name, X account, Bench handle, token status, whether your profile is private or public, and your total on Bench (balance and portfolio).
  - **My Token:** your token's address and figures (during the sale: what is committed and the opening figures at most; once live: claimable fees, market cap, "trusted with", holders). Its controls: Close trusted sale, which becomes Claim fees; Publish profile; Announce Close, which becomes Pull liquidity. Below them, your depositors or your holders, split into connections and market buyers.
  - **My Portfolio:** open positions, what you invested, current value and profit or loss, each with a 7-day price line and a link to the token.
- **Settings:** your passkey ("Use for pulls", "Replace my passkey"), your email, your display name, and how signing in works.
- **Everywhere:** Deposit (your wallet's address; send only SOL on Solana), your balance, Withdraw (send SOL to another wallet), a light and dark theme, and the Docs: Bench's concept paper, with previews of the pages and an interactive fee chart.

Amounts are shown in dollars by default, converted from SOL.

## Ideas and plans

None of this is built yet.

- **A liquidity vault (planned).** Without outside liquidity, a large token's liquidity gets thin. Bench plans a position of its own inside the pool that others could add liquidity to, protected from pulls. It would loosen the one-to-one link between buying and what the owner can take, while keeping outside liquidity comparable across tokens.
- **Hidden amounts (being explored).** Hiding how much each person commits to a trusted sale, not only their trust level.
- **Beyond X.** For now, finding people goes through X. Opening Bench to people outside crypto is a later step.
- **Product ideas:** a map of all connections that shows strong networks and clusters; a trust score built from connections and how much people are trusted with; credit, where an owner borrows against what they are trusted with instead of pulling; voting power weighted by trust; and investing in people early, such as a founder across companies or a young musician or athlete.

## Built on

- **Solana:** tokens, pools, payments, and Bench's own on-chain program, which holds each token's supply, its trusted-sale deposits and its liquidity position.
- **Meteora DLMM Pro:** each token's pool, its falling fee schedule, and a pool that only Bench's program can add liquidity to.
- **Turnkey:** members' wallets and signing.
- **X:** sign-in, and finding people to invite.
- **Passkeys:** the standard built into phones and computers.

## Status

Bench is being prepared for launch.

## Glossary

| Term                      | Meaning                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------------- |
| Trust token (TT)          | A member's token, named by their sign-up number                                         |
| Network member            | A founder, or anyone who has received at least one invitation; only members can connect |
| Connection                | A mutual, permanent link between two members                                            |
| Trusted sale              | A token's presale, open only to the owner's connections                                 |
| Order                     | A trusted-sale deposit: an amount and a trust level                                     |
| Trust level               | The sale size up to which an order keeps buying; hidden until the close                 |
| Fill                      | How the sale is shared out at the close: bottom-up, in equal shares                     |
| Launch                    | The pool's creation and the sale's first buy, right after the close                     |
| Trusted with              | The SOL the owner's pull would take out of the pool right now                           |
| Pull                      | The owner taking all the SOL out of their token's pool at once                          |
| Targeted buy              | Buying a live token while knowing, through a connection, whose it is                    |
| Anonymous or public token | Whether everyone, or only connections, can see who is behind it                         |

## Risks

Trust tokens are a new and experimental kind of asset. Nothing here is investment advice or a promise of returns.

- **The owner can take all the money.** At any time after launch, even right after it, the owner can pull all the SOL in the pool, without warning. Holders keep their tokens but can lose almost everything they paid.
- **Trusted-sale money is exposed too.** It buys the token at launch and from then on can be pulled like the rest.
- **After a pull,** the pool holds almost no SOL, and holders can only sell into new buys.
- **Fast moves are risky.** A sharp rise can pass the trust an owner really has; a sharp fall can make an owner panic and pull.
- **Wallets aren't identities.** Nothing on Solana ties a wallet to a person, so an owner could hold their own token through another wallet.
- **Outside pools aren't safe either.** Liquidity someone adds for a trust token anywhere else collapses with a pull.
- **Costs.** Every trade pays a fee, and transactions pay network fees.
- **Dependencies.** Bench relies on Solana, Meteora and Turnkey. An outage or change at any of them can delay or stop trades, launches or pulls.

Only put in what you can afford to lose.
