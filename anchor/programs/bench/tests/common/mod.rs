//! Test harness: LiteSVM with the secp256r1 precompile, Bench's program, and
//! a software P-256 passkey that produces WebAuthn-format assertions.
//!
//! Challenges and clientDataJSON are built here independently of the program
//! (plain SHA-256 and string formatting), so the tests check the program
//! against the format, not against itself.

#![allow(dead_code)]

pub mod dlmm;
pub mod fill;
pub mod launchpad;
pub mod payouts;
pub mod pulls;

use anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData, ToAccountMetas};
use bench::{ClientData, PasskeyApproval, PullKeys, TokenNumber, TokenState};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};
use sha2::{Digest, Sha256};
use solana_sdk::{
    clock::Clock,
    instruction::{AccountMeta, Instruction, InstructionError},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::{Transaction, TransactionError},
};

pub const PROGRAM_ID: Pubkey = bench::ID;
/// The origin the test Global is initialized with.
pub const ORIGIN: &str = "http://localhost:3000";
/// The WebAuthn relying party (authenticatorData's rpIdHash).
pub const RP_ID: &str = "localhost";
/// The test clock's start: a realistic Unix time.
pub const NOW: i64 = 1_800_000_000;
pub const LAMPORTS_PER_SOL: u64 = 1_000_000_000;
pub const DAY: i64 = 24 * 60 * 60;
pub const RECOVERY_DELAY: i64 = 7 * DAY;

pub const FLAGS_UP_UV: u8 = 0x05;
pub const CHROME_EXTRA_MEMBER: &str = ",\"other_keys_can_be_added_here\":\"do not compare clientDataJSON against a template. See https://goo.gl/yabPex\"";

pub const SECP256R1_PROGRAM_ID: Pubkey = bench::SECP256R1_PROGRAM_ID;
pub const INSTRUCTIONS_SYSVAR_ID: Pubkey = bench::INSTRUCTIONS_SYSVAR_ID;

/// P-256 group order (big-endian). The precompile accepts only s <= n/2.
pub const P256_ORDER: [u8; 32] = [
    0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xbc, 0xe6, 0xfa, 0xad, 0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51,
];

pub type TxResult = Result<TransactionMetadata, FailedTransactionMetadata>;

/// Bench's program as `anchor build` left it, read once when the first test
/// runs, not compiled into the tests: a rebuilt program needs no rebuilt
/// tests. `BENCH_PROGRAM_SO` names another build to test instead (the run
/// that removes each of the program's checks once uses it).
pub fn program_bytes() -> &'static [u8] {
    static BYTES: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    BYTES.get_or_init(|| {
        let chosen = std::env::var("BENCH_PROGRAM_SO").ok();
        let path = chosen
            .clone()
            .unwrap_or_else(|| concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/bench.so").to_string());
        let bytes = std::fs::read(&path).unwrap_or_else(|_| panic!("{path} is missing: run `anchor build` first"));
        if chosen.is_some() {
            eprintln!("BENCH_PROGRAM_SO: testing {path}, SHA-256 {}", hex(&sha256(&bytes)));
        }
        bytes
    })
}

/// The test-only program that passes an instruction on through CPI
/// (`programs/cpi_probe`), built with the workspace. Read when a test runs,
/// not when it's compiled: `anchor build` compiles these tests for Bench's
/// IDL before it has built the probe.
pub fn cpi_probe_bytes() -> Vec<u8> {
    std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/cpi_probe.so"))
        .expect("anchor/target/deploy/cpi_probe.so is missing: run `anchor build` first")
}

/// Its address in the tests.
pub const CPI_PROBE: Pubkey = cpi_probe::ID;

/// The test-only stand-in for DLMM Pro (`programs/dlmm_stand_in`), built with
/// the workspace and loaded at DLMM Pro's address once a token's pool exists.
/// Read when a test runs, like the probe.
pub fn dlmm_stand_in_bytes() -> Vec<u8> {
    std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/dlmm_stand_in.so"))
        .expect("anchor/target/deploy/dlmm_stand_in.so is missing: run `anchor build` first")
}

/// `ix`, sent through the probe instead of directly: the probe calls `ix`'s
/// program with the same accounts and data.
pub fn through_cpi(ix: &Instruction) -> Instruction {
    let mut accounts = vec![AccountMeta::new_readonly(ix.program_id, false)];
    accounts.extend(ix.accounts.iter().cloned());
    Instruction {
        program_id: CPI_PROBE,
        accounts,
        data: cpi_probe::instruction::Forward { data: ix.data.clone() }.data(),
    }
}

/// Metaplex Token Metadata, dumped from mainnet (`tests/fixtures/README.md`).
pub fn metaplex_bytes() -> &'static [u8] {
    include_bytes!("../fixtures/mpl_token_metadata.so")
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

pub fn global_pda() -> Pubkey {
    Pubkey::find_program_address(&[b"global"], &PROGRAM_ID).0
}

pub fn pull_keys_pda(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"pull_keys", owner.as_ref()], &PROGRAM_ID).0
}

