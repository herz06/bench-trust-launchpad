//! Every account of every instruction, tried with wrong ones (step 10, part 1).
//!
//! For each of the program's 33 instructions a world is built where the
//! instruction lands. Then it is sent again with one thing wrong at a time,
//! each try on a copy of that world:
//! - each account swapped for: the same account of another token in the same
//!   world; a fresh wallet; the account's own data and lamports at another
//!   address, under another program and, for Bench's own accounts, under
//!   Bench; for a token account, an empty one of the same token and holder,
//!   which anyone can make; the System program; and, one by one, every other
//!   account of the same instruction;
//! - each writable account passed read-only, each signer unsigned or replaced
//!   by a funded stranger who signs;
//! - all of the other token's accounts at once;
//! - the instruction's data empty, cut short, one byte longer, and with
//!   another discriminator.
//!
//! What each try ended in is held against `fixtures/substitutions.txt`, which
//! names for every try who refused it and with which error
//! (`BENCH_WRITE_SUBSTITUTIONS=1` writes it anew). Independently of that file,
//! the rules here say what may happen at all:
//! - an account Bench checks must be refused by Bench itself, not by a program
//!   it passes the account on to. The one exception: another account of the
//!   instruction in a payer's place, which holds nothing, makes the System
//!   Program refuse to fund an account Bench creates before Bench's own check
//!   of the payer runs;
//! - an account only DLMM Pro checks (where it creates the accounts itself:
//!   the pool's in a launch's first step, the temporary order's in a pull)
//!   must be refused by someone;
//! - only the accounts named as free may take something else.
//!
//! Every key and address a try makes up is derived from the try itself, so a
//! run gives the same outcomes every time.
//!
//! Not here: the payout's remaining accounts (its tickets, wallets and
//! destinations), which `payout.rs` tries one by one, wrong ticket by wrong
//! ticket; nor the tickets a reveal names, which `fill.rs` tries.

mod common;

use common::dlmm::*;
use common::fill::*;
use common::launchpad::*;
use common::payouts::*;
use common::pulls::*;
use common::*;
use litesvm::LiteSVM;
use solana_sdk::{
    account::Account,
    instruction::Instruction,
    message::Message,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::Transaction,
};
use std::collections::{BTreeMap, HashMap};

// ------------------------------------------------------------------ the engine

/// Who must refuse a wrong account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rule {
    /// Bench's program itself: an Anchor constraint or Bench's own check
    /// (or the System Program, for an account Bench creates).
    Bench,
    /// Anyone: Bench passes the account on to DLMM Pro, which checks it.
    Callee,
    /// Nobody needs to: anyone may stand here (whoever pays the fee of an
    /// instruction anyone may send, or what an instruction anyone may send
    /// acts on).
    Free,
}

/// What a try ended in.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Outcome {
    Accepted,
    /// The first program that failed, and the error it gave: Anchor's name
    /// and the account it named where it logged one.
    Refused { by: String, error: String },
    /// A substitute that must sign is a key nobody holds (the System Program,
    /// a program's address): nobody can send it.
    Unsignable,
}

impl std::fmt::Display for Outcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Outcome::Accepted => write!(f, "ACCEPTED"),
            Outcome::Refused { by, error } => write!(f, "{by}: {error}"),
            Outcome::Unsignable => write!(f, "nobody can sign it"),
        }
    }
}

/// One wrong thing.
#[derive(Clone, Debug)]
enum Swap {
    /// The same account of the other token.
    Other,
    /// A wallet nobody uses yet (its key signs where it must).
    Fresh,
    /// The account's own data and lamports at another address, under its owner.
    CopySameOwner,
    /// The same under another program.
    CopyOtherOwner,
    /// A token account of the same token and holder, empty: what anyone can
    /// make for any mint and any holder.
    EmptyTokenAccount,
    /// The System Program.
    System,
    /// The account at another position of the instruction.
    Dup(usize),
    /// Read-only instead of writable.
    ReadOnly,
    /// Not a signer.
    Unsigned,
    /// A funded stranger who signs.
    Stranger,
}

impl Swap {
    fn label(&self, names: &[String]) -> String {
        match self {
            Swap::Other => "the other token's".into(),
            Swap::Fresh => "a fresh wallet".into(),
            Swap::CopySameOwner => "its data elsewhere, same owner".into(),
            Swap::CopyOtherOwner => "its data elsewhere, another owner".into(),
            Swap::EmptyTokenAccount => "an empty token account of the same token and holder".into(),
            Swap::System => "the System program".into(),
            Swap::Dup(j) => format!("`{}`", names[*j]),
            Swap::ReadOnly => "read-only".into(),
            Swap::Unsigned => "unsigned".into(),
            Swap::Stranger => "a stranger who signs".into(),
        }
    }
}

/// One instruction, in a world where it lands.
struct Case {
    /// The instruction's name in the IDL.
    name: &'static str,
    /// Which of the instruction's cases, where it has more than one.
    label: Option<&'static str>,
    svm: LiteSVM,
    /// The transaction's fee payer.
    payer: Keypair,
    /// Every key a transaction here may need a signature of.
    keys: Vec<Keypair>,
    /// The instructions directly before Bench's (a passkey or an approval check).
    before: Vec<Instruction>,
    /// Bench's instruction for the first token.
    ix: Instruction,
    /// The same instruction for the other token, where there is one.
    other: Option<Instruction>,
    /// Accounts that aren't checked by Bench itself; the rest are.
    rules: Vec<(&'static str, Rule)>,
}

/// The accounts' names of each instruction, from the IDL `anchor build` wrote.
fn idl_accounts() -> HashMap<String, Vec<String>> {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/idl/bench.json");
    let text = std::fs::read_to_string(path).expect("anchor/target/idl/bench.json: run `anchor build` first");
    let idl: serde_json::Value = serde_json::from_str(&text).unwrap();
    idl["instructions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|ix| {
            let names = ix["accounts"]
                .as_array()
                .unwrap()
                .iter()
                .map(|account| account["name"].as_str().unwrap().to_string())
                .collect();
            (ix["name"].as_str().unwrap().to_string(), names)
        })
        .collect()
}

const PROGRAMS: &[(Pubkey, &str)] = &[
    (PROGRAM_ID, "Bench"),
    (DLMM_PRO, "DLMM Pro"),
    (TOKEN_PROGRAM_ID, "SPL Token"),
    (TOKEN_2022, "Token-2022"),
    (SYSTEM_PROGRAM_ID, "System"),
    (MPL_ID, "Metaplex"),
    (ATA_PROGRAM, "Associated Token"),
    (COMPUTE_BUDGET, "Compute Budget"),
    (SECP256R1_PROGRAM_ID, "secp256r1"),
    (ED25519_PROGRAM_ID, "Ed25519"),
];

