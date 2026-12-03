# Bench: the capital market for trust

Bench is a social trading network where every token is tied to a real person and backed by the money other people trust them with. You connect with people you trust with your money, which equals buying into each other's tokens, and the person who issued a token always stays in full control of the money behind it. This creates a direct connection between the token price and the amount of money a person is trusted with.

---

## Core idea

- **Trust is the asset.** Each person can have one token, backed by the money that goes into buying the token.
- **Full issuer control.** Once the token is live, the issuer can withdraw all the money in their token at any time, and buyers know this up front. Money committed in the trusted sale is used to buy the token at launch, and from then on it is withdrawable like the rest.
- **Trust context replaces hype.** Traders see how much money a person is trusted with, by how many different people, not just a chart.
- **Identity is optional for outsiders.** A token trades anonymously (`TT 31`, `TT 7` …) or publicly (the person's Bench handle). Connections and the link between X handles, Bench handles and wallets stay off-chain. Trusted-sale deposits are on-chain and publicly visible. This keeps handles and the connection graph private, but it is not full anonymity: a published profile, a connection (who sees whose token it is) or a traceable funding source can link a wallet to a person.

---

## Token

Every person that signs up gets a token attached to them. The token number is assigned at sign-up; the token itself is created on-chain automatically at the person's first connection, which also opens their trusted sale. The person doesn't need to do or sign anything. People who connected during the first phase get their trusted sale opened when the new version goes live, and their connections can deposit from then on. Tokens can only go live once Bench opens launches, a one-time switch for every token. Bench pays for creating it, so no SOL is needed to accept a connection.

The token is named as TT followed by the sign-up number, e.g. TT 1, TT 45, etc.

Every token has a fixed supply of 21,000,000 that can never be increased, and every token starts at the same market cap of 100 SOL.

The token's stage is divided into two parts: a trusted sale and the live token.

A token is not publicly available to buy from the start and always starts with the trusted sale. During the trusted sale, only connections of that person can participate. The trusted sale works like a presale, that connections deposit money into. Each deposit is an order: an amount and a trust level, the biggest the trusted sale may grow while that depositor still buys ("No limit" unless they set one). The levels stay hidden until the close. At the close the sale fills from 0 upward, each new amount split equally between the orders still buying: an order stops when it is full or when the sale reaches its level, and gets back what it didn't buy. So the depositors who bought early, at the lower prices, pay less on average. The price is dependent on the total amount of money the orders buy with. While the trusted sale is open, everyone sees the projected opening market cap and the share of the supply the trusted sale will hold, both at most: they assume every order fills. A depositor's first deposit into a sale also opens their account of that token, from their own wallet: about 0.0015 SOL, which they get back if they ever close the account (since 2026-11-27; before, Bench paid it at the payout). Before a deposit a pop-up says what it does and that the creator can withdraw all SOL in the pool right after launch, which drops the price to near zero; "Don't show this again" skips it from then on in that browser, as before a buy.

The trusted sale has no time limit: it stays open from the first connection until the owner closes it, which could be never. Until then, depositors can take their SOL back at any time. It gets closed manually by the owner of the token, but only once Bench has opened launches and at least one connection has deposited SOL: a trusted sale with 0 SOL can't be closed. Closing the trusted sale freezes the orders in it, reveals their levels and fills them, and launches the token directly into a liquidity pool: the pool is created and the money the orders buy with buys in a single step, so nobody can buy before the trusted sale's money is in. After that, the token is available to buy for everyone. If an outage kept the token from launching for 7 days after the close, the trusted sale would reopen and depositors could withdraw again. There is no bonding curve and no graduation: the owner's liquidity position in the pool works as the curve. All SOL the orders buy with is used to buy at launch, and what they didn't buy goes back to their depositors, so the more money the orders buy with, the higher the token's opening price. Until the owner pulls liquidity, the same amount of SOL in a token always means the same price, whether it came from the trusted sale or from later buys.

### Restrictions

The token has a few restrictions:

- The owner cannot buy or hold his own token.
- The owner must have access to every dollar that goes into buying the token while it is live, meaning he has the option to take every dollar in the token's liquidity at all times. Money from the trusted sale is included: it buys the token at launch and becomes part of the liquidity. The owner cannot withdraw it before the token is live. This creates the connection between the token price and the amount of money the person is trusted with. The more a person is trusted with, the higher the token price.
- A fee is applied to every buy and sell order, on Bench and through outside aggregators alike. It starts at 1.5% and decreases as the token's market cap grows, down to 0.36%. Of every fee, 40% goes to the token owner, 40% to Bench as protocol revenue and 20% to Meteora, the liquidity protocol the pools run on (at 1.5%: 0.6% / 0.6% / 0.3%). After a pull, the market cap falls back to the start and the fee returns to 1.5%. The owner's share is paid in SOL and shows up as claimable fees.

---

## Product

### Header

The header has the Bench logo that refreshes the page, and next to that four tabs: Connections, Trade, Leaderboard, Map. On the right side, from left to right: a light/dark switch, a Deposit button, the balance, Portfolio and the sign-in button. The site opens light; the switch turns it dark and back, and the choice is remembered on that device. On a phone, Deposit is in the drop-down menu instead, with the balance beside it and the light/dark switch under it, and the balance and Portfolio are left out of the header; signed out on a phone, with no menu, the switch is at the end of the page. Deposits need to be SOL on Solana. Balances are shown in dollars; only the main profile section adds the SOL amount underneath (see Profile). Until the dollar rate is in, a small loading sign stands where a figure goes, so it never shows SOL first and dollars a moment later; only where no rate can be had at all does it show SOL, to three decimals. When signed in, the button shows the logged in user and becomes a drop down menu with a link to the user's profile, wallet address, withdraw option, settings, the docs and sign out. A small teal number beside Connections counts the invitations that came in since the member last opened Connections, and one on the top right corner of that button, and beside Profile in the menu, the people who deposited into their trusted sale since they last opened their profile; opening the page clears it. What was seen is remembered in that browser. The docs open in the same tab, from the menu and from the footer at the end of every page, which also links to the terms and the privacy policy. Withdrawals to outside addresses need no extra confirmation; on Bench, only pulling liquidity does. A withdrawal goes to a wallet, or to a wallet's address nothing lives at yet: a token account, a program, any other program's account, or an empty address no key can sign for is refused, since SOL sent there wouldn't reach a wallet.

### 1. Signing Up

Signing up is required via X account and handled with Turnkey. Every account gets a Solana wallet address. Only SOL can be sent to that wallet address.

Right after X, a new member fills in one form: their Bench handle, their name, their email address, and, as its last line, a passkey, made with one touch on their phone or computer (since 2026-11-30; until then the passkey came first, alone, and the form after it). The passkey can't be skipped: Continue without it says to set it up first. Every new sign-in asks for X and that passkey: an X account alone doesn't get into Bench. A member who lost every passkey asks for a new one with X and a code of eight digits sent to their confirmed email; it works 7 days later, Bench mails them when it is asked for, and any passkey they still have stops it, even while signed out. The email address must then be confirmed with a code; that step stands in front of every page until it is done. A member from phase 1, who signed up before passkeys, gets the same form at their first sign-in with two lines: their email address, which they type, and the passkey (since 2026-11-30).

Before all of this, on entering the site, a visitor accepts Bench's terms, which say that their trusted sale opens at their first connection (since 2026-11-30; until then right after signing in). A short welcome asks for it: pressing Enter accepts the terms, which are on a page of their own behind its link. The browser keeps that, so the welcome doesn't come again there, and once the visitor signs in it is recorded for their account. A member whose account doesn't hold the terms as they stand now, and whose browser didn't accept them first (new terms, or a browser that keeps nothing), meets the same welcome after signing in, and its X signs them out. The email address is confirmed with a six-digit code that is sent to it. Sent with the passkey, before anyone is signed in, it needs no other approval; a member who finishes the form after signing in (one who made their passkey before 2026-11-30) approves the address with the passkey first, as a change of address on Settings is (since 2026-11-28). Until the terms are accepted and the address is confirmed, both steps stand in front of every page: the pages can be seen behind them, but not used. The terms' own page, the privacy policy and the docs can be read before.

Any X account can sign up. Getting into the network takes an invitation (see Connections).

### 2. Connections

**Restriction:** Only accounts that have received at least one invitation from someone in the network can open this page, accept invitations and invite others. Until then its tab, and My Token on the profile, carry a small lock, and say on hover or a tap that an invite unlocks them. Such a member who signs in, or opens the home page, lands on the Trade page (since 2026-11-30; until then the home page said why Connections was closed to them). The first invitation unlocks it for good, even before it's accepted. Founders start the network. Everyone else can still sign up and trade live tokens.

**Visitors who aren't signed in** land on the Trade page too (since 2026-12-01; until then the home page invited them to sign in, under "The Capital Market for People"). For them the Connections tab carries the same lock and says "Sign in to view".

Users can send connection requests to other X accounts, up to 20 a day; accepting them has no limit. These invitations are permanent. An invitation shows the person who sent it (their picture, name and X handle) and nothing of their token: whose token it is shows only once the two are connected.

Connections can be accepted or ignored. Only Accept is an action. When an invitation is accepted it becomes a connection. Connections are permanent and cannot be removed. Each connection is listed with their Bench and X handles, whether their token is Live or in its Trusted Sale, when you connected, what you hold of their token, and a button to their token (Trade, or Deposit while its sale runs). A connection who has announced that they will close their trusted sale soon (My Token, Announce Close) has a small green circle around their picture for 3 days, or until their token is live, and is listed first meanwhile; hovering it says "Closing their Trusted Sale soon".

Users that are connected with each other see who is behind each other's token (e.g. TT 5 (@benchdotmarkets) instead of just TT 5) and can participate in each other's trusted sale while it is open. They also see what the other invests in: if I'm connected to Peter (TT 3), I see that he invests in TT 7, so investment decisions can follow what your network is invested in. Connections can be made at any time, also after one or both trusted sales are closed. A closed trusted sale can't be entered anymore, but the connection still shows whose token it is, so each can buy the other's live token knowing whose trust it represents: a targeted buy.

### 3. Trade

All tokens that are live are listed here. Every token is listed by its token name, e.g. TT 12. The account connected to the token is not publicly available. It is only visible to connections of that person, or to everyone once the person has set their profile to public or has pulled liquidity. Where the viewer can't see who is behind a token, it shows the token's own image.

The number of connections of a person is visible, as is how much money they are trusted with. An owner who has pulled liquidity is marked for good by a red circle around their image, here and on the token's page.

The list opens on **Trending**: the tokens most traded in the last 24 hours first. Each row also shows the token's 7-day price line, its 24h price change and its 24h volume, and a tile above the list adds up the 24h volume. These come from GeckoTerminal, on mainnet; on devnet they show "—".

Users can see when a connection of theirs is connected to a person. E.g. I am connected to @peter. I see a live token TT 34 with 12 connections. I see @peter is one of these connections since I am connected with him. I see the TT numbers of the other 11 connections, and how much each of them is trusted with, but not their handles, since I am not connected with them. I don't see the identity of TT 34. Where I am connected with a token's owner myself, my own picture comes first among their connections. On the Trade page a token's row shows up to 5 of its connections: me first where I am one, then mine, then those with a public profile, each by their picture, and a question mark for the others. A token's page shows the first 5 of its connections (me first where I am one, then mine, then by what they are trusted with), each by their picture where I may see them and by TT number otherwise, and all of them on request.

An owner who has pulled liquidity once has a red circle around their image, from the second pull a darker red one; hovering the image says "Rugged once", "Rugged twice" and so on, or "Never rugged".

Each token has its dedicated token page where the token can be bought and sold.

The usual things like market cap, liquidity, number of holders, trading history and a trading chart are shown here, with the price's 24h change under it. The price and the market cap are shown in dollars. The chart is Birdeye's, embedded in the page. A pull by the owner isn't marked on the chart or listed: the red circle around the owner's image says it. Under the chart, two tabs show the token's trades and its largest holders. A buy or sell that would fill more than 2.5% worse than quoted doesn't go through.

A buy is typed in dollars: what it pays. A sale is typed in the token: how many tokens to sell, with 10%, 25%, 50% and 75% of the member's tokens and Max (all of them) one press away. Amounts are typed with a dot and without commas (1679.20). A buy's field shows the SOL the amount comes to, and under it the tokens it buys; under a sale's field stands what the tokens bring. Max fills in all a buy can pay, or all of the member's tokens for a sale. A share fills in its tokens to one decimal, rounded down, and sells that; for a sale Max shows the tokens to one decimal and sells every one, the decimals not shown too. Once there is an amount, the box says what the member receives, the share of the supply and the fee, and the button names the amount ("Buy TT 12 | $50.00 (0.667 SOL)"). Before every buy a pop-up says what the token's creator can do. A token's own owner can't trade it. The trading history names each trader by their token number, or by their wallet where it owns no Bench token; the person behind a number shows only to those who may see them.

Presales are never publicly tradable. They are always only for connections of that person.

### 4. Profile

The profile of a person shows their name with a link to their X account, and under it their Bench handle with its @, whether their token is in its **Trusted Sale** or a **Live Token**, and whether the profile is **Private** or **Public**. It also shows the total amount of money available on Bench, divided into Balance and Portfolio. All values are shown in dollars, with the SOL amount underneath, to three decimals.

The profile is further divided into two parts: **My Token** and **My Portfolio**.

#### My Token

The My Token section (its tab names the token: "My Token (TT 9)") shows the token's full address in a box of its own, then the claimable fees, the market cap of the user's token, the amount of money a person is trusted with and the number of holders. Below that, it has three buttons:

1a. **Close Trusted Sale.** This can only be pressed once Bench has opened launches and while the trusted sale holds SOL, and stays off once pressed. It only comes back if an outage kept the token from launching for 7 days. It needs the owner's passkey fully set up in Settings ("Activate passkey", which registers it for pulls), though closing itself doesn't ask for it.
1b. **Claim fees.** This is naturally only possible after the token is live, so the button for closing the trusted sale can turn into this one once it is pressed.
2. **Publish Profile** This button makes the profile publicly available and lets everyone, not only connections, see which trust token is connected to that person and which other tokens that person invests in. This is permanent.
3a. **Announce Close** (in a box headed "Closing soon"). While the trusted sale is open, and once Bench has opened launches, the owner tells their connections that they mean to close it soon. After a confirmation, each connection gets an email that names nobody ("a connection is closing their Trusted Sale soon") and sees a small green circle around the owner's picture in their Connections for 3 days. It can't be taken back early, it can be pressed again once the 3 days are over, and the close ends it. Nothing on-chain changes.
3b. **Pull liquidity.** It takes the place of Announce Close once the token is live. This is basically the rug-everything button that takes all the money from the liquidity of the live token. It is only available once the token is live; money in the trusted sale cannot be pulled before launch. When that happens, the token price drops to close to 0 and the token can continue to be traded from there. Pressing it asks for the passkey, the only action on Bench that does each time (signing in asks for it once). Bench's program checks the passkey on-chain, so nobody can pull with the X account alone. Nothing about it is visible to anyone, on Bench or on-chain, until the pull has happened, so holders can't sell ahead of it. Once it has happened, the profile is public for good and the person's image carries a red circle.

Below that it shows the holders of that user's token, in three tabs: All, Connections (the holders the owner is connected with) and Market buyers (everyone else); while the trusted sale runs, its participants instead.

#### My Portfolio

The portfolio shows the number of open positions, how much was invested, the current value and the PnL. Each position is listed, with its token's 7-day price line, and has a link to the person's token page.

- **Current value:** the tokens held at the market's price, and an open deposit in a trusted sale at what was deposited, until the launch pays it out in tokens.
- **Invested:** what the tokens held now cost on average, the trading fee included, without network fees and account rent. Tokens from a trusted sale cost the deposit they were paid out for. Tokens sent in from elsewhere cost nothing, and the position is marked. Where a token's history doesn't add up to what is held, its cost isn't guessed: it is left out, and so is the PnL.
- Everything here is read by the member's own browser from the chain; Bench's server isn't told what a member holds.
- **A warning, where someone else holds a permission over the member's tokens** (since 2026-11-27): someone else may move tokens out of an account (a "delegate", which one signature can set, and which outlives the session that signed it), or can close it once it is empty. A delegate the member takes back with **Revoke**, for the network fee; a close authority only its holder can remove, so the member's tokens from a trusted sale then go to a new account of theirs. Trades never use the member's own wrapped-SOL account, so a permission on that one doesn't matter.
- **Tokens that wait:** after a launch, tokens from a trusted sale are paid only into an account of the member's that nobody else holds a permission over. Otherwise they wait, and the position says why and what to do; once the account is clean, Bench pays them in.

### 5. Settings

The Settings page is reached from the drop down menu. It holds four things:

- **Your passkey** (one per member since 2026-11-28). The card shows when it was made and last used, and whether it is fully set up, so that it approves pulls: an owner does that with "Activate passkey". A passkey is kept on the device itself by default (Windows Hello on a PC, the phone's own store on a phone), so every browser on that device can use it, and a synced one reaches the member's other devices. **Replace my passkey**, for a new device or a lost one, signs the member out and starts the replacement: X, a code to the confirmed address, a new passkey, and 7 days. Bench emails the address when it is asked for, and the current passkey stops it, here or on Bench's stop page while signed out. A replacement is offered only once the address is confirmed and at least 7 days old. When the new passkey takes over, an owner is offered the same change for their pull key, which waits its own 7 days. Until 2026-11-28 a member could add passkeys, held 6 days, and remove them; one passkey per member replaced that.
- **Email.** Changing the email address, approved with the passkey first: the address is the way back to a lost passkey. Since 2026-11-28 the old address gets a link that changes it back within 7 days, and an address Bench hasn't confirmed itself, every address from before included, shows "Confirm it". Since 2026-11-30 every member confirms an address at their first sign-in, before anything else: a phase-1 member types it in the sign-in's form, where their new passkey approves it, and a member signed in already types it in a pop-up, approved with the passkey. Bench never mails a code to an address on file it didn't confirm. A six-digit code goes to the new address, and the old address stays the member's until the code is entered; a change that waits can be dropped. Once the new address is confirmed, the member's other sessions end, and the old address is told that the account's address was changed, and warned that whoever changed it may also ask for a new passkey, which works only 7 days later and which any passkey the member still has stops.
- **Name.** Choosing a new display name. The Bench handle stays as it was chosen at sign-up.
- **Signing in** (since 2026-11-28). A note says what ends a session: a device stays signed in for up to 30 days; signing in again, on any device, signs out every other one, its signing key included; signing out or changing the email signs the other devices out of Bench, but a signing key someone copied from one of them works until the member's next sign-in or its 30 days are over.

### 6. Leaderboard

The leaderboard ranks everyone who holds live Bench tokens or has a deposit in a trusted sale by their portfolio value, the highest first: the tokens at the market's price, and a deposit at what was deposited, as My Portfolio counts them, in dollars. Each row shows the rank, who it is, the portfolio value, the number of the wallet's own token, and how much that token is trusted with. It shows 25 rows at a time, and more on request.

Who is behind a row shows as on the Trade page: only to their connections, to themselves, or to everyone once their profile is public or they have pulled liquidity. Otherwise the row shows the wallet's address, with its token number where it owns a Bench token: anyone can read that link from the chain, and it doesn't say who the person is. Bench never sends a name with a wallet or a token number; the viewer's browser puts it there, from what that viewer may see.

A signed-in member's own row is pinned on top, also while they hold nothing that counts. Their own browser works it out: what they hold is worth what My Portfolio says, and their place is where that stands among the values of the ranking, which every visitor gets alike. No request names their wallet, so Bench isn't told which row is theirs.

The ranking is worked out from the chain at most once a minute. While there are few live tokens (up to 50), each one's holders are read from the chain when someone looks; beyond that, a job reads and stores them, and the page says when they were read.

### 7. Map

The map shows Bench's network in three dimensions, to everyone, signed in or not. Each token is a circle with its token number in it, "TT" small over the number, as a token's connections are drawn on its page; a member who has connections but whose token isn't open yet is one too. Each connection is a line between two circles. A circle's size follows what the token is trusted with, compared with the token trusted with the most: from the smallest, for a token trusted with nothing, one still in its trusted sale, or a member without a token, to three times as wide. Dragging turns the map, the wheel or a pinch zooms, and a right-drag or two fingers move it. Clicking a circle does nothing. Bench's own test tokens aren't on it.

Pointing at a circle, or tapping it on a phone, shows a card: the token's price, market cap and 24h change, as on the Trade page, and its address with a copy button. The card stays while the pointer is on it, so the address can be copied; on a phone it stays until a tap elsewhere on the map. A token in its trusted sale shows "Trusted Sale" in place of the figures; a member without a token shows "No token yet", and no address. Who is behind a circle shows as on the Trade page: by their picture to themselves, to their connections, and to everyone once their profile is public or they have pulled liquidity; otherwise by number. A signed-in member's own circle has a teal ring, and their own connections are teal lines.

Every connection is public by token number on the map, also those of tokens still in their trusted sale (decided 2026-12-03). They are counted up to the same 10-minute mark as the site's other public figures and listed by number, so the map doesn't tell when a connection was made. Bench sends the map as numbers only, never a name; the viewer's browser puts the pictures there, from what that viewer may see. A token whose owner Bench hasn't confirmed shows with no lines and no picture, as its Trade row shows no people. Bench reads the map at most once a minute; the figures come every five seconds, as on the Trade page.