pub fn program_data_pda() -> Pubkey {
    Pubkey::find_program_address(
        &[PROGRAM_ID.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
    )
    .0
}

// ------------------------------------------------------------------ passkey

/// A software passkey: P-256 ECDSA over SHA-256, deterministic (RFC 6979).
pub struct SoftPasskey {
    signing_key: SigningKey,
}

impl SoftPasskey {
    pub fn from_seed(seed: &str) -> Self {
        let secret = sha256(seed.as_bytes());
        Self {
            signing_key: SigningKey::from_bytes(&secret.into()).expect("valid P-256 scalar"),
        }
    }

    pub fn secret(&self) -> [u8; 32] {
        self.signing_key.to_bytes().into()
    }

    /// Compressed public key (33 bytes), as registered on-chain.
    pub fn key(&self) -> [u8; 33] {
        let point = self.signing_key.verifying_key().to_encoded_point(true);
        point.as_bytes().try_into().expect("33-byte compressed point")
    }

    /// Uncompressed public key (65 bytes, 0x04 ‖ X ‖ Y).
    pub fn uncompressed(&self) -> [u8; 65] {
        let point = self.signing_key.verifying_key().to_encoded_point(false);
        point.as_bytes().try_into().expect("65-byte uncompressed point")
    }

    /// SubjectPublicKeyInfo (DER), as the browser's getPublicKey() returns it.
    pub fn spki(&self) -> Vec<u8> {
        let mut out = hex_decode("3059301306072a8648ce3d020106082a8648ce3d030107034200");
        out.extend_from_slice(&self.uncompressed());
        out
    }

    /// ECDSA P-256 / SHA-256 over `message`, as r‖s with low S.
    pub fn sign(&self, message: &[u8]) -> [u8; 64] {
        let sig: Signature = self.signing_key.sign(message);
        let sig = sig.normalize_s().unwrap_or(sig);
        let mut out = [0u8; 64];
        out.copy_from_slice(&sig.to_bytes());
        out
    }
}

/// The same signature with S replaced by n − S (high S if it was low).
pub fn flip_s(rs: &[u8; 64]) -> [u8; 64] {
    let mut s = [0u8; 32];
    s.copy_from_slice(&rs[32..]);
    let mut out = *rs;
    out[32..].copy_from_slice(&sub_be(&P256_ORDER, &s));
    out
}

/// a − b for 32-byte big-endian numbers (a >= b).
fn sub_be(a: &[u8; 32], b: &[u8; 32]) -> [u8; 32] {
    let mut out = [0u8; 32];
    let mut borrow = 0i16;
    for i in (0..32).rev() {
        let mut d = i16::from(a[i]) - i16::from(b[i]) - borrow;
        borrow = if d < 0 {
            d += 256;
            1
        } else {
            0
        };
        out[i] = d as u8;
    }
    out
}

/// ASN.1 DER of an ECDSA signature (SEQUENCE of two INTEGERs), as WebAuthn returns it.
pub fn der_signature(rs: &[u8; 64]) -> Vec<u8> {
    fn integer(bytes: &[u8]) -> Vec<u8> {
        let mut v: Vec<u8> = bytes.iter().copied().skip_while(|&b| b == 0).collect();
        if v.is_empty() || v[0] & 0x80 != 0 {
            v.insert(0, 0);
        }
        let mut out = vec![0x02, v.len() as u8];
        out.extend(v);
        out
    }
    let body = [integer(&rs[..32]), integer(&rs[32..])].concat();
    let mut out = vec![0x30, body.len() as u8];
    out.extend(body);
    out
}

pub fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        let chars = chunk.len() + 1;
        for i in 0..chars {
            out.push(ALPHABET[(n >> (18 - 6 * i)) as usize & 63] as char);
        }
    }
    out
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn hex_decode(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

// ------------------------------------------------------------------ challenges

pub fn pull_key_preimage(owner: &Pubkey, key: &[u8; 33], expires_at: i64) -> Vec<u8> {
    [
        b"bench-pullkey-v1".as_slice(),
        PROGRAM_ID.as_ref(),
        owner.as_ref(),
        key,
        &expires_at.to_le_bytes(),
    ]
    .concat()
}

pub fn key_change_preimage(
    owner: &Pubkey,
    action: u8,
    key: &[u8; 33],
    counter: u64,
    expires_at: i64,
) -> Vec<u8> {
    [
        b"bench-keychange-v1".as_slice(),
        PROGRAM_ID.as_ref(),
        owner.as_ref(),
        &[action],
        key,
        &counter.to_le_bytes(),
        &expires_at.to_le_bytes(),
    ]
    .concat()
}

pub const ADD: u8 = 1;
pub const REMOVE: u8 = 2;
pub const CANCEL: u8 = 3;

// ------------------------------------------------------------------ assertions

/// How a test passkey signs: defaults are a valid assertion.
#[derive(Clone)]
pub struct Opts {
    pub flags: u8,
    pub origin: String,
    /// Text inserted before clientDataJSON's closing brace.
    pub extra: String,
    /// Seconds from now until the approval expires.
    pub expires_in: i64,
    /// Sign with the high S (the precompile must reject it).
    pub high_s: bool,
    /// Send this format code instead of the matching one.
    pub client_data: Option<ClientData>,
    /// Number of (identical) signature entries in the secp256r1 instruction.
    pub count: u8,
    /// Offsets' instruction index (0xFFFF = this instruction).
    pub index: u16,
    /// Change a byte of the message after signing (the precompile must reject it).
    pub tamper: bool,
}

impl Default for Opts {
    fn default() -> Self {
        Self {
            flags: FLAGS_UP_UV,
            origin: ORIGIN.to_string(),
            extra: String::new(),
            expires_in: 120,
            high_s: false,
            client_data: None,
            count: 1,
            index: 0xFFFF,
            tamper: false,
        }
    }
}

/// A WebAuthn assertion over `challenge`.
pub struct Assertion {
    pub authenticator_data: Vec<u8>,
    pub client_data_json: String,
    pub message: Vec<u8>,
    pub signature: [u8; 64],
}

pub fn authenticator_data(flags: u8) -> Vec<u8> {
    let mut out = sha256(RP_ID.as_bytes()).to_vec();
    out.push(flags);
    out.extend_from_slice(&[0, 0, 0, 0]);
    out
}

pub fn client_data_json(challenge: &[u8; 32], origin: &str, extra: &str) -> String {
    format!(
        "{{\"type\":\"webauthn.get\",\"challenge\":\"{}\",\"origin\":\"{}\",\"crossOrigin\":false{}}}",
        base64url(challenge),
        origin,
        extra
    )
}

pub fn assertion(passkey: &SoftPasskey, challenge: &[u8; 32], opts: &Opts) -> Assertion {
    let authenticator_data = authenticator_data(opts.flags);
    let client_data_json = client_data_json(challenge, &opts.origin, &opts.extra);
    let mut message = authenticator_data.clone();
    message.extend_from_slice(&sha256(client_data_json.as_bytes()));
    let mut signature = passkey.sign(&message);
    if opts.high_s {
        signature = flip_s(&signature);
    }
    Assertion {
        authenticator_data,
        client_data_json,
        message,
        signature,
    }
}

/// The format code a browser helper would send for `json` (as spike/lib/passkey.ts clientDataFor).
pub fn client_data_for(json: &str, challenge: &[u8; 32], origin: &str) -> ClientData {
    let standard = format!(
        "{{\"type\":\"webauthn.get\",\"challenge\":\"{}\",\"origin\":\"{}\",\"crossOrigin\":false",
        base64url(challenge),
        origin
    );
    if json == format!("{standard}}}") {
        ClientData::Standard
    } else if json == format!("{standard}{CHROME_EXTRA_MEMBER}}}") {
        ClientData::ChromeExtra
    } else {
        let prefix = format!(
            "{{\"type\":\"webauthn.get\",\"challenge\":\"{}",
            base64url(challenge)
        );
        assert!(json.starts_with(&prefix), "clientDataJSON doesn't start with the challenge");
        ClientData::Raw(json.as_bytes()[prefix.len()..].to_vec())
    }
}

/// secp256r1 instruction data, laid out as spike/lib/passkey.ts secp256r1Instruction:
/// count, padding, `count` offsets structs, then signature (64), key (33), message.
pub fn secp256r1_data(key: &[u8; 33], signature: &[u8; 64], message: &[u8], count: u8, index: u16) -> Vec<u8> {
    let n = usize::from(count);
    let sig_offset = 2 + 14 * n;
    let key_offset = sig_offset + 64;
    let msg_offset = key_offset + 33;
    let mut data = vec![0u8; msg_offset + message.len()];
    data[0] = count;
    data[1] = 0;
    let put = |data: &mut Vec<u8>, at: usize, v: usize| {
        data[at..at + 2].copy_from_slice(&(v as u16).to_le_bytes());
    };
    for i in 0..n {
        let at = 2 + 14 * i;
        put(&mut data, at, sig_offset);
        put(&mut data, at + 2, usize::from(index));
        put(&mut data, at + 4, key_offset);
        put(&mut data, at + 6, usize::from(index));
        put(&mut data, at + 8, msg_offset);
        put(&mut data, at + 10, message.len());
        put(&mut data, at + 12, usize::from(index));
    }
    data[sig_offset..sig_offset + 64].copy_from_slice(signature);
    data[key_offset..key_offset + 33].copy_from_slice(key);
    data[msg_offset..].copy_from_slice(message);
    data
}

pub fn secp256r1_ix(data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: SECP256R1_PROGRAM_ID,
        accounts: vec![],
        data,
    }
}

