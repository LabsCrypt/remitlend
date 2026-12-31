#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, Address, BytesN, Env,
    String, Symbol, Vec,
};

#[contractclient(name = "NftClient")]
pub trait RemittanceNftInterface {
    fn get_score(env: Env, user: Address) -> u32;
    fn update_score(env: Env, user: Address, repayment_amount: i128, minter: Option<Address>);
    fn apply_score_delta(env: Env, user: Address, delta: i32, minter: Option<Address>);
    fn decrease_score(env: Env, user: Address, penalty_points: u32, minter: Option<Address>);
    fn seize_collateral(env: Env, user: Address, minter: Option<Address>);
    fn is_seized(env: Env, user: Address) -> bool;
    fn record_default(env: Env, user: Address, minter: Option<Address>);
    fn clear_default(env: Env, user: Address, minter: Option<Address>);
    fn reverse_default(env: Env, user: Address, score_delta: i32, minter: Option<Address>);
    fn is_authorized_minter(env: Env, minter: Address) -> bool;
    fn is_paused(env: Env) -> bool;
}

#[contractclient(name = "RateOracleClient")]
pub trait RateOracleInterface {
    fn get_rate(env: Env, borrower: Address, amount: i128, score: u32) -> u32;
}

#[contractclient(name = "PoolClient")]
pub trait LendingPoolInterface {
    fn is_paused(env: Env) -> bool;
    fn pool_balance(env: Env, token: Address) -> i128;
    fn adjust_outstanding(env: Env, token: Address, delta: i128);
    fn distribute_yield(env: Env, from: Address, token: Address, amount: i128);
    fn disburse_loan(env: Env, token: Address, borrower: Address, amount: i128);
    fn record_loss(env: Env, token: Address, amount: i128);
    fn record_recovery(env: Env, token: Address, amount: i128);
}

mod accrual;
mod events;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum LoanError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    LoanNotFound = 3,
    InsufficientScore = 4,
    LoanNotPending = 5,
    LoanNotActive = 6,
    InvalidAmount = 7,
    MaxLoansReached = 8,
    ContractPaused = 9,
    InsufficientPoolLiquidity = 10,
    LoanNotRepaid = 11,
    LoanNotPastDue = 12,
    RepaymentExceedsDebt = 13,
    BorrowerMismatch = 14,
    InvalidRate = 15,
    InvalidTerm = 16,
    LoanPastDue = 17,
    NoProposedAdmin = 18,
    PoolPaused = 19,
    NftPaused = 20,
    InvalidConfiguration = 21,
    SeizedBorrower = 22,
    AmountTooLarge = 23,
    MaxExtensionsReached = 24,
    InvalidExtension = 25,
    InsufficientCollateral = 26,
    LoanNotLiquidatable = 27,
    LoanNotPurgable = 28,
    /// Raised by `reverse_default` when the loan is not in `Defaulted` state
    /// (only a default can be reversed — #1803).
    LoanNotDefaulted = 29,
    /// Raised when the accrual index cannot be advanced without overflowing
    /// the fixed-point representation (#1382).
    IndexOverflow = 30,
    /// Raised when a stored accrual index is older than the ledger the loan
    /// was last accrued at, i.e. the on-chain state is inconsistent (#1382).
    StaleIndex = 31,
    /// Raised by `extend_loan` when the cumulative term would exceed
    /// `MaxTermLedgers` (#1661).
    TermExceedsMax = 32,
    /// Raised when a batch operation's nonce has already been consumed (or is
    /// not the next expected value). Prevents replay of an authorized batch
    /// across the cross-layer ledger (#1375).
    NonceReused = 33,
    /// Raised when a batch is submitted after its `valid_until_ledger` window
    /// has expired (#1375).
    BatchWindowExpired = 34,
    /// Raised when a caller is not authorized to perform the action.
    Unauthorized = 35,
}

#[contracttype]
#[derive(Clone, PartialEq, Debug)]
pub enum LoanStatus {
    Pending,
    Approved,
    Repaid,
    Defaulted,
    Liquidated,
    Cancelled,
    Rejected,
}

#[contracttype]
#[derive(Clone)]
pub struct Loan {
    pub borrower: Address,
    pub amount: i128,
    pub collateral_amount: i128,
    pub principal_paid: i128,
    pub interest_paid: i128,
    pub accrued_interest: i128,
    pub late_fee_paid: i128,
    pub accrued_late_fee: i128,
    pub interest_rate_bps: u32,
    pub due_date: u32,
    pub last_interest_ledger: u32,
    pub last_late_fee_ledger: u32,
    pub status: LoanStatus,
    pub interest_residual: i128,
    // How many extensions have been granted for this loan.
    // Capped at MaxExtensions to prevent indefinite deferral.
    pub extension_count: u32,
    pub term_ledgers: u32,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    NftContract,
    LendingPool,
    Token,
    Admin,
    Loan(u32),
    LoanCounter,
    MinScore,
    MinRepaymentAmount,
    MaxLoanAmount,
    MaxLoansPerBorrower,
    BorrowerLoanCount(Address),
    BorrowerLoans(Address),
    Paused,
    PausedAtLedger,
    InterestRateBps,
    DefaultTermLedgers,
    Version,
    LateFeeRateBps,
    MinTermLedgers,
    MaxTermLedgers,
    Collateral(u32),
    GracePeriodLedgers,
    DefaultWindowLedgers,
    RateOracle,
    ProposedAdmin,
    TotalOutstanding(Address),
    LiquidationThresholdBps,
    LiquidationBonusBps,
    MinRateBps,
    MaxRateBps,
    MigratedVersion,
    /// Amount of collateral moved to the lending pool when a loan was marked
    /// defaulted. `Loan::collateral_amount` is zeroed by the seize, so without
    /// this the amount would be unrecoverable and an administrative reversal
    /// could not refund it (#1803).
    SeizedCollateral(u32),
    /// The loan's cumulative accrual index — a `1e18` scaled accumulator of
    /// `rate x time` shared by the contract, the backend and the frontend
    /// (#1382). Kept in a separate key so the `Loan` struct layout (and
    /// therefore every already stored loan) stays untouched.
    LoanIndex(u32),
    /// The ledger the loan's cumulative accrual index was committed at
    /// (#1382). The index and the loan's `last_interest_ledger` are written
    /// together, so a mismatch means the stored index is not the one the
    /// loan's interest was derived from.
    LoanIndexLedger(u32),
    /// The pool-wide reference index a loan was originated at (#1382).
    LoanIndexOrigin(u32),
    /// The pool-wide reference accrual index (#1382).
    BorrowIndex,
    /// The ledger the pool-wide reference index was last advanced at (#1382).
    BorrowIndexLedger,
    /// Application-level monotonic nonce for idempotent batch authorization.
    /// Keyed by `(address, op_kind)`; stores the last consumed `nonce` so a
    /// re-signed batch for an already-applied operation is rejected (#1375).
    OpNonce(Address, OpKind),
}

/// Kind of a state-mutating batch operation. Each `(address, op_kind)` pair
/// tracks an independent monotonic nonce so nonce sequences for different
/// operation kinds never collide (#1375).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OpKind {
    ProcessDefaults,
    ApproveLoans,
    GovernanceExecute,
}

/// Per-item outcome recorded in a `batch_receipt` event. Distinguishes an item
/// that was applied on-chain from one that was skipped (not attempted) or
/// attempted and reverted, so downstream layers can reconcile precisely
/// instead of inferring state from ledger events (#1375).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ItemStatus {
    Applied,
    Skipped(u32),
    Reverted(u32),
}

#[contract]
pub struct LoanManager;

#[contractimpl]
impl LoanManager {
    const INSTANCE_TTL_THRESHOLD: u32 = 17280;
    const INSTANCE_TTL_BUMP: u32 = 518400;
    const PERSISTENT_TTL_THRESHOLD: u32 = 17280;
    const PERSISTENT_TTL_BUMP: u32 = 518400;
    const DEFAULT_INTEREST_RATE_BPS: u32 = 1200;
    const DEFAULT_TERM_LEDGERS: u32 = 17280;
    const DEFAULT_MIN_TERM_LEDGERS: u32 = 1;
    const CURRENT_VERSION: u32 = 4;
    const DEFAULT_LATE_FEE_RATE_BPS: u32 = 500;
    const MAX_LATE_FEE_CAP_BPS: u32 = 2500;
    const DEFAULT_MAX_LOAN_AMOUNT: i128 = 50_000;
    const DEFAULT_MAX_LOANS_PER_BORROWER: u32 = 3;
    const DEFAULT_GRACE_PERIOD_LEDGERS: u32 = 4_320;
    const DEFAULT_DEFAULT_WINDOW_LEDGERS: u32 = Self::DEFAULT_TERM_LEDGERS;
    const DEFAULT_LIQUIDATION_THRESHOLD_BPS: u32 = 15_000;
    const DEFAULT_LIQUIDATION_BONUS_BPS: u32 = 500;
    const MAX_LIQUIDATION_BONUS_BPS: u32 = 2000; // 20% cap on liquidation bonus
    /// Minimum bonus (in basis points of collateral) paid to liquidators on
    /// underwater loans so that clearing bad debt remains economically viable.
    const MIN_UNDERWATER_BONUS_BPS: u32 = 200; // 2% floor
    const MIN_COLLATERAL_RATIO_BPS: i128 = 10_000;
    const MAX_RATIO_BPS: u32 = 10_000;
    const LATE_REPAYMENT_SCORE_PENALTY: i32 = 10;
    const DEFAULT_SCORE_PENALTY_POINTS: u32 = 50;
    const NFT_MAX_SCORE: u32 = 850;
    const DEFAULT_MIN_REPAYMENT_AMOUNT: i128 = 100;
    const STROOPS_PER_TOKEN: i128 = 10_000_000;
    const MAX_EXTENSIONS: u32 = 3;
    const EXTENSION_FEE_BPS: u32 = 100; // 1% of remaining principal
    /// Default minimum interest rate (configurable via set_rate_bounds). #631
    const MIN_RATE_BPS: u32 = 1; // Minimum 0.01% interest rate
    /// Default maximum interest rate (configurable via set_rate_bounds). #631
    const MAX_RATE_BPS: u32 = 100_000; // Maximum 1000% interest rate
    const MAX_PENALTY_MULTIPLIER: i128 = 2; // Total debt cannot exceed 2x original principal
    /// Maximum unpaid remainder (in stroops) eligible for rounding-dust
    /// forgiveness in `repay` (#1770). Dust forgiveness only covers a tiny
    /// shortfall between `amount` and `total_debt` caused by rounding — never
    /// the whole remaining debt.
    const ROUNDING_DUST_THRESHOLD: i128 = 1;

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

    // ── Private helpers ───────────────────────────────────────────────────────

    // fn get_admin(env: &Env) -> Address {
    //     env.storage()
    //         .instance()
    //         .get(&DataKey::Admin)
    //         .expect("not initialized")
    // }

