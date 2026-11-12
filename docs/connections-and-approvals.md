# Connections: Trusted-Sale Access, Approvals and Storage

> **Status: DECIDED.** A connection gives two people access to each other's trusted sales. This file defines that logic, how the program enforces it (backend approvals), where connections are stored (phase 1's database, kept), and how phase 1 hands over to phase 2.
>
> The on-chain deposit rules live in `creator-withdrawal-model.md` (Connections).

## 1. What a connection gives

**Who can connect.** Anyone can sign up with X, but only **network members** can use the Connections page: see their invitations, accept them and invite others. A person joins the network with their first invitation, which can only come from someone already in it. That first invitation unlocks the page for good, even before it's accepted. Founders start the network.
- The server MUST check membership on every connections action (listing, accepting, inviting), not only hide the page.
- Founders are listed by X account id, not by handle, because a handle can change owners.
- An invite is addressed to the X account id that a lookup of the handle gives, never to an id the browser sends. The lookup goes to twitterapi.io (decided 2026-11-11).
- People outside the network can still sign up, hold a balance and trade live tokens like anyone else. Without connections they have no trusted-sale access and no on-chain token.
- **As built (2026-11-12):**
    - An invite is sent, and accepted, in one database transaction each, with a lock per pair of people: two requests at once leave one invite and one connection.
    - A member can send 50 invites in 24 hours.
    - Someone who has already been invited by the other person is pointed to that invite instead of sending a second one.
    - Only the invited X account can accept an invite.
    - The browser sends a handle and nothing else, and never learns an X account's id. The suggestions shown while a handle is typed come from twitterapi.io too. They say nothing about Bench: not whether an account is a member.
    - A handle is looked up for every invite and the answer is never kept, since a handle can change owners.

A connection is a mutual statement of trust, made when one person accepts the other's invite. It's permanent, and it gives both people the same three things about each other:

1. **Access to the other's trusted sale while it's open.** Each can deposit into the other's trusted sale and take their own deposit back until the owner closes it. This is the only thing a connection unlocks on-chain, through the backend approval (see Approval flow).
2. **Knowing whose token it is.** Token numbers are public: every live token is listed as `TT <n>`. A connection also sees the person behind it, for example `TT 5 (@benchdotmarkets)`. Everyone else sees only `TT 5`, with no owner shown: an **anonymous token**. The owner is shown to everyone only if they publish their profile, or once they have pulled liquidity (decided 2026-11-11): from then on the profile is public for good, as if they had published it. An invite already shows the sender's token to the invited person, before they accept. (An invite that was withdrawn in phase 1, before invites became permanent, shows nothing.)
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