fn program_name(id: &str) -> String {
    PROGRAMS
        .iter()
        .find(|(key, _)| key.to_string() == id)
        .map(|(_, name)| name.to_string())
        .unwrap_or_else(|| id.to_string())
}

/// The Anchor error a log line names: "Name [account]".
fn anchor_error(line: &str) -> Option<String> {
    let code = line.split("Error Code: ").nth(1)?.split('.').next()?;
    match line.split("caused by account: ").nth(1).and_then(|rest| rest.split('.').next()) {
        Some(account) => Some(format!("{code} [{account}]")),
        None => Some(code.to_string()),
    }
}

/// Who refused a transaction, and why: the first program whose frame failed.
fn classify(result: TxResult) -> Outcome {
    let failed = match result {
        Ok(_) => return Outcome::Accepted,
        Err(failed) => failed,
    };
    let logs = &failed.meta.logs;
    let first_failure = logs.iter().position(|line| line.starts_with("Program ") && line.contains(" failed: "));
    let Some(at) = first_failure else {
        return Outcome::Refused { by: "the runtime".into(), error: format!("{:?}", failed.err) };
    };
    let line = &logs[at];
    let id = line["Program ".len()..].split(' ').next().unwrap_or("");
    let reason = line.split(" failed: ").nth(1).unwrap_or("").to_string();
    // The error that program logged, inside its own frame.
    let invoked = format!("Program {id} invoke");
    let frame_start = logs[..at].iter().rposition(|line| line.starts_with(&invoked)).unwrap_or(0);
    let frame = &logs[frame_start..at];
    let error = frame
        .iter()
        .rev()
        .find_map(|line| anchor_error(line))
        .or_else(|| frame.iter().any(|line| line.contains("already in use")).then(|| "already in use".to_string()))
        .unwrap_or(reason);
    Outcome::Refused { by: program_name(id), error }
}

impl Case {
    /// A key made up for one try, the same in every run.
    fn key_for(&self, what: &str) -> Keypair {
        let seed = format!("substitution|{}|{}|{what}", self.name, self.label.unwrap_or(""));
        Keypair::new_from_array(sha256(seed.as_bytes()))
    }

    fn title(&self) -> String {
        match self.label {
            Some(label) => format!("{} ({label})", self.name),
            None => self.name.to_string(),
        }
    }

    /// Every account's name, from the IDL, then the remaining accounts'.
    fn names(&self, idl: &HashMap<String, Vec<String>>) -> Vec<String> {
        let mut names = idl.get(self.name).unwrap_or_else(|| panic!("{} isn't in the IDL", self.name)).clone();
        assert!(names.len() <= self.ix.accounts.len(), "{}: fewer accounts than the IDL names", self.name);
        for i in names.len()..self.ix.accounts.len() {
            names.push(format!("remaining {i}"));
        }
        names
    }

    fn rule(&self, name: &str) -> Rule {
        self.rules.iter().find(|(n, _)| *n == name).map(|(_, rule)| *rule).unwrap_or(Rule::Bench)
    }

    /// Sends `ix` in place of Bench's instruction, on a copy of the world,
    /// after writing `accounts` into it and funding `funded`.
    fn send(&self, ix: Instruction, accounts: &[(Pubkey, Account)], extra_keys: &[&Keypair], funded: &[Pubkey]) -> Outcome {
        // Whole logs, so the program that refused is always found in them.
        let mut svm = self.svm.clone().with_log_bytes_limit(None);
        for (address, account) in accounts {
            svm.set_account(*address, account.clone()).unwrap();
        }
        for address in funded {
            svm.airdrop(address, 10 * LAMPORTS_PER_SOL).unwrap();
        }
        let mut ixs = vec![compute_limit_ix(1_400_000)];
        ixs.extend(self.before.iter().cloned());
        ixs.push(ix);
        let message = Message::new(&ixs, Some(&self.payer.pubkey()));
        let required = &message.account_keys[..usize::from(message.header.num_required_signatures)];
        let mut signers: Vec<&Keypair> = Vec::new();
        for key in required {
            let found = std::iter::once(&self.payer)
                .chain(self.keys.iter())
                .chain(extra_keys.iter().copied())
                .find(|keypair| keypair.pubkey() == *key);
            match found {
                Some(keypair) => signers.push(keypair),
                None => return Outcome::Unsignable,
            }
        }
        let tx = Transaction::new(&signers, message, svm.latest_blockhash());
        classify(svm.send_transaction(tx))
    }

    /// Whether `key` must sign in the transaction for a reason besides
    /// account `i` of Bench's instruction (the fee payer, an instruction
    /// before, another account).
    fn signs_elsewhere(&self, key: &Pubkey, i: usize) -> bool {
        *key == self.payer.pubkey()
            || self.before.iter().any(|ix| ix.accounts.iter().any(|m| m.pubkey == *key && m.is_signer))
            || self.ix.accounts.iter().enumerate().any(|(j, m)| j != i && m.pubkey == *key && m.is_signer)
    }

    /// The same for writable.
    fn writable_elsewhere(&self, key: &Pubkey, i: usize) -> bool {
        *key == self.payer.pubkey()
            || self.before.iter().any(|ix| ix.accounts.iter().any(|m| m.pubkey == *key && m.is_writable))
            || self.ix.accounts.iter().enumerate().any(|(j, m)| j != i && m.pubkey == *key && m.is_writable)
    }

