# Connections: Trusted-Sale Access, Approvals and Storage

> **Status: DECIDED.** A connection gives two people access to each other's trusted sales. This file defines that logic, how the program enforces it (backend approvals), where connections are stored (phase 1's database, kept), and how phase 1 hands over to phase 2.
>
> The on-chain deposit rules live in `creator-withdrawal-model.md` (Connections).

## 1. What a connection gives

**Who can connect.** Anyone can sign up with X, but only **network members** can use the Connections page: see their invitations, accept them and invite others. A person joins the network with their first invitation, which can only come from someone already in it. That first invitation unlocks the page for good, even before it's accepted. Founders start the network.
- The server MUST check membership on every connections action (listing, accepting, inviting), not only hide the page.
- Founders are listed by X account id, not by handle, because a handle can change owners.
- People outside the network can still sign up, hold a balance and trade live tokens like anyone else. Without connections they have no trusted-sale access and no on-chain token.

A connection is a mutual statement of trust, made when one person accepts the other's invite. It's permanent, and it gives both people the same three things about each other:

1. **Access to the other's trusted sale while it's open.** Each can deposit into the other's trusted sale and take their own deposit back until the owner closes it. This is the only thing a connection unlocks on-chain, through the backend approval (see Approval flow).
2. **Knowing whose token it is.** Token numbers are public: every live token is listed as `TT <n>`. A connection also sees the person behind it, for example `TT 5 (@benchdotmarkets)`. Everyone else sees only `TT 5`, with no owner shown: an **anonymous token**. The owner is shown to everyone only if they publish their profile. An invite already shows the sender's token to the invited person, before they accept.
3. **Seeing what the other invests in.** Connected to Peter (`TT 3`), I see that he invests in `TT 7`. This is intended: investment decisions can follow what your network is invested in. The investments show token numbers only, so whose `TT 7` it is stays hidden unless I'm connected to that owner too.

A live token is public: anyone can trade it, and a connection needs no approval to do so. What a connection adds is knowing whose trust the token represents, so buying it is a **targeted buy**.

**What A can do with the token of a connection B, by the state of B's token:**