On the Connections page, the button on a connection's row is Buy once the token is live and Deposit while it isn't. Both lead to the token's page, which follows this table and says the reason where nothing can be done. (Changed 2026-11-12, step 9, part 4. Before: the row's button itself followed the table, "otherwise disabled with the reason". The Connections page knows which tokens are live, not where a sale stands; the token's page does.) A row says nothing about a token, and offers no button, while Bench hasn't confirmed that the live token with the person's number is theirs.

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
| `users` | One row per member. Identity is the **X account id** (`x_user_id`), which survives handle changes. Also the X handle, name and avatar (refreshed at every sign-in), the Bench handle, a verified email, and `token_number`, assigned at sign-up. The display name and the email can be changed on the Settings page; the Bench handle can't. The five columns of an email code (`pending_email`, `email_code_hash`, `email_code_expires_at`, `email_code_sent_at`, `email_code_attempts`) hold the sign-up's code until `onboarded_at` is set, and a change of address's code afterwards, never both on one row: phase 1's schema comments `pending_email` as the sign-up's only, which stays as it is. |
| `users.wallet_ciphertext`, `users.wallet_lookup_hash` | The member's Solana wallet, created in Turnkey at sign-up in its own Turnkey sub-organization. Stored encrypted and bound to the X account id, plus a keyed hash of the address for lookups. The key (`WALLET_ENCRYPTION_KEY`) lives outside the database, so the database alone can't link a person to a wallet. |
| `connection_requests` | Invites, addressed to an **X account id**, so they wait for people who aren't on Bench yet. Permanent: no withdraw and no ignore. |
| `connections` | Accepted invites: **one row per pair** (smaller user id first), linked to the invite that created it. Only the invited X account can accept. |
| `users.profile_published_at` | When the member published their profile; empty while it is private. Set once: a trigger refuses every later change of it, for every role (migration `0011_onboarding_and_publishing`). That an owner has pulled, which makes a profile public too (section 1), is not stored: it is read from the chain. |
| `terms_acceptances` | Which version of Bench's terms a member accepted, and when: one row per member and version. Rows are only added. |
| `pending_closes` | Owners' signed `close_sale` transactions that Bench is still sending (`creator-withdrawal-model.md`, Launch reliability, item 1): one row per durable nonce account in use, holding the fully signed transaction. No member id: the transaction is all the resend needs. A row is never changed, and goes once its transaction can't land anymore. |
| `token_events`, `token_event_cursors` | What Bench's own program did on live tokens, read from the chain (`docs-index.md`, step 8): one row per pull, finished restart, fee claim and collection, named by the token's mint and the transaction's signature (one transaction can hold instructions for several tokens), with the amounts of the program's own event. Where a transaction's logs didn't give that event the row is there without amounts (a collection, which anyone can send, with what its own transfers moved), and where it can't be told what the program did in a transaction a row says so. Per token, the slot up to which its transactions have been read, every slot whole (migration `0010_whole_slot_cursors` put each cursor stored before that rule one slot back, so that slot is read again whole; no table changed). Copies of public chain data: no wallet and no member. Rows are only added; a cursor only moves forward. |
| `pull_checks`, `pull_check_outflows` | Each pull's check for front-running (`creator-withdrawal-model.md`, Pull without warning 7), named by the pull's transaction and its token's mint: where the pull sat in its block, which validator produced the block, and every transaction that took SOL out of the pool before it, by signature. No wallet: who sent one is found on the chain. Rows are only added. |

1. **Same database.** Phase 2 continues phase 1's database and migration history. Don't recreate tables, renumber ids or reassign token numbers.
2. **Identity is the X account id.** Handles are for display only: a handle can change owners, and invites must not follow it.
3. **Permanence is a database rule** (`packages/db`, migrations `0006_permanent_connections` and `0007_app_role`):
    - Triggers reject `UPDATE`, `DELETE` and `TRUNCATE` on `connections`, for every role, the database owner included. Its foreign keys to `users` change from `ON DELETE CASCADE` to `ON DELETE RESTRICT`; members are anonymized, never deleted.
    - Invites are permanent too: triggers reject `DELETE` and `TRUNCATE` on `connection_requests`. An `UPDATE` may only change the status, from pending to accepted, or bring back an invite ignored before invites became permanent (ignored to pending or accepted), together with `responded_at`. Who sent an invite, to whom and when never change.
    - The app connects as a member of the role `bench_app`, which has only the rights the app uses: read and insert on `connections` (no update or delete), no delete on `users` or `connection_requests`, no `TRUNCATE` anywhere, and no access to the migrations table. Every later migration that adds a table grants `bench_app` exactly what the app needs there: `0008_pending_closes` grants read, insert and delete on its table, and no update. `0009_token_events` grants read and insert on its four tables, and update on `token_event_cursors` alone: what was read from the chain is never changed or removed. `0011_onboarding_and_publishing` grants read and insert on `terms_acceptances`, and nothing new for publishing: the app could already update a member's row, and the trigger binds it like every role.
4. **One wallet per member:** the Turnkey wallet from sign-up. It never changes once the member's token exists, because the token state is seeded by it. Approvals are only ever issued for this wallet, never for an address sent by the browser.
5. **Wallets stay encrypted.** Reuse phase 1's `wallet-crypto.ts` unchanged: the key derivation labels (`bench-wallet-encryption`, `bench-wallet-lookup`) and the binding to `wallet:<x_user_id>` must stay identical, or existing wallets can't be read. Back up `WALLET_ENCRYPTION_KEY` in a key-management service: losing it breaks the owner lookup for every token.
6. **No member↔wallet or member↔token column.** The owner of a token is found like this: mint → token state (on-chain) → owner wallet → `wallet_lookup_hash` → member. Never store a lookup hash next to a wallet address (for example in indexer tables); compute it when needed. The pages do: which member owns each live token is worked out this way in the server's memory, checked against the member's own token number, and never written down (`docs-index.md`, step 9, part 2). `pending_closes` keeps to this: a signed close names its owner's wallet, as the chain will once it lands, and no member. Step 8's tables hold no wallet at all: a pull's row doesn't name its owner (the mint leads to them on the chain), and a transaction that took SOL out before a pull is stored by its signature. The only addresses in them are mints and validators' identities.
7. **No approvals table.** The on-chain deposits are the record. Logs must never pair a member with a wallet.
8. **Token names are `TT <n>`.** Phase 1's unused `formatToken` still says `PT`; change it if it's reused.