    /// One wrong thing at account `i`; `None` where it doesn't apply.
    fn try_swap(&self, i: usize, swap: &Swap) -> Option<Outcome> {
        let meta = &self.ix.accounts[i];
        let key = meta.pubkey;
        let mut ix = self.ix.clone();
        let with = |ix: &mut Instruction, to: Pubkey| ix.accounts[i].pubkey = to;
        match swap {
            Swap::Other => {
                let to = self.other.as_ref()?.accounts.get(i)?.pubkey;
                if to == key {
                    return None;
                }
                with(&mut ix, to);
                Some(self.send(ix, &[], &[], &[]))
            }
            Swap::Fresh => {
                // A signer's substitute is a stranger who signs (below).
                if meta.is_signer {
                    return None;
                }
                let fresh = self.key_for(&format!("fresh {i}"));
                with(&mut ix, fresh.pubkey());
                Some(self.send(ix, &[], &[&fresh], &[]))
            }
            Swap::CopySameOwner | Swap::CopyOtherOwner | Swap::EmptyTokenAccount => {
                let mut account = self.svm.get_account(&key)?;
                if account.lamports == 0 || account.executable {
                    return None;
                }
                match swap {
                    // A forged account of Bench's own, which only a defect
                    // of Bench's could make: Bench's seeds must still tell.
                    // Another program's accounts can't be forged at all, so
                    // there it means nothing.
                    Swap::CopySameOwner if account.owner != PROGRAM_ID => return None,
                    // Any program can make accounts with any data it likes.
                    Swap::CopyOtherOwner => account.owner = self.key_for(&format!("owner {i}")).pubkey(),
                    Swap::EmptyTokenAccount => {
                        let token_account = account.owner == TOKEN_PROGRAM_ID || account.owner == TOKEN_2022;
                        if !token_account || account.data.len() < TOKEN_ACCOUNT_LEN || account.data[108] != 1 {
                            return None;
                        }
                        account.data[64..72].copy_from_slice(&0u64.to_le_bytes());
                    }
                    _ => {}
                }
                let to = self.key_for(&format!("copy {i} {swap:?}")).pubkey();
                with(&mut ix, to);
                Some(self.send(ix, &[(to, account)], &[], &[]))
            }
            Swap::System => {
                if key == SYSTEM_PROGRAM_ID {
                    return None;
                }
                with(&mut ix, SYSTEM_PROGRAM_ID);
                Some(self.send(ix, &[], &[], &[]))
            }
            Swap::Dup(j) => {
                let to = self.ix.accounts[*j].pubkey;
                if to == key {
                    return None;
                }
                with(&mut ix, to);
                Some(self.send(ix, &[], &[], &[]))
            }
            Swap::ReadOnly => {
                if !meta.is_writable || self.writable_elsewhere(&key, i) {
                    return None;
                }
                ix.accounts[i].is_writable = false;
                Some(self.send(ix, &[], &[], &[]))
            }
            Swap::Unsigned => {
                if !meta.is_signer || self.signs_elsewhere(&key, i) {
                    return None;
                }
                ix.accounts[i].is_signer = false;
                Some(self.send(ix, &[], &[], &[]))
            }
            Swap::Stranger => {
                if !meta.is_signer {
                    return None;
                }
                let stranger = self.key_for(&format!("stranger {i}"));
                with(&mut ix, stranger.pubkey());
                Some(self.send(ix, &[], &[&stranger], &[stranger.pubkey()]))
            }
        }
    }

    /// Every try of this case, as the lines of `fixtures/substitutions.txt`,
    /// and every broken rule.
    fn run(&self, idl: &HashMap<String, Vec<String>>) -> (Vec<String>, Vec<String>) {
        let names = self.names(idl);
        let mut lines = vec![format!("## {}", self.title())];
        let mut broken = Vec::new();

        // The instruction as it is must land, or nothing below means anything.
        let valid = self.send(self.ix.clone(), &[], &[], &[]);
        assert_eq!(valid, Outcome::Accepted, "{}: the instruction itself doesn't land", self.title());

        let fixed = [
            Swap::Other,
            Swap::Fresh,
            Swap::CopySameOwner,
            Swap::CopyOtherOwner,
            Swap::EmptyTokenAccount,
            Swap::System,
            Swap::ReadOnly,
            Swap::Unsigned,
            Swap::Stranger,
        ];
        for (i, name) in names.iter().enumerate() {
            if name.starts_with("remaining ") {
                continue;
            }
            let rule = self.rule(name);
            let rule_label = match rule {
                Rule::Bench => "checked by Bench",
                Rule::Callee => "checked by DLMM Pro",
                Rule::Free => "free",
            };
            lines.push(format!("{name} ({rule_label})"));
            let meta_is_signer = self.ix.accounts[i].is_signer;
            let title = self.title();
            let mut judge = |label: String, outcome: &Outcome, another_account: bool| {
                let allowed = match (rule, outcome) {
                    (Rule::Free, _) => true,
                    (_, Outcome::Unsignable) => true,
                    (_, Outcome::Accepted) => false,
                    (Rule::Callee, Outcome::Refused { .. }) => true,
                    (Rule::Bench, Outcome::Refused { by, error }) => {
                        by == "Bench"
                            // Another account of the instruction in a payer's
                            // place, which holds nothing, can't pay for an
                            // account Bench creates: the System Program
                            // refuses before Bench's own check of the payer.
                            || (by == "System"
                                && error == "custom program error: 0x1"
                                && meta_is_signer
                                && another_account)
                    }
                };
                if !allowed {
                    broken.push(format!("{title} / {name} / {label}: {outcome}"));
                }
            };
            for swap in &fixed {
                if let Some(outcome) = self.try_swap(i, swap) {
                    let label = swap.label(&names);
                    judge(label.clone(), &outcome, false);
                    lines.push(format!("  {label}: {outcome}"));
                }
            }
            // Every other account of the instruction, grouped by what it ended in.
            let mut dups: BTreeMap<Outcome, Vec<String>> = BTreeMap::new();
            for j in 0..self.ix.accounts.len() {
                if j == i || names[j].starts_with("remaining ") {
                    continue;
                }
                if let Some(outcome) = self.try_swap(i, &Swap::Dup(j)) {
                    judge(format!("`{}`", names[j]), &outcome, true);
                    dups.entry(outcome).or_default().push(names[j].clone());
                }
            }
            for (outcome, accounts) in dups {
                lines.push(format!("  another account ({}): {outcome}", accounts.join(", ")));
            }
        }

        // All of the other token's accounts at once.
        if let Some(other) = &self.other {
            let mut ix = self.ix.clone();
            for (meta, theirs) in ix.accounts.iter_mut().zip(&other.accounts) {
                meta.pubkey = theirs.pubkey;
            }
            let outcome = self.send(ix, &[], &[], &[]);
            // That is the other token's own instruction, which lands where
            // nothing binds the transaction to the first token. Where a passkey
            // or a deposit approval before it does, it must not.
            if outcome == Outcome::Accepted && !self.before.is_empty() {
                broken.push(format!("{} / all of the other token's accounts: accepted", self.title()));
            }
            lines.push(format!("all of the other token's accounts: {outcome}"));
        }

        // The data.
        let data = &self.ix.data;
        let mut wrong_discriminator = data.clone();
        wrong_discriminator[0] ^= 1;
        let tries: [(&str, Vec<u8>); 4] = [
            ("no data", Vec::new()),
            ("data cut short", data[..data.len() - 1].to_vec()),
            ("data one byte longer", [data.as_slice(), &[0]].concat()),
            ("another discriminator", wrong_discriminator),
        ];
        for (label, bytes) in tries {
            let mut ix = self.ix.clone();
            ix.data = bytes;
            let outcome = self.send(ix, &[], &[], &[]);
            // Anchor reads an instruction's arguments and ignores what follows
            // them, so a longer one lands like the instruction itself.
            let fine = match label {
                "data one byte longer" => outcome == Outcome::Accepted,
                _ => outcome != Outcome::Accepted,
            };
            if !fine {
                broken.push(format!("{} / {label}: {outcome}", self.title()));
            }
            lines.push(format!("{label}: {outcome}"));
        }
        (lines, broken)
    }
}

