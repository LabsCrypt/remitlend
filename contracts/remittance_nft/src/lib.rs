#![cfg_attr(not(test), no_std)]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, BytesN, Env,
    EnvBase, String, Symbol, Val, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum NftError {
    /// Returned by `initialize` when the contract has already been initialized
    /// (the `ADMIN` instance key is already present).
    AlreadyInitialized = 1,
    /// Returned by any function that reads `Self::admin` when the contract has
    /// not yet been initialized (the `ADMIN` instance key is missing).
    NotInitialized = 2,
    /// Returned by `require_admin_or_authorized_minter` when a `minter` address
    /// was supplied but is not present in the authorized-minter set.
    UnauthorizedMinter = 3,
    /// Returned by `mint` (and `admin_remint`) when the target user already has
    /// an active `Metadata` or legacy `Score` entry.
    NftAlreadyExists = 4,
    /// Returned by `mint` and `transfer` when the target address has the
    /// `Burned` flag set; recovery requires `approve_remint` + `admin_remint`.
    BurnedRequiresApproval = 5,
    /// Returned when the referenced user has no active NFT (no `Metadata` or
    /// legacy `Score` entry). Emitted by `update_metadata_uri`,
    /// `update_score`, `apply_score_delta`, `update_history_hash`,
    /// `seize_collateral`, `burn`, `transfer`, `admin_remint`, and
    /// `get_recipient_commitment` (via `CommitmentMissing`).
    NftNotFound = 6,
    /// Returned by `update_score` when `repayment_amount <= 0` or when the
    /// amount is below `MIN_SCORE_UPDATE_REPAYMENT` (dust that would award
    /// zero points but still incur storage writes and events).
    InvalidRepaymentAmount = 7,
    /// Returned by `seize_collateral` when the `Seized` flag is already set
    /// for the user.
    CollateralAlreadySeized = 8,
    /// Returned by `transfer` when `from == to`.
    SelfTransfer = 9,
    /// Returned by `transfer` when the destination address already has any
    /// remittance state (`Metadata`, legacy `Score`, or `RecipientCommitment`).
    DestinationOccupied = 10,
    /// Returned by `transfer` when the sender's `TransferCooldown` ledger has
    /// not yet elapsed.
    TransferCooldownActive = 11,
    /// Returned by `set_default_burn_threshold` when the threshold is `0` or
    /// exceeds `MAX_ALLOWED_BURN_THRESHOLD`.
    InvalidThreshold = 12,
    /// Returned by `assert_not_paused` (and thus by any gated entrypoint) when
    /// the contract `Paused` flag is set.
    ContractPaused = 13,
    /// Returned by `update_history_hash` when the new hash is all-zero or
    /// identical to the currently stored hash.
    InvalidHistoryHash = 14,
    /// Returned by `accept_admin` when no `ProposedAdmin` has been set.
    NoProposedAdmin = 15,
    /// Returned by `admin_remint` when the one-time `RemintApproval` flag has
    /// not been set via `approve_remint`.
    RemintNotApproved = 16,
    /// Returned by `update_score` when `repayment_amount` is positive and
    /// above `MIN_SCORE_UPDATE_REPAYMENT` but below the admin-configured
    /// `MinRepaymentAmount` floor.
    BelowMinimum = 17,
    /// Returned by `validate_metadata_uri` when the supplied URI is shorter
    /// than 8 bytes.
    InvalidMetadataUri = 18,
    /// Returned by `authorize_minter` when the authorized-minter set is at
    /// `MAX_AUTHORIZED_MINTERS`.
    MinterLimitReached = 19,
    /// Returned by `mint` and `admin_remint` when `recipient_commitment` is
    /// not exactly 32 bytes.
    CommitmentMalformed = 20,
    /// Returned by `get_recipient_commitment` when no `RecipientCommitment`
    /// entry exists for the user.
    CommitmentMissing = 21,
    /// Returned by `transfer` when the sender has one or more active loans
    /// (Pending or Approved) in the registered LoanManager.  Borrowers must
    /// fully repay or cancel all loans before relocating their reputation NFT.
    ActiveLoanExists = 22,
    InvalidAmount = 23,
}

#[contracttype]
#[derive(Clone)]
pub struct RemittanceMetadata {
    pub score: u32,
    pub history_hash: BytesN<32>,
    pub metadata_uri: String,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScoreHistoryEntry {
    pub ledger: u32,
    pub old_score: u32,
    pub new_score: u32,
    pub reason: Symbol,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Metadata(Address),
    Score(Address),
    AuthorizedMinter(Address),
    AuthorizedMinters,
    Seized(Address),
    Version,
    ScoreHistory(Address),
    DefaultCount(Address),
    Burned(Address),
    RemintApproval(Address),
    TransferCooldown(Address),
    Paused,
    ProposedAdmin,
    MinRepaymentAmount,
    RecipientCommitment(Address),
    /// Optional address of the LoanManager contract used to enforce the
    /// active-loan transfer guard (see `transfer`).
    LoanManager,
}

/// Minimal cross-contract interface exposed by the LoanManager contract.
///
/// Only the subset of methods required for the active-loan transfer guard is
/// declared here.  The discriminants match the actual LoanStatus enum in
/// loan_manager: Pending = 0, Approved = 1.
#[soroban_sdk::contractclient(name = "LoanManagerClient")]
pub trait LoanManagerInterface {
    /// Returns the list of loan IDs associated with the given borrower.
    fn get_borrower_loans(env: Env, borrower: Address) -> soroban_sdk::Vec<u32>;
    /// Returns the raw status discriminant of a single loan.
    fn get_loan_status(env: Env, loan_id: u32) -> u32;
}

#[contract]
pub struct RemittanceNFT;

#[contractimpl]
impl RemittanceNFT {
    const INSTANCE_TTL_THRESHOLD: u32 = 17280;
    const INSTANCE_TTL_BUMP: u32 = 518400;
    const PERSISTENT_TTL_THRESHOLD: u32 = 17280;
    const PERSISTENT_TTL_BUMP: u32 = 518400;
    const CURRENT_VERSION: u32 = 2;
    const DEFAULT_BURN_THRESHOLD: u32 = 3;
    pub const MAX_SCORE_HISTORY_ENTRIES: u32 = 50;
    const TRANSFER_COOLDOWN_LEDGERS: u32 = 17280;
    const MIN_CREDIT_SCORE: u32 = 300;
    pub const MAX_SCORE: u32 = 850;
    pub const MAX_ALLOWED_BURN_THRESHOLD: u32 = 1000; // Set as appropriate for your business logic
    pub const MAX_AUTHORIZED_MINTERS: u32 = 32;
    const DEFAULT_MIN_REPAYMENT_AMOUNT: i128 = 0;
    /// Stroop scale (10^7) — token amounts are denominated in stroops.
    pub const STROOP_SCALE: i128 = 10_000_000;
    /// Points denominator: 1 point per 100 tokens (100 * STROOP_SCALE stroops).
    const POINTS_DENOMINATOR: i128 = 100 * Self::STROOP_SCALE; // 1_000_000_000 stroops = $100
    /// Minimum repayment amount accepted by update_score() (1 point worth in stroops).
    /// Dust repayments below this threshold award 0 score points due to integer
    /// division (`repayment_amount / POINTS_DENOMINATOR == 0`) but still write storage and emit
    /// events, enabling spam attacks. This floor rejects such calls early with
    /// InvalidRepaymentAmount (error 7).
    pub const MIN_SCORE_UPDATE_REPAYMENT: i128 = Self::POINTS_DENOMINATOR;
    /// Length of the longest accepted metadata URI prefix (`"https://"`).
    /// Doubles as the minimum accepted URI length and as the size of the stack
    /// buffer `validate_metadata_uri` inspects the start of a URI in.
    const LONGEST_URI_PREFIX_LEN: usize = 8;