**Privacy note:** once tokens are on-chain as `TT 31`, the `token_number` next to the X account (and even the sign-up order) tells anyone with the database who owns which token, and through the token, which wallet. That's inherent to sign-up numbers. The database must be protected as sensitive; it already holds the private connection graph.

## 3. Transition from phase 1

1. Deploy phase 2 against the same database and apply its new migrations (the permanence rules above, plus new tables). That database is live: phase 1 keeps taking new members, invites and connections until phase 2 replaces it, so nothing may rely on a snapshot taken earlier.
    - **Two database URLs.** Migrations run as the database owner: the owner's URL is passed as `DATABASE_URL` to `packages/db`'s unchanged `migrate.ts`. The app connects with its own login role, a member of `bench_app` (Storage, rule 3), created at go-live with a password, never in a migration. Phase 1 uses one owner URL for both; that ends at go-live.
    - **Right database first.** Before any migration, `packages/db`'s `preflight.ts` checks, read-only, that the target recorded exactly phase 1's migrations 0000–0005 (same file hashes and timestamps) and nothing unknown, and stops otherwise. It prints counts only (members, connections, pending invites, members without a wallet), so a person can confirm it's the live database.
2. Nothing to copy: members, token numbers, wallets, pending invites and connections are already in place. Pending phase-1 invites stay valid.
3. **Every phase-1 member has a wallet** (phase 1 creates it at sign-up). The go-live job checks this first and stops if any member's `wallet_ciphertext` is empty.
4. **Go-live job: open every phase-1 trusted sale at once.** Creating a token needs no signature from its owner (`creator-withdrawal-model.md`, Token creation), so one job opens the trusted sale of every phase-1 member who has at least one connection when the job runs:
    - count them when the job starts; at roughly 0.01–0.02 SOL each, that's the cost
    - run every check in **Opening tokens safely**, then create the tokens in token-number order, resending until each exists (a second attempt for the same member fails harmlessly)
    - **Built 2026-11-09 as `npm run open-tokens`, in two modes:**
        - `--dry-run`: checks that every member has a wallet; the preflight (Bench's global settings name Bench's payer, Metaplex's program is there, the shared image is served with its pinned hash); every check for each connected member, in token-number order; the cost against `bench_payer`'s balance; and one simulated creation (rule 6 of Opening tokens safely). It uploads and sends nothing.
        - `--run --max-sol <SOL>`: two phases. First the same checks for everyone, and any failure stops the job before anything is sent. Then the tokens, in token-number order, one at a time, never spending more than the cap (checked against the estimate before the run and against what was actually spent during it).
        - Output is counts and amounts only; a failure names the member's internal id and the kind of failure, never a wallet, token or signature.
    - **Rehearsed on a devnet fork 2026-11-09** with generated members: the dry run, then a run that opened 8 tokens in 70 seconds for 0.1538 SOL, exactly the estimate.
    - **Verified on devnet 2026-11-09** with 8 generated members and real Arweave: the dry run, then runs that opened all 8 for 0.1538416 SOL, exactly the estimate. Two first attempts stopped before sending anything, because arweave.net took minutes to serve the new files (`creator-withdrawal-model.md`, Token creation, rule 5); a run then picked up where they stopped, skipping the tokens that existed.
5. From then on, every first connection opens the new member's trusted sale automatically, also for anyone who got their first connection while the job ran (a second attempt fails harmlessly), and section 1 applies: connections can deposit as soon as a trusted sale is open.
    - **The hook:** accepting an invite calls `openTokensForConnection`, which opens the token of whichever of the two has none yet. Two attempts at once are harmless, because the chain allows one token per wallet and per number, so there's no lock. **Verified on devnet 2026-11-09:** connecting a member who had a token to a new member opened only the new member's, in about 4 minutes, most of it waiting for arweave.net to serve the new file. So the accept path must open tokens in the background, never inside the request.
    - **The catch-up run:** the go-live job is idempotent (existing tokens are read back and skipped), so after go-live the same job, run again, opens any token that a failed or missed hook left behind. Scheduling it comes with deployment.
6. **Launches open later, with one switch.** Until Bench turns on the launch switch (`creator-withdrawal-model.md`, Closing the trusted sale, rule 6), nobody can close a trusted sale; deposits and withdrawals work as usual. Bench turns it on once, for every token, and can't turn it off again. Closing also needs a registered passkey (Wallet authority), which phase-1 members add at their first phase-2 sign-in.
7. **Sign-up is open to any X account; the network is not.** Move phase 1's invite check (a pending invite or a founder handle) from sign-up to network access (section 1): anyone can sign up, but only members with at least one invitation, and founders, can use the Connections page. Every phase-1 member is already in the network, since each signed up with an invitation or as a founder; carry the founders over by X account id. Everyone still gets their wallet and token number at sign-up; the on-chain token only comes with the first connection, so open sign-up costs Bench nothing on-chain.
8. If a separate database is ever unavoidable: copy it while phase 1 is read-only (it keeps changing otherwise), keep every id and token number, set the token-number sequence above the highest number, and keep the same `WALLET_ENCRYPTION_KEY` and Turnkey organization.
9. **Same X login, same sessions.** Production keeps phase 1's X app and its Turnkey OAuth 2.0 credential, and the callback path `/auth/turnkey/callback`, so the X logins recorded in phase-1 sub-organizations still match. Phase 2 keeps phase 1's session cookie and `sessions` table, so phase-1 sessions stay valid; members sign in with X once more to get a signing session in their browser (Wallet authority, item 1).

## 4. Opening tokens safely (MUST)

Bench opens tokens without the owner's signature, both at go-live and at every first connection. Two things must hold: every token goes to the right member's wallet, and the link between a member and their wallet never leaves the backend.

**Right wallet.** A wrong pairing must be caught before anything is sent, and must be impossible to repeat on-chain:

1. **One member row in, one token out.** A single function derives the token's owner wallet and number from the same member row: the wallet by decrypting that row (the ciphertext only opens with that member's X account id, so no other member's wallet can come out), and the number from the same row. No lists or joins that pair wallets and numbers separately.
2. **Independent check with Turnkey.** Before sending, the backend confirms with Turnkey that the wallet sits in the Turnkey sub-organization belonging to this member's X account. Turnkey's record is independent of Bench's database, so a wrong pairing there is caught. Bench's Turnkey organization has read-only access to every member's sub-organization, where an X login is recorded as `x:<numeric X user id>`; the backend compares that with the member's `x_user_id`. Every phase-1 login went through Turnkey, so phase-1 sub-organizations have it too (Turnkey's docs; settled 2026-11-08).
    - **Without a sign-in** (the go-live job, or a connection made while the owner is away), the check starts from the wallet, in three reads (built 2026-11-09): Turnkey must find the wallet's address in exactly one sub-organization, the member's saved one (`getSubOrgIds` with the filter `WALLET_ACCOUNT_ADDRESS`); that sub-organization must have exactly one X login, with subject `x:<x_user_id>` (`getUsers`); and exactly one Solana account, the saved address in the saved wallet (`getWalletAccounts`). Read-only.
    - **Rate limit:** Turnkey's limit is per plan and shared with members' sign-ins (Bench's organization is on Pro: 3 requests per second). The backend's checks run at 1 request per second, and wait a minute when Turnkey refuses one for the rate.
3. **Unique on-chain.** The program allows one token per wallet (token-state PDA seeded by the wallet) and one token per number (a PDA seeded by the number), and builds the name `TT <n>` itself from that number. No bug can give a wallet or a number a second token, or give a token a name that doesn't match its number.
4. **Read back.** After the transaction lands, the backend reads the token from the chain and checks the owner wallet and number again. Until that passes, the token isn't shown and no approvals are issued for it. The read-back checks every account `create_token` made: the token state (owner wallet, number, mint); the number's record, pointing to that mint; the mint (6 decimals, the full supply, no mint or freeze authority, sorting before wrapped SOL); the vault (the full supply, held for the token state, no delegate or close authority); the metadata (Metaplex's, with the name and symbol of the number, the uploaded link, unchangeable, the token state as update authority, no royalties, creators, collection or uses); and the trusted-sale vault (a System Program account without data, rent-exempt). Later steps run the same check (`verifyToken`) before approvals and in the indexer. Once a token has launched, its supply is in the pool: the vault then holds whatever isn't there or with holders (nothing, or what a pull's price drop didn't sell), so the read-back of a live token no longer asks for the full supply (fixed 2026-11-10: until then the catch-up run reported every launched token as failed).
5. **Stop on any mismatch.** A failed check stops the go-live job, or that single creation, before anything else is sent.
6. **Rehearse.** Tests for the creation function; the whole go-live job on devnet with generated members; then a dry run in production that runs every check, sends nothing and reports only counts. The dry run simulates one creation, for a throwaway wallet and token number 99,999,999, so it catches configuration problems without showing the RPC provider any member's wallet and number before go-live.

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

1. The requester is signed in, has finished onboarding, has accepted the terms as they stand now, and has a wallet. The terms are asked for since 2026-11-12: the server asks for both steps of the sign-up, not only the pages (`docs-index.md`, step 9, part 4, Known limits).
2. The mint is a Bench token (its token state is our program's PDA), and its trusted sale is open. A close that lapsed counts as open again, as in the program (`creator-withdrawal-model.md`, Closing the trusted sale, rule 5; built 2026-11-10).
3. The owner is the member whose `wallet_lookup_hash` matches the owner wallet in the token state. No match: refuse.
4. The requester is not the owner.
5. A `connections` row exists for the two of them.
6. The buyer wallet is the requester's own wallet, decrypted on the server.
7. The amount is at least the technical minimum deposit (0.001 SOL).

Then it signs the 121-byte message `"bench-approval-v1"` (17) + program id (32) + buyer wallet (32) + mint (32) + `expires_at` (8, about 10 minutes ahead) and adds it as an Ed25519 instruction directly before `presale_deposit`. `bench_payer` pays the fee, and the member signs with their wallet. Approvals are rate-limited per member.

**Built 2026-11-09:**
- **Prepare:** `POST /api/trusted-sale/prepare` runs the checks above in order. It builds the member's unsigned transaction: the approval and `presale_deposit` for a deposit, or `presale_withdraw` from the member's own ticket for a withdrawal. Every deposit gets a fresh approval, newer than the last one the member's ticket used.
- **Sign:** the member signs in their browser with their Turnkey session (`app/lib/trusted-sale/client.ts`).
- **Relay:** `POST /api/trusted-sale/relay` trusts nothing from the prepare step. It checks again:
  - the exact transaction and its accounts, for the member's own wallet and this token;
  - the approval (Bench's key, this program, wallet and token, its time window);
  - the minimum, and the checks above;
  - the member's signature.

  Then `bench_payer` signs, and the relay simulates, sends and confirms.
- **Both routes** are same-origin only and rate-limited per member, and their logs carry refusal codes only.
- **Withdrawals need no approval.** The relay pays their fee as well, but the program doesn't need Bench's signature for one, so a depositor can also withdraw without Bench.
- **Verified on devnet 2026-11-09** with generated members: deposits, withdrawals, a deposit again right after a withdrawal, and a refusal for a member who wasn't connected.

**Keys:**
- The approval key lives in a key-management service (for example a key in Bench's own Turnkey organization, used through Turnkey's API), never in an environment variable, a file or the database. Exception for local development and devnet (decided 2026-11-09): a gitignored keypair file, like `bench_payer`'s. Production refuses a file, and the key-management signer comes before go-live.
- Every environment (local, devnet, staging, mainnet) has its own approval key, so an approval from a test environment is useless on mainnet. The program id in the message also ties each approval to one program.
- The approval key only decides who may deposit. It can't move anyone's SOL or tokens.

**Environments:** dev login and mocks MUST NOT be part of production builds, and no other deployment may use the production database, approval key or `WALLET_ENCRYPTION_KEY`. Phase 1 already refuses its dev login in production; in phase 2, a fake login would be worth money.

## 6. Can the approval be worked around?

On-chain, no: a deposit needs a fresh approval, signed with Bench's key, for exactly the wallet that signs the deposit and exactly that token. Off-chain, the approval is as strong as Bench's backend.

| Way around it | Possible? | Why not, or what limits it |
|---|---|---|
| Deposit without an approval | No | The program requires the Ed25519 check directly before the deposit |
| Reuse an approval, even after taking the deposit back | No | Each deposit needs an approval newer than the last one the depositor's ticket used, and the ticket keeps it until that approval has expired |
| Bench keeps a depositor from taking their SOL back | No | `presale_withdraw` doesn't need Bench's signature: without Bench, the depositor sends it and pays the fee (decided 2026-11-09) |
| Use someone else's approval | No | It names the buyer's wallet, and that wallet must sign the deposit |
| Get an approval for an outside wallet | No | The backend only approves the member's own Bench wallet |
| Connect without the owner's consent | No | A connection needs the owner to invite you or to accept your invite |
| Get into the network without an invitation | No | The server checks for a received invitation (or a founder's X account id) on every connections action |
| Take over an old X handle to inherit its invites | No | Invites point to X account ids, not handles |
| Make the signature check read other bytes in the transaction | No | Parser rules in `creator-withdrawal-model.md`: one signature, all data inside the Ed25519 instruction, deposit only at top level |
| Reuse a devnet or staging approval on mainnet | No | Each environment has its own approval key |
| Dev login in a deployment with production data | Must be impossible | Environment rule above |
| Write to Bench's database, or use the approval key | Yes | The accepted trust in Bench's backend. Limited by a private database, a least-privilege database role, the key in a key-management service, and rotation by the admin multisig |
| Take over a member's X account | Partly | X sign-in signs everything except a pull: moving the wallet's SOL, deposits, closing the sale, claiming fees. See Wallet authority below |
| Pull liquidity without the owner's passkey | No | `withdraw_all` checks a passkey signature on-chain, whoever sends it. See Wallet authority below |
| A connection deposits for an outsider, or someone connects their own second X account | Yes | Accepted limit (`creator-withdrawal-model.md`, Known limit) |

## 7. Wallet authority (MUST)

Phase-1 wallets have one credential: signing in with X, through Turnkey. That stays, with one exception: pulling liquidity also needs the owner's passkey, and the program checks it on-chain.

1. **X sign-in signs everything except the pull:** deposits and taking them back, closing the trusted sale, claiming fees, trading, and sending SOL out of the wallet. Turnkey's setup stays as in phase 1, with no passkey in Turnkey. Accepted: whoever takes over a member's X account can move the wallet's SOL, claim its fees and close its trusted sale, but can't pull.
    - **How Turnkey signs** (confirmed by the Turnkey team, 2026-11-09):
        - `signTransaction` adds only the member's signature and returns the rest of the transaction unchanged. That holds for a durable nonce, for secp256r1 instructions, and for an empty fee-payer slot, which `bench_payer` signs afterwards.
        - The member's wallet, passed as `signWith`, must be a required signer of the transaction, or Turnkey adds no signature.
        - Bench's relay checks the signers before it adds `bench_payer`'s signature. `cancel_pull_key_recovery` has no wallet signer, so it needs no Turnkey signature.
        - **The close** is signed this way too (built 2026-11-10): Bench prepares it on a durable nonce, the browser signs (`app/lib/close-sale/client.ts`), and Bench's relay checks it again before `bench_payer` signs (`creator-withdrawal-model.md`, Closing the trusted sale). Tested with injected signing and, end to end, with the fake-Turnkey wallet's key. **[VERIFIED on devnet 2026-11-12, in a browser through the Turnkey session** (the fake organization of development builds), step 9, part 7**]:** `smoke4` closed TT 20 on My Token with one signature, the browser having built the close again and found it the same; the token launched within 80 seconds.
        - **The pull** is signed this way too (built 2026-11-10), after the passkey has approved it: the browser builds it, signs it (`app/lib/pull/client.ts`), and Bench's relay checks it before `bench_payer` signs (`creator-withdrawal-model.md`, Pull without warning 3). Tested with injected signing and, end to end, with the fake-Turnkey wallet's key and a software passkey. **[VERIFIED on devnet 2026-11-10, in a browser with a real passkey (Windows Hello, synced) against the fake Turnkey organization:** signed in with the fake X login, the owner of TT 9 pulled on `/dev/pull`. The passkey approved, the browser signed through its Turnkey session, and Bench's relay checked the pull, signed for `bench_payer` and sent it: signature `aJQNpGwu9BDjwnpsGTEYx5hR5f2hizCPf723urXCRtPy5K9DuMvm3rDFdD9qChedP98UL4dxRtF1iVP1y22SL8f`, a version 1 transaction of 1,208 bytes with the standard client data. 0.019819968 SOL arrived in the owner's wallet, and the pull keys' counter went from 4 to 5.**]** **[VERIFIED again on devnet 2026-11-12, on the real page** (My Token, step 9, part 7), in Chrome, with the same passkey**]:** the owner of TT 9 pulled from their profile: signature `2Hw6yZ2wMh6S7sLRC7eQopgeV8T1rs1sezuSzei1wWo3KoJ5K7AZnF5LtxeJyPfzSTAPvEh8xJj7K34HZuowZqYd`, 0.010088186 SOL to the owner, the token's second pull.
        - **The fee claim** is signed this way too (built 2026-11-10), with no passkey: Bench prepares it on a recent blockhash, the browser signs (`app/lib/claim-fees/client.ts`), and Bench's relay builds it again, compares and simulates before `bench_payer` signs (`creator-withdrawal-model.md`, Requirement 5). Tested with injected signing and, end to end, with the fake-Turnkey wallet's key. **[VERIFIED on devnet 2026-11-10, in a browser against the fake Turnkey organization:** signed in with the fake X login, the owner of TT 9 claimed on `/dev/pull`. The browser signed through its Turnkey session and Bench's relay checked the claim, signed for `bench_payer` and sent it: signature `3YwGQ1VvMPz13EAqqNWrt4rU2jqaNpef4pGaznZSriSpCMdkuzYa1JX7zMHj3KKNDHLpu4e6iaJ4W2mEsLH968Xr`, a version 1 transaction of 882 bytes that carries `claim_fees` alone, with no passkey check. 60,011 lamports arrived in the owner's wallet.**]**
    - **How the browser gets its signing session** (built 2026-11-09, modeled on bench-network's working integration; Turnkey's docs: "Bring your own auth", "Social logins", "Sessions"):
        - At each X sign-in the browser makes a new P-256 key in IndexedDB, non-extractable (`@turnkey/core`), and runs the X authorization itself. Its pending state (state, PKCE verifier, the key's public half) stays in the browser for 10 minutes.
        - The X login binds that key: the OIDC token's nonce is SHA-256 of the key's lowercase hex text (Turnkey's rule, checked against its example). Bench's server computes the nonce from the key and uses its own redirect URI, never the browser's.
        - Bench's backend, with the parent organization's API key, signs the member in (phase 1's rules, open sign-up, §3.7), then checks Turnkey's record: the sub-organization found by this X login must be exactly the member's saved one, holding exactly the saved wallet. Any difference stops the sign-in.
        - Then `oauthLogin` registers the key on the member's sub-organization, and the backend checks the session token Turnkey returns (signature, organization, key, read-write, expiry) before the browser stores it.
        - **30 days, one device:** the signing session lasts 30 days and ends together with Bench's session, with no renewal. Each sign-in ends the member's other signing sessions (`invalidateExisting`), so one browser can sign at a time. Sign-out ends Bench's session and deletes the browser's key.
        - The browser signs only after checking that its session holds the member's own wallet (the address Bench sent that browser), and checks Turnkey's answer: same message, the member's valid signature added, every other signature slot unchanged.
        - **The relay takes the member from Bench's session**, never from the request, and serves network members only (§1: founders by X account id, or anyone who received an invitation), since Bench pays and only they have a token. A signed-in member's transaction must carry their own signature; Bench's server never signs for a member. Sign-in, sign-out and the relay accept same-origin requests only.
        - Until go-live, development and tests run against a **fake Turnkey organization** (dev builds only, never in production builds): the same calls and checks, with a fake X login. The real organization is first used at go-live, checked with one account before announcing.
        - **[VERIFIED 2026-11-09 against the fake Turnkey organization, in a browser with Windows Hello:** signed in with the fake X login, then register, add, remove, start recovery and cancel recovery, each signed in the browser through `@turnkey/core` and relayed, on Surfpool and then on devnet. All ten landed as version 1 transactions; afterwards the account had one key, counter 4, in the 223-byte layout. Cancelling carried no wallet signature. Sign-out ended the session. The same five pass in `tests/e2e/pull-keys.e2e.test.ts` through `signTurnkeySolanaTransaction`, with no member signer on the server.**]**
2. **The pull needs a passkey.** Each network member creates a passkey on Bench: WebAuthn, with Bench's top-level domain as the relying party. Fix that domain before the first passkey, because passkeys can't move to another domain. The passkey's P-256 public key is stored on-chain as the wallet's **pull key**, in a `pull_keys` PDA seeded by the wallet. It holds the owner, up to 4 keys (compressed, 33 bytes each), a counter and a pending recovery (replacement key and start time): 223 bytes, for which Bench pays the rent, about 0.0018 SOL. Registering the first key (`register_pull_key`) needs the wallet's signature and a signature from the new passkey, so a wrong key can't lock the owner out **[VERIFIED on devnet 2026-11-08 with a real passkey: a proof by another key is refused (`spike/scripts/13-pull-passkey.ts`)]**. Every passkey signature must come from Bench's site: the program compares the WebAuthn origin with the one in its global settings. `withdraw_all` verifies a fresh passkey approval itself (`creator-withdrawal-model.md`, Pull without warning, item 1). Every key change and every pull increases the counter, and each passkey approval names its current value, so an approval works only once. `close_sale` requires a registered pull key, so no token goes live without one.
3. **Set up in Settings (decided 2026-11-11; before that: registered at onboarding).** Nobody is asked for a passkey at sign-up. A member sets it up on the Settings page, and it is only ever asked for to pull. `close_sale` still requires a registered pull key, so an owner without one is sent to Settings before they can close their trusted sale. Members outside the network don't need one, since they have no token. A first passkey needs the finished sign-up and the accepted terms, on Bench's server too: Bench pays its account's rent (decided 2026-11-12; step 9, part 6). Accepted: until a member has registered, whoever takes over their X account could register a key of their own.
4. **Changing keys.** None of these needs Bench's signature: Bench pays the fees but can't block a key change.
    - **Adding** a key (`add_pull_key`) needs the wallet's signature, an approval by one of the registered keys and a signature from the new passkey. **Removing** one (`remove_pull_key`) needs the wallet's signature and an approval by a registered key, the one being removed included. The last key can't be removed.
    - **Every passkey lost:** a replacement signed with the wallet alone (`start_pull_key_recovery`, with a signature from the replacement passkey) takes effect only after 7 days. The old keys keep working until then. Starting again replaces the pending replacement and restarts the 7 days. Adding or removing keys leaves a pending recovery as it is.
    - Any registered key can cancel a recovery during that time (`cancel_pull_key_recovery`), without the wallet's signature, so a member who has lost their X account can still stop a hostile one. Bench emails the member when one starts. Bench's mails go out through Resend (decided 2026-11-11).
        - **Built 2026-11-12 (step 9, part 6):** the mail goes out once a replacement sent through Bench's relay has landed, to the member's confirmed address (`app/lib/server/passkey-notice.ts`), also where the relay didn't see it land in its time: a watch after the answer follows it until it has landed or its blockhash has run out. A replacement sent without Bench's relay is not mailed: that needs a watch of the chain (Not in step 9).
        - **Decided 2026-11-12 (step 9, part 6): two gaps are accepted.** Bench's relay asks for a signed-in session, so a member who has lost their X account can stop a replacement only by sending `cancel_pull_key_recovery` themselves, not through Bench's page. And whoever holds a member's X account can change the member's email address on the Settings page first, so the mail about a replacement then goes to them. The notice that goes to the old address after a change warns of that: whoever changed it may also start replacing the passkeys, a replacement takes effect after 7 days, and any passkey the member still has stops it on the Settings page once they are signed in.
    - After 7 days the replacement becomes the only key the next time the keys are used; nobody has to send a transaction to finish it.
    - Accepted: a member who has lost both their passkeys and their X account can't be protected.
    - **[VERIFIED on devnet 2026-11-09 with a real passkey (Windows Hello):** register, add, remove, start recovery and cancel recovery all landed. Each was one version 1 transaction that Bench's relay checked, signed for `bench_payer` and sent. The account afterwards has the 223-byte layout, one key and counter 4. The same five pass in `tests/e2e/pull-keys.e2e.test.ts` on devnet, as do the program's refusals of a stale approval and of a removed key's approval.**]**