/// The secp256r1 instruction and the `PasskeyApproval` for one signature over `challenge`.
pub fn sign_challenge(
    passkey: &SoftPasskey,
    challenge: &[u8; 32],
    expires_at: i64,
    opts: &Opts,
) -> (Instruction, PasskeyApproval) {
    let a = assertion(passkey, challenge, opts);
    let mut message = a.message.clone();
    if opts.tamper {
        message[0] ^= 1;
    }
    let ix = secp256r1_ix(secp256r1_data(&passkey.key(), &a.signature, &message, opts.count, opts.index));
    let client_data = opts
        .client_data
        .clone()
        .unwrap_or_else(|| client_data_for(&a.client_data_json, challenge, &opts.origin));
    (
        ix,
        PasskeyApproval {
            expires_at,
            client_data,
        },
    )
}

// ------------------------------------------------------------------ environment

pub struct Env {
    pub svm: LiteSVM,
    /// Bench's payer: pays fees and rent.
    pub payer: Keypair,
    /// The program's upgrade authority, and the Global admin.
    pub admin: Keypair,
}

impl Env {
    /// The program with `admin` as upgrade authority and the clock at `NOW`,
    /// without the global settings.
    pub fn bare() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(PROGRAM_ID, program_bytes()).unwrap();
        let payer = Keypair::new();
        let admin = Keypair::new();
        svm.airdrop(&payer.pubkey(), 100 * LAMPORTS_PER_SOL).unwrap();
        svm.airdrop(&admin.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
        let mut env = Self { svm, payer, admin };
        let admin_key = env.admin.pubkey();
        env.set_upgrade_authority(Some(admin_key));
        env.set_time(NOW);
        env
    }

    /// `bare()` plus the global settings with `ORIGIN`.
    pub fn new() -> Self {
        let mut env = Self::bare();
        let admin = env.admin.insecure_clone();
        let ix = initialize_global_ix(&admin.pubkey(), ORIGIN.as_bytes());
        env.send(&[ix], &[&admin]).expect("initialize_global");
        env
    }

    /// Writes the upgrade authority into the program's ProgramData header:
    /// UpgradeableLoaderState::ProgramData { slot, upgrade_authority_address } (bincode).
    pub fn set_upgrade_authority(&mut self, authority: Option<Pubkey>) {
        let address = program_data_pda();
        let mut account = self.svm.get_account(&address).unwrap();
        assert_eq!(&account.data[..4], &3u32.to_le_bytes(), "ProgramData tag");
        match authority {
            Some(key) => {
                account.data[12] = 1;
                account.data[13..45].copy_from_slice(key.as_ref());
            }
            None => {
                account.data[12] = 0;
                account.data[13..45].fill(0);
            }
        }
        self.svm.set_account(address, account).unwrap();
    }

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn set_time(&mut self, unix_timestamp: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar::<Clock>(&clock);
    }

    pub fn advance(&mut self, seconds: i64) {
        let now = self.now();
        self.set_time(now + seconds);
    }