// ------------------------------------------------------------------ worlds

/// A funded wallet.
fn wallet(env: &mut Env) -> Keypair {
    let wallet = Keypair::new();
    env.svm.airdrop(&wallet.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
    wallet
}

/// Token A (TT 31) and token B (TT 32), both with their trusted sale open
/// and a deposit, launches open, each owner with a registered pull key.
fn open_world() -> (Launchpad, OtherToken) {
    open_world_on(Launchpad::new())
}

fn open_world_on(mut pad: Launchpad) -> (Launchpad, OtherToken) {
    pad.deposit(MIN_DEPOSIT * 10);
    pad.register_pull_key();
    let (other, _) = pad.other_token(32, &[MIN_DEPOSIT * 10]);
    pad.as_token(&other, |pad| pad.register_pull_key());
    (pad, other)
}

/// Both tokens live; a trader bought each, so their positions hold fees.
fn live_world() -> (Launchpad, OtherToken, Vec<Keypair>, Vec<Keypair>) {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL, 2 * LAMPORTS_PER_SOL]);
    let (other, other_wallets) = pad.other_live_token(32, &[LAMPORTS_PER_SOL]);
    let trader = pad.trader();
    pad.dlmm_buy(&trader, 3 * LAMPORTS_PER_SOL);
    let trader = pad.as_token(&other, |pad| pad.trader());
    pad.as_token(&other, |pad| pad.dlmm_buy(&trader, 3 * LAMPORTS_PER_SOL));
    (pad, other, wallets, other_wallets)
}

fn keys(list: &[&Keypair]) -> Vec<Keypair> {
    list.iter().map(|k| k.insecure_clone()).collect()
}

fn admin_case(name: &'static str, env: Env, ix: Instruction) -> Case {
    Case {
        name,
        label: None,
        keys: keys(&[&env.admin]),
        payer: env.payer.insecure_clone(),
        svm: env.svm,
        before: vec![],
        ix,
        other: None,
        rules: vec![],
    }
}

// ------------------------------------------------------------------ the cases