    fn nft_contract(env: &Env) -> Address {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::NftContract)
            .expect("not initialized")
    }

    fn admin(env: &Env) -> Address {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized")
    }

    fn lending_pool(env: &Env) -> Address {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::LendingPool)
            .expect("not initialized")
    }

    fn loan_counter(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::LoanCounter)
            .unwrap_or(0)
    }

    fn read_interest_rate(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        let configured_rate = env
            .storage()
            .instance()
            .get(&DataKey::InterestRateBps)
            .unwrap_or(Self::DEFAULT_INTEREST_RATE_BPS);

        if configured_rate == 0 {
            Self::DEFAULT_INTEREST_RATE_BPS
        } else {
            configured_rate
        }
    }

    // Returns true when `rate` sits inside the inclusive `[min_rate, max_rate]`
    // band configured through `set_rate_bounds`.
    //
    // The two comparisons are deliberately independent: a rate is out of
    // bounds when it is *either* below the floor *or* above the ceiling. A
    // conjunction of the two (`rate < min && rate > max`) is unsatisfiable
    // for a well-ordered band (`min <= max` is enforced by
    // `set_rate_bounds`), so it made the guard unsatisfiable and turned the
    // fallback branch into dead code — a stale or compromised oracle could
    // then push the rate to zero (free loans) or to an extreme value without
    // ever being rejected (#1297).
    fn rate_within_bounds(rate: u32, min_rate: u32, max_rate: u32) -> bool {
        // The band is inclusive on both ends: a rate exactly equal to the
        // floor or the ceiling is still a valid, in-band rate.
        if rate < min_rate {
            return false;
        }
        if rate > max_rate {
            return false;
        }
        true
    }

    // Falls back to the configured default rate (rather than trapping
    // request_loan/refinance) both when the oracle invocation itself fails -
    // e.g. the oracle contract reverts, panics, or returns an undecodable
    // value (#1128) - and when a successfully returned oracle rate is out of
    // bounds (#631): a compromised or stale oracle cannot grant free loans
    // (rate=0) or cause instant defaults (extreme rate).
    fn compute_interest_rate(env: &Env, borrower: &Address, amount: i128, score: u32) -> u32 {
        if let Some(oracle_addr) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::RateOracle)
        {
            let client = RateOracleClient::new(env, &oracle_addr);

            match client.try_get_rate(borrower, &amount, &score) {
                Ok(Ok(oracle_rate)) => {
                    let min_rate = Self::min_rate_bps(env);
                    let max_rate = Self::max_rate_bps(env);

                    if Self::rate_within_bounds(oracle_rate, min_rate, max_rate) {
                        oracle_rate
                    } else {
                        Self::read_interest_rate(env)
                    }
                }
                _ => Self::read_interest_rate(env),
            }
        } else {
            Self::read_interest_rate(env)
        }
    }

    fn min_rate_bps(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::MinRateBps)
            .unwrap_or(Self::MIN_RATE_BPS)
    }

    fn max_rate_bps(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::MaxRateBps)
            .unwrap_or(Self::MAX_RATE_BPS)
    }

    fn read_default_term(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::DefaultTermLedgers)
            .unwrap_or(Self::DEFAULT_TERM_LEDGERS)
    }

    fn min_term_ledgers(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::MinTermLedgers)
            .unwrap_or(Self::DEFAULT_MIN_TERM_LEDGERS)
    }

    fn max_term_ledgers(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::MaxTermLedgers)
            .unwrap_or(Self::DEFAULT_TERM_LEDGERS)
    }

    fn require_not_paused(env: &Env) -> Result<(), LoanError> {
        Self::bump_instance_ttl(env);
        let paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);
        if paused {
            return Err(LoanError::ContractPaused);
        }
        // Cascade: also check whether the LendingPool is paused.
        if let Some(pool_addr) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::LendingPool)
        {
            let pool_client = PoolClient::new(env, &pool_addr);
            if pool_client.is_paused() {
                return Err(LoanError::PoolPaused);
            }
        }
        // Cascade: also check whether the RemittanceNFT is paused.
        if let Some(nft_addr) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::NftContract)
        {
            let nft_client = NftClient::new(env, &nft_addr);
            if nft_client.is_paused() {
                return Err(LoanError::NftPaused);
            }
        }
        Ok(())
    }

    /// Consume a caller-supplied batch nonce for `(address, op_kind)`.
    ///
    /// The first valid nonce for a fresh `(address, op_kind)` pair is `1`;
    /// each subsequent batch must present exactly `last + 1`. Anything else
    /// is rejected with `NonceReused`. This makes batch authorization
    /// application-level idempotent so a re-signed/replayed batch cannot
    /// double-apply on-chain state (#1375).
    fn consume_nonce(
        env: &Env,
        address: &Address,
        op_kind: OpKind,
        nonce: u64,
    ) -> Result<(), LoanError> {
        let key = DataKey::OpNonce(address.clone(), op_kind);
        let last: u64 = env.storage().persistent().get(&key).unwrap_or(0);
        let expected = last.checked_add(1).ok_or(LoanError::NonceReused)?;
        if nonce != expected {
            return Err(LoanError::NonceReused);
        }
        env.storage().persistent().set(&key, &nonce);
        Self::bump_persistent_ttl(env, &key);
        Ok(())
    }

    /// Ensure a batch is executed within its authorized ledger window. A
    /// stale batch must never mutate state after its authorization expires
    /// (#1375).
    fn check_batch_window(env: &Env, valid_until_ledger: u32) -> Result<(), LoanError> {
        if env.ledger().sequence() > valid_until_ledger {
            return Err(LoanError::BatchWindowExpired);
        }
        Ok(())
    }

    fn remaining_principal(loan: &Loan) -> i128 {
        loan.amount
            .checked_sub(loan.principal_paid)
            .expect("principal paid exceeds amount")
    }

    /// Accrue the interest of the window that ends at the current ledger.
    ///
    /// The amount is derived from the loan's accrual index — the canonical
    /// `1e18` scaled `rate x time` accumulator that the contract, the
    /// backend and the frontend share (#1382) — instead of from a formula
    /// that every layer re-derived on its own. The index based computation
    /// is bit-for-bit identical to the previous
    /// `principal * rate * elapsed / (10_000 * term)` formulation: the index
    /// accumulates `rate x time` exactly, so no precision is lost before the
    /// final division.
    ///
    /// `settle` decides whether the window is *committed*. Mutating
    /// entrypoints persist the index and publish the `accrue` event so
    /// indexers can replay the exact windows the contract settled; read-only
    /// entrypoints (which must not write storage) only compute the same
    /// numbers.
    /// Consistency check between the stored index and the loan's own
    /// accrual state.
    ///
    /// The index and `Loan::last_interest_ledger` are written together, so an
    /// index that was committed at a *later* ledger than the loan's state is
    /// inconsistent: it does not describe the interest that was booked and
    /// must not be used to settle.
    fn check_index_freshness(
        index_ledger: u32,
        last_interest_ledger: u32,
    ) -> Result<(), LoanError> {
        if index_ledger > last_interest_ledger {
            return Err(LoanError::StaleIndex);
        }
        Ok(())
    }

    /// The index delta of an accrual window.
    ///
    /// Thin wrapper around the shared money crate that maps its overflow
    /// onto [`LoanError::IndexOverflow`], so a window the index cannot
    /// represent is reported instead of silently wrapping.
    fn index_delta(rate_bps: u32, ledgers: i128) -> Result<i128, LoanError> {
        money::accrual::index_delta(rate_bps, ledgers).map_err(|_| LoanError::IndexOverflow)
    }

    fn accrue_interest(
        env: &Env,
        loan_id: u32,
        loan: &mut Loan,
        settle: bool,
    ) -> Result<(), LoanError> {
        if loan.status != LoanStatus::Approved {
            return Ok(());
        }

        // The index and the loan's accrual state are written together. An
        // index that was committed at a later ledger than the loan's own
        // state is inconsistent and must not be used to settle.
        let (_, index_ledger) = accrual::read_loan_index(env, loan_id);
        Self::check_index_freshness(index_ledger, loan.last_interest_ledger)?;

        let current_ledger = env.ledger().sequence();
        if loan.last_interest_ledger == 0 || current_ledger <= loan.last_interest_ledger {
            return Ok(());
        }

        let remaining_principal = Self::remaining_principal(loan);
        if remaining_principal <= 0 {
            loan.last_interest_ledger = current_ledger;
            return Ok(());
        }

        let elapsed_ledgers = (current_ledger - loan.last_interest_ledger) as i128;
        // The residual is carried at 1e-6 of a stroop; the shared money crate
        // owns the constant so every layer uses the same precision.
        const PRECISION: i128 = money::accrual::RESIDUAL_SCALE;

        let term_ledgers = if loan.term_ledgers == 0 {
            Self::read_default_term(env) as i128
        } else {
            loan.term_ledgers as i128
        };

        // The index delta of the window: `rate / 10_000 * elapsed`, scaled by
        // 1e18. It is exact (the scale factor is a whole number), so the
        // interest below is identical to the pre-index computation.
        let index_delta = Self::index_delta(loan.interest_rate_bps, elapsed_ledgers)?;
        let (index, _) = accrual::read_loan_index(env, loan_id);
        let index_after = money::accrual::advance_index(index, index_delta)
            .map_err(|_| LoanError::IndexOverflow)?;

        // Interest for the window, in units of 1e-6 stroops. The multiply is
        // performed in 256 bits by the shared money crate, so it cannot
        // overflow for the largest supported principal and term.
        let total_interest = money::accrual::interest_from_index_delta(
            remaining_principal,
            index_delta,
            term_ledgers,
        )
        .map_err(|_| LoanError::AmountTooLarge)?;

        // All stroop-quantity division routes through the shared `money`
        // crate so contracts, backend and frontend apply identical rounding
        // semantics. Floor is used here (not half-even) because the
        // remainder is explicitly carried forward as `interest_residual`
        // rather than discarded, so no precision is lost across calls.
        let interest_delta =
            money::round_div(total_interest, PRECISION, money::RoundingMode::Floor)
                .map_err(|_| LoanError::AmountTooLarge)?;
        let new_residual = total_interest
            .checked_sub(
                interest_delta
                    .checked_mul(PRECISION)
                    .ok_or(LoanError::AmountTooLarge)?,
            )
            .ok_or(LoanError::AmountTooLarge)?;

        // Add the previous residual to the new calculation
        let combined_residual = loan.interest_residual + new_residual;
        let additional_interest =
            money::round_div(combined_residual, PRECISION, money::RoundingMode::Floor)
                .map_err(|_| LoanError::AmountTooLarge)?;
        let final_residual = combined_residual
            .checked_sub(
                additional_interest
                    .checked_mul(PRECISION)
                    .ok_or(LoanError::AmountTooLarge)?,
            )
            .ok_or(LoanError::AmountTooLarge)?;

        let total_accrued_delta = interest_delta
            .checked_add(additional_interest)
            .ok_or(LoanError::AmountTooLarge)?;

        // Interest and late fees share the same outstanding-debt ceiling.
        // Cap the *new* interest rather than rejecting settlement: otherwise
        // a high-rate loan could become impossible to repay.
        let max_total_debt = loan
            .amount
            .checked_mul(Self::MAX_PENALTY_MULTIPLIER)
            .ok_or(LoanError::AmountTooLarge)?;
        let current_total_debt = remaining_principal
            .checked_add(loan.accrued_interest)
            .and_then(|value| value.checked_add(loan.accrued_late_fee))
            .ok_or(LoanError::AmountTooLarge)?;
        let available_interest = max_total_debt.saturating_sub(current_total_debt);
        let charged_interest = total_accrued_delta.min(available_interest);
        loan.accrued_interest = loan
            .accrued_interest
            .checked_add(charged_interest)
            .ok_or(LoanError::AmountTooLarge)?;
        // Discard fractional carry once the cap is reached, so later accrual
        // windows cannot collect interest that was previously capped.
        let charged_residual = if charged_interest < total_accrued_delta
            || charged_interest == available_interest
        {
            0
        } else {
            final_residual
        };
        loan.interest_residual = charged_residual;
        loan.last_interest_ledger = current_ledger;

        if settle {
            // Commit the window: persist the index and announce it so
            // indexers can reproduce the contract's numbers off-chain.
            accrual::write_loan_index(env, loan_id, index_after, current_ledger);
            events::accrue(
                env,
                loan_id,
                index_after,
                index_delta,
                charged_interest,
                charged_residual,
            );
            Self::advance_borrow_index(env, current_ledger)?;
        }

        Ok(())
    }

    /// Advance the pool-wide reference index to `ledger`.
    ///
    /// The reference index tracks the *configured* borrow rate, so it can be
    /// compared against a loan's own index to see whether that loan was
    /// priced above or below the current market. It is advanced lazily:
    /// every committed accrual brings it up to date with the current ledger.
    fn advance_borrow_index(env: &Env, ledger: u32) -> Result<(), LoanError> {
        let (index, last_ledger) = accrual::read_borrow_index(env);
        if ledger <= last_ledger {
            return Ok(());
        }
        let elapsed = (ledger - last_ledger) as i128;
        let rate = Self::read_interest_rate(env);
        let delta = Self::index_delta(rate, elapsed)?;
        let updated =
            money::accrual::advance_index(index, delta).map_err(|_| LoanError::IndexOverflow)?;
        accrual::write_borrow_index(env, updated, ledger);
        Ok(())
    }

    fn late_fee_rate_bps(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::LateFeeRateBps)
            .unwrap_or(Self::DEFAULT_LATE_FEE_RATE_BPS)
            .min(Self::MAX_LATE_FEE_CAP_BPS)
    }

    fn liquidation_threshold_bps(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::LiquidationThresholdBps)
            .unwrap_or(Self::DEFAULT_LIQUIDATION_THRESHOLD_BPS)
    }

    fn liquidation_bonus_bps(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::LiquidationBonusBps)
            .unwrap_or(Self::DEFAULT_LIQUIDATION_BONUS_BPS)
    }

    fn validate_late_fee_rate(rate_bps: u32) -> Result<(), LoanError> {
        if rate_bps > Self::MAX_LATE_FEE_CAP_BPS {
            return Err(LoanError::InvalidRate);
        }
        Ok(())
    }

    fn validate_liquidation_threshold(ratio_bps: u32) -> Result<(), LoanError> {
        if (ratio_bps as i128) < Self::MIN_COLLATERAL_RATIO_BPS {
            return Err(LoanError::InvalidConfiguration);
        }
        Ok(())
    }

    fn validate_liquidation_bonus_bps(bonus_bps: u32) -> Result<(), LoanError> {
        if bonus_bps > Self::MAX_LIQUIDATION_BONUS_BPS {
            return Err(LoanError::InvalidConfiguration);
        }
        Ok(())
    }

    fn is_collateral_ratio_below_threshold(
        collateral_amount: i128,
        total_debt: i128,
        threshold_bps: u32,
    ) -> bool {
        if total_debt <= 0 || collateral_amount <= 0 {
            return false;
        }

        collateral_amount
            .checked_mul(Self::MAX_RATIO_BPS as i128)
            .expect("collateral ratio overflow")
            < total_debt
                .checked_mul(threshold_bps as i128)
                .expect("collateral ratio overflow")
    }

    fn current_ratio_bps(collateral_amount: i128, total_debt: i128) -> u32 {
        if total_debt <= 0 || collateral_amount <= 0 {
            return 0;
        }

        let ratio = money::round_div(
            collateral_amount
                .checked_mul(Self::MAX_RATIO_BPS as i128)
                .expect("collateral ratio overflow"),
            total_debt,
            money::RoundingMode::Floor,
        )
        .expect("collateral ratio overflow");

        ratio.min(u32::MAX as i128) as u32
    }

    fn token(env: &Env) -> Address {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::Token)
            .expect("not initialized")
    }

    fn grace_period_ledgers(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::GracePeriodLedgers)
            .unwrap_or(Self::DEFAULT_GRACE_PERIOD_LEDGERS)
    }

    fn default_window_ledgers(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::DefaultWindowLedgers)
            .unwrap_or(Self::DEFAULT_DEFAULT_WINDOW_LEDGERS)
    }

    fn max_loan_amount(env: &Env) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::MaxLoanAmount)
            .unwrap_or(Self::DEFAULT_MAX_LOAN_AMOUNT)
    }

    fn max_loans_per_borrower(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::MaxLoansPerBorrower)
            .unwrap_or(Self::DEFAULT_MAX_LOANS_PER_BORROWER)
    }

    fn min_repayment_amount(env: &Env) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::MinRepaymentAmount)
            .unwrap_or(Self::DEFAULT_MIN_REPAYMENT_AMOUNT)
    }

    fn total_outstanding(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalOutstanding(token.clone()))
            .unwrap_or(0)
    }

    fn adjust_total_outstanding(env: &Env, token: &Address, delta: i128) {
        if delta == 0 {
            return;
        }

        let key = DataKey::TotalOutstanding(token.clone());
        let current = Self::total_outstanding(env, token);
        let updated = current
            .checked_add(delta)
            .expect("total outstanding overflow");

        if updated < 0 {
            panic!("total outstanding underflow");
        }

        env.storage().instance().set(&key, &updated);
        Self::bump_instance_ttl(env);

        if let Some(lending_pool) = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::LendingPool)
        {
            let pool_client = PoolClient::new(env, &lending_pool);
            pool_client.adjust_outstanding(token, &delta);
        }
    }

    fn record_pool_loss(env: &Env, token: &Address, amount: i128) {
        if amount <= 0 {
            return;
        }

        let lending_pool = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::LendingPool)
            .expect("lending pool not set");
        let pool_client = PoolClient::new(env, &lending_pool);
        pool_client.record_loss(token, &amount);
    }

    fn restore_pool_loss(env: &Env, token: &Address, amount: i128) {
        if amount <= 0 {
            return;
        }

        let lending_pool = env
            .storage()
            .instance()
            .get::<DataKey, Address>(&DataKey::LendingPool)
            .expect("lending pool not set");
        let pool_client = PoolClient::new(env, &lending_pool);
        pool_client.record_recovery(token, &amount);
    }

    fn borrower_loan_count(env: &Env, borrower: &Address) -> u32 {
        let key = DataKey::BorrowerLoanCount(borrower.clone());
        if env.storage().persistent().has(&key) {
            let count = env.storage().persistent().get(&key).unwrap_or(0u32);
            Self::bump_persistent_ttl(env, &key);
            count
        } else {
            0
        }
    }

    fn increment_borrower_loan_count(env: &Env, borrower: &Address) {
        let key = DataKey::BorrowerLoanCount(borrower.clone());
        let current_count = Self::borrower_loan_count(env, borrower);
        let next_count = current_count
            .checked_add(1)
            .expect("borrower loan count overflow");
        env.storage().persistent().set(&key, &next_count);
        Self::bump_persistent_ttl(env, &key);
    }

    fn decrement_borrower_loan_count(env: &Env, borrower: &Address) {
        let key = DataKey::BorrowerLoanCount(borrower.clone());
        let current_count = Self::borrower_loan_count(env, borrower);
        if current_count == 0 {
            return;
        }
        let next_count = current_count - 1;
        env.storage().persistent().set(&key, &next_count);
        Self::bump_persistent_ttl(env, &key);
    }

    fn accrue_late_fee(env: &Env, loan: &mut Loan) -> i128 {
        if loan.status != LoanStatus::Approved {
            return 0;
        }

        let current_ledger = env.ledger().sequence();
        if loan.due_date == 0 {
            return 0;
        }

        let grace_ends = loan
            .due_date
            .checked_add(Self::grace_period_ledgers(env))
            .expect("grace period overflow");
        if current_ledger <= grace_ends {
            return 0;
        }

        let late_fee_start = loan.last_late_fee_ledger.max(grace_ends);
        if current_ledger <= late_fee_start {
            return 0;
        }

        let remaining_principal = Self::remaining_principal(loan);

        // Stop accruing fees if principal is fully paid
        if remaining_principal <= 0 {
            loan.last_late_fee_ledger = current_ledger;
            return 0;
        }

        let overdue_ledgers = current_ledger - late_fee_start;
        // Late fee is calculated on remaining principal and uses the loan's actual
        // term length, so custom-term loans and partially repaid loans are billed correctly.
        let term_ledgers = if loan.term_ledgers == 0 {
            Self::read_default_term(env) as i128
        } else {
            loan.term_ledgers as i128
        };
        let late_fee_numerator = remaining_principal
            .checked_mul(Self::late_fee_rate_bps(env) as i128)
            .and_then(|value| value.checked_mul(overdue_ledgers as i128))
            .expect("late fee overflow");
        let late_fee_denominator = 10_000i128
            .checked_mul(term_ledgers)
            .expect("late fee overflow");
        let incremental_fee = money::round_div(
            late_fee_numerator,
            late_fee_denominator,
            money::RoundingMode::Floor,
        )
        .expect("late fee overflow");

        // Global debt cap: Total outstanding (principal + interest + late fees)
        // cannot exceed original_principal * MAX_PENALTY_MULTIPLIER.
        let max_total_debt = loan
            .amount
            .checked_mul(Self::MAX_PENALTY_MULTIPLIER)
            .expect("debt cap overflow");

        let current_total_debt = remaining_principal
            .checked_add(loan.accrued_interest)
            .expect("debt overflow")
            .checked_add(loan.accrued_late_fee)
            .expect("debt overflow");

        let remaining_fee_capacity = max_total_debt.checked_sub(current_total_debt).unwrap_or(0);

        let charged_fee = if remaining_fee_capacity <= 0 {
            0
        } else {
            incremental_fee.min(remaining_fee_capacity)
        };

        if charged_fee > 0 {
            loan.accrued_late_fee = loan
                .accrued_late_fee
                .checked_add(charged_fee)
                .expect("late fee overflow");
        }
        loan.last_late_fee_ledger = current_ledger;
        charged_fee
    }

    fn current_total_debt(
        env: &Env,
        loan_id: u32,
        loan: &mut Loan,
        settle: bool,
    ) -> Result<(i128, i128), LoanError> {
        Self::accrue_interest(env, loan_id, loan, settle)?;
        let late_fee_delta = Self::accrue_late_fee(env, loan);
        let total_debt = Self::remaining_principal(loan)
            .checked_add(loan.accrued_interest)
            .and_then(|value| value.checked_add(loan.accrued_late_fee))
            .expect("debt overflow");
        Ok((total_debt, late_fee_delta))
    }

    /// Split a repayment across principal, interest, and late fees based on
    /// each component's share of the current total debt. This avoids a strict
    /// waterfall where a borrower can repeatedly clear one bucket first while
    /// delaying principal reduction.
    fn proportional_repayment_split(loan: &Loan, amount: i128) -> (i128, i128, i128) {
        let principal_due = Self::remaining_principal(loan);
        let total_debt = principal_due
            .checked_add(loan.accrued_interest)
            .and_then(|value| value.checked_add(loan.accrued_late_fee))
            .expect("debt overflow");

        if total_debt == 0 {
            return (0, 0, 0);
        }

        let dues = [principal_due, loan.accrued_interest, loan.accrued_late_fee];
        let mut payments = [0i128; 3];
        let mut remainders = [-1i128; 3];
        let mut allocated = 0i128;

        for idx in 0..3 {
            let due = dues[idx];
            if due <= 0 {
                continue;
            }

            // Note: this is a hand-rolled largest-remainder allocation rather
            // than `money::split_pro_rata` because each bucket must also be
            // capped at its own `due` amount (a category can't be overpaid),
            // which the generic allocator does not support. The division
            // itself still routes through the shared `money::round_div`
            // helper so the rounding semantics stay identical across layers.
            let scaled = amount
                .checked_mul(due)
                .expect("repayment allocation overflow");
            let payment = money::round_div(scaled, total_debt, money::RoundingMode::Floor)
                .expect("repayment allocation underflow");

            payments[idx] = payment;
            remainders[idx] = scaled
                .checked_sub(
                    payment
                        .checked_mul(total_debt)
                        .expect("repayment allocation overflow"),
                )
                .expect("repayment allocation underflow");
            allocated = allocated
                .checked_add(payment)
                .expect("repayment allocation overflow");
        }

        let mut unallocated = amount
            .checked_sub(allocated)
            .expect("repayment allocation underflow");

        while unallocated > 0 {
            let mut selected: Option<usize> = None;

            for idx in 0..3 {
                if dues[idx] <= payments[idx] || remainders[idx] < 0 {
                    continue;
                }

                match selected {
                    None => selected = Some(idx),
                    Some(current) => {
                        if remainders[idx] > remainders[current] {
                            selected = Some(idx);
                        }
                    }
                }
            }

            let idx = selected.expect("repayment allocation exhausted");
            payments[idx] = payments[idx]
                .checked_add(1)
                .expect("repayment allocation overflow");
            remainders[idx] = -1;
            unallocated -= 1;
        }

        let principal_payment = payments[0];
        let interest_payment = payments[1];
        let late_fee_payment = payments[2];

        (principal_payment, interest_payment, late_fee_payment)
    }

    fn apply_debt_recovery(loan: &mut Loan, amount: i128) {
        if amount <= 0 {
            return;
        }

        let (principal_payment, interest_payment, late_fee_payment) =
            Self::proportional_repayment_split(loan, amount);

        loan.interest_paid = loan
            .interest_paid
            .checked_add(interest_payment)
            .expect("interest paid overflow");
        loan.accrued_interest = loan
            .accrued_interest
            .checked_sub(interest_payment)
            .expect("interest underflow");
        loan.late_fee_paid = loan
            .late_fee_paid
            .checked_add(late_fee_payment)
            .expect("late fee paid overflow");
        loan.accrued_late_fee = loan
            .accrued_late_fee
            .checked_sub(late_fee_payment)
            .expect("late fee underflow");
        loan.principal_paid = loan
            .principal_paid
            .checked_add(principal_payment)
            .expect("principal paid overflow");
    }

    fn collateral_amount(env: &Env, loan_id: u32) -> i128 {
        let loan_key = DataKey::Loan(loan_id);
        if let Some(loan) = env.storage().persistent().get::<DataKey, Loan>(&loan_key) {
            Self::bump_persistent_ttl(env, &loan_key);
            loan.collateral_amount
        } else {
            0
        }
    }

    fn release_collateral_internal(env: &Env, loan_id: u32, recipient: &Address) {
        use soroban_sdk::token::TokenClient;

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .unwrap_or_else(|| panic!("loan not found"));

        let collateral = loan.collateral_amount;
        if collateral <= 0 {
            return;
        }

        loan.collateral_amount = 0;
        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(env, &loan_key);

        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");
        let token_client = TokenClient::new(env, &token);
        token_client.transfer(&env.current_contract_address(), recipient, &collateral);

        // Emit collateral returned event
        events::collateral_returned(env, recipient.clone(), loan_id, collateral);
    }

    fn seize_collateral_internal(env: &Env, loan_id: u32) -> i128 {
        use soroban_sdk::token::TokenClient;

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .unwrap_or_else(|| panic!("loan not found"));

        let collateral = loan.collateral_amount;
        if collateral <= 0 {
            return 0;
        }

        loan.collateral_amount = 0;
        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(env, &loan_key);

        // Remember what was seized before zeroing it off the loan record:
        // `reverse_default` (#1803) needs the amount to refund the borrower
        // when a default is administratively overturned.
        let seized_key = DataKey::SeizedCollateral(loan_id);
        env.storage().persistent().set(&seized_key, &collateral);
        Self::bump_persistent_ttl(env, &seized_key);

        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");
        let lending_pool: Address = env
            .storage()
            .instance()
            .get(&DataKey::LendingPool)
            .expect("lending pool not set");
        let token_client = TokenClient::new(env, &token);
        token_client.transfer(&env.current_contract_address(), &lending_pool, &collateral);

        events::collateral_liquidated(env, loan_id, collateral);
        collateral
    }

    pub fn initialize(
        env: Env,
        nft_contract: Address,
        lending_pool: Address,
        token: Address,
        admin: Address,
    ) -> Result<(), LoanError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(LoanError::AlreadyInitialized);
        }
        Self::validate_late_fee_rate(Self::DEFAULT_LATE_FEE_RATE_BPS)?;
        Self::validate_liquidation_threshold(Self::DEFAULT_LIQUIDATION_THRESHOLD_BPS)?;
        Self::validate_liquidation_bonus_bps(Self::DEFAULT_LIQUIDATION_BONUS_BPS)?;
        env.storage()
            .instance()
            .set(&DataKey::NftContract, &nft_contract);
        env.storage()
            .instance()
            .set(&DataKey::LendingPool, &lending_pool);
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::LoanCounter, &0u32);
        env.storage().instance().set(&DataKey::Paused, &false);

        let nft_client = NftClient::new(&env, &nft_contract);
        if !nft_client.is_authorized_minter(&env.current_contract_address()) {
            panic!("LoanManager must be authorized minter on NFT contract");
        }
        env.storage()
            .instance()
            .set(&DataKey::Version, &Self::CURRENT_VERSION);
        env.storage()
            .instance()
            .set(&DataKey::MaxLoanAmount, &Self::DEFAULT_MAX_LOAN_AMOUNT);
        env.storage().instance().set(
            &DataKey::MaxLoansPerBorrower,
            &Self::DEFAULT_MAX_LOANS_PER_BORROWER,
        );
        env.storage()
            .instance()
            .set(&DataKey::LateFeeRateBps, &Self::DEFAULT_LATE_FEE_RATE_BPS);
        env.storage().instance().set(
            &DataKey::GracePeriodLedgers,
            &Self::DEFAULT_GRACE_PERIOD_LEDGERS,
        );
        env.storage().instance().set(
            &DataKey::DefaultWindowLedgers,
            &Self::DEFAULT_DEFAULT_WINDOW_LEDGERS,
        );
        env.storage()
            .instance()
            .set(&DataKey::MinTermLedgers, &Self::DEFAULT_MIN_TERM_LEDGERS);
        env.storage()
            .instance()
            .set(&DataKey::MaxTermLedgers, &Self::DEFAULT_TERM_LEDGERS);
        env.storage().instance().set(
            &DataKey::LiquidationThresholdBps,
            &Self::DEFAULT_LIQUIDATION_THRESHOLD_BPS,
        );
        env.storage().instance().set(
            &DataKey::LiquidationBonusBps,
            &Self::DEFAULT_LIQUIDATION_BONUS_BPS,
        );
        env.storage()
            .instance()
            .set(&DataKey::MinRateBps, &Self::MIN_RATE_BPS);
        env.storage()
            .instance()
            .set(&DataKey::MaxRateBps, &Self::MAX_RATE_BPS);
        Self::bump_instance_ttl(&env);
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

        // Migration guard: prevent double-execution for the same version
        let last_migrated_version: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MigratedVersion)
            .unwrap_or(0);

        // If already migrated to this version or later, skip
        if last_migrated_version >= Self::CURRENT_VERSION {
            return;
        }

        // Initialize new storage keys with defaults if they don't exist
        if !env.storage().instance().has(&DataKey::LateFeeRateBps) {
            env.storage()
                .instance()
                .set(&DataKey::LateFeeRateBps, &Self::DEFAULT_LATE_FEE_RATE_BPS);
        }
        if !env.storage().instance().has(&DataKey::MinTermLedgers) {
            env.storage()
                .instance()
                .set(&DataKey::MinTermLedgers, &Self::DEFAULT_MIN_TERM_LEDGERS);
        }
        if !env.storage().instance().has(&DataKey::MaxTermLedgers) {
            env.storage()
                .instance()
                .set(&DataKey::MaxTermLedgers, &Self::DEFAULT_TERM_LEDGERS);
        }
        if !env
            .storage()
            .instance()
            .has(&DataKey::LiquidationThresholdBps)
        {
            env.storage().instance().set(
                &DataKey::LiquidationThresholdBps,
                &Self::DEFAULT_LIQUIDATION_THRESHOLD_BPS,
            );
        }
        if !env.storage().instance().has(&DataKey::LiquidationBonusBps) {
            env.storage().instance().set(
                &DataKey::LiquidationBonusBps,
                &Self::DEFAULT_LIQUIDATION_BONUS_BPS,
            );
        }

        // Initialize rate bounds if they don't exist
        if !env.storage().instance().has(&DataKey::MinRateBps) {
            env.storage()
                .instance()
                .set(&DataKey::MinRateBps, &Self::MIN_RATE_BPS);
        }
        if !env.storage().instance().has(&DataKey::MaxRateBps) {
            env.storage()
                .instance()
                .set(&DataKey::MaxRateBps, &Self::MAX_RATE_BPS);
        }

        let late_fee_rate = Self::late_fee_rate_bps(&env);
        env.storage()
            .instance()
            .set(&DataKey::LateFeeRateBps, &late_fee_rate);

        // Update contract version and mark migration as complete
        env.storage()
            .instance()
            .set(&DataKey::Version, &Self::CURRENT_VERSION);
        env.storage()
            .instance()
            .set(&DataKey::MigratedVersion, &Self::CURRENT_VERSION);
        Self::bump_instance_ttl(&env);
    }

    /// Request a new loan for `borrower`.
    ///
    /// Requires `borrower` authorization and the loan manager, lending pool,
    /// and NFT contract to be unpaused. The request starts in
    /// [`LoanStatus::Pending`] and counts toward the borrower's active-loan cap.
    /// Returns the new loan id.
    ///
    /// Returns [`LoanError::ContractPaused`], [`LoanError::PoolPaused`], or
    /// [`LoanError::NftPaused`] when pause checks fail; [`LoanError::InvalidAmount`]
    /// for non-positive amounts or amounts over the configured maximum;
    /// [`LoanError::InvalidTerm`] for a zero term or one outside the configured
    /// min/max term bounds; [`LoanError::NotInitialized`]
    /// when the NFT contract is missing; [`LoanError::InsufficientScore`] when
    /// the borrower's NFT score is too low; [`LoanError::SeizedBorrower`] when
    /// the borrower is flagged as seized; and [`LoanError::MaxLoansReached`]
    /// when the borrower is already at the loan limit.
    pub fn request_loan(
        env: Env,
        borrower: Address,
        amount: i128,
        term: u32,
    ) -> Result<u32, LoanError> {
        borrower.require_auth();
        Self::require_not_paused(&env)?;

        if amount <= 0 {
            return Err(LoanError::InvalidAmount);
        }

        let max_loan_amount = Self::max_loan_amount(&env);
        if amount > max_loan_amount {
            return Err(LoanError::InvalidAmount);
        }

        if term == 0 {
            return Err(LoanError::InvalidTerm);
        }

        let min_term = Self::min_term_ledgers(&env);
        let max_term = Self::max_term_ledgers(&env);
        if term < min_term || term > max_term {
            return Err(LoanError::InvalidTerm);
        }

        let nft_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::NftContract)
            .ok_or(LoanError::NotInitialized)?;
        let nft_client = NftClient::new(&env, &nft_contract);

        let score = nft_client.get_score(&borrower);
        let min_score: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MinScore)
            .unwrap_or(500);
        if score < min_score {
            return Err(LoanError::InsufficientScore);
        }
        if nft_client.is_seized(&borrower) {
            return Err(LoanError::SeizedBorrower);
        }

        let active_loan_count = Self::borrower_loan_count(&env, &borrower);
        let max_loans_per_borrower = Self::max_loans_per_borrower(&env);
        if active_loan_count >= max_loans_per_borrower {
            return Err(LoanError::MaxLoansReached);
        }

        let mut loan_counter: u32 = env
            .storage()
            .instance()
            .get(&DataKey::LoanCounter)
            .unwrap_or(0);
        loan_counter += 1;

        let loan = Loan {
            borrower: borrower.clone(),
            amount,
            collateral_amount: 0,
            principal_paid: 0,
            interest_paid: 0,
            accrued_interest: 0,
            late_fee_paid: 0,
            accrued_late_fee: 0,
            interest_rate_bps: Self::compute_interest_rate(&env, &borrower, amount, score),
            due_date: 0,
            last_interest_ledger: 0,
            last_late_fee_ledger: 0,
            status: LoanStatus::Pending,
            interest_residual: 0,
            extension_count: 0,
            term_ledgers: term,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Loan(loan_counter), &loan);

        env.storage()
            .instance()
            .set(&DataKey::LoanCounter, &loan_counter);

        // Count pending loans against the borrower cap immediately.
        Self::increment_borrower_loan_count(&env, &borrower);

        Self::bump_instance_ttl(&env);
        Self::bump_persistent_ttl(&env, &DataKey::Loan(loan_counter));

        // Add loan ID to borrower's loan list (persistent storage with TTL
        // bumping — #1772: instance storage is capped at 64KB for the whole
        // contract, so per-borrower vectors must not live there).
        let borrower_loans_key = DataKey::BorrowerLoans(borrower.clone());
        let mut borrower_loans: Vec<u32> = match env.storage().persistent().get(&borrower_loans_key)
        {
            Some(loans) => loans,
            None => {
                // Migrate a list recorded under the legacy instance-storage
                // layout: carry its ids over and drop the instance copy so it
                // no longer inflates every invocation.
                let legacy: Option<Vec<u32>> = env.storage().instance().get(&borrower_loans_key);
                if legacy.is_some() {
                    env.storage().instance().remove(&borrower_loans_key);
                }
                legacy.unwrap_or(Vec::new(&env))
            }
        };
        borrower_loans.push_back(loan_counter);
        env.storage()
            .persistent()
            .set(&borrower_loans_key, &borrower_loans);
        Self::bump_persistent_ttl(&env, &borrower_loans_key);

        events::loan_requested(&env, loan_counter, borrower.clone(), amount);
        Ok(loan_counter)
    }

    /// Returns [`LoanError::ContractPaused`], [`LoanError::PoolPaused`], or
    /// [`LoanError::NftPaused`] when pause checks fail; [`LoanError::LoanNotFound`]
    /// when `loan_id` is unknown; [`LoanError::LoanNotPending`] when the loan is
    /// not pending; [`LoanError::NotInitialized`] when the NFT contract is missing;
    /// [`LoanError::SeizedBorrower`] when the borrower has been seized since the
    /// loan was requested; and [`LoanError::InsufficientPoolLiquidity`] when
    /// available pool liquidity is below the loan amount.
    pub fn approve_loan(env: Env, loan_id: u32) -> Result<(), LoanError> {
        // ── CHECKS ──────────────────────────────────────────────────────────
        let admin = Self::admin(&env);
        admin.require_auth();
        Self::require_not_paused(&env)?;

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Pending {
            return Err(LoanError::LoanNotPending);
        }
        // Re-check the borrower hasn't been seized between request_loan and approve_loan.
        // request_loan/deposit_collateral/refinance_loan all perform this same check;
        // approve_loan is the point where funds actually leave the pool, so it must too.
        let nft_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::NftContract)
            .ok_or(LoanError::NotInitialized)?;
        let nft_client = NftClient::new(&env, &nft_contract);
        if nft_client.is_seized(&loan.borrower) {
            return Err(LoanError::SeizedBorrower);
        }

        // Read all instance-level config before any state mutations.
        let lending_pool: Address = env
            .storage()
            .instance()
            .get(&DataKey::LendingPool)
            .expect("lending pool not set");
        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");
        let term_ledgers = loan.term_ledgers;
        if term_ledgers == 0 {
            return Err(LoanError::InvalidTerm);
        }
        // Validate both date calculations before checking liquidity or mutating
        // state. Invalid terms must fail deterministically even in an empty pool.
        let due_date = env
            .ledger()
            .sequence()
            .checked_add(term_ledgers)
            .ok_or(LoanError::InvalidTerm)?;
        let grace_end = due_date
            .checked_add(Self::grace_period_ledgers(&env))
            .ok_or(LoanError::InvalidTerm)?;

        // Cross-contract READ for liquidity check — still in the CHECKS phase.
        //
        // #1589: `pool_balance` is the lending pool's live token balance, which
        // already excludes principal disbursed to borrowers on approval.
        // Deducting `total_outstanding` again would double-count active debt
        // and reject valid loans once pool utilization exceeds 50%.
        let pool_client = PoolClient::new(&env, &lending_pool);
        let pool_balance = pool_client.pool_balance(&token);
        if pool_balance < loan.amount {
            return Err(LoanError::InsufficientPoolLiquidity);
        }

        // ── EFFECTS (all state mutations before any external calls) ─────────
        // Capture values used in the transfer before mutating loan fields.
        let borrower = loan.borrower.clone();
        let transfer_amount = loan.amount;

        loan.status = LoanStatus::Approved;
        loan.term_ledgers = term_ledgers;
        loan.due_date = due_date;
        loan.last_interest_ledger = env.ledger().sequence();
        loan.last_late_fee_ledger = grace_end;
        Self::adjust_total_outstanding(&env, &token, transfer_amount);

        // Commit state before any cross-contract call (CEI pattern).
        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);

        // ── INTERACTIONS (external calls last) ──────────────────────────────
        // Disburse via the pool's authorized `disburse_loan` entrypoint: the
        // pool transfers with its own authorization after verifying the caller
        // is this LoanManager. A direct `token.transfer(pool, borrower, ...)`
        // here would fail on-chain since the pool never authorized LoanManager
        // to spend its tokens.
        PoolClient::new(&env, &lending_pool).disburse_loan(&token, &borrower, &transfer_amount);

        // Record the accrual index anchors for the loan (#1382): the loan's
        // own index starts at 1.0 and the pool-wide reference index that was
        // current at approval is the anchor the rate drift is measured
        // against.
        accrual::write_loan_index(
            &env,
            loan_id,
            money::accrual::INDEX_SCALE,
            env.ledger().sequence(),
        );
        Self::bump_persistent_ttl(&env, &DataKey::LoanIndex(loan_id));
        Self::bump_persistent_ttl(&env, &DataKey::LoanIndexLedger(loan_id));
        accrual::write_loan_index_origin(
            &env,
            loan_id,
            Self::effective_borrow_index(&env, env.ledger().sequence()),
        );
        Self::bump_persistent_ttl(&env, &DataKey::LoanIndexOrigin(loan_id));

        events::loan_approved(
            &env,
            loan_id,
            borrower.clone(),
            loan.interest_rate_bps,
            loan.term_ledgers,
        );
        events::loan_approved_by_admin(&env, admin, loan_id, borrower);

        Ok(())
    }

    pub fn get_loan(env: Env, loan_id: u32) -> Result<Loan, LoanError> {
        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);
        let _ = Self::current_total_debt(&env, loan_id, &mut loan, false)?;
        Ok(loan)
    }

    /// The pool-wide reference accrual index (#1382).
    ///
    /// The reference index accumulates the *configured* borrow rate, so it
    /// can be compared against a loan's own index to see whether that loan
    /// was priced above or below the current market. The value returned is
    /// the one as of the current ledger.
    pub fn borrow_index(env: Env) -> i128 {
        let ledger = env.ledger().sequence();
        Self::effective_borrow_index(&env, ledger)
    }

    /// A loan's cumulative accrual index as of the current ledger (#1382).
    ///
    /// The index is a `1e18` scaled accumulator of `rate x time`: it starts
    /// at `1.0` when the loan is approved and grows for every ledger the
    /// loan is outstanding. The interest of an accrual window is derived
    /// from the difference between two index values.
    pub fn loan_index(env: Env, loan_id: u32) -> Result<i128, LoanError> {
        let loan_key = DataKey::Loan(loan_id);
        let loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);
        let (index, index_ledger) = accrual::read_loan_index(&env, loan_id);
        let current_ledger = env.ledger().sequence();
        Self::check_index_freshness(index_ledger, loan.last_interest_ledger)?;
        let advanced = accrual::loan_index(
            loan.interest_rate_bps,
            loan.last_interest_ledger,
            current_ledger,
        )?;
        // `accrual::loan_index` returns the index as of `current_ledger`
        // starting from 1.0; re-base it onto the stored index so the value
        // is continuous across the loan's whole life.
        let window_delta = advanced
            .checked_sub(money::accrual::INDEX_SCALE)
            .ok_or(LoanError::IndexOverflow)?;
        money::accrual::advance_index(index, window_delta).map_err(|_| LoanError::IndexOverflow)
    }

    /// The pool-wide reference index a loan was originated at (#1382).
    ///
    /// Comparing it with [`Self::borrow_index`] shows how far the pool's
    /// reference rate has moved since the loan was priced.
    pub fn loan_index_origin(env: Env, loan_id: u32) -> Result<i128, LoanError> {
        if !env.storage().persistent().has(&DataKey::Loan(loan_id)) {
            return Err(LoanError::LoanNotFound);
        }
        Ok(accrual::read_loan_index_origin(&env, loan_id))
    }

    /// The pool-wide reference index as of `ledger`, without committing it.
    fn effective_borrow_index(env: &Env, ledger: u32) -> i128 {
        let (index, last_ledger) = accrual::read_borrow_index(env);
        if ledger <= last_ledger {
            return index;
        }
        let elapsed = (ledger - last_ledger) as i128;
        let rate = Self::read_interest_rate(env);
        let delta = money::accrual::index_delta(rate, elapsed).unwrap_or(0);
        money::accrual::advance_index(index, delta).unwrap_or(index)
    }

    /// Return the raw status discriminant of a loan without accruing interest.
    ///
    /// This lightweight read is designed for cross-contract callers (e.g.,
    /// [`RemittanceNFT::transfer`]) that only need to know whether a loan is
    /// active (Pending = 0, Approved = 1) and do not require a full Loan
    /// struct with up-to-date accrued interest.
    ///
    /// Returns [`LoanError::LoanNotFound`] when `loan_id` is unknown.
    pub fn get_loan_status(env: Env, loan_id: u32) -> Result<u32, LoanError> {
        let loan_key = DataKey::Loan(loan_id);
        let loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);
        // Map LoanStatus to its u32 discriminant.
        // This must stay in sync with the LoanStatus enum definition:
        //   Pending = 0, Approved = 1, Repaid = 2, Defaulted = 3,
        //   Liquidated = 4, Cancelled = 5, Rejected = 6
        let discriminant = match loan.status {
            LoanStatus::Pending => 0,
            LoanStatus::Approved => 1,
            LoanStatus::Repaid => 2,
            LoanStatus::Defaulted => 3,
            LoanStatus::Liquidated => 4,
            LoanStatus::Cancelled => 5,
            LoanStatus::Rejected => 6,
        };
        Ok(discriminant)
    }

    /// Repay part or all of an approved loan.
    ///
    /// Requires `borrower` authorization and the loan manager, lending pool,
    /// and NFT contract to be unpaused. The loan must be [`LoanStatus::Approved`]
    /// and owned by `borrower`. The repayment is split proportionally across
    /// principal, accrued interest, and accrued late fees; if the payment falls
    /// short of the total debt by at most a tiny rounding-dust threshold, the
    /// dust may be forgiven and the loan marked [`LoanStatus::Repaid`].
    ///
    /// Returns [`LoanError::ContractPaused`], [`LoanError::PoolPaused`], or
    /// [`LoanError::NftPaused`] when pause checks fail; [`LoanError::InvalidAmount`]
    /// for non-positive amounts; [`LoanError::LoanNotFound`] when `loan_id` is
    /// unknown; [`LoanError::BorrowerMismatch`] when `borrower` does not own the
    /// loan; [`LoanError::LoanNotActive`] when the loan is not approved;
    /// [`LoanError::LoanPastDue`] after the default window; [`LoanError::AmountTooLarge`]
    /// if interest accrual overflows; and [`LoanError::RepaymentExceedsDebt`]
    /// when `amount` exceeds current debt.
    pub fn repay(env: Env, borrower: Address, loan_id: u32, amount: i128) -> Result<(), LoanError> {
        use soroban_sdk::token::TokenClient;

        borrower.require_auth();
        Self::require_not_paused(&env)?;
        Self::bump_instance_ttl(&env);

        if amount <= 0 {
            return Err(LoanError::InvalidAmount);
        }

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.borrower != borrower {
            return Err(LoanError::BorrowerMismatch);
        }

        if loan.status != LoanStatus::Approved {
            return Err(LoanError::LoanNotActive);
        }

        // Allow repayment until end of default window
        let current_ledger = env.ledger().sequence();
        let default_ends = loan
            .due_date
            .saturating_add(Self::default_window_ledgers(&env));
        if current_ledger > default_ends {
            return Err(LoanError::LoanPastDue);
        }

        let (total_debt, late_fee_delta) =
            Self::current_total_debt(&env, loan_id, &mut loan, true)?;
        if amount > total_debt {
            return Err(LoanError::RepaymentExceedsDebt);
        }

        let min_repayment_amount = Self::min_repayment_amount(&env);

        // Allow below-minimum repayment only when it fully clears the remaining debt.
        // Rounding-dust forgiveness (#1770) covers only a tiny unpaid remainder
        // (total_debt - amount <= ROUNDING_DUST_THRESHOLD) caused by rounding —
        // never the whole remaining debt. Checking `total_debt <=
        // min_repayment_amount` instead allowed wiping out the entire debt
        // with a 1-stroop payment.
        let shortfall = total_debt.checked_sub(amount).unwrap_or(0);
        let is_rounding_dust_forgiveness =
            amount < total_debt && shortfall <= Self::ROUNDING_DUST_THRESHOLD;

        if amount < total_debt && amount < min_repayment_amount && !is_rounding_dust_forgiveness {
            panic!("repayment amount below minimum");
        }

        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");
        let lending_pool: Address = env
            .storage()
            .instance()
            .get(&DataKey::LendingPool)
            .expect("lending pool not set");

        let (principal_payment, interest_payment, late_fee_payment) =
            Self::proportional_repayment_split(&loan, amount);

        loan.interest_paid = loan
            .interest_paid
            .checked_add(interest_payment)
            .expect("interest paid overflow");
        loan.accrued_interest = loan
            .accrued_interest
            .checked_sub(interest_payment)
            .expect("interest underflow");
        loan.late_fee_paid = loan
            .late_fee_paid
            .checked_add(late_fee_payment)
            .expect("late fee paid overflow");
        loan.accrued_late_fee = loan
            .accrued_late_fee
            .checked_sub(late_fee_payment)
            .expect("late fee underflow");
        loan.principal_paid = loan
            .principal_paid
            .checked_add(principal_payment)
            .expect("principal paid overflow");
        // Total outstanding tracks remaining principal, so every principal
        // payment (plus any dust forgiven on completion) reduces it once per
        // repayment (#1771, #2368).
        let mut outstanding_delta = -principal_payment;

        let was_late = env.ledger().sequence()
            > loan
                .due_date
                .checked_add(Self::grace_period_ledgers(&env))
                .expect("grace period overflow");

        let mut completed = false;
        let unpaid_principal = Self::remaining_principal(&loan);

        let is_fully_repaid = loan.principal_paid == loan.amount
            && loan.accrued_interest == 0
            && loan.accrued_late_fee == 0;

        if is_rounding_dust_forgiveness && !is_fully_repaid {
            loan.accrued_interest = 0;
            loan.accrued_late_fee = 0;

            if loan.principal_paid < loan.amount {
                loan.principal_paid = loan.amount;
            }

            completed = true;
        } else if is_fully_repaid {
            completed = true;
        }

        if completed {
            // CEI: mark the loan as Repaid in state before any cross-contract call (#630).
            // A reentrant repay() on the same loan_id will now hit LoanNotActive and
            // revert, preventing double withdrawal of collateral.
            // Only principal forgiven as rounding dust is still counted here.
            outstanding_delta = outstanding_delta
                .checked_sub(unpaid_principal)
                .expect("outstanding delta underflow");
            loan.status = LoanStatus::Repaid;
            Self::decrement_borrower_loan_count(&env, &loan.borrower);
        }

        // Single outstanding adjustment per repayment, combining the paid
        // principal and any dust forgiven on completion (#2368).
        Self::adjust_total_outstanding(&env, &token, outstanding_delta);

        // ── EFFECTS committed to storage before any cross-contract call ─────────
        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);

        // ── INTERACTIONS: external calls after state is durable (#630) ───────────
        let token_client = TokenClient::new(&env, &token);
        token_client.transfer(&borrower, &lending_pool, &amount);

        if completed {
            // release_collateral_internal reads collateral from storage and performs
            // its own CEI, so it is safe to call after the loan state is committed.
            Self::release_collateral_internal(&env, loan_id, &loan.borrower);
            // Emit terminal repayment event for completed loans.
            events::loan_repaid(&env, borrower.clone(), loan_id, amount);
        }

        let points_threshold = 100 * Self::STROOPS_PER_TOKEN;
        let should_apply_late_penalty = completed && was_late && amount >= 100;
        let should_award_points = !was_late && amount >= points_threshold;
        if should_apply_late_penalty || should_award_points {
            let nft_contract = Self::nft_contract(&env);
            let nft_client = NftClient::new(&env, &nft_contract);
            let borrower_score = nft_client.get_score(&borrower);
            if borrower_score > 0 {
                // get_score returns 0 for burned/non-existent NFTs
                if should_apply_late_penalty {
                    nft_client.decrease_score(
                        &borrower,
                        &Self::LATE_REPAYMENT_SCORE_PENALTY.unsigned_abs(),
                        &Some(env.current_contract_address()),
                    );
                } else {
                    // Use apply_score_delta rather than update_score so score adjustments
                    // work for any token denomination without hitting RemittanceNFT's
                    // anti-dust repayment floor (which assumes XLM stroops).
                    let points_i128 = amount / points_threshold;
                    let points_i32 = if points_i128 > i32::MAX as i128 {
                        i32::MAX
                    } else if points_i128 <= 0 {
                        0
                    } else {
                        points_i128 as i32
                    };

                    if points_i32 > 0 {
                        nft_client.apply_score_delta(
                            &borrower,
                            &points_i32,
                            &Some(env.current_contract_address()),
                        );
                    }
                }
            }
        }

        if late_fee_delta > 0 {
            events::late_fee_charged(&env, loan_id, late_fee_delta);
        }

        // Emit repayment event only if loan is not completed (completed loans emit in the block above)
        if !completed {
            events::loan_repaid(&env, borrower, loan_id, amount);
        }

        Ok(())
    }

    /// Deposit collateral for an approved loan.
    ///
    /// Requires the borrower recorded on the loan to authorize, and requires the
    /// loan manager, lending pool, and NFT contract to be unpaused. The target
    /// loan must be [`LoanStatus::Approved`]. The collateral token transfer is
    /// made from the borrower to this contract, then the loan's collateral
    /// balance is increased.
    ///
    /// Returns [`LoanError::ContractPaused`], [`LoanError::PoolPaused`], or
    /// [`LoanError::NftPaused`] when pause checks fail; [`LoanError::InvalidAmount`]
    /// for non-positive amounts; [`LoanError::LoanNotFound`] when `loan_id` is
    /// unknown; [`LoanError::LoanNotActive`] when the loan is not approved;
    /// [`LoanError::NotInitialized`] when the NFT contract is missing; and
    /// [`LoanError::SeizedBorrower`] when the borrower is flagged as seized.
    pub fn deposit_collateral(env: Env, loan_id: u32, amount: i128) -> Result<(), LoanError> {
        use soroban_sdk::token::TokenClient;

        Self::require_not_paused(&env)?;

        if amount <= 0 {
            return Err(LoanError::InvalidAmount);
        }

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Approved {
            return Err(LoanError::LoanNotActive);
        }

        loan.borrower.require_auth();

        let nft_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::NftContract)
            .ok_or(LoanError::NotInitialized)?;
        let nft_client = NftClient::new(&env, &nft_contract);
        if nft_client.is_seized(&loan.borrower) {
            return Err(LoanError::SeizedBorrower);
        }

        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");

        // Effects before interactions (CEI): persist collateral before the
        // external token call. A failed transfer rolls back the whole tx.
        let updated_collateral = loan
            .collateral_amount
            .checked_add(amount)
            .expect("collateral overflow");
        loan.collateral_amount = updated_collateral;
        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);

        TokenClient::new(&env, &token).transfer(
            &loan.borrower,
            &env.current_contract_address(),
            &amount,
        );

        events::collateral_deposited(&env, loan.borrower.clone(), loan_id, updated_collateral);

        Ok(())
    }

    pub fn release_collateral(env: Env, loan_id: u32) -> Result<(), LoanError> {
        let loan_key = DataKey::Loan(loan_id);
        let loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Repaid {
            return Err(LoanError::LoanNotRepaid);
        }

        Self::release_collateral_internal(&env, loan_id, &loan.borrower);
        events::collateral_released(&env, loan.borrower, loan_id);

        Ok(())
    }

    pub fn get_collateral(env: Env, loan_id: u32) -> i128 {
        Self::collateral_amount(&env, loan_id)
    }

    /// Returns whether `loan_id` is currently eligible for liquidation.
    /// Non-`Approved` loans and loans with zero or below-floor collateral always return `false`.
    pub fn is_liquidatable(env: Env, loan_id: u32) -> Result<bool, LoanError> {
        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Approved {
            return Ok(false);
        }

        if loan.collateral_amount <= 0 {
            return Ok(false);
        }

        let (total_debt, _) = Self::current_total_debt(&env, loan_id, &mut loan, false)?;
        let threshold_bps = Self::liquidation_threshold_bps(&env);
        Ok(Self::is_collateral_ratio_below_threshold(
            loan.collateral_amount,
            total_debt,
            threshold_bps,
        ))
    }

    /// Returns `(collateral, total_debt, current_ratio_bps)` for `loan_id`.
    /// Non-`Approved` loans return `(collateral, 0, 0)` without accruing debt.
    pub fn get_loan_health(env: Env, loan_id: u32) -> Result<(i128, i128, u32), LoanError> {
        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Approved {
            return Ok((loan.collateral_amount, 0, 0));
        }

        let (total_debt, _) = Self::current_total_debt(&env, loan_id, &mut loan, false)?;
        let ratio_bps = Self::current_ratio_bps(loan.collateral_amount, total_debt);
        Ok((loan.collateral_amount, total_debt, ratio_bps))
    }

    /// Liquidate an under-collateralized approved loan.
    ///
    /// Requires `liquidator` authorization and the loan manager, lending pool,
    /// and NFT contract to be unpaused. The target loan must be
    /// [`LoanStatus::Approved`], have collateral above zero, and its collateral
    /// ratio must be below the configured liquidation threshold. Collateral first
    /// repays debt to the lending pool. When collateral exceeds debt, the liquidator
    /// receives the configured bonus capped by the surplus, and any remaining surplus
    /// is refunded to the borrower; otherwise all collateral goes to debt recovery.
    ///
    /// Returns [`LoanError::ContractPaused`], [`LoanError::PoolPaused`], or
    /// [`LoanError::NftPaused`] when pause checks fail; [`LoanError::LoanNotFound`]
    /// when `loan_id` is unknown; [`LoanError::LoanNotActive`] when the loan is
    /// not approved; [`LoanError::AmountTooLarge`] if debt accrual overflows;
    /// and [`LoanError::LoanNotLiquidatable`] when the loan has zero or below-floor collateral
    /// or the collateral ratio is still at or above the liquidation threshold.
    pub fn liquidate(env: Env, liquidator: Address, loan_id: u32) -> Result<(), LoanError> {
        use soroban_sdk::token::TokenClient;

        liquidator.require_auth();
        Self::require_not_paused(&env)?;

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Approved {
            return Err(LoanError::LoanNotActive);
        }

        if loan.collateral_amount <= 0 {
            return Err(LoanError::LoanNotLiquidatable);
        }

        let total_debt = {
            let (current_total_debt, _) = Self::current_total_debt(&env, loan_id, &mut loan, true)?;
            current_total_debt
        };
        let threshold_bps = Self::liquidation_threshold_bps(&env);
        if !Self::is_collateral_ratio_below_threshold(
            loan.collateral_amount,
            total_debt,
            threshold_bps,
        ) {
            return Err(LoanError::LoanNotLiquidatable);
        }

        let collateral_amount = loan.collateral_amount;
        let configured_bonus = collateral_amount
            .checked_mul(Self::liquidation_bonus_bps(&env) as i128)
            .ok_or(())
            .and_then(|value| {
                money::round_div(
                    value,
                    Self::MAX_RATIO_BPS as i128,
                    money::RoundingMode::Floor,
                )
                .map_err(|_| ())
            })
            .expect("liquidation bonus overflow");

        // Ensure bonus cap is enforced - bonus BPS should never exceed MAX_LIQUIDATION_BONUS_BPS
        debug_assert!(
            Self::liquidation_bonus_bps(&env) <= Self::MAX_LIQUIDATION_BONUS_BPS,
            "Liquidation bonus BPS exceeds maximum cap"
        );

        let (debt_repaid, liquidator_bonus, borrower_refund) = if collateral_amount >= total_debt {
            let collateral_surplus = collateral_amount
                .checked_sub(total_debt)
                .expect("collateral surplus underflow");
            let liquidator_bonus = configured_bonus.min(collateral_surplus);

            // Additional safety check: ensure bonus never exceeds remaining collateral
            debug_assert!(
                liquidator_bonus <= collateral_amount,
                "Liquidation bonus exceeds collateral amount"
            );

            let borrower_refund = collateral_surplus
                .checked_sub(liquidator_bonus)
                .expect("borrower refund underflow");
            (total_debt, liquidator_bonus, borrower_refund)
        } else {
            // Underwater loan: collateral < total_debt.  Provide a minimum
            // bonus from the collateral so liquidators are incentivised to
            // clear bad debt rather than leaving it stranded.
            let underwater_bonus = collateral_amount
                .checked_mul(Self::MIN_UNDERWATER_BONUS_BPS as i128)
                .and_then(|v| {
                    money::round_div(v, Self::MAX_RATIO_BPS as i128, money::RoundingMode::Floor)
                        .ok()
                })
                .unwrap_or(0);
            let debt_portion = collateral_amount
                .checked_sub(underwater_bonus)
                .unwrap_or(collateral_amount);
            (debt_portion, underwater_bonus, 0)
        };

        let unpaid_principal = Self::remaining_principal(&loan);

        let (principal_payment, interest_payment, late_fee_payment) =
            Self::proportional_repayment_split(&loan, debt_repaid);

        loan.interest_paid = loan
            .interest_paid
            .checked_add(interest_payment)
            .expect("interest paid overflow");
        loan.accrued_interest = loan
            .accrued_interest
            .checked_sub(interest_payment)
            .expect("accrued interest underflow");
        loan.late_fee_paid = loan
            .late_fee_paid
            .checked_add(late_fee_payment)
            .expect("late fee paid overflow");
        loan.accrued_late_fee = loan
            .accrued_late_fee
            .checked_sub(late_fee_payment)
            .expect("accrued late fee underflow");
        loan.principal_paid = loan
            .principal_paid
            .checked_add(principal_payment)
            .expect("principal paid overflow");

        loan.status = LoanStatus::Liquidated;
        loan.collateral_amount = 0;

        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");
        Self::adjust_total_outstanding(&env, &token, -unpaid_principal);

        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);
        Self::decrement_borrower_loan_count(&env, &loan.borrower);

        let nft_contract = Self::nft_contract(&env);
        let nft_client = NftClient::new(&env, &nft_contract);

        let record_default = collateral_amount < total_debt;
        if record_default {
            nft_client.decrease_score(
                &loan.borrower,
                &Self::DEFAULT_SCORE_PENALTY_POINTS,
                &Some(env.current_contract_address()),
            );
            nft_client.record_default(&loan.borrower, &Some(env.current_contract.address()));
        }

        let lending_pool: Address = env
            .storage()
            .instance()
            .get(&DataKey::LendingPool)
            .expect("lending pool not set");

        if principal_payment > 0 {
            let token_client = TokenClient::new(&env, &token);
            token_client.transfer(&env.current_contract_address(), &lending_pool, &principal_payment);
        }
        let yield_amount = interest_payment + late_fee_payment;
        if yield_amount > 0 {
            PoolClient::new(&env, &lending_pool).distribute_yield(
                &env.current_contract_address(),
                &token,
                &yield_amount,
            );
        }
        if liquidator_bonus > 0 {
            let token_client = TokenClient::new(&env, &token);
            token_client.transfer(
                &env.current_contract_address(),
                &liquidator,
                &liquidator_bonus,
            );
        }
        if borrower_refund > 0 {
            let token_client = TokenClient::new(&env, &token);
            token_client.transfer(
                &env.current_contract_address(),
                &loan.borrower,
                &borrower_refund,
            );
        }

        let principal_recovered = principal_payment.min(unpaid_principal);
        let bad_debt = unpaid_principal.saturating_sub(principal_recovered);
        Self::record_pool_loss(&env, &token, bad_debt);

        events::loan_liquidated(
            &env,
            loan_id,
            loan.borrower,
            liquidator,
            principal_payment,
            liquidator_bonus,
            borrower_refund,
        );

        Ok(())
    }

    /// Cancel a pending loan request.
    ///
    /// Requires `borrower` authorization. The loan must belong to `borrower` and
    /// be [`LoanStatus::Pending`]. Cancellation marks the loan
    /// [`LoanStatus::Cancelled`], clears recorded collateral, and returns any
    /// collateral already held by the contract to the borrower.
    ///
    /// Returns [`LoanError::LoanNotFound`] when `loan_id` is unknown,
    /// [`LoanError::BorrowerMismatch`] when `borrower` does not own the loan,
    /// and [`LoanError::LoanNotPending`] when the loan is no longer pending.
    pub fn cancel_loan(env: Env, borrower: Address, loan_id: u32) -> Result<(), LoanError> {
        borrower.require_auth();

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.borrower != borrower {
            return Err(LoanError::BorrowerMismatch);
        }
        if loan.status != LoanStatus::Pending {
            return Err(LoanError::LoanNotPending);
        }

        // Return collateral if any was posted
        let collateral_to_release = loan.collateral_amount;
        loan.status = LoanStatus::Cancelled;
        loan.collateral_amount = 0;
        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);

        // Decrement the borrower's active loan count so cancelled loans
        // do not permanently consume loan slots. (#1591)
        Self::decrement_borrower_loan_count(&env, &loan.borrower);

        if collateral_to_release > 0 {
            use soroban_sdk::token::TokenClient;
            let token: Address = env
                .storage()
                .instance()
                .get(&DataKey::Token)
                .expect("token not set");
            let token_client = TokenClient::new(&env, &token);
            token_client.transfer(
                &env.current_contract_address(),
                &borrower,
                &collateral_to_release,
            );
            events::collateral_returned(&env, borrower.clone(), loan_id, collateral_to_release);
        }
        events::loan_cancelled(&env, borrower, loan_id);

        Ok(())
    }

    pub fn reject_loan(env: Env, loan_id: u32, reason: String) -> Result<(), LoanError> {
        Self::admin(&env).require_auth();

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Pending {
            return Err(LoanError::LoanNotPending);
        }

        // Return collateral if any was posted
        let collateral_to_release = loan.collateral_amount;
        loan.status = LoanStatus::Rejected;
        loan.collateral_amount = 0;
        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);

        // Decrement the borrower's active loan count so rejected loans
        // do not permanently consume loan slots. (#1591)
        Self::decrement_borrower_loan_count(&env, &loan.borrower);

        if collateral_to_release > 0 {
            use soroban_sdk::token::TokenClient;
            let token: Address = env
                .storage()
                .instance()
                .get(&DataKey::Token)
                .expect("token not set");
            let token_client = TokenClient::new(&env, &token);
            token_client.transfer(
                &env.current_contract_address(),
                &loan.borrower,
                &collateral_to_release,
            );
            events::collateral_returned(
                &env,
                loan.borrower.clone(),
                loan_id,
                collateral_to_release,
            );
        }
        events::loan_rejected(&env, loan_id, reason);

        Ok(())
    }

    /// Purge a loan in a terminal state (Repaid, Cancelled, Rejected) from
    /// on-chain storage. Admin-only. Removes the loan record and any
    /// residual collateral entry, then emits a `LoanPurged` event.
    pub fn purge_loan(env: Env, loan_id: u32) -> Result<(), LoanError> {
        Self::admin(&env).require_auth();

        let loan_key = DataKey::Loan(loan_id);
        let loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        match loan.status {
            LoanStatus::Repaid | LoanStatus::Cancelled | LoanStatus::Rejected => {}
            _ => return Err(LoanError::LoanNotPurgable),
        }

        // Return any residual collateral before deleting the record.
        if loan.collateral_amount > 0 {
            Self::release_collateral_internal(&env, loan_id, &loan.borrower);
        }

        env.storage().persistent().remove(&loan_key);
        let collateral_key = DataKey::Collateral(loan_id);
        env.storage().persistent().remove(&collateral_key);

        // Remove the purged loan id from the borrower's loan list so that
        // get_borrower_loans no longer returns a dangling id.
        // (#1772: the list lives in persistent storage; also sweep any legacy
        // instance-storage copy.)
        let borrower_loans_key = DataKey::BorrowerLoans(loan.borrower.clone());
        if let Some(existing) = env
            .storage()
            .persistent()
            .get::<_, Vec<u32>>(&borrower_loans_key)
            .or_else(|| env.storage().instance().get(&borrower_loans_key))
        {
            let mut updated: Vec<u32> = Vec::new(&env);
            for id in existing.iter() {
                if id != loan_id {
                    updated.push_back(id);
                }
            }
            if updated.is_empty() {
                env.storage().persistent().remove(&borrower_loans_key);
            } else {
                env.storage()
                    .persistent()
                    .set(&borrower_loans_key, &updated);
                Self::bump_persistent_ttl(&env, &borrower_loans_key);
            }
            // Drop any stale legacy copy in instance storage.
            env.storage().instance().remove(&borrower_loans_key);
        }

        // Note: borrower loan count is already decremented by cancel_loan
        // and reject_loan themselves (#1591), so no additional decrement is
        // needed here for Cancelled/Rejected loans.

        events::loan_purged(&env, loan_id);
        Ok(())
    }

    /// Refinance an active loan.
    ///
    /// Refinancing is allowed for an active loan ([`LoanStatus::Approved`]) until the end of
    /// its default window (`due_date + default_window`). Settles all accrued interest and
    /// late fees, adjusts the principal to `new_amount` (drawing from or returning funds to
    /// the lending pool), re-validates borrower credit score, and resets the due date to
    /// `current_ledger + new_term`.
    ///
    /// # Authorization Requirements
    /// Requires authorization from both the contract **admin** (`admin.require_auth()`) and the **borrower** (`loan.borrower.require_auth()`).
    ///
    /// # Error Conditions
    /// - [`LoanError::ContractPaused`]: If the loan manager contract is paused.
    /// - [`LoanError::LoanNotFound`]: If no loan matches `loan_id`.
    /// - [`LoanError::LoanNotActive`]: If the loan status is not [`LoanStatus::Approved`].
    /// - [`LoanError::LoanPastDue`]: If the current ledger sequence exceeds the end of the default window (`due_date + default_window`).
    /// - [`LoanError::InvalidAmount`]: If `new_amount <= 0` or exceeds `max_loan_amount`.
    /// - [`LoanError::InvalidTerm`]: If `new_term` is outside the configured `[min_term, max_term]` bounds.
    /// - [`LoanError::NotInitialized`]: If the NFT contract reference is not configured in storage.
    /// - [`LoanError::InsufficientScore`]: If the borrower's credit score falls below `min_score`.
    /// - [`LoanError::InsufficientCollateral`]: If recorded collateral is strictly less than `new_amount`.
    /// - [`LoanError::InsufficientPoolLiquidity`]: When refinancing to a higher principal, if available pool liquidity cannot cover the increase.
    pub fn refinance_loan(
        env: Env,
        loan_id: u32,
        new_amount: i128,
        new_term: u32,
    ) -> Result<(), LoanError> {
        use soroban_sdk::token::TokenClient;

        Self::require_not_paused(&env)?;

        // Both borrower and admin must authorise.
        let admin = Self::admin(&env);
        admin.require_auth();

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        // Borrower must also sign.
        loan.borrower.require_auth();

        if loan.status != LoanStatus::Approved {
            return Err(LoanError::LoanNotActive);
        }

        // Allow refinance until end of default window
        let current_ledger = env.ledger().sequence();
        let default_ends = loan
            .due_date
            .saturating_add(Self::default_window_ledgers(&env));
        if current_ledger > default_ends {
            return Err(LoanError::LoanPastDue);
        }

        if new_amount <= 0 {
            return Err(LoanError::InvalidAmount);
        }
        if new_amount > Self::max_loan_amount(&env) {
            return Err(LoanError::InvalidAmount);
        }

        if new_term == 0 {
            return Err(LoanError::InvalidTerm);
        }
        let min_term = Self::min_term_ledgers(&env);
        let max_term = Self::max_term_ledgers(&env);
        if new_term < min_term || new_term > max_term {
            return Err(LoanError::InvalidTerm);
        }

        // Re-validate credit score (treat refinance like new loan application)
        let nft_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::NftContract)
            .ok_or(LoanError::NotInitialized)?;
        let nft_client = NftClient::new(&env, &nft_contract);

        let current_score = nft_client.get_score(&loan.borrower);
        let min_score: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MinScore)
            .unwrap_or(500);
        if current_score < min_score {
            return Err(LoanError::InsufficientScore);
        }

        if nft_client.is_seized(&loan.borrower) {
            return Err(LoanError::SeizedBorrower);
        }

        // Validate collateral covers new amount (collateral must be >= loan amount)
        if loan.collateral_amount < new_amount {
            return Err(LoanError::InsufficientCollateral);
        }

        // Settle all accrued interest and late fees up to now.
        Self::accrue_interest(&env, loan_id, &mut loan, true)?;
        let _ = Self::accrue_late_fee(&env, &mut loan);

        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");
        let lending_pool: Address = env
            .storage()
            .instance()
            .get(&DataKey::LendingPool)
            .expect("lending pool not set");
        let token_client = TokenClient::new(&env, &token);

        // Collect accrued interest + late fees from borrower before resetting.
        // Routed through `distribute_yield` so the settlement is recognized in
        // the pool's `total_managed_assets` (and share price); a bare transfer
        // to the pool is ignored for pricing and would strand LP earnings (#1795).
        let accrued_settlement = loan
            .accrued_interest
            .checked_add(loan.accrued_late_fee)
            .expect("overflow");
        if accrued_settlement > 0 {
            PoolClient::new(&env, &lending_pool).distribute_yield(
                &loan.borrower,
                &token,
                &accrued_settlement,
            );
        }

        loan.interest_paid = loan
            .interest_paid
            .checked_add(loan.accrued_interest)
            .expect("overflow");
        loan.accrued_interest = 0;

        loan.late_fee_paid = loan
            .late_fee_paid
            .checked_add(loan.accrued_late_fee)
            .expect("overflow");
        loan.accrued_late_fee = 0;

        // Adjust principal to new_amount.
        let remaining_principal = Self::remaining_principal(&loan);

        match new_amount.cmp(&remaining_principal) {
            core::cmp::Ordering::Greater => {
                // Pool disburses the additional amount to the borrower via its
                // authorized `disburse_loan` entrypoint (see `approve_loan`).
                let additional = new_amount
                    .checked_sub(remaining_principal)
                    .expect("underflow");
                let pool_client = PoolClient::new(&env, &lending_pool);
                let pool_balance = pool_client.pool_balance(&token);
                // #1589: `pool_balance` is the live idle balance and already
                // excludes disbursed principal, so it must not be reduced by
                // outstanding debt (which would double-count it and could even
                // underflow once other loans are repaid).
                if pool_balance < additional {
                    return Err(LoanError::InsufficientPoolLiquidity);
                }
                pool_client.disburse_loan(&token, &loan.borrower, &additional);
            }
            core::cmp::Ordering::Less => {
                // Borrower returns the excess principal to the pool.
                let excess_principal = remaining_principal
                    .checked_sub(new_amount)
                    .expect("underflow");
                token_client.transfer(&loan.borrower, &lending_pool, &excess_principal);

                // Return excess collateral proportionally if new amount is smaller
                if new_amount < remaining_principal {
                    let collateral_to_return = money::round_div(
                        loan.collateral_amount
                            .checked_mul(excess_principal)
                            .expect("multiplication overflow"),
                        remaining_principal,
                        money::RoundingMode::Floor,
                    )
                    .expect("division by zero");
                    if collateral_to_return > 0 {
                        token_client.transfer(
                            &env.current_contract_address(),
                            &loan.borrower,
                            &collateral_to_return,
                        );
                        loan.collateral_amount = loan
                            .collateral_amount
                            .checked_sub(collateral_to_return)
                            .expect("underflow");
                    }
                }
            }
            core::cmp::Ordering::Equal => {}
        }

        let outstanding_delta = new_amount
            .checked_sub(remaining_principal)
            .expect("outstanding delta overflow");
        Self::adjust_total_outstanding(&env, &token, outstanding_delta);

        // Reset loan terms with new amount and rate. Settlement above already
        // converted every whole stroop of accrued interest into
        // `accrued_interest`; any leftover sub-stroop residual belonged to the
        // old terms and must not leak into the refinanced loan (#2363).
        loan.amount = new_amount;
        loan.principal_paid = 0;
        loan.interest_residual = 0;
        loan.interest_rate_bps =
            Self::compute_interest_rate(&env, &loan.borrower, new_amount, current_score);
        loan.last_interest_ledger = current_ledger;
        loan.term_ledgers = new_term;
        loan.due_date = current_ledger + new_term;
        loan.last_late_fee_ledger = loan.due_date;

        // Re-anchor the pool-wide reference index at the refinanced pricing
        // ledger so rate drift is measured from the new terms (#2363).
        accrual::write_loan_index_origin(
            &env,
            loan_id,
            Self::effective_borrow_index(&env, current_ledger),
        );
        Self::bump_persistent_ttl(&env, &DataKey::LoanIndexOrigin(loan_id));

        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);

        events::loan_refinanced(&env, loan_id, loan.borrower.clone(), new_amount, new_term);

        Ok(())
    }

    pub fn set_late_fee_rate(env: Env, rate_bps: u32) -> Result<(), LoanError> {
        Self::validate_late_fee_rate(rate_bps)?;
        let admin = Self::admin(&env);
        admin.require_auth();

        let old_rate = Self::late_fee_rate_bps(&env);
        env.storage()
            .instance()
            .set(&DataKey::LateFeeRateBps, &rate_bps);
        Self::bump_instance_ttl(&env);
        events::late_fee_rate_updated(&env, admin, old_rate, rate_bps);

        Ok(())
    }

    pub fn get_late_fee_rate(env: Env) -> u32 {
        Self::late_fee_rate_bps(&env)
    }

    pub fn set_liquidation_threshold(env: Env, ratio_bps: u32) -> Result<(), LoanError> {
        Self::validate_liquidation_threshold(ratio_bps)?;
        let admin = Self::admin(&env);
        admin.require_auth();

        let old_threshold = Self::liquidation_threshold_bps(&env);
        env.storage()
            .instance()
            .set(&DataKey::LiquidationThresholdBps, &ratio_bps);
        Self::bump_instance_ttl(&env);
        events::liquidation_threshold_updated(&env, admin, old_threshold, ratio_bps);
        Ok(())
    }

    pub fn get_liquidation_threshold(env: Env) -> u32 {
        Self::liquidation_threshold_bps(&env)
    }

    pub fn set_liquidation_bonus_bps(env: Env, bonus_bps: u32) -> Result<(), LoanError> {
        Self::validate_liquidation_bonus_bps(bonus_bps)?;
        let admin = Self::admin(&env);
        admin.require_auth();

        let old_bonus = Self::liquidation_bonus_bps(&env);
        env.storage()
            .instance()
            .set(&DataKey::LiquidationBonusBps, &bonus_bps);
        Self::bump_instance_ttl(&env);
        events::liquidation_bonus_updated(&env, admin, old_bonus, bonus_bps);
        Ok(())
    }

    pub fn get_liquidation_bonus_bps(env: Env) -> u32 {
        Self::liquidation_bonus_bps(&env)
    }

    pub fn set_grace_period_ledgers(env: Env, ledgers: u32) -> Result<(), LoanError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        admin.require_auth();

        // Enforce invariant: default_window must be >= grace_period
        let default_window = Self::default_window_ledgers(&env);
        if default_window < ledgers {
            return Err(LoanError::InvalidConfiguration);
        }

        let old_ledgers = Self::grace_period_ledgers(&env);
        env.storage()
            .instance()
            .set(&DataKey::GracePeriodLedgers, &ledgers);
        Self::bump_instance_ttl(&env);
        events::grace_period_updated(&env, admin, old_ledgers, ledgers);
        Ok(())
    }

    pub fn get_grace_period_ledgers(env: Env) -> u32 {
        Self::grace_period_ledgers(&env)
    }

    pub fn set_default_window_ledgers(env: Env, ledgers: u32) -> Result<(), LoanError> {
        const MIN_DEFAULT_WINDOW: u32 = 100;
        if ledgers < MIN_DEFAULT_WINDOW {
            return Err(LoanError::InvalidConfiguration);
        }

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(LoanError::NotInitialized)?;
        admin.require_auth();

        // Enforce invariant: default_window must be >= grace_period
        let grace_period = Self::grace_period_ledgers(&env);
        if ledgers < grace_period {
            return Err(LoanError::InvalidConfiguration);
        }

        let old_ledgers = Self::default_window_ledgers(&env);
        env.storage()
            .instance()
            .set(&DataKey::DefaultWindowLedgers, &ledgers);
        Self::bump_instance_ttl(&env);
        events::default_window_updated(&env, admin, old_ledgers, ledgers);
        Ok(())
    }

    pub fn get_default_window_ledgers(env: Env) -> u32 {
        Self::default_window_ledgers(&env)
    }

    pub fn set_min_score(env: Env, min_score: u32) -> Result<(), LoanError> {
        if min_score > Self::NFT_MAX_SCORE {
            return Err(LoanError::InvalidConfiguration);
        }

        let admin = Self::admin(&env);
        admin.require_auth();

        let old_score: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MinScore)
            .unwrap_or(500);
        env.storage().instance().set(&DataKey::MinScore, &min_score);
        Self::bump_instance_ttl(&env);
        events::min_score_updated(&env, admin, old_score, min_score);
        Ok(())
    }

    pub fn set_max_loan_amount(env: Env, amount: i128) -> Result<(), LoanError> {
        if amount <= 0 {
            return Err(LoanError::InvalidAmount);
        }

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(LoanError::NotInitialized)?;
        admin.require_auth();

        let old_amount = Self::max_loan_amount(&env);
        env.storage()
            .instance()
            .set(&DataKey::MaxLoanAmount, &amount);
        Self::bump_instance_ttl(&env);
        events::max_loan_amount_updated(&env, admin, old_amount, amount);

        Ok(())
    }

    pub fn get_max_loan_amount(env: Env) -> i128 {
        Self::max_loan_amount(&env)
    }

    pub fn set_min_repayment_amount(env: Env, amount: i128) {
        if amount < 0 {
            panic!("min repayment amount cannot be negative");
        }

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        admin.require_auth();

        let old_amount = Self::min_repayment_amount(&env);
        env.storage()
            .instance()
            .set(&DataKey::MinRepaymentAmount, &amount);
        Self::bump_instance_ttl(&env);
        events::min_repayment_updated(&env, admin, old_amount, amount);
    }

    pub fn get_min_repayment_amount(env: Env) -> i128 {
        Self::min_repayment_amount(&env)
    }

    pub fn set_max_loans_per_borrower(env: Env, max_loans: u32) -> Result<(), LoanError> {
        if max_loans == 0 {
            return Err(LoanError::InvalidAmount);
        }

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(LoanError::NotInitialized)?;
        admin.require_auth();

        let old_max = Self::max_loans_per_borrower(&env);
        env.storage()
            .instance()
            .set(&DataKey::MaxLoansPerBorrower, &max_loans);
        Self::bump_instance_ttl(&env);
        events::max_loans_per_borrower_updated(&env, admin, old_max, max_loans);

        Ok(())
    }

    pub fn get_max_loans_per_borrower(env: Env) -> u32 {
        Self::max_loans_per_borrower(&env)
    }

    pub fn get_borrower_loan_count(env: Env, borrower: Address) -> u32 {
        Self::borrower_loan_count(&env, &borrower)
    }

    pub fn get_admin(env: Env) -> Address {
        Self::admin(&env)
    }

    pub fn get_proposed_admin(env: Env) -> Option<Address> {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::ProposedAdmin)
    }

    pub fn get_total_loans(env: Env) -> u32 {
        Self::loan_counter(&env)
    }

    pub fn get_lending_pool(env: Env) -> Address {
        Self::lending_pool(&env)
    }

    pub fn get_nft_contract(env: Env) -> Address {
        Self::nft_contract(&env)
    }

    pub fn get_token(env: Env) -> Address {
        Self::token(&env)
    }

    pub fn get_total_outstanding(env: Env, token: Address) -> i128 {
        Self::total_outstanding(&env, &token)
    }

    pub fn get_borrower_loans(env: Env, borrower: Address) -> Vec<u32> {
        let key = DataKey::BorrowerLoans(borrower);
        if let Some(loans) = env.storage().persistent().get::<_, Vec<u32>>(&key) {
            Self::bump_persistent_ttl(&env, &key);
            return loans;
        }
        // Backwards-compat fallback for loans recorded under the legacy
        // instance-storage layout (#1772).
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&key).unwrap_or(Vec::new(&env))
    }

    pub fn get_min_score(env: Env) -> u32 {
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::MinScore)
            .unwrap_or(500)
    }

    pub fn set_interest_rate(env: Env, rate_bps: u32) -> Result<(), LoanError> {
        Self::admin(&env).require_auth();
        if rate_bps == 0 {
            return Err(LoanError::InvalidRate);
        }

        let old_rate = Self::read_interest_rate(&env);
        env.storage()
            .instance()
            .set(&DataKey::InterestRateBps, &rate_bps);
        Self::bump_instance_ttl(&env);
        events::interest_rate_updated(&env, old_rate, rate_bps);

        Ok(())
    }

    pub fn get_interest_rate(env: Env) -> u32 {
        Self::read_interest_rate(&env)
    }

    pub fn set_rate_oracle(env: Env, rate_oracle: Address) {
        Self::admin(&env).require_auth();

        let old_oracle = env.storage().instance().get(&DataKey::RateOracle);
        env.storage()
            .instance()
            .set(&DataKey::RateOracle, &rate_oracle);
        Self::bump_instance_ttl(&env);
        events::rate_oracle_updated(&env, old_oracle, rate_oracle);
    }

    pub fn get_rate_oracle(env: Env) -> Option<Address> {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::RateOracle)
    }

    pub fn set_min_rate_bps(env: Env, min_rate: u32) -> Result<(), LoanError> {
        Self::admin(&env).require_auth();

        // Validate min_rate is not zero and doesn't exceed max_rate
        if min_rate == 0 {
            return Err(LoanError::InvalidRate);
        }

        let max_rate = Self::max_rate_bps(&env);
        if min_rate > max_rate {
            return Err(LoanError::InvalidConfiguration);
        }

        let old_min = Self::min_rate_bps(&env);
        env.storage()
            .instance()
            .set(&DataKey::MinRateBps, &min_rate);
        Self::bump_instance_ttl(&env);
        events::min_rate_bps_updated(&env, Self::admin(&env), old_min, min_rate);

        Ok(())
    }

    pub fn get_min_rate_bps(env: Env) -> u32 {
        Self::min_rate_bps(&env)
    }

    pub fn set_max_rate_bps(env: Env, max_rate: u32) -> Result<(), LoanError> {
        Self::admin(&env).require_auth();

        // Validate max_rate is not zero and is >= min_rate
        if max_rate == 0 {
            return Err(LoanError::InvalidRate);
        }

        let min_rate = Self::min_rate_bps(&env);
        if max_rate < min_rate {
            return Err(LoanError::InvalidConfiguration);
        }

        let old_max = Self::max_rate_bps(&env);
        env.storage()
            .instance()
            .set(&DataKey::MaxRateBps, &max_rate);
        Self::bump_instance_ttl(&env);
        events::max_rate_bps_updated(&env, Self::admin(&env), old_max, max_rate);

        Ok(())
    }

    pub fn get_max_rate_bps(env: Env) -> u32 {
        Self::max_rate_bps(&env)
    }

    pub fn set_default_term(env: Env, ledgers: u32) -> Result<(), LoanError> {
        Self::admin(&env).require_auth();
        if ledgers == 0 {
            return Err(LoanError::InvalidTerm);
        }

        let old_term = Self::read_default_term(&env);
        env.storage()
            .instance()
            .set(&DataKey::DefaultTermLedgers, &ledgers);
        Self::bump_instance_ttl(&env);
        events::default_term_updated(&env, old_term, ledgers);

        Ok(())
    }

    pub fn get_default_term(env: Env) -> u32 {
        Self::read_default_term(&env)
    }

    pub fn set_min_term_ledgers(env: Env, min_term: u32) -> Result<(), LoanError> {
        if min_term == 0 {
            return Err(LoanError::InvalidTerm);
        }
        let max_term = Self::max_term_ledgers(&env);
        if min_term > max_term {
            return Err(LoanError::InvalidTerm);
        }
        Self::admin(&env).require_auth();
        env.storage()
            .instance()
            .set(&DataKey::MinTermLedgers, &min_term);
        Self::bump_instance_ttl(&env);
        events::term_limits_updated(&env, min_term, max_term);

        Ok(())
    }

    pub fn get_min_term_ledgers(env: Env) -> u32 {
        Self::min_term_ledgers(&env)
    }

    pub fn set_max_term_ledgers(env: Env, max_term: u32) -> Result<(), LoanError> {
        if max_term == 0 {
            return Err(LoanError::InvalidTerm);
        }
        let min_term = Self::min_term_ledgers(&env);
        if max_term < min_term {
            return Err(LoanError::InvalidTerm);
        }
        Self::admin(&env).require_auth();
        env.storage()
            .instance()
            .set(&DataKey::MaxTermLedgers, &max_term);
        Self::bump_instance_ttl(&env);
        events::term_limits_updated(&env, min_term, max_term);

        Ok(())
    }

    pub fn get_max_term_ledgers(env: Env) -> u32 {
        Self::max_term_ledgers(&env)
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

    pub fn accept_admin(env: Env) -> Result<(), LoanError> {
        let proposed_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::ProposedAdmin)
            .ok_or(LoanError::NoProposedAdmin)?;
        proposed_admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::Admin, &proposed_admin);
        env.storage().instance().remove(&DataKey::ProposedAdmin);
        Self::bump_instance_ttl(&env);
        env.events()
            .publish((Symbol::new(&env, "AdminTransferred"),), proposed_admin);
        Ok(())
    }

    pub fn set_admin(env: Env, new_admin: Address) {
        let current_admin = Self::admin(&env);
        current_admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.storage().instance().remove(&DataKey::ProposedAdmin);
        Self::bump_instance_ttl(&env);
        env.events()
            .publish((Symbol::new(&env, "AdminTransferred"),), new_admin);
    }

    pub fn pause(env: Env) {
        Self::admin(&env).require_auth();
        let paused_at_ledger = env.ledger().sequence();
        env.storage().instance().set(&DataKey::Paused, &true);
        env.storage()
            .instance()
            .set(&DataKey::PausedAtLedger, &paused_at_ledger);
        Self::bump_instance_ttl(&env);
        events::paused(&env, paused_at_ledger);
        env.events()
            .publish((Symbol::new(&env, "ContractPaused"),), paused_at_ledger);
    }

    pub fn unpause(env: Env) {
        Self::admin(&env).require_auth();
        let unpaused_at_ledger = env.ledger().sequence();
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().remove(&DataKey::PausedAtLedger);
        Self::bump_instance_ttl(&env);
        events::unpaused(&env, unpaused_at_ledger);
        env.events()
            .publish((Symbol::new(&env, "ContractUnpaused"),), unpaused_at_ledger);
    }

    pub fn is_paused(env: Env) -> bool {
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub fn get_paused_at_ledger(env: Env) -> u32 {
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::PausedAtLedger)
            .unwrap_or(0)
    }

    pub fn check_default(env: Env, loan_id: u32) -> Result<(), LoanError> {
        Self::admin(&env).require_auth();
        Self::require_not_paused(&env)?;

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Approved {
            return Err(LoanError::LoanNotActive);
        }

        let current_ledger = env.ledger().sequence();
        let default_eligible_after = loan
            .due_date
            .checked_add(Self::default_window_ledgers(&env))
            .expect("default window overflow");
        if current_ledger <= default_eligible_after {
            return Err(LoanError::LoanNotPastDue);
        }

        loan.status = LoanStatus::Defaulted;
        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");
        let remaining_principal = Self::remaining_principal(&loan);
        Self::adjust_total_outstanding(&env, &token, -remaining_principal);
        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);
        Self::decrement_borrower_loan_count(&env, &loan.borrower);
        let seized_collateral = Self::seize_collateral_internal(&env, loan_id);
        let bad_debt = remaining_principal
            .checked_sub(seized_collateral)
            .unwrap_or(0)
            .max(0);
        Self::record_pool_loss(&env, &token, bad_debt);

        let nft_contract = Self::nft_contract(&env);
        let nft_client = NftClient::new(&env, &nft_contract);
        nft_client.decrease_score(
            &loan.borrower,
            &Self::DEFAULT_SCORE_PENALTY_POINTS,
            &Some(env.current_contract_address()),
        );
        nft_client.record_default(&loan.borrower, &Some(env.current_contract_address()));

        events::loan_defaulted(&env, loan_id, loan.borrower.clone());
        Ok(())
    }

    /// Reverse a default that an administrative dispute process has overturned
    /// (#1803).
    ///
    /// Admin-only, and the counterpart of [`Self::check_default`]: it is the
    /// only path back out of [`LoanStatus::Defaulted`]. Without it
    /// `adminDisputeController.resolveLoanDispute('reverse')` was a
    /// database-only fiction — the ledger kept the loan, the seized collateral
    /// and the borrower's credit record defaulted for good.
    ///
    /// What it restores, in one atomic call:
    ///
    /// - `status` returns to [`LoanStatus::Approved`] and the outstanding
    ///   principal that `check_default` removed is added back.
    /// - The borrower's active-loan slot, freed by `check_default`, is reused.
    /// - `due_date` is pushed out by the loan's own term (falling back to the
    ///   configured default term) and the interest/late-fee clocks restart, so
    ///   the reinstated loan is neither instantly re-defaultable nor charged
    ///   interest for the window in which it was wrongly defaulted. Debt
    ///   accrued up to the default is untouched — this reverses the default, not
    ///   the debt.
    /// - The collateral seized into the lending pool is transferred back to the
    ///   borrower, reinstated on the loan, and the `SeizedCollateral` record is
    ///   cleared.
    /// - The NFT credit record is repaired: the default count is decremented,
    ///   the seized flag cleared, and the score penalty refunded.
    ///
    /// Two deliberate asymmetries with `check_default`:
    ///
    /// - Pausing does **not** block a reversal. An emergency pause freezes new
    ///   activity; it must not freeze remediation of a wrongful default.
    /// - [`LoanStatus::Liquidated`] loans are rejected. Their collateral has
    ///   already been auctioned to a third party and cannot be unwound.
    ///
    /// Returns [`LoanError::LoanNotFound`] for an unknown loan,
    /// [`LoanError::LoanNotDefaulted`] when the loan is not `Defaulted`, and
    /// [`LoanError::InsufficientPoolLiquidity`] when the pool no longer holds
    /// enough of the token to refund the seized collateral. Nothing is mutated
    /// in any of those cases, so a failed reversal leaves the default exactly as
    /// it was and can be retried once the pool is funded.
    pub fn reverse_default(env: Env, loan_id: u32) -> Result<(), LoanError> {
        use soroban_sdk::token::TokenClient;

        Self::admin(&env).require_auth();

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        if loan.status != LoanStatus::Defaulted {
            return Err(LoanError::LoanNotDefaulted);
        }

        let token: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token not set");
        let lending_pool: Address = env
            .storage()
            .instance()
            .get(&DataKey::LendingPool)
            .expect("lending pool not set");

        let seized_key = DataKey::SeizedCollateral(loan_id);
        let seized: i128 = env.storage().persistent().get(&seized_key).unwrap_or(0);

        // ── CHECKS ──────────────────────────────────────────────────────────
        // Fail before mutating anything if the refund cannot be covered: a
        // half-applied reversal would be worse than the default it corrects.
        if seized > 0 {
            let pool_client = PoolClient::new(&env, &lending_pool);
            if pool_client.pool_balance(&token) < seized {
                return Err(LoanError::InsufficientPoolLiquidity);
            }
        }

        // ── EFFECTS (all state mutations before any external call) ──────────
        let borrower = loan.borrower.clone();
        let restored_principal = Self::remaining_principal(&loan);
        let term = if loan.term_ledgers > 0 {
            loan.term_ledgers
        } else {
            Self::read_default_term(&env)
        };
        let reinstated_at = env.ledger().sequence();
        let due_date = reinstated_at
            .checked_add(term)
            .expect("reinstated due date overflow");

        loan.status = LoanStatus::Approved;
        loan.due_date = due_date;
        loan.last_interest_ledger = reinstated_at;
        loan.last_late_fee_ledger = due_date
            .checked_add(Self::grace_period_ledgers(&env))
            .expect("grace period overflow");
        loan.collateral_amount = seized;

        Self::adjust_total_outstanding(&env, &token, restored_principal);
        let bad_debt = restored_principal.checked_sub(seized).unwrap_or(0).max(0);
        Self::restore_pool_loss(&env, &token, bad_debt);
        Self::increment_borrower_loan_count(&env, &borrower);

        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);

        // ── INTERACTIONS (external calls last) ──────────────────────────────
        if seized > 0 {
            let token_client = TokenClient::new(&env, &token);
            token_client.transfer(&lending_pool, &borrower, &seized);

            env.storage().persistent().remove(&seized_key);
            events::collateral_returned(&env, borrower.clone(), loan_id, seized);
        }

        let nft_client = NftClient::new(&env, &Self::nft_contract(&env));
        nft_client.reverse_default(
            &borrower,
            &(Self::DEFAULT_SCORE_PENALTY_POINTS as i32),
            &Some(env.current_contract_address()),
        );

        events::loan_default_reversed(&env, loan_id, borrower);
        Ok(())
    }

    /// Extend a loan's due date by the specified number of ledgers.
    /// Only callable by the borrower while the loan is in Approved status.
    /// Rejects extension if loan is defaulted, repaid, or has exceeded max extensions.
    /// Optionally charges an extension fee (1% of remaining principal).
    pub fn extend_loan(
        env: Env,
        borrower: Address,
        loan_id: u32,
        extra_ledgers: u32,
    ) -> Result<(), LoanError> {
        borrower.require_auth();
        Self::require_not_paused(&env)?;

        if extra_ledgers == 0 {
            return Err(LoanError::InvalidExtension);
        }

        let loan_key = DataKey::Loan(loan_id);
        let mut loan: Loan = env
            .storage()
            .persistent()
            .get(&loan_key)
            .ok_or(LoanError::LoanNotFound)?;
        Self::bump_persistent_ttl(&env, &loan_key);

        // Verify borrower matches
        if loan.borrower != borrower {
            return Err(LoanError::BorrowerMismatch);
        }

        // Only Approved loans can be extended
        if loan.status != LoanStatus::Approved {
            return Err(LoanError::LoanNotActive);
        }

        // Re-check the borrower hasn't been seized since loan approval
        let nft_contract = Self::nft_contract(&env);
        let nft_client = NftClient::new(&env, &nft_contract);
        if nft_client.is_seized(&loan.borrower) {
            return Err(LoanError::SeizedBorrower);
        }

        // Check if loan is past due (in default window)
        let current_ledger = env.ledger().sequence();
        let default_ends = loan
            .due_date
            .saturating_add(Self::default_window_ledgers(&env));
        if current_ledger > default_ends {
            return Err(LoanError::LoanPastDue);
        }

        // Check extension limit
        if loan.extension_count >= Self::MAX_EXTENSIONS {
            return Err(LoanError::MaxExtensionsReached);
        }

        // Bound `extra_ledgers` against the configured term ceiling
        // (`MaxTermLedgers`, falling back to `DEFAULT_TERM_LEDGERS`) so a
        // borrower cannot extend a loan by an unbounded duration (#1126, #1661).
        let max_extension_ledgers = Self::get_max_term_ledgers(env.clone());
        if extra_ledgers > max_extension_ledgers {
            return Err(LoanError::TermExceedsMax);
        }

        let new_term_ledgers = loan
            .term_ledgers
            .checked_add(extra_ledgers)
            .ok_or(LoanError::TermExceedsMax)?;

        // Calculate extension fee (1% of remaining principal)
        let remaining_principal = Self::remaining_principal(&loan);
        let extension_fee = remaining_principal
            .checked_mul(Self::EXTENSION_FEE_BPS as i128)
            .ok_or(())
            .and_then(|v| money::round_div(v, 10_000, money::RoundingMode::Floor).map_err(|_| ()))
            .expect("extension fee overflow");

        // Effects: extend the due date, bump the extension count and persist
        // the loan before any cross-contract call (CEI).
        let new_due_date = loan
            .due_date
            .checked_add(extra_ledgers)
            .ok_or(LoanError::InvalidExtension)?;
        loan.due_date = new_due_date;
        loan.term_ledgers = new_term_ledgers;

        loan.extension_count = loan
            .extension_count
            .checked_add(1)
            .expect("extension count overflow");

        env.storage().persistent().set(&loan_key, &loan);
        Self::bump_persistent_ttl(&env, &loan_key);

        // Interactions: collect the extension fee from the borrower, if any.
        // Routed through `distribute_yield` so the fee is recognized in the
        // pool's `total_managed_assets` (and share price); a bare transfer to
        // the pool is ignored for pricing and would strand LP earnings (#1794).
        // A failed transfer reverts the whole invocation, including the
        // storage write above.
        if extension_fee > 0 {
            let token: Address = env
                .storage()
                .instance()
                .get(&DataKey::Token)
                .expect("token not set");
            let lending_pool: Address = env
                .storage()
                .instance()
                .get(&DataKey::LendingPool)
                .expect("lending pool not set");
            PoolClient::new(&env, &lending_pool).distribute_yield(
                &borrower,
                &token,
                &extension_fee,
            );
        }

        // Emit extension event
        events::loan_extended(
            &env,
            loan_id,
            borrower,
            new_due_date,
            extension_fee,
            loan.extension_count,
        );

        Ok(())
    }

    pub fn check_defaults(env: Env, loan_ids: Vec<u32>) -> Result<u32, LoanError> {
        Self::admin(&env).require_auth();
        Self::require_not_paused(&env)?;
        let mut defaulted_count = 0u32;

        for loan_id in loan_ids.iter() {
            let loan_key = DataKey::Loan(loan_id);
            let mut loan: Loan = match env.storage().persistent().get(&loan_key) {
                Some(l) => l,
                None => continue,
            };
            Self::bump_persistent_ttl(&env, &loan_key);

            if loan.status != LoanStatus::Approved {
                continue;
            }

            let current_ledger = env.ledger().sequence();
            let default_eligible_after = loan
                .due_date
                .checked_add(Self::default_window_ledgers(&env))
                .expect("default window overflow");
            if current_ledger <= default_eligible_after {
                continue;
            }

            loan.status = LoanStatus::Defaulted;
            let token: Address = env
                .storage()
                .instance()
                .get(&DataKey::Token)
                .expect("token not set");
            let remaining_principal = Self::remaining_principal(&loan);
            Self::adjust_total_outstanding(&env, &token, -remaining_principal);
            env.storage().persistent().set(&loan_key, &loan);
            Self::bump_persistent_ttl(&env, &loan_key);
            Self::decrement_borrower_loan_count(&env, &loan.borrower);
            Self::seize_collateral_internal(&env, loan_id);

            let nft_contract = Self::nft_contract(&env);
            let nft_client = NftClient::new(&env, &nft_contract);
            nft_client.decrease_score(
                &loan.borrower,
                &Self::DEFAULT_SCORE_PENALTY_POINTS,
                &Some(env.current_contract_address()),
            );
            nft_client.record_default(&loan.borrower, &Some(env.current_contract_address()));

            events::loan_defaulted(&env, loan_id, loan.borrower.clone());
            defaulted_count = defaulted_count
                .checked_add(1)
                .expect("defaulted count overflow");
        }

        Ok(defaulted_count)
    }

    /// Idempotent, time-bounded batch default processing (#1375).
    ///
    /// Authorized by a monotonic `nonce` (replay protection) and an explicit
    /// `valid_until_ledger` (execution window). Emits exactly one
    /// `batch_receipt` describing each loan's outcome so downstream indexers
    /// can reconcile authoritative state without guessing from ledger events.
    /// A replayed batch with an already-consumed nonce is rejected with
    /// `NonceReused` before any state is mutated.
    pub fn process_defaults_batch(
        env: Env,
        admin: Address,
        batch_id: BytesN<32>,
        loan_ids: Vec<u32>,
        nonce: u64,
        valid_until_ledger: u32,
    ) -> Result<Vec<(u32, ItemStatus)>, LoanError> {
        let stored_admin = Self::admin(&env);
        stored_admin.require_auth();
        if admin != stored_admin {
            return Err(LoanError::Unauthorized);
        }
        Self::require_not_paused(&env)?;
        Self::check_batch_window(&env, valid_until_ledger)?;
        Self::consume_nonce(&env, &stored_admin, OpKind::ProcessDefaults, nonce)?;

        let mut outcomes: Vec<(u32, ItemStatus)> = Vec::new(&env);
        for loan_id in loan_ids.iter() {
            let key = DataKey::Loan(loan_id);
            let eligible = match env.storage().persistent().get::<_, Loan>(&key) {
                Some(loan) => loan.status == LoanStatus::Approved,
                None => false,
            };
            if !eligible {
                outcomes.push_back((loan_id, ItemStatus::Skipped(0)));
                continue;
            }

            let mut ids = Vec::new(&env);
            ids.push_back(loan_id);
            match Self::check_defaults(env.clone(), ids) {
                Ok(defaulted) if defaulted > 0 => {
                    outcomes.push_back((loan_id, ItemStatus::Applied));
                }
                Ok(_) => {
                    outcomes.push_back((loan_id, ItemStatus::Skipped(0)));
                }
                Err(err) => {
                    outcomes.push_back((loan_id, ItemStatus::Reverted(err as u32)));
                }
            }
        }

        events::batch_receipt(&env, batch_id, outcomes.clone());
        Ok(outcomes)
    }

    /// Idempotent, time-bounded batch loan approval (#1375).
    ///
    /// Mirrors [`Self::process_defaults_batch`] but delegates to
    /// [`Self::approve_loan`] per item. Uses an independent `OpKind` so nonce
    /// sequences for approvals and defaults never collide.
    pub fn approve_loans_batch(
        env: Env,
        admin: Address,
        batch_id: BytesN<32>,
        loan_ids: Vec<u32>,
        nonce: u64,
        valid_until_ledger: u32,
    ) -> Result<Vec<(u32, ItemStatus)>, LoanError> {
        let stored_admin = Self::admin(&env);
        stored_admin.require_auth();
        if admin != stored_admin {
            return Err(LoanError::Unauthorized);
        }
        Self::require_not_paused(&env)?;
        Self::check_batch_window(&env, valid_until_ledger)?;
        Self::consume_nonce(&env, &stored_admin, OpKind::ApproveLoans, nonce)?;

        let mut outcomes: Vec<(u32, ItemStatus)> = Vec::new(&env);
        for loan_id in loan_ids.iter() {
            let key = DataKey::Loan(loan_id);
            let is_pending = match env.storage().persistent().get::<_, Loan>(&key) {
                Some(loan) => loan.status == LoanStatus::Pending,
                None => false,
            };
            if !is_pending {
                outcomes.push_back((loan_id, ItemStatus::Skipped(0)));
                continue;
            }

            match Self::approve_loan(env.clone(), loan_id) {
                Ok(()) => {
                    outcomes.push_back((loan_id, ItemStatus::Applied));
                }
                Err(err) => {
                    outcomes.push_back((loan_id, ItemStatus::Reverted(err as u32)));
                }
            }
        }

        events::batch_receipt(&env, batch_id, outcomes.clone());
        Ok(outcomes)
    }
}

#[cfg(test)]
mod test;