    /// Sends one transaction paid by `payer`, then expires the blockhash so an
    /// identical transaction later is a new one.
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
        let mut all: Vec<&Keypair> = vec![&self.payer];
        all.extend_from_slice(signers);
        let tx = Transaction::new_signed_with_payer(
            ixs,
            Some(&self.payer.pubkey()),
            all.as_slice(),
            self.svm.latest_blockhash(),
        );
        let result = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        result
    }

    pub fn pull_keys(&self, owner: &Pubkey) -> Option<PullKeys> {
        let account = self.svm.get_account(&pull_keys_pda(owner))?;
        if account.data.is_empty() {
            return None;
        }
        Some(PullKeys::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    pub fn global(&self) -> bench::Global {
        let account = self.svm.get_account(&global_pda()).unwrap();
        bench::Global::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    // ---------------------------------------------------------- tokens

    /// `new()` plus Metaplex Token Metadata, with `payer` set as Bench's payer.
    pub fn tokens() -> Self {
        let mut env = Self::new();
        env.add_metaplex();
        let payer = env.payer.insecure_clone();
        env.set_bench_payer(&payer);
        env
    }

    /// The admin names `payer` as Bench's payer, and `payer` confirms.
    pub fn set_bench_payer(&mut self, payer: &Keypair) {
        let admin = self.admin.insecure_clone();
        ok(self.send(&[set_bench_payer_ix(&admin.pubkey(), &payer.pubkey())], &[&admin]));
        ok(self.send(&[accept_bench_payer_ix(&payer.pubkey())], &[payer]));
        assert_eq!(self.global().bench_payer, payer.pubkey());
    }

    pub fn add_metaplex(&mut self) {
        self.svm.add_program(MPL_ID, metaplex_bytes()).unwrap();
    }

    /// Creates `owner`'s token `number` the way the backend does: Bench's
    /// payer and a fresh mint (sorted before wrapped SOL) sign, nobody else.
    pub fn create_token(&mut self, owner: &Pubkey, number: u32) -> (Keypair, TxResult) {
        let mint = grind_mint();
        let ix = create_token_ix(&self.payer.pubkey(), owner, &mint.pubkey(), number, &arweave_uri(number));
        let result = self.send(&[ix], &[&mint]);
        (mint, result)
    }

    pub fn token_state(&self, owner: &Pubkey) -> Option<TokenState> {
        let account = self.svm.get_account(&token_state_pda(owner))?;
        if account.data.is_empty() {
            return None;
        }
        Some(TokenState::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    pub fn token_number(&self, number: u32) -> Option<TokenNumber> {
        let account = self.svm.get_account(&token_number_pda(number))?;
        if account.data.is_empty() {
            return None;
        }
        Some(TokenNumber::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    pub fn balance(&self, address: &Pubkey) -> u64 {
        self.svm.get_balance(address).unwrap_or(0)
    }

    pub fn rent_exempt(&self, data_len: usize) -> u64 {
        self.svm.minimum_balance_for_rent_exemption(data_len)
    }

    /// Sends `lamports` from a fresh funded wallet, as anyone could.
    pub fn send_lamports(&mut self, to: &Pubkey, lamports: u64) {
        let from = Keypair::new();
        self.svm.airdrop(&from.pubkey(), lamports + LAMPORTS_PER_SOL).unwrap();
        ok(self.send(&[transfer_ix(&from.pubkey(), to, lamports)], &[&from]));
    }

    /// The new key's proof (secp256r1 instruction and approval data).
    pub fn proof(&self, signer: &SoftPasskey, owner: &Pubkey, key: &[u8; 33], opts: &Opts) -> (Instruction, PasskeyApproval) {
        let expires_at = self.now() + opts.expires_in;
        let challenge = sha256(&pull_key_preimage(owner, key, expires_at));
        sign_challenge(signer, &challenge, expires_at, opts)
    }

    /// A registered key's approval of a key change, at the account's current counter.
    pub fn approval(
        &self,
        signer: &SoftPasskey,
        owner: &Pubkey,
        action: u8,
        key: &[u8; 33],
        opts: &Opts,
    ) -> (Instruction, PasskeyApproval) {
        let counter = self.pull_keys(owner).map(|p| p.counter).unwrap_or(0);
        self.approval_at(signer, owner, action, key, counter, opts)
    }

    pub fn approval_at(
        &self,
        signer: &SoftPasskey,
        owner: &Pubkey,
        action: u8,
        key: &[u8; 33],
        counter: u64,
        opts: &Opts,
    ) -> (Instruction, PasskeyApproval) {
        let expires_at = self.now() + opts.expires_in;
        let challenge = sha256(&key_change_preimage(owner, action, key, counter, expires_at));
        sign_challenge(signer, &challenge, expires_at, opts)
    }

    /// Names the tests' approval key (`test_approver`) in the global
    /// settings unless one is named already, as the admin does before
    /// go-live. Written directly, so no fee changes a balance a test
    /// measures. Nothing to do without global settings.
    pub fn ensure_test_approver(&mut self) {
        self.write_test_approver(false);
    }

    /// The tests' approval key in the global settings, in place of whichever
    /// one is there (a copy of devnet's settings names devnet's).
    pub fn set_test_approver(&mut self) {
        self.write_test_approver(true);
    }

    fn write_test_approver(&mut self, replace: bool) {
        let address = global_pda();
        let Some(mut account) = self.svm.get_account(&address) else {
            return;
        };
        if account.data.is_empty() {
            return;
        }
        let mut global = bench::Global::try_deserialize(&mut account.data.as_slice()).unwrap();
        if global.has_approval_signer() && !replace {
            return;
        }
        global.approval_signer = test_approver().pubkey();
        let mut data = Vec::new();
        global.try_serialize(&mut data).unwrap();
        assert_eq!(data.len(), account.data.len());
        account.data = data;
        self.svm.set_account(address, account).unwrap();
    }

    /// Bench's approval of `key` as `owner`'s pull key for `step`, as Bench's
    /// backend gives it: signed by the tests' approval key, valid 240 s.
    pub fn key_approval_ix(&mut self, owner: &Pubkey, key: &[u8; 33], step: u8) -> Instruction {
        self.key_approval_ix_in(owner, key, step, 240)
    }

    /// The same, valid `expires_in` seconds from now.
    pub fn key_approval_ix_in(&mut self, owner: &Pubkey, key: &[u8; 33], step: u8, expires_in: i64) -> Instruction {
        self.ensure_test_approver();
        let message = key_approval_preimage(&PROGRAM_ID, owner, key, step, self.now() + expires_in);
        signed_ed25519_ix(&test_approver(), &message)
    }

    // ---------------------------------------------------------- happy paths

    /// The first key: Bench's approval, the new key's proof, then the
    /// registration.
    pub fn register(&mut self, owner: &Keypair, passkey: &SoftPasskey) -> TxResult {
        let approval_ix = self.key_approval_ix(&owner.pubkey(), &passkey.key(), FIRST_KEY);
        let (proof_ix, proof) = self.proof(passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
        let ix = register_ix(&self.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);
        self.send(&[approval_ix, proof_ix, ix], &[owner])
    }

    pub fn add(&mut self, owner: &Keypair, approver: &SoftPasskey, new: &SoftPasskey) -> TxResult {
        let o = owner.pubkey();
        let (approval_ix, approval) = self.approval(approver, &o, ADD, &new.key(), &Opts::default());
        let (proof_ix, proof) = self.proof(new, &o, &new.key(), &Opts::default());
        let ix = add_ix(&o, new.key(), approval, proof);
        self.send(&[approval_ix, proof_ix, ix], &[owner])
    }

    pub fn remove(&mut self, owner: &Keypair, approver: &SoftPasskey, key: &[u8; 33]) -> TxResult {
        let o = owner.pubkey();
        let (approval_ix, approval) = self.approval(approver, &o, REMOVE, key, &Opts::default());
        let ix = remove_ix(&o, *key, approval);
        self.send(&[approval_ix, ix], &[owner])
    }

    /// A replacement: Bench's approval, the replacement's proof, then the start.
    pub fn start_recovery(&mut self, owner: &Keypair, new: &SoftPasskey) -> TxResult {
        let o = owner.pubkey();
        let approval_ix = self.key_approval_ix(&o, &new.key(), REPLACEMENT);
        let (proof_ix, proof) = self.proof(new, &o, &new.key(), &Opts::default());
        let ix = start_recovery_ix(&o, new.key(), proof);
        self.send(&[approval_ix, proof_ix, ix], &[owner])
    }

    /// Cancels with `approver`; only Bench's payer signs the transaction.
    pub fn cancel_recovery(&mut self, owner: &Pubkey, approver: &SoftPasskey) -> TxResult {
        let pending = self.pull_keys(owner).unwrap().recovery_key;
        let (approval_ix, approval) = self.approval(approver, owner, CANCEL, &pending, &Opts::default());
        let ix = cancel_recovery_ix(owner, approval);
        self.send(&[approval_ix, ix], &[])
    }
}

// ------------------------------------------------------------------ instructions

pub fn initialize_global_ix(authority: &Pubkey, origin: &[u8]) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::InitializeGlobal {
            authority: *authority,
            global: global_pda(),
            program_data: program_data_pda(),
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: bench::instruction::InitializeGlobal {
            passkey_origin: origin.to_vec(),
        }
        .data(),
    }
}

pub fn set_origin_ix(admin: &Pubkey, origin: &[u8]) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SetPasskeyOrigin {
            admin: *admin,
            global: global_pda(),
        }
        .to_account_metas(None),
        data: bench::instruction::SetPasskeyOrigin {
            passkey_origin: origin.to_vec(),
        }
        .data(),
    }
}

pub fn register_ix(payer: &Pubkey, owner: &Pubkey, key: [u8; 33], proof: PasskeyApproval) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::RegisterPullKey {
            payer: *payer,
            owner: *owner,
            global: global_pda(),
            pull_keys: pull_keys_pda(owner),
            instructions: INSTRUCTIONS_SYSVAR_ID,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: bench::instruction::RegisterPullKey { key, proof }.data(),
    }
}

fn change_accounts(owner: &Pubkey) -> Vec<AccountMeta> {
    bench::accounts::ChangePullKeys {
        owner: *owner,
        global: global_pda(),
        pull_keys: pull_keys_pda(owner),
        instructions: INSTRUCTIONS_SYSVAR_ID,
    }
    .to_account_metas(None)
}

pub fn add_ix(owner: &Pubkey, new_key: [u8; 33], approval: PasskeyApproval, proof: PasskeyApproval) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: change_accounts(owner),
        data: bench::instruction::AddPullKey {
            new_key,
            approval,
            proof,
        }
        .data(),
    }
}

pub fn remove_ix(owner: &Pubkey, key: [u8; 33], approval: PasskeyApproval) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: change_accounts(owner),
        data: bench::instruction::RemovePullKey { key, approval }.data(),
    }
}