fn cases() -> Vec<Case> {
    let mut cases = Vec::new();

    // ---- the settings
    {
        let env = Env::bare();
        let ix = initialize_global_ix(&env.admin.pubkey(), ORIGIN.as_bytes());
        cases.push(admin_case("initialize_global", env, ix));
    }
    {
        let env = Env::new();
        let ix = set_origin_ix(&env.admin.pubkey(), b"https://bench.example");
        cases.push(admin_case("set_passkey_origin", env, ix));
    }
    {
        let env = Env::new();
        let ix = set_bench_payer_ix(&env.admin.pubkey(), &Pubkey::new_unique());
        cases.push(admin_case("set_bench_payer", env, ix));
    }
    {
        // The payer the admin named, confirming.
        let mut env = Env::new();
        let named = Keypair::new_from_array(sha256(b"substitution: the named payer"));
        let admin = env.admin.insecure_clone();
        ok(env.send(&[set_bench_payer_ix(&admin.pubkey(), &named.pubkey())], &[&admin]));
        let ix = accept_bench_payer_ix(&named.pubkey());
        cases.push(Case {
            name: "accept_bench_payer",
            label: None,
            keys: keys(&[&named, &env.admin]),
            payer: env.payer.insecure_clone(),
            svm: env.svm,
            before: vec![],
            ix,
            other: None,
            rules: vec![],
        });
    }
    {
        let env = Env::new();
        let ix = set_admin_ix(&env.admin.pubkey(), &Pubkey::new_unique());
        cases.push(admin_case("set_admin", env, ix));
    }
    {
        // The admin the current one named, confirming.
        let mut env = Env::new();
        let named = Keypair::new_from_array(sha256(b"substitution: the named admin"));
        let admin = env.admin.insecure_clone();
        ok(env.send(&[set_admin_ix(&admin.pubkey(), &named.pubkey())], &[&admin]));
        let ix = accept_admin_ix(&named.pubkey());
        cases.push(Case {
            name: "accept_admin",
            label: None,
            keys: keys(&[&named, &env.admin]),
            payer: env.payer.insecure_clone(),
            svm: env.svm,
            before: vec![],
            ix,
            other: None,
            rules: vec![],
        });
    }
    {
        let env = Env::new();
        let ix = set_approval_signer_ix(&env.admin.pubkey(), &Pubkey::new_unique());
        cases.push(admin_case("set_approval_signer", env, ix));
    }
    // The launch settings, on a deployment whose template and treasury are
    // set but whose launches aren't open yet.
    let settings = || {
        let mut pad = Launchpad::before_launches(31);
        let admin = pad.env.admin.insecure_clone();
        ok(pad.env.send(&[planned_dlmm_template_ix(&admin.pubkey())], &[&admin]));
        pad.set_treasury();
        pad.env
    };
    {
        let env = settings();
        let ix = freeze_template_ix(&env.admin.pubkey());
        cases.push(admin_case("freeze_template", env, ix));
    }
    {
        // Opening needs the template frozen first (the first review's H017).
        let mut env = settings();
        let admin = env.admin.insecure_clone();
        ok(env.send(&[freeze_template_ix(&admin.pubkey())], &[&admin]));
        let ix = open_launches_ix(&env.admin.pubkey());
        cases.push(admin_case("open_launches", env, ix));
    }
    {
        let env = settings();
        let ix = set_treasury_ix(&env.admin.pubkey(), &Pubkey::new_unique());
        cases.push(admin_case("set_treasury", env, ix));
    }
    {
        // Bench's half of a collection waits in `bench_fees`.
        let (mut pad, _, _, _) = live_world();
        pad.dlmm_collect();
        let treasury = pad.env.global().treasury;
        let ix = sweep_treasury_ix(&treasury);
        let env = pad.env;
        cases.push(Case { rules: vec![], ..admin_case("sweep_treasury", env, ix) });
    }

    // ---- a token and its trusted sale
    {
        let (pad, _) = open_world();
        let owner = Keypair::new();
        let mint = grind_mint();
        let other_owner = Keypair::new();
        let other_mint = grind_mint();
        let payer = pad.env.payer.insecure_clone();
        let ix = create_token_ix(&payer.pubkey(), &owner.pubkey(), &mint.pubkey(), 41, &arweave_uri(41));
        let other = create_token_ix(&payer.pubkey(), &other_owner.pubkey(), &other_mint.pubkey(), 42, &arweave_uri(42));
        cases.push(Case {
            name: "create_token",
            label: None,
            keys: keys(&[&mint, &other_mint]),
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(other),
            rules: vec![],
        });
    }
    {
        let (mut pad, other) = open_world();
        let depositor = wallet(&mut pad.env);
        let expires_at = pad.env.now() + 600;
        let approval = signed_ed25519_ix(
            &pad.approver,
            &approval_preimage(&PROGRAM_ID, &depositor.pubkey(), &pad.mint, expires_at),
        );
        let payer = pad.env.payer.insecure_clone();
        let ix = deposit_ix(&payer.pubkey(), &depositor.pubkey(), &pad.owner.pubkey(), &pad.mint, MIN_DEPOSIT);
        let theirs = deposit_ix(&payer.pubkey(), &depositor.pubkey(), &other.owner.pubkey(), &other.mint, MIN_DEPOSIT);
        cases.push(Case {
            name: "presale_deposit",
            label: None,
            keys: keys(&[&depositor]),
            payer,
            svm: pad.env.svm,
            before: vec![approval],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }
    {
        // A depositor with a deposit in both sales, past their approvals.
        let (mut pad, other) = open_world();
        let depositor = wallet(&mut pad.env);
        ok(pad.deposit_from(&depositor, MIN_DEPOSIT));
        pad.as_token(&other, |pad| ok(pad.deposit_from(&depositor, MIN_DEPOSIT)));
        pad.env.advance(601);
        let payer = pad.env.payer.insecure_clone();
        let ix = withdraw_ix(&payer.pubkey(), &depositor.pubkey(), &pad.owner.pubkey(), &pad.mint);
        let theirs = withdraw_ix(&payer.pubkey(), &depositor.pubkey(), &other.owner.pubkey(), &other.mint);
        cases.push(Case {
            name: "presale_withdraw",
            label: None,
            keys: keys(&[&depositor]),
            payer,
            svm: pad.env.svm.clone(),
            before: vec![],
            ix: ix.clone(),
            other: Some(theirs.clone()),
            rules: vec![],
        });
        // The same, sent and paid for by the depositor, without Bench: then
        // Bench's payer is an account of the instruction alone.
        cases.push(Case {
            name: "presale_withdraw",
            label: Some("sent by the depositor"),
            keys: vec![],
            payer: depositor.insecure_clone(),
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }
    {
        // Empty tickets in both sales, their approvals expired: anyone may
        // close either.
        let (mut pad, other) = open_world();
        let depositor = wallet(&mut pad.env);
        ok(pad.deposit_from(&depositor, MIN_DEPOSIT));
        ok(pad.withdraw(&depositor));
        pad.as_token(&other, |pad| {
            ok(pad.deposit_from(&depositor, MIN_DEPOSIT));
            ok(pad.withdraw(&depositor));
        });
        pad.env.advance(601);
        let payer = pad.env.payer.insecure_clone();
        let ix = close_ticket_ix(&payer.pubkey(), &ticket_pda(&pad.mint, &depositor.pubkey()));
        let theirs = close_ticket_ix(&payer.pubkey(), &ticket_pda(&other.mint, &depositor.pubkey()));
        cases.push(Case {
            name: "close_ticket",
            label: None,
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![("ticket", Rule::Free)],
        });
    }
    {
        let (pad, other) = open_world();
        let ix = close_sale_ix(&pad.owner.pubkey());
        let theirs = close_sale_ix(&other.owner.pubkey());
        cases.push(Case {
            name: "close_sale",
            label: None,
            keys: keys(&[&pad.owner, &other.owner]),
            payer: pad.env.payer.insecure_clone(),
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }
    {
        // Both tokens live, their depositors not paid yet.
        let (mut pad, other, wallets, other_wallets) = live_world();
        let (_, pairs) = pairs_for(&mut pad, &wallets[..1]);
        let (_, other_pairs) = pad.as_token(&other, |pad| pairs_for(pad, &other_wallets[..1]));
        let ix = payout_ix(&pad, &pairs);
        let theirs = pad.as_token(&other, |pad| payout_ix(pad, &other_pairs));
        cases.push(Case {
            name: "payout",
            label: None,
            keys: vec![],
            payer: pad.env.payer.insecure_clone(),
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }
    {
        // The batch that pays every depositor of the first token, and so moves
        // the dust and closes the payout vault.
        let (mut pad, other, wallets, other_wallets) = live_world();
        let (_, pairs) = pairs_for(&mut pad, &wallets);
        let (_, other_pairs) = pad.as_token(&other, |pad| pairs_for(pad, &other_wallets));
        let ix = payout_ix(&pad, &pairs);
        let theirs = pad.as_token(&other, |pad| payout_ix(pad, &other_pairs));
        cases.push(Case {
            name: "payout",
            label: Some("the last batch"),
            keys: vec![],
            payer: pad.env.payer.insecure_clone(),
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }
    {
        // In both tokens the first depositor's tokens wait: their account had
        // a delegate at the payout, revoked since (the second review's H-04).
        let (mut pad, other, wallets, other_wallets) = live_world();
        let park = |pad: &mut Launchpad, wallet: &Keypair| -> Instruction {
            let account = associated_account(pad, &wallet.pubkey());
            let delegate = Keypair::new_from_array(sha256(b"substitution: the delegate")).pubkey();
            ok(pad.env.send(&[approve_ix(&account, &delegate, &wallet.pubkey(), u64::MAX)], &[wallet]));
            let payer = pad.env.payer.insecure_clone();
            let threes = [pair(pad, &wallet.pubkey(), &account)];
            ok(payout(pad, &payer, &threes));
            ok(pad.env.send(&[revoke_ix(&account, &wallet.pubkey())], &[wallet]));
            claim_tokens_ix(pad, &wallet.pubkey(), &account)
        };
        let ix = park(&mut pad, &wallets[0]);
        let theirs = pad.as_token(&other, |pad| park(pad, &other_wallets[0]));
        cases.push(Case {
            name: "claim_tokens",
            label: None,
            keys: vec![],
            payer: pad.env.payer.insecure_clone(),
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }

    // ---- pull keys
    {
        // Two owners without a pull key yet.
        let (mut pad, _) = open_world();
        let owner = wallet(&mut pad.env);
        let other_owner = wallet(&mut pad.env);
        let passkey = SoftPasskey::from_seed("a new owner's passkey");
        let approval_ix = pad.env.key_approval_ix(&owner.pubkey(), &passkey.key(), FIRST_KEY);
        let (proof_ix, proof) = pad.env.proof(&passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
        let payer = pad.env.payer.insecure_clone();
        let ix = register_ix(&payer.pubkey(), &owner.pubkey(), passkey.key(), proof.clone());
        let theirs = register_ix(&payer.pubkey(), &other_owner.pubkey(), passkey.key(), proof);
        cases.push(Case {
            name: "register_pull_key",
            label: None,
            keys: keys(&[&owner, &other_owner]),
            payer,
            svm: pad.env.svm,
            before: vec![approval_ix, proof_ix],
            ix,
            other: Some(theirs),
            rules: vec![("payer", Rule::Free)],
        });
    }
    let key_change = |name: &'static str| {
        let (mut pad, other) = open_world();
        let owner = pad.owner.insecure_clone();
        let o = owner.pubkey();
        let passkey = SoftPasskey::from_seed(OWNER_PASSKEY);
        let second = SoftPasskey::from_seed("a second passkey");
        let (before, ix, theirs) = match name {
            "add_pull_key" => {
                let (approval_ix, approval) = pad.env.approval(&passkey, &o, ADD, &second.key(), &Opts::default());
                let (proof_ix, proof) = pad.env.proof(&second, &o, &second.key(), &Opts::default());
                let ix = add_ix(&o, second.key(), approval.clone(), proof.clone());
                let theirs = add_ix(&other.owner.pubkey(), second.key(), approval, proof);
                (vec![approval_ix, proof_ix], ix, theirs)
            }
            "remove_pull_key" => {
                ok(pad.env.add(&owner, &passkey, &second));
                let other_owner = other.owner.insecure_clone();
                ok(pad.env.add(&other_owner, &passkey, &second));
                let (approval_ix, approval) = pad.env.approval(&passkey, &o, REMOVE, &second.key(), &Opts::default());
                let ix = remove_ix(&o, second.key(), approval.clone());
                let theirs = remove_ix(&other.owner.pubkey(), second.key(), approval);
                (vec![approval_ix], ix, theirs)
            }
            "start_pull_key_recovery" => {
                let approval_ix = pad.env.key_approval_ix(&o, &second.key(), REPLACEMENT);
                let (proof_ix, proof) = pad.env.proof(&second, &o, &second.key(), &Opts::default());
                let ix = start_recovery_ix(&o, second.key(), proof.clone());
                let theirs = start_recovery_ix(&other.owner.pubkey(), second.key(), proof);
                (vec![approval_ix, proof_ix], ix, theirs)
            }
            "cancel_pull_key_recovery" => {
                ok(pad.env.start_recovery(&owner, &second));
                let other_owner = other.owner.insecure_clone();
                ok(pad.env.start_recovery(&other_owner, &second));
                let pending = pad.env.pull_keys(&o).unwrap().recovery_key;
                let (approval_ix, approval) = pad.env.approval(&passkey, &o, CANCEL, &pending, &Opts::default());
                let ix = cancel_recovery_ix(&o, approval.clone());
                let theirs = cancel_recovery_ix(&other.owner.pubkey(), approval);
                (vec![approval_ix], ix, theirs)
            }
            _ => unreachable!(),
        };
        Case {
            name,
            label: None,
            keys: keys(&[&owner, &other.owner]),
            payer: pad.env.payer.insecure_clone(),
            svm: pad.env.svm,
            before,
            ix,
            other: Some(theirs),
            rules: vec![],
        }
    };
    for name in ["add_pull_key", "remove_pull_key", "start_pull_key_recovery", "cancel_pull_key_recovery"] {
        cases.push(key_change(name));
    }

    // ---- DLMM Pro: the template
    {
        // A deployment at go-live with DLMM Pro loaded: the first template
        // creates its account.
        let mut pad = Launchpad::before_launches(31);
        load_dlmm_program(&mut pad.env);
        let env = pad.env;
        let ix = planned_dlmm_template_ix(&env.admin.pubkey());
        cases.push(admin_case("set_dlmm_template", env, ix));
    }

    // ---- DLMM Pro: the launch's two steps
    // Token A (TT 31) and token B (TT 32), both closed.
    let dlmm_closed_world = || {
        let mut pad = Launchpad::new();
        pad.deposit(MIN_DEPOSIT * 10);
        let (other, _) = pad.other_token(32, &[MIN_DEPOSIT * 10]);
        pad.close();
        pad.as_token(&other, |pad| pad.close());
        (pad, other)
    };
    {
        let (mut pad, other) = dlmm_closed_world();
        let payer = pad.env.payer.insecure_clone();
        let ix = pad.dlmm_create_pool_ix(&payer.pubkey(), DLMM_RENT_BUDGET);
        let theirs = pad.as_token(&other, |pad| pad.dlmm_create_pool_ix(&payer.pubkey(), DLMM_RENT_BUDGET));
        cases.push(Case {
            name: "dlmm_create_pool",
            label: None,
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            // Anyone may send the first step and pay for it. The pool is the
            // pair's launch pool, at an address Bench derives too. DLMM Pro
            // creates the pool's other accounts, at addresses it derives
            // itself; Bench reads each of them back before it records them.
            rules: vec![
                ("payer", Rule::Free),
                ("position_nft_account", Rule::Callee),
                ("position", Rule::Callee),
                ("oracle", Rule::Callee),
                ("reserve_x", Rule::Callee),
                ("reserve_y", Rule::Callee),
                ("tick_array_lower", Rule::Callee),
                ("tick_array_upper", Rule::Callee),
            ],
        });
    }
    // Both tokens' pools created, neither launched; with or without a bitmap
    // extension someone paid for.
    let dlmm_pools_world = |with_extension: bool| {
        let (mut pad, other) = dlmm_closed_world();
        let payer = pad.env.payer.insecure_clone();
        send_dlmm_create_pool(&mut pad, &payer);
        pad.as_token(&other, |pad| send_dlmm_create_pool(pad, &payer));
        // Every order revealed and filled, as Bench's backend does between
        // the two steps.
        for token in [None, Some(&other)] {
            let fill = |pad: &mut Launchpad| {
                pad.prepare_fill();
                pad.fill_all();
            };
            match token {
                None => fill(&mut pad),
                Some(other) => pad.as_token(other, fill),
            }
        }
        if with_extension {
            let funder = wallet(&mut pad.env);
            for token in [None, Some(&other)] {
                let a = match token {
                    None => pad.dlmm_addresses(),
                    Some(other) => pad.as_token(other, |pad| pad.dlmm_addresses()),
                };
                let create = Instruction {
                    program_id: DLMM_PRO,
                    accounts: anchor_lang::ToAccountMetas::to_account_metas(
                        &bench::dlmm_pro::client::accounts::InitializeTickBitmapExtension {
                            pool: a.pool,
                            tick_array_bitmap_extension: a.bitmap_extension,
                            funder: funder.pubkey(),
                            system_program: SYSTEM_PROGRAM_ID,
                        },
                        None,
                    ),
                    data: anchor_lang::InstructionData::data(
                        &bench::dlmm_pro::client::args::InitializeTickBitmapExtension {},
                    ),
                };
                ok(send_v1(&mut pad, &funder, &[create]));
            }
        }
        (pad, other, payer)
    };
    {
        let (mut pad, other, payer) = dlmm_pools_world(false);
        let ix = pad.dlmm_launch_ix(&payer.pubkey());
        let theirs = pad.as_token(&other, |pad| pad.dlmm_launch_ix(&payer.pubkey()));
        cases.push(Case {
            name: "dlmm_launch",
            label: None,
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            // Anyone may send the second step and pay for it. Every DLMM Pro
            // account is the one the first step recorded. The pool has no
            // bitmap extension, so whatever stands in its place isn't read
            // or passed on.
            rules: vec![("payer", Rule::Free), ("bitmap_extension", Rule::Free)],
        });
    }
    {
        let (mut pad, other, payer) = dlmm_pools_world(true);
        let ix = pad.dlmm_launch_ix(&payer.pubkey());
        let theirs = pad.as_token(&other, |pad| pad.dlmm_launch_ix(&payer.pubkey()));
        cases.push(Case {
            name: "dlmm_launch",
            label: Some("the pool has a bitmap extension"),
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            // Now the extension is DLMM Pro's account of this pool, and
            // Bench checks that itself before it passes it on.
            rules: vec![("payer", Rule::Free)],
        });
    }

    // ---- the bottom-up fill (step 15)
    {
        // Both tokens closed: the first call opens each book.
        let (mut pad, other) = dlmm_closed_world();
        let payer = pad.env.payer.insecure_clone();
        let ix = pad.open_fill_book_ix(&payer.pubkey());
        let theirs = pad.as_token(&other, |pad| pad.open_fill_book_ix(&payer.pubkey()));
        cases.push(Case {
            name: "open_fill_book",
            label: None,
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            // Anyone may open a book and pay its rent.
            rules: vec![("payer", Rule::Free)],
        });
    }
    {
        // Both books open at their full size, nothing revealed yet: one
        // order of each.
        let (mut pad, other) = dlmm_closed_world();
        pad.open_fill_book();
        pad.as_token(&other, |pad| pad.open_fill_book());
        let mine = pad.order_wallets();
        let ix = pad.reveal_ix(&mine[..1]);
        let theirs = pad.as_token(&other, |pad| {
            let wallets = pad.order_wallets();
            pad.reveal_ix(&wallets[..1])
        });
        cases.push(Case {
            name: "reveal_orders",
            label: None,
            keys: vec![],
            payer: pad.env.payer.insecure_clone(),
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }
    {
        // Both pools created and every order revealed: the fill.
        let (mut pad, other) = dlmm_closed_world();
        let payer = pad.env.payer.insecure_clone();
        send_dlmm_create_pool(&mut pad, &payer);
        pad.prepare_fill();
        pad.as_token(&other, |pad| {
            send_dlmm_create_pool(pad, &payer);
            pad.prepare_fill();
        });
        let ix = pad.fill_orders_ix(u32::MAX);
        let theirs = pad.as_token(&other, |pad| pad.fill_orders_ix(u32::MAX));
        cases.push(Case {
            name: "fill_orders",
            label: None,
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }
    {
        // A refund waits in a ticket whose wallet was emptied at the payout;
        // the wallet holds its minimum again.
        let mut pad = Launchpad::new();
        let emptied = pad.deposit_at(LAMPORTS_PER_SOL, 2 * LAMPORTS_PER_SOL - 1_000);
        let full = pad.deposit_at(LAMPORTS_PER_SOL, NO_LIMIT);
        pad.close();
        let payer = pad.env.payer.insecure_clone();
        send_dlmm_launch(&mut pad, &payer);
        let everything = pad.env.balance(&emptied.pubkey());
        let drain = Instruction {
            program_id: SYSTEM_PROGRAM_ID,
            accounts: vec![
                solana_sdk::instruction::AccountMeta::new(emptied.pubkey(), true),
                solana_sdk::instruction::AccountMeta::new(Keypair::new_from_array(sha256(b"substitution: the drain")).pubkey(), false),
            ],
            data: [2u32.to_le_bytes().as_slice(), &everything.to_le_bytes()].concat(),
        };
        ok(pad.env.send(&[drain], &[&emptied]));
        let wallets = [emptied.insecure_clone(), full];
        let (_, threes) = pairs_for(&mut pad, &wallets);
        ok(payout(&mut pad, &payer, &threes));
        assert!(pad.ticket(&emptied.pubkey()).is_some_and(|ticket| ticket.seal == REFUND_WAITING));
        let minimum = pad.env.rent_exempt(0);
        pad.env.send_lamports(&emptied.pubkey(), minimum);
        let ix = claim_refund_ix(&payer.pubkey(), &pad.mint, &emptied.pubkey());
        cases.push(Case {
            name: "claim_refund",
            label: None,
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: None,
            rules: vec![],
        });
    }
    {
        // Both tokens' closes lapsed with their books open: stale.
        let (mut pad, other) = dlmm_closed_world();
        pad.prepare_fill();
        pad.as_token(&other, |pad| pad.prepare_fill());
        let payer = pad.env.payer.insecure_clone();
        let ix = close_stale_fill_book_ix(&payer.pubkey(), &pad.owner.pubkey(), &pad.mint, pad.closed_at());
        let theirs = pad.as_token(&other, |pad| {
            close_stale_fill_book_ix(&payer.pubkey(), &pad.owner.pubkey(), &pad.mint, pad.closed_at())
        });
        pad.env.advance(7 * 86_400);
        cases.push(Case {
            name: "close_stale_fill_book",
            label: None,
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![],
        });
    }

    // ---- DLMM Pro: live tokens
    // Both tokens launched on DLMM Pro; a trader bought each, so their
    // positions hold SOL above the floor, and fees.
    let dlmm_live_world = |with_extension: bool| {
        let (mut pad, other, payer) = dlmm_pools_world(with_extension);
        send_dlmm_second_step(&mut pad, &payer);
        pad.as_token(&other, |pad| send_dlmm_second_step(pad, &payer));
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 3 * LAMPORTS_PER_SOL);
        let trader = pad.as_token(&other, |pad| pad.trader());
        pad.as_token(&other, |pad| pad.dlmm_buy(&trader, 3 * LAMPORTS_PER_SOL));
        (pad, other, payer)
    };
    for with_extension in [false, true] {
        let (mut pad, other, payer) = dlmm_live_world(with_extension);
        let (check, approval) = pad.pull_approval(&Opts::default());
        let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval.clone());
        let theirs = pad.as_token(&other, |pad| pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval));
        // The temporary order's two accounts aren't among these: DLMM Pro
        // creates them at addresses it derives from the order's NFT mint,
        // and Bench takes no other address in their places (the token state
        // signs the calls that take them).
        let mut rules = vec![
            // Whoever pays the fee only lends rent, all of which comes back.
            ("payer", Rule::Free),
        ];
        if !with_extension {
            // The pool has no bitmap extension, so whatever stands in its
            // place isn't read or passed on.
            rules.push(("bitmap_extension", Rule::Free));
        }
        cases.push(Case {
            name: "dlmm_withdraw_all",
            label: with_extension.then_some("the pool has a bitmap extension"),
            keys: keys(&[&pad.owner, &other.owner]),
            payer,
            svm: pad.env.svm,
            before: vec![check],
            ix,
            other: Some(theirs),
            rules,
        });
    }
    {
        let (mut pad, other, payer) = dlmm_live_world(false);
        let ix = pad.dlmm_claim_fees_ix(&payer.pubkey());
        let theirs = pad.as_token(&other, |pad| pad.dlmm_claim_fees_ix(&payer.pubkey()));
        cases.push(Case {
            name: "dlmm_claim_fees",
            label: None,
            keys: keys(&[&pad.owner, &other.owner]),
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![("payer", Rule::Free)],
        });
    }
    {
        let (mut pad, other, payer) = dlmm_live_world(false);
        let ix = pad.dlmm_collect_fees_ix(&payer.pubkey());
        let theirs = pad.as_token(&other, |pad| pad.dlmm_collect_fees_ix(&payer.pubkey()));
        cases.push(Case {
            name: "dlmm_collect_fees",
            label: None,
            keys: vec![],
            payer,
            svm: pad.env.svm,
            before: vec![],
            ix,
            other: Some(theirs),
            rules: vec![("payer", Rule::Free)],
        });
    }
    cases
}

// ------------------------------------------------------------------ the test

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/substitutions.txt");

/// `BENCH_SUBSTITUTION_ONLY=<instruction>`: only that instruction's cases,
/// held against their own sections of the recorded file. For trying one
/// change to the program quickly (each check removed once, step 11, part 4);
/// the whole test is the one that counts.
fn only_one_instruction(idl: &HashMap<String, Vec<String>>, cases: &[Case], name: &str) {
    let recorded = std::fs::read_to_string(FIXTURE).unwrap_or_default();
    let mut ran = 0;
    for case in cases.iter().filter(|case| case.name == name) {
        let (lines, broken) = case.run(idl);
        assert!(broken.is_empty(), "{} tries broke the rules:\n{}", broken.len(), broken.join("\n"));
        let section = format!("\n{}\n", lines.join("\n"));
        assert!(recorded.contains(&section), "{}: the outcomes differ from tests/fixtures/substitutions.txt", case.title());
        ran += 1;
    }
    assert!(ran > 0, "no case of `{name}`");
}

#[test]
fn every_wrong_account_is_refused_by_whoever_checks_it() {
    let idl = idl_accounts();
    let cases = cases();
    if let Ok(name) = std::env::var("BENCH_SUBSTITUTION_ONLY") {
        return only_one_instruction(&idl, &cases, &name);
    }
    let mut seen: Vec<&str> = cases.iter().map(|case| case.name).collect();
    seen.sort_unstable();
    seen.dedup();
    let mut all: Vec<&String> = idl.keys().collect();
    all.sort_unstable();
    assert_eq!(seen, all, "every instruction in the IDL has a case, and only those");

    let mut text = String::from(
        "# What each wrong account, signer and instruction data ended in\n\
         # (tests/substitution.rs; BENCH_WRITE_SUBSTITUTIONS=1 writes this file anew).\n",
    );
    let mut broken = Vec::new();
    for case in &cases {
        let (lines, case_broken) = case.run(&idl);
        text.push('\n');
        text.push_str(&lines.join("\n"));
        text.push('\n');
        broken.extend(case_broken);
    }
    assert!(broken.is_empty(), "{} tries broke the rules:\n{}", broken.len(), broken.join("\n"));

    if std::env::var("BENCH_WRITE_SUBSTITUTIONS").is_ok() {
        std::fs::write(FIXTURE, &text).unwrap();
    }
    let recorded = std::fs::read_to_string(FIXTURE).unwrap_or_default();
    if recorded != text {
        let differ: Vec<String> = text
            .lines()
            .zip(recorded.lines().chain(std::iter::repeat("")))
            .filter(|(now, then)| now != then)
            .take(20)
            .map(|(now, then)| format!("now:  {now}\nwas:  {then}"))
            .collect();
        panic!(
            "the outcomes differ from tests/fixtures/substitutions.txt (BENCH_WRITE_SUBSTITUTIONS=1 writes it):\n{}",
            differ.join("\n")
        );
    }
}