    fn admin_key() -> soroban_sdk::Symbol {
        symbol_short!("ADMIN")
    }

    fn burn_threshold_key() -> soroban_sdk::Symbol {
        symbol_short!("BURNTHR")
    }

    fn bump_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(Self::INSTANCE_TTL_THRESHOLD, Self::INSTANCE_TTL_BUMP);
    }

    fn bump_persistent_ttl(env: &Env, key: &DataKey) {
        env.storage().persistent().extend_ttl(
            key,
            Self::PERSISTENT_TTL_THRESHOLD,
            Self::PERSISTENT_TTL_BUMP,
        );
    }

    fn admin(env: &Env) -> Address {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&Self::admin_key())
            .expect("not initialized")
    }

    fn require_admin_or_authorized_minter(
        env: &Env,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::assert_not_paused(env)?;
        Self::require_minter_authorization(env, minter)
    }

    fn require_minter_authorization(env: &Env, minter: Option<Address>) -> Result<(), NftError> {
        if let Some(minter_addr) = minter {
            minter_addr.require_auth();
            let key = DataKey::AuthorizedMinter(minter_addr);
            let is_authorized = env.storage().persistent().has(&key);
            if is_authorized {
                Self::bump_persistent_ttl(env, &key);
            }
            if !is_authorized {
                return Err(NftError::UnauthorizedMinter);
            }
        } else {
            Self::admin(env).require_auth();
        }
        Ok(())
    }

    fn default_history_hash(env: &Env) -> BytesN<32> {
        BytesN::from_array(env, &[0u8; 32])
    }

    fn get_authorized_minters_list(env: &Env) -> Vec<Address> {
        let list_key = DataKey::AuthorizedMinters;
        if let Some(list) = env
            .storage()
            .persistent()
            .get::<DataKey, Vec<Address>>(&list_key)
        {
            Self::bump_persistent_ttl(env, &list_key);
            return list;
        }

        let mut list = Vec::new(env);
        let admin = Self::admin(env);
        if env
            .storage()
            .persistent()
            .has(&DataKey::AuthorizedMinter(admin.clone()))
        {
            list.push_back(admin);
        }
        list
    }

    fn write_authorized_minters_list(env: &Env, list: &Vec<Address>) {
        let list_key = DataKey::AuthorizedMinters;
        env.storage().persistent().set(&list_key, list);
        Self::bump_persistent_ttl(env, &list_key);
    }

    /// Remove `minter` from the authorized-minter set without requiring auth.
    /// Used internally during admin rotation (#1773) so a decommissioned admin
    /// key cannot keep minting, updating scores, or seizing NFTs.
    fn revoke_minter_internal(env: &Env, minter: &Address) {
        let key = DataKey::AuthorizedMinter(minter.clone());
        let was_authorized = env.storage().persistent().has(&key);
        env.storage()
            .persistent()
            .remove(&DataKey::AuthorizedMinter(minter.clone()));

        let minters = Self::get_authorized_minters_list(env);
        let mut updated = Vec::new(env);
        for existing in minters.iter() {
            if existing != *minter {
                updated.push_back(existing);
            }
        }
        Self::write_authorized_minters_list(env, &updated);

        if was_authorized {
            env.events()
                .publish((symbol_short!("MntRev"), minter.clone()), ());
        }
    }

    /// Grant minter authorization without requiring auth. Used internally
    /// during admin rotation (#1773) to ensure the incoming admin can operate
    /// as a minter. No-op if already authorized or the minter cap is reached.
    fn authorize_minter_internal(env: &Env, minter: &Address) {
        let key = DataKey::AuthorizedMinter(minter.clone());
        if env.storage().persistent().has(&key) {
            Self::bump_persistent_ttl(env, &key);
            return;
        }

        let mut minters = Self::get_authorized_minters_list(env);
        if minters.len() >= Self::MAX_AUTHORIZED_MINTERS {
            return;
        }

        minters.push_back(minter.clone());
        Self::write_authorized_minters_list(env, &minters);

        env.storage().persistent().set(&key, &true);
        Self::bump_persistent_ttl(env, &key);

        env.events()
            .publish((symbol_short!("MntAuth"), minter.clone()), ());
    }

    /// If `uri` begins with `"ipfs://"` or `"https://"`, returns the length of
    /// the matched prefix; otherwise `None`.
    ///
    /// `String` cannot be sliced, and `String::copy_into_slice` insists on a
    /// buffer matching the *whole* string, so the leading bytes are read with the
    /// very host call `copy_into_slice` delegates to -
    /// `EnvBase::string_copy_to_slice`, which fills the destination slice from a
    /// given offset. `read_len` never exceeds `uri.len()`, so the copy cannot trap.
    fn accepted_metadata_uri_prefix_len(env: &Env, uri: &String) -> Option<usize> {
        const IPFS_PREFIX: &[u8] = b"ipfs://";
        const HTTPS_PREFIX: &[u8] = b"https://";

        let uri_len = uri.len() as usize;
        if uri_len < IPFS_PREFIX.len() {
            return None;
        }

        let read_len = core::cmp::min(uri_len, Self::LONGEST_URI_PREFIX_LEN);
        let mut buf = [0u8; Self::LONGEST_URI_PREFIX_LEN];
        let _ = env.string_copy_to_slice(uri.to_object(), Val::U32_ZERO, &mut buf[..read_len]);

        let head = &buf[..read_len];
        if head.starts_with(HTTPS_PREFIX) {
            Some(HTTPS_PREFIX.len())
        } else if head.starts_with(IPFS_PREFIX) {
            Some(IPFS_PREFIX.len())
        } else {
            None
        }
    }

    /// Validate the metadata URI of a user's NFT.
    ///
    /// The URI must start with `"ipfs://"` or `"https://"` followed by at least
    /// one more byte of content; anything else is rejected with
    /// `InvalidMetadataUri`, however long it is. Full RFC 3986 parsing, content
    /// addressing and CID validation are deliberately out of scope: the scheme
    /// prefix *is* the acceptance rule, applied uniformly to every caller
    /// (`mint`, `admin_remint`, `update_metadata_uri`).
    fn validate_metadata_uri(env: &Env, uri: &String) -> Result<(), NftError> {
        // A bare scheme such as "ipfs://" or "https://" names no content, and
        // anything shorter cannot carry a scheme at all; both are rejected.
        if uri.len() < Self::LONGEST_URI_PREFIX_LEN as u32 {
            return Err(NftError::InvalidMetadataUri);
        }

        let prefix_len = Self::accepted_metadata_uri_prefix_len(env, uri)
            .ok_or(NftError::InvalidMetadataUri)?;

        if uri.len() as usize <= prefix_len {
            return Err(NftError::InvalidMetadataUri);
        }

        Ok(())
    }

    fn default_metadata_uri(env: &Env) -> String {
        String::from_str(env, "")
    }

    /// Pure read of a user's metadata, synthesizing it from a legacy `Score`
    /// entry if no `Metadata` entry exists yet. Unlike
    /// [`Self::get_or_migrate_metadata`], this never writes to storage (no
    /// migration, no TTL bump), so it is safe to call from read-only view
    /// entrypoints (`get_metadata`, `get_metadata_uri`, `get_score`),
    /// including under `simulateTransaction`.
    fn peek_metadata(env: &Env, user: &Address) -> Option<RemittanceMetadata> {
        let metadata_key = DataKey::Metadata(user.clone());
        if let Some(metadata) = env.storage().persistent().get(&metadata_key) {
            return Some(metadata);
        }

        let score_key = DataKey::Score(user.clone());
        if let Some(score) = env.storage().persistent().get::<DataKey, u32>(&score_key) {
            return Some(RemittanceMetadata {
                score,
                history_hash: Self::default_history_hash(env),
                metadata_uri: Self::default_metadata_uri(env),
            });
        }

        None
    }

    /// Read a user's metadata, migrating a legacy `Score` entry to the
    /// `Metadata` schema in storage if that's all that exists. Only call this
    /// from write entrypoints that intend to persist the migration as part of
    /// their own state change; view entrypoints must use
    /// [`Self::peek_metadata`] instead.
    fn get_or_migrate_metadata(env: &Env, user: &Address) -> Option<RemittanceMetadata> {
        let metadata_key = DataKey::Metadata(user.clone());
        if let Some(metadata) = env.storage().persistent().get(&metadata_key) {
            Self::bump_persistent_ttl(env, &metadata_key);
            return Some(metadata);
        }

        let score_key = DataKey::Score(user.clone());
        if let Some(score) = env.storage().persistent().get::<DataKey, u32>(&score_key) {
            let migrated_metadata = RemittanceMetadata {
                score,
                history_hash: Self::default_history_hash(env),
                metadata_uri: Self::default_metadata_uri(env),
            };
            env.storage()
                .persistent()
                .set(&metadata_key, &migrated_metadata);
            Self::bump_persistent_ttl(env, &metadata_key);
            env.storage().persistent().remove(&score_key);
            return Some(migrated_metadata);
        }

        None
    }

    fn get_score_history_or_default(env: &Env, user: &Address) -> Vec<ScoreHistoryEntry> {
        let key = DataKey::ScoreHistory(user.clone());
        if let Some(history) = env
            .storage()
            .persistent()
            .get::<DataKey, Vec<ScoreHistoryEntry>>(&key)
        {
            Self::bump_persistent_ttl(env, &key);
            // Migration: truncate to the most recent MAX_SCORE_HISTORY_ENTRIES if over limit
            let len = history.len();
            if len > Self::MAX_SCORE_HISTORY_ENTRIES {
                let keep_from = len - Self::MAX_SCORE_HISTORY_ENTRIES;
                let mut truncated = Vec::new(env);
                for (idx, entry) in history.iter().enumerate() {
                    if (idx as u32) >= keep_from {
                        truncated.push_back(entry);
                    }
                }
                Self::write_score_history(env, user, truncated.clone());
                return truncated;
            }
            history
        } else {
            Vec::new(env)
        }
    }

    fn write_score_history(env: &Env, user: &Address, history: Vec<ScoreHistoryEntry>) {
        let key = DataKey::ScoreHistory(user.clone());
        env.storage().persistent().set(&key, &history);
        Self::bump_persistent_ttl(env, &key);
    }

    fn append_score_history(
        env: &Env,
        user: &Address,
        old_score: u32,
        new_score: u32,
        reason: Symbol,
    ) {
        let current_history = Self::get_score_history_or_default(env, user);
        let mut next_history = Vec::new(env);
        let current_len = current_history.len();
        let keep_from = current_len.saturating_sub(Self::MAX_SCORE_HISTORY_ENTRIES - 1);

        for (idx, entry) in current_history.iter().enumerate() {
            if (idx as u32) >= keep_from {
                next_history.push_back(entry);
            }
        }

        next_history.push_back(ScoreHistoryEntry {
            ledger: env.ledger().sequence(),
            old_score,
            new_score,
            reason,
        });
        Self::write_score_history(env, user, next_history);
    }

    fn has_active_nft(env: &Env, user: &Address) -> bool {
        let metadata_key = DataKey::Metadata(user.clone());
        if env.storage().persistent().has(&metadata_key) {
            Self::bump_persistent_ttl(env, &metadata_key);
            return true;
        }

        let score_key = DataKey::Score(user.clone());
        let has_legacy = env.storage().persistent().has(&score_key);
        if has_legacy {
            Self::bump_persistent_ttl(env, &score_key);
        }
        has_legacy
    }

    fn default_burn_threshold(env: &Env) -> u32 {
        let key = Self::burn_threshold_key();
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&key)
            .unwrap_or(Self::DEFAULT_BURN_THRESHOLD)
    }

    fn has_any_remittance_state(env: &Env, user: &Address) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Metadata(user.clone()))
            || env
                .storage()
                .persistent()
                .has(&DataKey::Score(user.clone()))
            || env
                .storage()
                .persistent()
                .has(&DataKey::RecipientCommitment(user.clone()))
    }

    fn burn_internal(env: &Env, user: &Address) {
        env.storage()
            .persistent()
            .remove(&DataKey::Metadata(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::Score(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::ScoreHistory(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::Seized(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::RemintApproval(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::TransferCooldown(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::RecipientCommitment(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::DefaultCount(user.clone()));

        let burned_key = DataKey::Burned(user.clone());
        env.storage().persistent().set(&burned_key, &true);
        Self::bump_persistent_ttl(env, &burned_key);
        env.events()
            .publish((symbol_short!("NftBurned"), user.clone()), ());
    }

    pub fn initialize(env: Env, admin: Address) -> Result<(), NftError> {
        let admin_key = Self::admin_key();
        if env.storage().instance().has(&admin_key) {
            return Err(NftError::AlreadyInitialized);
        }
        env.storage().instance().set(&admin_key, &admin);
        env.storage()
            .instance()
            .set(&Self::burn_threshold_key(), &Self::DEFAULT_BURN_THRESHOLD);
        env.storage()
            .instance()
            .set(&DataKey::Version, &Self::CURRENT_VERSION);
        env.storage().instance().set(&DataKey::Paused, &false);
        Self::bump_instance_ttl(&env);
        // Admin is automatically authorized to mint
        let key = DataKey::AuthorizedMinter(admin.clone());
        env.storage().persistent().set(&key, &true);
        Self::bump_persistent_ttl(&env, &key);

        let mut minters = Vec::new(&env);
        minters.push_back(admin);
        Self::write_authorized_minters_list(&env, &minters);
        Ok(())
    }

    fn assert_not_paused(env: &Env) -> Result<(), NftError> {
        Self::bump_instance_ttl(env);
        let paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);
        if paused {
            return Err(NftError::ContractPaused);
        }
        Ok(())
    }

    pub fn version(env: Env) -> u32 {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::Version).unwrap_or(0)
    }

    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        Self::admin(&env).require_auth();
        let old_version = Self::version(env.clone());
        let new_version = old_version.saturating_add(1);
        env.storage()
            .instance()
            .set(&DataKey::Version, &new_version);
        env.events().publish(
            (Symbol::new(&env, "ContractUpgraded"),),
            (old_version, new_version, new_wasm_hash.clone()),
        );
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    pub fn migrate(env: Env) {
        Self::admin(&env).require_auth();

        if !env.storage().instance().has(&Self::burn_threshold_key()) {
            env.storage()
                .instance()
                .set(&Self::burn_threshold_key(), &Self::DEFAULT_BURN_THRESHOLD);
        }
        env.storage()
            .instance()
            .set(&DataKey::Version, &Self::CURRENT_VERSION);
        Self::bump_instance_ttl(&env);
    }

    /// Authorize a contract or account to mint NFTs
    pub fn authorize_minter(env: Env, minter: Address) -> Result<(), NftError> {
        Self::admin(&env).require_auth();

        let key = DataKey::AuthorizedMinter(minter.clone());
        if env.storage().persistent().has(&key) {
            Self::bump_persistent_ttl(&env, &key);
            return Ok(());
        }

        let mut minters = Self::get_authorized_minters_list(&env);
        if minters.len() >= Self::MAX_AUTHORIZED_MINTERS {
            return Err(NftError::MinterLimitReached);
        }

        minters.push_back(minter.clone());
        Self::write_authorized_minters_list(&env, &minters);

        env.storage().persistent().set(&key, &true);
        Self::bump_persistent_ttl(&env, &key);

        env.events().publish((symbol_short!("MntAuth"), minter), ());
        Ok(())
    }

    /// Revoke authorization for a contract or account to mint NFTs
    pub fn revoke_minter(env: Env, minter: Address) {
        Self::admin(&env).require_auth();

        env.storage()
            .persistent()
            .remove(&DataKey::AuthorizedMinter(minter.clone()));

        let minters = Self::get_authorized_minters_list(&env);
        let mut updated = Vec::new(&env);
        for existing in minters.iter() {
            if existing != minter {
                updated.push_back(existing);
            }
        }
        Self::write_authorized_minters_list(&env, &updated);

        env.events().publish((symbol_short!("MntRev"), minter), ());
    }

    /// Check if an address is authorized to mint
    pub fn is_authorized_minter(env: Env, minter: Address) -> bool {
        let key = DataKey::AuthorizedMinter(minter);
        let is_authorized = env.storage().persistent().has(&key);
        if is_authorized {
            Self::bump_persistent_ttl(&env, &key);
        }
        is_authorized
    }

    pub fn get_authorized_minters(env: Env) -> Vec<Address> {
        Self::get_authorized_minters_list(&env)
    }

    /// Mint an NFT representing a user's remittance history and reputation score.
    /// If minter is provided, it must be authorized and must sign the call.
    /// If minter is None, admin must sign the call.
    pub fn mint(
        env: Env,
        user: Address,
        initial_score: u32,
        history_hash: BytesN<32>,
        metadata_uri: String,
        recipient_commitment: BytesN<32>,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::assert_not_paused(&env)?;
        let _admin_direct_mint = minter.is_none();
        Self::require_admin_or_authorized_minter(&env, minter)?;

        // Validate commitment is exactly 32 bytes (SHA-256 output)
        if recipient_commitment.len() != 32 {
            return Err(NftError::CommitmentMalformed);
        }

        // Validate metadata URI format
        Self::validate_metadata_uri(&env, &metadata_uri)?;

        let metadata_key = DataKey::Metadata(user.clone());
        let score_key = DataKey::Score(user.clone());
        let burned_key = DataKey::Burned(user.clone());

        if env.storage().persistent().has(&metadata_key)
            || env.storage().persistent().has(&score_key)
        {
            return Err(NftError::NftAlreadyExists);
        }

        if env.storage().persistent().has(&burned_key) {
            return Err(NftError::BurnedRequiresApproval);
        }

        let metadata = RemittanceMetadata {
            score: initial_score.clamp(Self::MIN_CREDIT_SCORE, Self::MAX_SCORE),
            history_hash,
            metadata_uri,
        };

        // Store recipient commitment (no plaintext PII on-chain)
        let commitment_key = DataKey::RecipientCommitment(user.clone());
        env.storage()
            .persistent()
            .set(&commitment_key, &recipient_commitment);
        Self::bump_persistent_ttl(&env, &commitment_key);

        env.storage().persistent().set(&metadata_key, &metadata);
        Self::bump_persistent_ttl(&env, &metadata_key);
        env.events().publish(
            (symbol_short!("Mint"), user),
            (metadata.score, recipient_commitment),
        );

        Ok(())
    }

    /// Re-mint an NFT for a previously burned account.
    ///
    /// Unlike `mint()`, this function:
    /// - Is admin-only (no authorized minter path)
    /// - Requires a prior `approve_remint()` call (enforced via RemintApproval storage key)
    /// - Emits a distinct `AdminRemint` event for audit trail separation
    /// - Cannot be used for first-time mints (only works if `Burned(user)` is set)
    ///
    /// This separation ensures that burned-account recovery is always
    /// intentional, admin-gated, and auditable on-chain separately from
    /// normal minting activity.
    pub fn admin_remint(
        env: Env,
        user: Address,
        initial_score: u32,
        history_hash: BytesN<32>,
        metadata_uri: String,
        recipient_commitment: BytesN<32>,
    ) -> Result<(), NftError> {
        // Admin-only — no minter bypass allowed for remints.
        Self::admin(&env).require_auth();
        Self::assert_not_paused(&env)?;

        // Validate commitment is exactly 32 bytes
        if recipient_commitment.len() != 32 {
            return Err(NftError::CommitmentMalformed);
        }

        // Validate metadata URI format
        Self::validate_metadata_uri(&env, &metadata_uri)?;

        // Must be a previously burned account — not a first-time mint.
        let burned_key = DataKey::Burned(user.clone());
        if !env.storage().persistent().has(&burned_key) {
            return Err(NftError::NftNotFound);
        }

        // Require explicit prior approval even for admin.
        // approve_remint() must be called in a separate transaction first.
        let remint_approval_key = DataKey::RemintApproval(user.clone());
        if !env.storage().persistent().has(&remint_approval_key) {
            return Err(NftError::RemintNotApproved);
        }

        // User must not already have an active NFT (sanity check).
        let metadata_key = DataKey::Metadata(user.clone());
        if env.storage().persistent().has(&metadata_key)
            || env
                .storage()
                .persistent()
                .has(&DataKey::Score(user.clone()))
        {
            return Err(NftError::NftAlreadyExists);
        }

        // Consume the one-time approval.
        env.storage().persistent().remove(&remint_approval_key);

        // Clear burned state and associated flags.
        env.storage().persistent().remove(&burned_key);
        env.storage()
            .persistent()
            .remove(&DataKey::Seized(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::TransferCooldown(user.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::DefaultCount(user.clone()));

        // Write the new NFT metadata.
        let metadata = RemittanceMetadata {
            score: initial_score.clamp(Self::MIN_CREDIT_SCORE, Self::MAX_SCORE),
            history_hash,
            metadata_uri,
        };
        env.storage().persistent().set(&metadata_key, &metadata);
        Self::bump_persistent_ttl(&env, &metadata_key);

        // Store recipient commitment (no plaintext PII on-chain)
        let commitment_key = DataKey::RecipientCommitment(user.clone());
        env.storage()
            .persistent()
            .set(&commitment_key, &recipient_commitment);
        Self::bump_persistent_ttl(&env, &commitment_key);

        // Emit a distinct AdminRemint event — auditably separate from Mint events.
        env.events().publish(
            (symbol_short!("AdmRemint"), user.clone()),
            (metadata.score, recipient_commitment),
        );

        Ok(())
    }

    /// Get the metadata (score and history hash) for a user's NFT
    pub fn get_metadata(env: Env, user: Address) -> Option<RemittanceMetadata> {
        Self::peek_metadata(&env, &user)
    }

    /// Get the metadata URI for a user's NFT
    pub fn get_metadata_uri(env: Env, user: Address) -> Option<String> {
        Self::peek_metadata(&env, &user).map(|metadata| metadata.metadata_uri)
    }

    /// Update the metadata URI for a user's NFT (admin function)
    pub fn update_metadata_uri(
        env: Env,
        user: Address,
        new_metadata_uri: String,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::require_admin_or_authorized_minter(&env, minter)?;

        // Validate metadata URI format
        Self::validate_metadata_uri(&env, &new_metadata_uri)?;

        let metadata_key = DataKey::Metadata(user.clone());
        let mut metadata =
            Self::get_or_migrate_metadata(&env, &user).ok_or(NftError::NftNotFound)?;

        metadata.metadata_uri = new_metadata_uri.clone();

        env.storage().persistent().set(&metadata_key, &metadata);
        Self::bump_persistent_ttl(&env, &metadata_key);
        env.events()
            .publish((symbol_short!("UriUpd"), user), new_metadata_uri);

        Ok(())
    }

    /// Get the score for a user.
    /// Returns 0 if the user has no NFT.
    pub fn get_score(env: Env, user: Address) -> u32 {
        Self::peek_metadata(&env, &user)
            .map(|metadata| metadata.score)
            .unwrap_or(0)
    }

    /// Update the score for a user's NFT based on a repayment amount.
    pub fn update_score(
        env: Env,
        user: Address,
        repayment_amount: i128,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::assert_not_paused(&env)?;
        if repayment_amount <= 0 {
            return Err(NftError::InvalidRepaymentAmount);
        }

        let min_repayment = Self::min_repayment_amount(&env);
        if repayment_amount < min_repayment {
            return Err(NftError::BelowMinimum);
        }

        // Reject dust repayments that award zero score points (repayment_amount / POINTS_DENOMINATOR == 0)
        // but still incur storage writes and event emissions, enabling low-cost spam.
        if repayment_amount < Self::MIN_SCORE_UPDATE_REPAYMENT {
            return Err(NftError::InvalidRepaymentAmount);
        }
        Self::require_admin_or_authorized_minter(&env, minter)?;

        let metadata_key = DataKey::Metadata(user.clone());
        let mut metadata =
            Self::get_or_migrate_metadata(&env, &user).ok_or(NftError::NftNotFound)?;

        // Simple logic: 1 point per 100 tokens of repayment (scaled for stroops).
        // MIN_SCORE_UPDATE_REPAYMENT guarantees repayment_amount >= POINTS_DENOMINATOR,
        // so points_i128 is always >= 1 from here on.
        let points_i128 = repayment_amount / Self::POINTS_DENOMINATOR;
        let points = if points_i128 > (Self::MAX_SCORE as i128) {
            Self::MAX_SCORE
        } else {
            points_i128 as u32
        };
        let old_score = metadata.score;
        metadata.score = old_score.saturating_add(points).min(Self::MAX_SCORE);

        env.storage().persistent().set(&metadata_key, &metadata);
        Self::bump_persistent_ttl(&env, &metadata_key);
        Self::append_score_history(
            &env,
            &user,
            old_score,
            metadata.score,
            symbol_short!("REPAY"),
        );
        env.events()
            .publish((symbol_short!("ScoreUpd"), user), metadata.score);

        Ok(())
    }

    /// Update the minimum repayment amount accepted by `update_score`.
    ///
    /// Emits a `MinRepaymentUpdated` event carrying both the previous and the
    /// new amount (#1146) so this risk-parameter change is observable off-chain
    /// by the indexer and by audit trails.
    ///
    /// Keeps the typed-error contract introduced on `main` (#1843): a negative
    /// amount is rejected with `NftError::InvalidAmount` rather than panicking.
    pub fn set_min_repayment_amount(env: Env, amount: i128) -> Result<(), NftError> {
        // Hoisted so the already-read admin can be reused as the event's actor
        // topic. Evaluation order is unchanged: `admin()` is read before
        // `require_auth()`, exactly as it was when inlined.
        let admin = Self::admin(&env);
        admin.require_auth();
        if amount < 0 {
            return Err(NftError::InvalidAmount);
        }
        // Capture the outgoing value before the overwrite so the event reports
        // the full old -> new transition rather than just the new value.
        let old_amount = Self::min_repayment_amount(&env);
        env.storage()
            .instance()
            .set(&DataKey::MinRepaymentAmount, &amount);
        Self::bump_instance_ttl(&env);
        // Topics `(event, admin)` and data `(old, new)` follow the admin
        // config-update convention used by loan_manager/lending_pool so the
        // existing indexer decoding of `MinRepaymentUpdated` applies as-is.
        env.events().publish(
            (Symbol::new(&env, "MinRepaymentUpdated"), admin),
            (old_amount, amount),
        );
        Ok(())
    }

    pub fn get_min_repayment_amount(env: Env) -> i128 {
        Self::min_repayment_amount(&env)
    }

    fn min_repayment_amount(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::MinRepaymentAmount)
            .unwrap_or(Self::DEFAULT_MIN_REPAYMENT_AMOUNT)
    }

    pub fn decrease_score(
        env: Env,
        user: Address,
        penalty_points: u32,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::require_admin_or_authorized_minter(&env, minter)?;

        if !Self::has_active_nft(&env, &user) {
            return Err(NftError::NftNotFound);
        }

        let metadata_key = DataKey::Metadata(user.clone());
        let mut metadata =
            Self::get_or_migrate_metadata(&env, &user).ok_or(NftError::NftNotFound)?;

        let old_score = metadata.score;
        let decreased = old_score.saturating_sub(penalty_points);
        // Apply the MIN_CREDIT_SCORE floor only to scores that are already at
        // or above it, then clamp to `old_score` so a penalty can never raise
        // a score. Without the `.min(old_score)`, a user sitting below the
        // floor (reachable via `apply_score_delta`/legacy state) would be
        // bumped *up* to 300 by a penalty — laundering a low score upward and
        // improving their lending eligibility (#1141).
        let new_score = decreased.max(Self::MIN_CREDIT_SCORE).min(old_score);
        if new_score == old_score {
            return Ok(());
        }

        metadata.score = new_score;
        env.storage().persistent().set(&metadata_key, &metadata);
        Self::bump_persistent_ttl(&env, &metadata_key);
        Self::append_score_history(&env, &user, old_score, new_score, symbol_short!("DEC"));
        env.events().publish(
            (symbol_short!("ScoreDecr"), user),
            (old_score, new_score, symbol_short!("PEN")),
        );

        Ok(())
    }

    /// Update the history hash for a user's NFT.
    pub fn apply_score_delta(
        env: Env,
        user: Address,
        delta: i32,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::require_admin_or_authorized_minter(&env, minter)?;
        Self::apply_score_delta_internal(&env, &user, delta)
    }

    fn apply_score_delta_internal(env: &Env, user: &Address, delta: i32) -> Result<(), NftError> {
        let metadata_key = DataKey::Metadata(user.clone());
        let mut metadata = Self::get_or_migrate_metadata(env, user).ok_or(NftError::NftNotFound)?;

        let old_score = metadata.score as i64;
        let next_score = old_score + delta as i64;
        let bounded_score = next_score.clamp(Self::MIN_CREDIT_SCORE as i64, Self::MAX_SCORE as i64);
        let next_score_u32 = u32::try_from(bounded_score).expect("score overflow");

        if next_score_u32 == metadata.score {
            return Ok(());
        }

        let previous_score = metadata.score;
        metadata.score = next_score_u32;

        env.storage().persistent().set(&metadata_key, &metadata);
        Self::bump_persistent_ttl(env, &metadata_key);
        Self::append_score_history(
            env,
            user,
            previous_score,
            metadata.score,
            symbol_short!("ADJ"),
        );
        env.events()
            .publish((symbol_short!("ScoreUpd"), user.clone()), metadata.score);
        Ok(())
    }

    /// Update the history hash for a user's NFT.
    pub fn update_history_hash(
        env: Env,
        user: Address,
        new_history_hash: BytesN<32>,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::require_admin_or_authorized_minter(&env, minter)?;

        if new_history_hash == BytesN::from_array(&env, &[0u8; 32]) {
            return Err(NftError::InvalidHistoryHash);
        }

        let metadata_key = DataKey::Metadata(user.clone());
        let mut metadata =
            Self::get_or_migrate_metadata(&env, &user).ok_or(NftError::NftNotFound)?;

        if metadata.history_hash == new_history_hash {
            return Err(NftError::InvalidHistoryHash);
        }
        metadata.history_hash = new_history_hash;

        env.storage().persistent().set(&metadata_key, &metadata);
        Self::bump_persistent_ttl(&env, &metadata_key);
        env.events().publish(
            (symbol_short!("HashUpd"), user),
            metadata.history_hash.clone(),
        );

        Ok(())
    }

    /// Mark a borrower's collateral as seized.
    ///
    /// # Seized flag semantics
    /// The `seized` flag gates **new credit activity only**:
    /// - Blocks: new loan requests, new collateral deposits
    /// - Does NOT block: repayment of existing approved loans,
    ///   collateral release after full repayment, or score reads.
    ///
    /// This ensures that a seized borrower retains a path to clear
    /// their outstanding debt and avoid permanent bad-debt accumulation
    /// in the lending pool.
    pub fn seize_collateral(
        env: Env,
        user: Address,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::require_admin_or_authorized_minter(&env, minter)?;

        let metadata_key = DataKey::Metadata(user.clone());
        if !env.storage().persistent().has(&metadata_key) {
            let score_key = DataKey::Score(user.clone());
            if !env.storage().persistent().has(&score_key) {
                return Err(NftError::NftNotFound);
            }
        }

        let seized_key = DataKey::Seized(user.clone());
        if env.storage().persistent().has(&seized_key) {
            return Err(NftError::CollateralAlreadySeized);
        }

        env.storage().persistent().set(&seized_key, &true);
        Self::bump_persistent_ttl(&env, &seized_key);
        env.events().publish((symbol_short!("Seized"), user), ());

        Ok(())
    }

    pub fn record_default(
        env: Env,
        user: Address,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::require_admin_or_authorized_minter(&env, minter)?;

        if !Self::has_active_nft(&env, &user) {
            return Err(NftError::NftNotFound);
        }

        let default_key = DataKey::DefaultCount(user.clone());
        let updated_count = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&default_key)
            .unwrap_or(0)
            .checked_add(1)
            .expect("default count overflow");
        env.storage().persistent().set(&default_key, &updated_count);
        Self::bump_persistent_ttl(&env, &default_key);

        let seized_key = DataKey::Seized(user.clone());
        if !env.storage().persistent().has(&seized_key) {
            env.storage().persistent().set(&seized_key, &true);
            Self::bump_persistent_ttl(&env, &seized_key);
            env.events()
                .publish((symbol_short!("Seized"), user.clone()), ());
        }

        if updated_count >= Self::default_burn_threshold(&env) {
            Self::burn_internal(&env, &user);
        }

        Ok(())
    }

    /// Undo the record of a default that an administrative dispute process has
    /// overturned (#1803).
    ///
    /// Admin or authorized-minter only; the counterpart of
    /// [`Self::record_default`]. Decrements the user's default count
    /// (saturating at zero) and lifts the seized flag so the borrower can
    /// transfer and refinance again. The score points lost to the default
    /// penalty are restored separately by the caller
    /// (`LoanManager::reverse_default` -> `apply_score_delta`), because the
    /// penalty size is loan-manager policy, not NFT policy.
    ///
    /// A burned account is not resurrected: once the default count reached the
    /// burn threshold the record is gone, and returning `Ok(())` without
    /// touching storage is the only honest outcome for a reversal that arrives
    /// too late. Nothing here can be used to mint or restore a burned NFT.
    pub fn clear_default(env: Env, user: Address, minter: Option<Address>) -> Result<(), NftError> {
        Self::require_admin_or_authorized_minter(&env, minter)?;
        Self::clear_default_internal(&env, &user)
    }

    fn clear_default_internal(env: &Env, user: &Address) -> Result<(), NftError> {
        if !Self::has_active_nft(env, user) {
            return Ok(());
        }

        let default_key = DataKey::DefaultCount(user.clone());
        let recorded = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&default_key)
            .unwrap_or(0);
        let remaining = recorded.saturating_sub(1);

        if remaining == 0 {
            // Matches `burn_internal`, which drops the key rather than storing
            // a zero; `get_default_count` reports 0 for a missing key.
            env.storage().persistent().remove(&default_key);
        } else {
            env.storage().persistent().set(&default_key, &remaining);
            Self::bump_persistent_ttl(env, &default_key);
        }

        let seized_key = DataKey::Seized(user.clone());
        if env.storage().persistent().has(&seized_key) {
            env.storage().persistent().remove(&seized_key);
            env.events()
                .publish((symbol_short!("Unseized"), user.clone()), ());
        }

        env.events()
            .publish((symbol_short!("DefClr"), user.clone()), remaining);

        Ok(())
    }

    /// Atomically apply the RemittanceNFT side of a default reversal (#2365).
    ///
    /// Admin or authorized-minter only. Unlike [`Self::apply_score_delta`] and
    /// [`Self::clear_default`], this remediation path is deliberately
    /// pause-exempt: an emergency pause freezes new activity but must not
    /// freeze correction of a wrongful default (mirrors
    /// `LoanManager::reverse_default`). It restores `score_delta` to the
    /// borrower's score and decrements the default count / clears the seized
    /// flag in one call.
    pub fn reverse_default(
        env: Env,
        user: Address,
        score_delta: i32,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::require_minter_authorization(&env, minter)?;
        Self::apply_score_delta_internal(&env, &user, score_delta)?;
        Self::clear_default_internal(&env, &user)
    }

    pub fn burn(env: Env, user: Address, minter: Option<Address>) -> Result<(), NftError> {
        Self::assert_not_paused(&env)?;
        Self::require_admin_or_authorized_minter(&env, minter)?;

        if !Self::has_active_nft(&env, &user) {
            return Err(NftError::NftNotFound);
        }

        Self::burn_internal(&env, &user);

        Ok(())
    }

    pub fn transfer(
        env: Env,
        from: Address,
        to: Address,
        minter: Option<Address>,
    ) -> Result<(), NftError> {
        Self::assert_not_paused(&env)?;
        if from == to {
            return Err(NftError::SelfTransfer);
        }

        from.require_auth();
        Self::require_admin_or_authorized_minter(&env, minter)?;

        // Guard: block transfers while the sender has active loans.
        //
        // If a LoanManager address has been registered via `set_loan_manager`,
        // we cross-call it to verify that none of the borrower's loans are in
        // a non-terminal state (Pending = 0, Approved = 1, Defaulted = 3,
        // Liquidated = 4).  This prevents the
        // "credit wash" attack where a borrower facing default races to move
        // their unblemished NFT to a clean address before penalties are applied.
        if let Some(loan_manager_addr) = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::LoanManager)
        {
            let loan_manager = LoanManagerClient::new(&env, &loan_manager_addr);
            let loan_ids = loan_manager.get_borrower_loans(&from);
            for loan_id in loan_ids.iter() {
                // Pending = 0, Approved = 1, Defaulted = 3, Liquidated = 4
                let status = loan_manager.get_loan_status(&loan_id);
                if matches!(status, 0 | 1 | 3 | 4) {
                    return Err(NftError::ActiveLoanExists);
                }
            }
        }

        let transfer_cooldown_key = DataKey::TransferCooldown(from.clone());
        if let Some(next_allowed_ledger) = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&transfer_cooldown_key)
        {
            Self::bump_persistent_ttl(&env, &transfer_cooldown_key);
            if env.ledger().sequence() < next_allowed_ledger {
                return Err(NftError::TransferCooldownActive);
            }
        }

        let metadata = Self::get_or_migrate_metadata(&env, &from).ok_or(NftError::NftNotFound)?;

        // A previously burned destination must go through the same
        // remint-approval gate mint()/admin_remint() enforce. Without this,
        // a defaulted account can regain a clean credit identity simply by
        // receiving a transfer, since burn_internal() clears every field
        // has_any_remittance_state() checks except the Burned flag itself
        // (see #1059).
        if env.storage().persistent().has(&DataKey::Burned(to.clone())) {
            return Err(NftError::BurnedRequiresApproval);
        }

        if Self::has_any_remittance_state(&env, &to) {
            return Err(NftError::DestinationOccupied);
        }

        let from_metadata_key = DataKey::Metadata(from.clone());
        let to_metadata_key = DataKey::Metadata(to.clone());
        env.storage().persistent().set(&to_metadata_key, &metadata);
        Self::bump_persistent_ttl(&env, &to_metadata_key);
        env.storage().persistent().remove(&from_metadata_key);
        env.storage()
            .persistent()
            .remove(&DataKey::Score(from.clone()));

        let from_history_key = DataKey::ScoreHistory(from.clone());
        if let Some(history) = env
            .storage()
            .persistent()
            .get::<DataKey, Vec<ScoreHistoryEntry>>(&from_history_key)
        {
            let to_history_key = DataKey::ScoreHistory(to.clone());
            env.storage().persistent().set(&to_history_key, &history);
            Self::bump_persistent_ttl(&env, &to_history_key);
            env.storage().persistent().remove(&from_history_key);
        }

        let from_default_key = DataKey::DefaultCount(from.clone());
        if let Some(default_count) = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&from_default_key)
        {
            let to_default_key = DataKey::DefaultCount(to.clone());
            env.storage()
                .persistent()
                .set(&to_default_key, &default_count);
            Self::bump_persistent_ttl(&env, &to_default_key);
            env.storage().persistent().remove(&from_default_key);
        }

        let from_seized_key = DataKey::Seized(from.clone());
        if env.storage().persistent().has(&from_seized_key) {
            let to_seized_key = DataKey::Seized(to.clone());
            env.storage().persistent().set(&to_seized_key, &true);
            Self::bump_persistent_ttl(&env, &to_seized_key);
            env.storage().persistent().remove(&from_seized_key);
        }

        let from_commitment_key = DataKey::RecipientCommitment(from.clone());
        if let Some(commitment) = env
            .storage()
            .persistent()
            .get::<DataKey, BytesN<32>>(&from_commitment_key)
        {
            let to_commitment_key = DataKey::RecipientCommitment(to.clone());
            env.storage()
                .persistent()
                .set(&to_commitment_key, &commitment);
            Self::bump_persistent_ttl(&env, &to_commitment_key);
            env.storage().persistent().remove(&from_commitment_key);
        }

        env.storage()
            .persistent()
            .remove(&DataKey::RemintApproval(from.clone()));

        env.storage().persistent().remove(&transfer_cooldown_key);
        let to_cooldown_key = DataKey::TransferCooldown(to.clone());
        let next_allowed_ledger = env
            .ledger()
            .sequence()
            .saturating_add(Self::TRANSFER_COOLDOWN_LEDGERS);
        env.storage()
            .persistent()
            .set(&to_cooldown_key, &next_allowed_ledger);
        Self::bump_persistent_ttl(&env, &to_cooldown_key);

        // #1774: tombstone the sender so it cannot immediately mint() a fresh
        // NFT to reset its credit history. mint() rejects Burned addresses
        // (BurnedRequiresApproval), so recovery for `from` now requires
        // explicit admin approval via approve_remint() + admin_remint() —
        // the same gate burn_internal() enforces.
        let from_burned_key = DataKey::Burned(from.clone());
        env.storage().persistent().set(&from_burned_key, &true);
        Self::bump_persistent_ttl(&env, &from_burned_key);

        env.events()
            .publish((symbol_short!("Transfer"), from, to), ());

        Ok(())
    }

    /// Returns true if the borrower's collateral has been seized.
    /// See `seize_collateral` for the full list of operations this flag blocks.
    pub fn is_seized(env: Env, user: Address) -> bool {
        let seized_key = DataKey::Seized(user.clone());
        let is_seized = env.storage().persistent().has(&seized_key);
        if is_seized {
            Self::bump_persistent_ttl(&env, &seized_key);
        }
        is_seized
    }

    pub fn get_default_count(env: Env, user: Address) -> u32 {
        let key = DataKey::DefaultCount(user);
        let count = env.storage().persistent().get(&key).unwrap_or(0);
        if count > 0 {
            Self::bump_persistent_ttl(&env, &key);
        }
        count
    }

    /// Grant one-time approval for a burned account to be re-minted.
    ///
    /// This must be called by the admin before `mint()` can succeed for a
    /// previously-burned user. The approval is consumed on use and cannot
    /// be reused — a new `approve_remint()` call is required for each
    /// subsequent remint attempt.
    ///
    /// Reverts with `ContractPaused` if the contract is paused.
    pub fn approve_remint(env: Env, user: Address) -> Result<(), NftError> {
        Self::admin(&env).require_auth();
        Self::assert_not_paused(&env)?;

        let approval_key = DataKey::RemintApproval(user);
        env.storage().persistent().set(&approval_key, &true);
        Self::bump_persistent_ttl(&env, &approval_key);
        Ok(())
    }

    /// Update the number of defaults after which an NFT is auto-burned.
    ///
    /// Emits a `DefaultBurnThresholdUpdated` event carrying both the previous
    /// and the new threshold (#1146) so this risk-parameter change is
    /// observable off-chain by the indexer and by audit trails.
    pub fn set_default_burn_threshold(env: Env, threshold: u32) -> Result<(), NftError> {
        if threshold == 0 || threshold > Self::MAX_ALLOWED_BURN_THRESHOLD {
            return Err(NftError::InvalidThreshold);
        }
        // Hoisted so the already-read admin can be reused as the event's actor
        // topic. Evaluation order is unchanged: `admin()` is read before
        // `require_auth()`, exactly as it was when inlined.
        let admin = Self::admin(&env);
        admin.require_auth();
        Self::assert_not_paused(&env)?;

        // Capture the outgoing value before the overwrite so the event reports
        // the full old -> new transition rather than just the new value.
        let old_threshold = Self::default_burn_threshold(&env);
        env.storage()
            .instance()
            .set(&Self::burn_threshold_key(), &threshold);
        Self::bump_instance_ttl(&env);

        // Topics `(event, admin)` and data `(old, new)` follow the admin
        // config-update convention used by loan_manager/lending_pool.
        env.events().publish(
            (Symbol::new(&env, "DefaultBurnThresholdUpdated"), admin),
            (old_threshold, threshold),
        );

        Ok(())
    }

    pub fn get_default_burn_threshold(env: Env) -> u32 {
        Self::default_burn_threshold(&env)
    }

    pub fn get_score_history(
        env: Env,
        user: Address,
        offset: u32,
        limit: u32,
    ) -> Vec<ScoreHistoryEntry> {
        let history = Self::get_score_history_or_default(&env, &user);
        let len = history.len();
        if offset >= len {
            return Vec::new(&env);
        }
        let mut page = Vec::new(&env);
        // `offset + limit` is not safe here: contract Wasm is built with
        // `overflow-checks = true` (contracts/Cargo.toml), so any offset above
        // zero combined with a large limit (e.g. offset = 1, limit = u32::MAX)
        // traps the whole call. Saturate first, THEN clamp to `len`, so a
        // saturated u32::MAX still resolves to the real available tail instead
        // of being used as an oversized range bound.
        let end = offset.saturating_add(limit).min(len);
        for idx in offset..end {
            page.push_back(history.get(idx).unwrap());
        }
        page
    }

    /// Get the number of ledgers remaining in a user's transfer cooldown.
    /// Returns 0 if no cooldown is active or the cooldown has expired.
    pub fn get_transfer_cooldown_remaining(env: Env, user: Address) -> u32 {
        let key = DataKey::TransferCooldown(user);
        if let Some(next_allowed_ledger) = env.storage().persistent().get::<DataKey, u32>(&key) {
            Self::bump_persistent_ttl(&env, &key);
            let current = env.ledger().sequence();
            if current < next_allowed_ledger {
                return next_allowed_ledger - current;
            }
        }
        0
    }

    /// Check if a remint approval exists for a user.
    pub fn is_remint_approved(env: Env, user: Address) -> bool {
        let key = DataKey::RemintApproval(user);
        let approved = env.storage().persistent().has(&key);
        if approved {
            Self::bump_persistent_ttl(&env, &key);
        }
        approved
    }

    /// Get the recipient commitment for a user.
    /// Returns the 32-byte SHA-256 commitment (preimage || salt) stored at mint.
    pub fn get_recipient_commitment(env: Env, user: Address) -> Result<BytesN<32>, NftError> {
        let key = DataKey::RecipientCommitment(user);
        let commitment = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(NftError::CommitmentMissing)?;
        Self::bump_persistent_ttl(&env, &key);
        Ok(commitment)
    }

    pub fn is_paused(env: Env) -> bool {
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub fn pause(env: Env) {
        Self::admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
        Self::bump_instance_ttl(&env);
        env.events().publish((symbol_short!("Paused"),), ());
    }

    pub fn unpause(env: Env) {
        Self::admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Paused, &false);
        Self::bump_instance_ttl(&env);
        env.events().publish((symbol_short!("Unpaused"),), ());
    }

    pub fn get_admin(env: Env) -> Address {
        Self::admin(&env)
    }

    pub fn get_proposed_admin(env: Env) -> Option<Address> {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::ProposedAdmin)
    }

    pub fn propose_admin(env: Env, new_admin: Address) {
        let current_admin = Self::admin(&env);
        current_admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::ProposedAdmin, &new_admin);
        Self::bump_instance_ttl(&env);

        env.events().publish(
            (Symbol::new(&env, "AdminProposed"), current_admin),
            new_admin,
        );
    }

    pub fn accept_admin(env: Env) -> Result<(), NftError> {
        let previous_admin = Self::admin(&env);
        let proposed_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::ProposedAdmin)
            .ok_or(NftError::NoProposedAdmin)?;
        proposed_admin.require_auth();

        env.storage()
            .instance()
            .set(&Self::admin_key(), &proposed_admin);
        env.storage().instance().remove(&DataKey::ProposedAdmin);
        Self::bump_instance_ttl(&env);

        // #1773: revoke minter privileges from the previous admin so a
        // compromised or decommissioned key cannot keep minting, updating
        // scores, or seizing NFTs after rotation. Authorize the new admin.
        Self::revoke_minter_internal(&env, &previous_admin);
        Self::authorize_minter_internal(&env, &proposed_admin);

        env.events().publish(
            (
                Symbol::new(&env, "AdminTransferred"),
                Symbol::new(&env, "accept"),
            ),
            (previous_admin, proposed_admin),
        );
        Ok(())
    }

    pub fn set_admin(env: Env, new_admin: Address) {
        let current_admin = Self::admin(&env);
        current_admin.require_auth();

        env.storage().instance().set(&Self::admin_key(), &new_admin);
        env.storage().instance().remove(&DataKey::ProposedAdmin);
        Self::bump_instance_ttl(&env);

        // #1773: same revocation as accept_admin — the previous admin must
        // lose AuthorizedMinter privileges when the role migrates.
        Self::revoke_minter_internal(&env, &current_admin);
        Self::authorize_minter_internal(&env, &new_admin);

        env.events().publish(
            (
                Symbol::new(&env, "AdminTransferred"),
                Symbol::new(&env, "govern"),
            ),
            (current_admin, new_admin),
        );
    }

    /// Register (or replace) the LoanManager contract address used by the
    /// active-loan transfer guard.
    ///
    /// Must be called by the admin.  Once set, every call to `transfer` will
    /// cross-call the LoanManager to ensure the sender has no Pending or
    /// Approved loans.  Pass the zero-address or call with a subsequent
    /// `set_loan_manager` to replace the address.
    ///
    /// Reverts with `ContractPaused` if the contract is paused.
    pub fn set_loan_manager(env: Env, loan_manager: Address) -> Result<(), NftError> {
        Self::admin(&env).require_auth();
        Self::assert_not_paused(&env)?;

        env.storage()
            .instance()
            .set(&DataKey::LoanManager, &loan_manager);
        Self::bump_instance_ttl(&env);

        env.events()
            .publish((Symbol::new(&env, "LoanMgrSet"),), loan_manager);
        Ok(())
    }

    /// Return the currently registered LoanManager contract address, or
    /// `None` if no address has been set.
    pub fn get_loan_manager(env: Env) -> Option<Address> {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::LoanManager)
    }
}

#[cfg(test)]
mod test;