pub fn start_recovery_ix(owner: &Pubkey, new_key: [u8; 33], proof: PasskeyApproval) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: change_accounts(owner),
        data: bench::instruction::StartPullKeyRecovery { new_key, proof }.data(),
    }
}

pub fn cancel_recovery_ix(owner: &Pubkey, approval: PasskeyApproval) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::CancelPullKeyRecovery {
            global: global_pda(),
            pull_keys: pull_keys_pda(owner),
            instructions: INSTRUCTIONS_SYSVAR_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::CancelPullKeyRecovery { approval }.data(),
    }
}

// ------------------------------------------------------------------ tokens

/// Metaplex Token Metadata.
pub const MPL_ID: Pubkey = anchor_spl::metadata::mpl_token_metadata::ID;
/// The classic SPL Token program.
pub const TOKEN_PROGRAM_ID: Pubkey = anchor_spl::token::ID;
pub const SYSTEM_PROGRAM_ID: Pubkey = anchor_lang::system_program::ID;
pub const RENT_SYSVAR_ID: Pubkey = anchor_lang::prelude::pubkey!("SysvarRent111111111111111111111111111111111");
/// Wrapped SOL, token B of every Bench pool.
pub const WSOL: Pubkey = bench::WSOL_MINT;
/// 21,000,000 tokens with 6 decimals, in base units.
pub const SUPPLY: u64 = 21_000_000_000_000;

pub fn token_state_pda(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"token_state", owner.as_ref()], &PROGRAM_ID).0
}

pub fn token_number_pda(number: u32) -> Pubkey {
    Pubkey::find_program_address(&[b"token_number", &number.to_le_bytes()], &PROGRAM_ID).0
}

pub fn token_vault_pda(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"token_vault", mint.as_ref()], &PROGRAM_ID).0
}

pub fn sale_vault_pda(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"sale_vault", mint.as_ref()], &PROGRAM_ID).0
}

/// Metaplex's metadata account of `mint`.
pub fn metadata_pda(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"metadata", MPL_ID.as_ref(), mint.as_ref()], &MPL_ID).0
}

/// A metadata link of the accepted form: `https://arweave.net/` and a
/// 43-character id (here 32 bytes of SHA-256 in base64url, like Arweave's).
pub fn arweave_uri(seed: u32) -> String {
    format!("https://arweave.net/{}", base64url(&sha256(&seed.to_le_bytes())))
}

/// A fresh keypair whose address matches `wanted`.
pub fn keypair_where(wanted: impl Fn(&Pubkey) -> bool) -> Keypair {
    loop {
        let keypair = Keypair::new();
        if wanted(&keypair.pubkey()) {
            return keypair;
        }
    }
}

/// A mint keypair as the backend grinds it: raw bytes before wrapped SOL's.
pub fn grind_mint() -> Keypair {
    keypair_where(|key| key.to_bytes() < WSOL.to_bytes())
}

pub fn set_bench_payer_ix(admin: &Pubkey, bench_payer: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SetBenchPayer {
            admin: *admin,
            global: global_pda(),
        }
        .to_account_metas(None),
        data: bench::instruction::SetBenchPayer {
            bench_payer: *bench_payer,
        }
        .data(),
    }
}

/// `set_admin`: the admin names a new admin.
pub fn set_admin_ix(admin: &Pubkey, new_admin: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SetAdmin {
            admin: *admin,
            global: global_pda(),
        }
        .to_account_metas(None),
        data: bench::instruction::SetAdmin { new_admin: *new_admin }.data(),
    }
}

/// `accept_admin`: the admin the current one named confirms, signing.
pub fn accept_admin_ix(new_admin: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::AcceptAdmin {
            new_admin: *new_admin,
            global: global_pda(),
        }
        .to_account_metas(None),
        data: bench::instruction::AcceptAdmin {}.data(),
    }
}

/// `accept_bench_payer`: the payer the admin named confirms, signing.
pub fn accept_bench_payer_ix(bench_payer: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::AcceptBenchPayer {
            bench_payer: *bench_payer,
            global: global_pda(),
        }
        .to_account_metas(None),
        data: bench::instruction::AcceptBenchPayer {}.data(),
    }
}