| B's token | What A can do |
|---|---|
| Being opened (the seconds after B's first connection) | Wait; it opens automatically |
| Trusted sale open | Deposit, and take the deposit back |
| Closed, launch in progress (seconds) | Nothing: deposits and withdrawals are frozen |
| Close lapsed after 7 days (outage) | Same as open |
| Live | Targeted buys and sells on the market, like any trader; tokens from an earlier deposit arrive automatically |

On the Connections page, the Trade button on a connection's row follows this table: Deposit while the sale is open, Buy once the token is live, otherwise disabled with the reason.

**Connections can be made at any time.** Access is checked at each deposit, not fixed when a trusted sale opens:
- **Both trusted sales open:** each can deposit into the other's sale right away.
- **One sale closed, one open:** the person whose sale is closed can still deposit into the other's open sale. The other can't enter the closed sale anymore; once that token is live, they can make targeted buys.
- **Both sales closed:** there is no trusted sale left to enter. The connection still shows each whose token the other's is, so both can make targeted buys.
- A connection made after a close never changes that launch: the amount was frozen at the close.
- If it's someone's first connection, their own token opens with it as usual, whatever the state of the other person's token.

## 2. Storage (MUST)

Phase 2 keeps phase 1's Postgres database (`frontend_demo`, live at bench.markets; Drizzle, `packages/db`). Only the server writes, on behalf of signed-in members.

| Table | What it holds |
|---|---|
| `users` | One row per member. Identity is the **X account id** (`x_user_id`), which survives handle changes. Also the X handle, name and avatar (refreshed at every sign-in), the Bench handle, a verified email, and `token_number`, assigned at sign-up. |
| `users.wallet_ciphertext`, `users.wallet_lookup_hash` | The member's Solana wallet, created in Turnkey at sign-up in its own Turnkey sub-organization. Stored encrypted and bound to the X account id, plus a keyed hash of the address for lookups. The key (`WALLET_ENCRYPTION_KEY`) lives outside the database, so the database alone can't link a person to a wallet. |
| `connection_requests` | Invites, addressed to an **X account id**, so they wait for people who aren't on Bench yet. Permanent: no withdraw and no ignore. |
| `connections` | Accepted invites: **one row per pair** (smaller user id first), linked to the invite that created it. Only the invited X account can accept. |

1. **Same database.** Phase 2 continues phase 1's database and migration history. Don't recreate tables, renumber ids or reassign token numbers.
2. **Identity is the X account id.** Handles are for display only: a handle can change owners, and invites must not follow it.
3. **Permanence is a database rule:** a trigger rejects `UPDATE` and `DELETE` on `connections`, and the app's database role has no rights to either. Its foreign keys to `users` change from `ON DELETE CASCADE` to `ON DELETE RESTRICT`; members are anonymized, never deleted.
4. **One wallet per member:** the Turnkey wallet from sign-up. It never changes once the member's token exists, because the token state is seeded by it. Approvals are only ever issued for this wallet, never for an address sent by the browser.
5. **Wallets stay encrypted.** Reuse phase 1's `wallet-crypto.ts` unchanged: the key derivation labels (`bench-wallet-encryption`, `bench-wallet-lookup`) and the binding to `wallet:<x_user_id>` must stay identical, or existing wallets can't be read. Back up `WALLET_ENCRYPTION_KEY` in a key-management service: losing it breaks the owner lookup for every token.
6. **No member↔wallet or member↔token column.** The owner of a token is found like this: mint → token state (on-chain) → owner wallet → `wallet_lookup_hash` → member. Never store a lookup hash next to a wallet address (for example in indexer tables); compute it when needed.
7. **No approvals table.** The on-chain deposits are the record. Logs must never pair a member with a wallet.
8. **Token names are `TT <n>`.** Phase 1's unused `formatToken` still says `PT`; change it if it's reused.

**Privacy note:** once tokens are on-chain as `TT 31`, the `token_number` next to the X account (and even the sign-up order) tells anyone with the database who owns which token, and through the token, which wallet. That's inherent to sign-up numbers. The database must be protected as sensitive; it already holds the private connection graph.

## 3. Transition from phase 1

1. Deploy phase 2 against the same database and apply its new migrations (the permanence rules above, plus new tables).
2. Nothing to copy: members, token numbers, wallets, pending invites and connections are already in place. Pending phase-1 invites stay valid.
3. **Every phase-1 member has a wallet** (phase 1 creates it at sign-up). The go-live job checks this first and stops if any member's `wallet_ciphertext` is empty.
4. **Go-live job: open every phase-1 trusted sale at once.** Creating a token needs no signature from its owner (`creator-withdrawal-model.md`, Token creation), so one job opens the trusted sale of every phase-1 member with at least one connection:
    - count them first; at roughly 0.01–0.02 SOL each, that's the cost
    - run every check in **Opening tokens safely**, then create the tokens in token-number order, resending until each exists (a second attempt for the same member fails harmlessly)
5. From then on, every first connection opens the new member's trusted sale automatically, and section 1 applies: connections can deposit as soon as a trusted sale is open.
6. **Sign-up is open to any X account; the network is not.** Move phase 1's invite check (a pending invite or a founder handle) from sign-up to network access (section 1): anyone can sign up, but only members with at least one invitation, and founders, can use the Connections page. Every phase-1 member is already in the network, since each signed up with an invitation or as a founder; carry the founders over by X account id. Everyone still gets their wallet and token number at sign-up; the on-chain token only comes with the first connection, so open sign-up costs Bench nothing on-chain.
7. If a separate database is ever unavoidable: copy it while phase 1 is read-only, keep every id and token number, set the token-number sequence above the highest number, and keep the same `WALLET_ENCRYPTION_KEY` and Turnkey organization.

## 4. Opening tokens safely (MUST)

Bench opens tokens without the owner's signature, both at go-live and at every first connection. Two things must hold: every token goes to the right member's wallet, and the link between a member and their wallet never leaves the backend.

**Right wallet.** A wrong pairing must be caught before anything is sent, and must be impossible to repeat on-chain:

1. **One member row in, one token out.** A single function derives the token's owner wallet and number from the same member row: the wallet by decrypting that row (the ciphertext only opens with that member's X account id, so no other member's wallet can come out), and the number from the same row. No lists or joins that pair wallets and numbers separately.
2. **Independent check with Turnkey.** Before sending, the backend confirms with Turnkey that the wallet sits in the Turnkey sub-organization belonging to this member's X account. Turnkey's record is independent of Bench's database, so a wrong pairing there is caught. **[VERIFY]** that Bench's Turnkey organization can read this for every member (the X account recorded for each sub-organization, and in which format).
3. **Unique on-chain.** The program allows one token per wallet (token-state PDA seeded by the wallet) and one token per number (a PDA seeded by the number), and builds the name `TT <n>` itself from that number. No bug can give a wallet or a number a second token, or give a token a name that doesn't match its number.
4. **Read back.** After the transaction lands, the backend reads the token from the chain and checks the owner wallet and number again. Until that passes, the token isn't shown and no approvals are issued for it.
5. **Stop on any mismatch.** A failed check stops the go-live job, or that single creation, before anything else is sent.
6. **Rehearse.** Tests for the creation function; the whole go-live job on devnet with generated members; then a dry run in production that runs every check, sends nothing and reports only counts.

**Hidden wallets.** Decrypted, the pairing of a member and their wallet exists only in the backend's memory while one of these steps runs:

1. It is never written to the database, logs, error reports, metrics, files or job output. Job output contains counts only; a failed check names the member's internal id, never a wallet or token.
2. A member's own wallet address is only sent to their own browser; no browser ever receives another member's wallet.
3. Answers from Turnkey stay in memory, like the decrypted wallet.
4. Tests, rehearsals and dry runs outside production use their own keys and generated members, never production data or keys.
5. The go-live job creates all tokens in one run, in token-number order, so creation times say nothing about who is who.

What this protects: people who don't know whose token it is can't link it to a person. Whoever does know (connections, people the owner invited, everyone once the profile is public) can find the owner's wallet on-chain and see what it invests in. That's intended (section 1).

## 5. Approval flow (MUST)

Approvals are only needed for trusted-sale deposits. Trading a live token and taking back your own deposit need none.

Before signing an approval, the backend checks, in this order:

1. The requester is signed in, has finished onboarding and has a wallet.
2. The mint is a Bench token (its token state is our program's PDA), and its trusted sale is open.
3. The owner is the member whose `wallet_lookup_hash` matches the owner wallet in the token state. No match: refuse.
4. The requester is not the owner.
5. A `connections` row exists for the two of them.
6. The buyer wallet is the requester's own wallet, decrypted on the server.
7. The amount is at least the technical minimum deposit (0.001 SOL).

Then it signs the 121-byte message `"bench-approval-v1"` (17) + program id (32) + buyer wallet (32) + mint (32) + `expires_at` (8, about 10 minutes ahead) and adds it as an Ed25519 instruction directly before `presale_deposit`. `bench_payer` pays the fee, and the member signs with their wallet. Approvals are rate-limited per member.

**Keys:**
- The approval key lives in a key-management service (for example a key in Bench's own Turnkey organization, used through Turnkey's API), never in an environment variable, a file or the database.
- Every environment (local, devnet, staging, mainnet) has its own approval key, so an approval from a test environment is useless on mainnet. The program id in the message also ties each approval to one program.
- The approval key only decides who may deposit. It can't move anyone's SOL or tokens.

**Environments:** dev login and mocks MUST NOT be part of production builds, and no other deployment may use the production database, approval key or `WALLET_ENCRYPTION_KEY`. Phase 1 already refuses its dev login in production; in phase 2, a fake login would be worth money.

## 6. Can the approval be worked around?

On-chain, no: a deposit needs a fresh approval, signed with Bench's key, for exactly the wallet that signs the deposit and exactly that token. Off-chain, the approval is as strong as Bench's backend.

| Way around it | Possible? | Why not, or what limits it |
|---|---|---|
| Deposit without an approval | No | The program requires the Ed25519 check directly before the deposit |
| Use someone else's approval | No | It names the buyer's wallet, and that wallet must sign the deposit |
| Get an approval for an outside wallet | No | The backend only approves the member's own Bench wallet |
| Connect without the owner's consent | No | A connection needs the owner to invite you or to accept your invite |
| Get into the network without an invitation | No | The server checks for a received invitation (or a founder's X account id) on every connections action |
| Take over an old X handle to inherit its invites | No | Invites point to X account ids, not handles |
| Make the signature check read other bytes in the transaction | No | Parser rules in `creator-withdrawal-model.md`: one signature, all data inside the Ed25519 instruction, deposit only at top level |
| Reuse a devnet or staging approval on mainnet | No | Each environment has its own approval key |
| Dev login in a deployment with production data | Must be impossible | Environment rule above |
| Write to Bench's database, or use the approval key | Yes | The accepted trust in Bench's backend. Limited by a private database, a least-privilege database role, the key in a key-management service, and rotation by the admin multisig |
| Take over a member's X account | Yes, today | X is the wallet's only credential. See Wallet authority below |
| A connection deposits for an outsider, or someone connects their own second X account | Yes | Accepted limit (`creator-withdrawal-model.md`, Known limit) |

## 7. Wallet authority (MUST)

Phase-1 wallets have one credential: signing in with X. Whoever takes over a member's X account controls their wallet, which for an owner includes pulling all liquidity of their token. The README already plans a passkey at onboarding.

1. Add a passkey to each member's Turnkey sub-organization: new members during onboarding (as in the README), phase-1 members at their first phase-2 sign-in.
2. From then on, signing a transaction requires the passkey; X sign-in alone only logs in to Bench. **[VERIFY]** the Turnkey setup on devnet: X sign-in must not be able to sign, while Turnkey still records which X account the wallet belongs to (the Turnkey check in Opening tokens safely relies on it).
3. Recovery after a lost passkey is part of the wallet setup **[VERIFY]**.
