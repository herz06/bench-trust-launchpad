//! Test harness: LiteSVM with the secp256r1 precompile, Bench's program, and
//! a software P-256 passkey that produces WebAuthn-format assertions.
//!
//! Challenges and clientDataJSON are built here independently of the program
//! (plain SHA-256 and string formatting), so the tests check the program
//! against the format, not against itself.

#![allow(dead_code)]

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use bench::{ClientData, PasskeyApproval, PullKeys};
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

pub fn program_bytes() -> &'static [u8] {
    include_bytes!("../../../../target/deploy/bench.so")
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

    // ---------------------------------------------------------- happy paths

    pub fn register(&mut self, owner: &Keypair, passkey: &SoftPasskey) -> TxResult {
        let (proof_ix, proof) = self.proof(passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
        let ix = register_ix(&self.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);
        self.send(&[proof_ix, ix], &[owner])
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

    pub fn start_recovery(&mut self, owner: &Keypair, new: &SoftPasskey) -> TxResult {
        let o = owner.pubkey();
        let (proof_ix, proof) = self.proof(new, &o, &new.key(), &Opts::default());
        let ix = start_recovery_ix(&o, new.key(), proof);
        self.send(&[proof_ix, ix], &[owner])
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