/// `create_token` with the accounts the program expects for `owner`, `mint` and `number`.
pub fn create_token_ix(bench_payer: &Pubkey, owner: &Pubkey, mint: &Pubkey, number: u32, uri: &str) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::CreateToken {
            bench_payer: *bench_payer,
            global: global_pda(),
            owner: *owner,
            token_state: token_state_pda(owner),
            token_number: token_number_pda(number),
            mint: *mint,
            token_vault: token_vault_pda(mint),
            sale_vault: sale_vault_pda(mint),
            metadata: metadata_pda(mint),
            token_metadata_program: MPL_ID,
            token_program: TOKEN_PROGRAM_ID,
            system_program: SYSTEM_PROGRAM_ID,
            rent: RENT_SYSVAR_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::CreateToken {
            number,
            uri: uri.to_string(),
        }
        .data(),
    }
}

/// A System Program transfer.
pub fn transfer_ix(from: &Pubkey, to: &Pubkey, lamports: u64) -> Instruction {
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![AccountMeta::new(*from, true), AccountMeta::new(*to, false)],
        data: [2u32.to_le_bytes().as_slice(), &lamports.to_le_bytes()].concat(),
    }
}

/// A System Program `Assign`: `account`, which signs, handed to `owner`.
pub fn assign_ix(account: &Pubkey, owner: &Pubkey) -> Instruction {
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![AccountMeta::new(*account, true)],
        data: [1u32.to_le_bytes().as_slice(), owner.as_ref()].concat(),
    }
}

/// A System Program `Allocate`: `space` bytes of zeros for `account`, which signs.
pub fn allocate_ix(account: &Pubkey, space: u64) -> Instruction {
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![AccountMeta::new(*account, true)],
        data: [8u32.to_le_bytes().as_slice(), &space.to_le_bytes()].concat(),
    }
}

/// The deprecated RecentBlockhashes sysvar, which the nonce instructions still name.
pub const RECENT_BLOCKHASHES_ID: Pubkey = anchor_lang::prelude::pubkey!("SysvarRecentB1ockHashes11111111111111111111");

/// The System Program's `InitializeNonceAccount`: `nonce`, 80 bytes of the
/// System Program's and rent-exempt, becomes a nonce account that
/// `authority` advances.
pub fn initialize_nonce_ix(nonce: &Pubkey, authority: &Pubkey) -> Instruction {
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*nonce, false),
            AccountMeta::new_readonly(RECENT_BLOCKHASHES_ID, false),
            AccountMeta::new_readonly(RENT_SYSVAR_ID, false),
        ],
        data: [6u32.to_le_bytes().as_slice(), authority.as_ref()].concat(),
    }
}

/// The System Program's `AdvanceNonceAccount`, signed by `authority`: the
/// instruction a durable-nonce transaction starts with.
pub fn advance_nonce_ix(nonce: &Pubkey, authority: &Pubkey) -> Instruction {
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*nonce, false),
            AccountMeta::new_readonly(RECENT_BLOCKHASHES_ID, false),
            AccountMeta::new_readonly(*authority, true),
        ],
        data: 4u32.to_le_bytes().to_vec(),
    }
}

/// The System Program's `WithdrawNonceAccount` (tag 5): `authority` takes
/// `lamports` out of the nonce account `nonce` to `to`. Everything taken out
/// closes the account.
pub fn withdraw_nonce_ix(nonce: &Pubkey, to: &Pubkey, authority: &Pubkey, lamports: u64) -> Instruction {
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*nonce, false),
            AccountMeta::new(*to, false),
            AccountMeta::new_readonly(RECENT_BLOCKHASHES_ID, false),
            AccountMeta::new_readonly(RENT_SYSVAR_ID, false),
            AccountMeta::new_readonly(*authority, true),
        ],
        data: [5u32.to_le_bytes().as_slice(), &lamports.to_le_bytes()].concat(),
    }
}

/// A new nonce account at `nonce`, which signs, that `authority` advances;
/// Bench's payer pays for it.
pub fn create_nonce_account(env: &mut Env, nonce: &Keypair, authority: &Pubkey) {
    let lamports = env.rent_exempt(80);
    let create = Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![AccountMeta::new(env.payer.pubkey(), true), AccountMeta::new(nonce.pubkey(), true)],
        data: [
            0u32.to_le_bytes().as_slice(),
            &lamports.to_le_bytes(),
            &80u64.to_le_bytes(),
            SYSTEM_PROGRAM_ID.as_ref(),
        ]
        .concat(),
    };
    ok(env.send(&[create, initialize_nonce_ix(&nonce.pubkey(), authority)], &[nonce]));
}

/// The value a nonce account stores (bytes 40..72 of its state): what a
/// durable-nonce transaction gives as its blockhash.
pub fn stored_nonce(env: &Env, nonce: &Pubkey) -> solana_sdk::hash::Hash {
    let data = env.svm.get_account(nonce).unwrap().data;
    solana_sdk::hash::Hash::new_from_array(data[40..72].try_into().unwrap())
}

/// `ixs` as a durable-nonce transaction: `AdvanceNonceAccount` first and the
/// stored nonce as its blockhash, as a signature made long ago and sent now
/// would be. Bench's payer pays and is the nonce's authority.
pub fn send_on_nonce(env: &mut Env, nonce: &Pubkey, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
    let payer = env.payer.insecure_clone();
    let mut all = vec![advance_nonce_ix(nonce, &payer.pubkey())];
    all.extend_from_slice(ixs);
    let mut keys: Vec<&Keypair> = vec![&payer];
    keys.extend_from_slice(signers);
    let blockhash = stored_nonce(env, nonce);
    let tx = Transaction::new_signed_with_payer(&all, Some(&payer.pubkey()), &keys, blockhash);
    let result = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    result
}

/// The ways a wallet's own key can make its account something else than a
/// plain wallet, an account of the System Program without data (the audit's
/// finding S003).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotPlain {
    /// Handed to another program (`Assign`).
    HandedAway,
    /// Given data (`Allocate`).
    WithData,
    /// Made a nonce account (`Allocate`, then `InitializeNonceAccount`) that
    /// someone else advances and withdraws from.
    NonceAccount,
}

pub const NOT_PLAIN: [NotPlain; 3] = [NotPlain::HandedAway, NotPlain::WithData, NotPlain::NonceAccount];

/// `wallet` makes its own account `how`, with one signature; Bench's payer
/// pays the fee. The wallet first holds the rent minimum of what it becomes,
/// as it would have to.
pub fn make_not_plain(env: &mut Env, wallet: &Keypair, how: NotPlain) {
    let address = wallet.pubkey();
    let size = match how {
        NotPlain::HandedAway => 0,
        NotPlain::WithData => 8,
        NotPlain::NonceAccount => 80,
    };
    let minimum = env.rent_exempt(size);
    let mut account = env.svm.get_account(&address).unwrap_or_default();
    if account.lamports < minimum {
        account.lamports = minimum;
        env.svm.set_account(address, account).unwrap();
    }
    let ixs = match how {
        NotPlain::HandedAway => vec![assign_ix(&address, &Pubkey::new_unique())],
        NotPlain::WithData => vec![allocate_ix(&address, 8)],
        NotPlain::NonceAccount => vec![allocate_ix(&address, 80), initialize_nonce_ix(&address, &Pubkey::new_unique())],
    };
    ok(env.send(&ixs, &[wallet]));
    let account = env.svm.get_account(&address).unwrap();
    assert!(
        !(account.owner == SYSTEM_PROGRAM_ID && account.data.is_empty()),
        "{how:?} left a plain wallet"
    );
}

/// The same instruction with account `from` swapped for `to`, keeping its flags.
pub fn with_account(mut ix: Instruction, from: &Pubkey, to: &Pubkey) -> Instruction {
    let mut found = false;
    for meta in ix.accounts.iter_mut() {
        if meta.pubkey == *from {
            meta.pubkey = *to;
            found = true;
        }
    }
    assert!(found, "account {from} isn't in the instruction");
    ix
}

/// `wallet` hands its own account to another program, as any key can (the
/// System Program's `Assign`); `fee_payer` pays the fee. The account keeps its
/// lamports, but the System Program no longer owns it, so it can no longer
/// pay a fee or be a `SystemAccount`.
pub fn assign_away(env: &mut Env, fee_payer: &Keypair, wallet: &Keypair) {
    let program = Pubkey::new_unique();
    let assign = Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![AccountMeta::new(wallet.pubkey(), true)],
        data: [1u32.to_le_bytes().as_slice(), program.as_ref()].concat(),
    };
    let tx = Transaction::new_signed_with_payer(
        &[assign],
        Some(&fee_payer.pubkey()),
        &[fee_payer, wallet],
        env.svm.latest_blockhash(),
    );
    ok(env.svm.send_transaction(tx));
    env.svm.expire_blockhash();
    assert_eq!(env.svm.get_account(&wallet.pubkey()).unwrap().owner, program);
}

/// The same instruction with `account` no longer marked as a signer.
pub fn unsigned(mut ix: Instruction, account: &Pubkey) -> Instruction {
    for meta in ix.accounts.iter_mut() {
        if meta.pubkey == *account {
            meta.is_signer = false;
        }
    }
    ix
}

/// A harmless instruction from another program (ComputeBudget
/// SetComputeUnitLimit 200,000), to put something between two instructions.
pub fn filler_ix() -> Instruction {
    Instruction {
        program_id: anchor_lang::prelude::pubkey!("ComputeBudget111111111111111111111111111111"),
        accounts: vec![],
        data: [vec![2u8], 200_000u32.to_le_bytes().to_vec()].concat(),
    }
}

// ------------------------------------------------------------------ trusted sale

/// Solana's Ed25519 signature-verification precompile.
pub const ED25519_PROGRAM_ID: Pubkey = bench::ED25519_PROGRAM_ID;
/// The smallest single deposit: 0.001 SOL.
pub const MIN_DEPOSIT: u64 = 1_000_000;

pub fn ticket_pda(mint: &Pubkey, depositor: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"ticket", mint.as_ref(), depositor.as_ref()], &PROGRAM_ID).0
}

/// A deposit approval's message, built here independently of the program:
/// `"bench-approval-v2" ‖ program id ‖ wallet ‖ mint ‖ expires_at (i64 LE) ‖
/// seal`, with the seal of an order without a limit (the tests' default).
pub fn approval_preimage(program: &Pubkey, wallet: &Pubkey, mint: &Pubkey, expires_at: i64) -> Vec<u8> {
    let seal = fill::seal(mint, wallet, fill::NO_LIMIT, &fill::secret_of(wallet));
    approval_preimage_sealed(program, wallet, mint, expires_at, &seal)
}

/// The same with the order's seal given.
pub fn approval_preimage_sealed(
    program: &Pubkey,
    wallet: &Pubkey,
    mint: &Pubkey,
    expires_at: i64,
    seal: &[u8; 32],
) -> Vec<u8> {
    [
        b"bench-approval-v2".as_slice(),
        program.as_ref(),
        wallet.as_ref(),
        mint.as_ref(),
        &expires_at.to_le_bytes(),
        seal,
    ]
    .concat()
}

/// Ed25519 precompile instruction data, laid out as Solana's own helper
/// (`new_ed25519_instruction_with_signature`): count, padding, `count` offsets
/// structs, then the public key (32), the signature (64) and the message.
/// `index` goes into every offsets struct's instruction-index fields (0xFFFF =
/// this instruction).
pub fn ed25519_data(key: &[u8; 32], signature: &[u8; 64], message: &[u8], count: u8, index: u16) -> Vec<u8> {
    let n = usize::from(count);
    let key_offset = 2 + 14 * n;
    let sig_offset = key_offset + 32;
    let msg_offset = sig_offset + 64;
    let mut data = vec![0u8; msg_offset + message.len()];
    data[0] = count;
    data[1] = 0;
    let put = |data: &mut Vec<u8>, at: usize, v: usize| {
        data[at..at + 2].copy_from_slice(&(v as u16).to_le_bytes());
    };
    for i in 0..n {
        let at = 2 + 14 * i;
        put(&mut data, at, sig_offset);
        put(&mut data, at + 2, usize::from(index));
        put(&mut data, at + 4, key_offset);
        put(&mut data, at + 6, usize::from(index));
        put(&mut data, at + 8, msg_offset);
        put(&mut data, at + 10, message.len());
        put(&mut data, at + 12, usize::from(index));
    }
    data[key_offset..key_offset + 32].copy_from_slice(key);
    data[sig_offset..sig_offset + 64].copy_from_slice(signature);
    data[msg_offset..].copy_from_slice(message);
    data
}

pub fn ed25519_ix(data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: ED25519_PROGRAM_ID,
        accounts: vec![],
        data,
    }
}

/// The Ed25519 instruction for `signer`'s signature over `message`.
pub fn signed_ed25519_ix(signer: &Keypair, message: &[u8]) -> Instruction {
    let signature = signer.sign_message(message);
    let signature: [u8; 64] = signature.as_ref().try_into().unwrap();
    ed25519_ix(ed25519_data(&signer.pubkey().to_bytes(), &signature, message, 1, 0xFFFF))
}

// ------------------------------------------------------------------ key approvals

/// The tests' approval key, Bench's backend's in production. It approves
/// deposits (`Launchpad`) and pull keys alike.
pub fn test_approver() -> Keypair {
    Keypair::new_from_array(sha256(b"bench-test-approval-key"))
}

/// The steps Bench approves a pull key for, as its approval signs them: the
/// first key (`register_pull_key`) and a replacement (`start_pull_key_recovery`).
pub const FIRST_KEY: u8 = 1;
pub const REPLACEMENT: u8 = 2;

/// Bench's approval of a pull key, built here independently of the program:
/// `"bench-keyapproval-v1" ‖ program id ‖ owner ‖ key ‖ step ‖ expires_at (i64 LE)`.
pub fn key_approval_preimage(program: &Pubkey, owner: &Pubkey, key: &[u8; 33], step: u8, expires_at: i64) -> Vec<u8> {
    [
        b"bench-keyapproval-v1".as_slice(),
        program.as_ref(),
        owner.as_ref(),
        key,
        &[step],
        &expires_at.to_le_bytes(),
    ]
    .concat()
}

pub fn set_approval_signer_ix(admin: &Pubkey, approval_signer: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SetApprovalSigner {
            admin: *admin,
            global: global_pda(),
        }
        .to_account_metas(None),
        data: bench::instruction::SetApprovalSigner {
            approval_signer: *approval_signer,
        }
        .data(),
    }
}

/// `presale_deposit` by `depositor` into the trusted sale of `owner`'s token `mint`.
pub fn deposit_ix(bench_payer: &Pubkey, depositor: &Pubkey, owner: &Pubkey, mint: &Pubkey, amount: u64) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::PresaleDeposit {
            depositor: *depositor,
            bench_payer: *bench_payer,
            global: global_pda(),
            token_state: token_state_pda(owner),
            sale_vault: sale_vault_pda(mint),
            ticket: ticket_pda(mint, depositor),
            instructions: INSTRUCTIONS_SYSVAR_ID,
            system_program: SYSTEM_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::PresaleDeposit { amount }.data(),
    }
}

/// `presale_withdraw` by `depositor` from the trusted sale of `owner`'s token `mint`.
pub fn withdraw_ix(bench_payer: &Pubkey, depositor: &Pubkey, owner: &Pubkey, mint: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::PresaleWithdraw {
            depositor: *depositor,
            bench_payer: *bench_payer,
            global: global_pda(),
            token_state: token_state_pda(owner),
            sale_vault: sale_vault_pda(mint),
            ticket: ticket_pda(mint, depositor),
            system_program: SYSTEM_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::PresaleWithdraw {}.data(),
    }
}

/// `close_ticket` for `ticket`, refunding `bench_payer`.
pub fn close_ticket_ix(bench_payer: &Pubkey, ticket: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::CloseTicket {
            global: global_pda(),
            bench_payer: *bench_payer,
            ticket: *ticket,
        }
        .to_account_metas(None),
        data: bench::instruction::CloseTicket {}.data(),
    }
}

// ------------------------------------------------------------------ assertions

pub fn bench_code(error: bench::BenchError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + error as u32
}

pub fn anchor_code(error: anchor_lang::error::ErrorCode) -> u32 {
    error as u32
}

#[track_caller]
pub fn ok(result: TxResult) -> TransactionMetadata {
    match result {
        Ok(meta) => meta,
        Err(failed) => panic!(
            "transaction failed: {:?}\nlogs:\n{}",
            failed.err,
            failed.meta.logs.join("\n")
        ),
    }
}

/// The transaction failed in instruction `index` with custom error `code`.
#[track_caller]
pub fn fails_with(result: TxResult, index: u8, code: u32) {
    match result {
        Ok(meta) => panic!("expected error {code} but succeeded; logs:\n{}", meta.logs.join("\n")),
        Err(failed) => assert_eq!(
            failed.err,
            TransactionError::InstructionError(index, InstructionError::Custom(code)),
            "logs:\n{}",
            failed.meta.logs.join("\n")
        ),
    }
}

#[track_caller]
pub fn fails_bench(result: TxResult, index: u8, error: bench::BenchError) {
    fails_with(result, index, bench_code(error));
}

/// The transaction failed in instruction `index` with Anchor's error `code`,
/// caused by the account named `account`.
#[track_caller]
pub fn fails_on_account(result: TxResult, index: u8, code: anchor_lang::error::ErrorCode, account: &str) {
    let logs = match &result {
        Err(failed) => failed.meta.logs.join("\n"),
        Ok(_) => String::new(),
    };
    fails_with(result, index, anchor_code(code));
    let said = format!("caused by account: {account}.");
    assert!(logs.contains(&said), "expected the error on `{account}`; logs:\n{logs}");
}

/// `None` if the transaction failed in instruction `index` with Bench's
/// `error`; otherwise what happened instead. For tests that try many cases
/// and report every one that went otherwise, not just the first.
pub fn refused_otherwise(result: TxResult, index: u8, error: bench::BenchError) -> Option<String> {
    match result {
        Ok(_) => Some("accepted".to_string()),
        Err(failed)
            if failed.err
                == TransactionError::InstructionError(index, InstructionError::Custom(bench_code(error))) =>
        {
            None
        }
        Err(failed) => Some(format!("{:?}", failed.err)),
    }
}

/// The transaction failed in instruction `index` (any error), e.g. in the precompile.
#[track_caller]
pub fn fails_at(result: TxResult, index: u8) -> TransactionError {
    match result {
        Ok(meta) => panic!("expected a failure but succeeded; logs:\n{}", meta.logs.join("\n")),
        Err(failed) => {
            match &failed.err {
                TransactionError::InstructionError(i, _) => assert_eq!(
                    *i, index,
                    "failed in another instruction: {:?}\nlogs:\n{}",
                    failed.err,
                    failed.meta.logs.join("\n")
                ),
                other => panic!("unexpected error {other:?}"),
            }
            failed.err
        }
    }
}

/// The transaction failed in instruction `index` because the System Program
/// found `address` already in use (custom error 0), so an `init` was refused.
#[track_caller]
pub fn fails_in_use(result: TxResult, index: u8, address: &Pubkey) {
    match result {
        Ok(meta) => panic!("expected `already in use` but succeeded; logs:\n{}", meta.logs.join("\n")),
        Err(failed) => {
            let logs = failed.meta.logs.join("\n");
            assert_eq!(
                failed.err,
                TransactionError::InstructionError(index, InstructionError::Custom(0)),
                "logs:\n{logs}"
            );
            let address = address.to_string();
            assert!(
                failed
                    .meta
                    .logs
                    .iter()
                    .any(|line| line.contains("already in use") && line.contains(&address)),
                "expected {address} already in use; logs:\n{logs}"
            );
        }
    }
}
