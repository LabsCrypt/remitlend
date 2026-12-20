#![no_std]
//! # Lending Pool: Share-Based Liquidity Management
//!
//! ## Overview
//! The lending pool is a liquidity contract that allows depositors to earn yield by providing tokens
//! to borrowers. It uses an LP-token (shares) model where yield is implicit in the exchange rate
//! between shares and underlying assets, eliminating the need for explicit claim or distribution steps.
//!
//! ## Share-Based Accounting
//! Depositors receive LP shares proportional to the deposited amount and the current share price.
//! The share price is `total_managed_assets / total_shares`, both inflated by virtual offsets
//! (`VIRTUAL_ASSETS` and `VIRTUAL_SHARES`) to prevent rounding attacks. When withdrawing, depositors
//! burn shares to receive the proportional underlying assets at the current exchange rate.
//!
//! ## Implicit Yield
//! Yield enters the pool in two ways:
//! - **Via LoanManager**: When borrowers repay loans with interest, the LoanManager contract
//!   transfers tokens to the pool (interest component). This increases `total_managed_assets`,
//!   raising the share price without minting new shares or requiring an explicit distribute call.
//! - **Via distribute_yield**: Authorized callers can explicitly transfer yield via `distribute_yield`,
//!   which also increases `total_managed_assets` and the share price.
//!
//! Since the share price automatically incorporates yield, a depositor's asset value grows
//! over time simply by holding shares—no separate yield claim mechanism is needed.
//!
//! ## Loan/Utilization Relationship
//! `total_managed_assets` (share price input) tracks the total value the pool has under management:
//! idle balance plus outstanding loans. `total_outstanding` tracks how much principal is deployed
//! in active loans. Utilization is the fraction of `total_managed_assets` currently out on loan.
//!
//! When borrowers repay with interest, `total_managed_assets` grows (yield captured) while
//! `total_outstanding` shrinks (principal returned), raising the share price and lowering utilization.
//! If a borrower defaults, `total_outstanding` may drop below actual pool balance, leaving
//! the difference as a shortfall absorbed by remaining depositors.
//!
//! ## Multi-Token Keying
//! A single contract instance serves multiple token pools. Storage keys (`DataKey`) include
//! the token address, allowing independent accounting per token. For example, one instance
//! can manage USDC, USDT, and BRL pools simultaneously with separate share prices and balances.

// Lending pool contract for RemitLend.
use soroban_sdk::token::Client as TokenClient;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, BytesN, Env, Symbol,
};

mod events;
use events::*;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum PoolError {
    /// The contract has already been initialized with an admin.
    AlreadyInitialized = 1,
    /// The contract has not been initialized yet.
    NotInitialized = 2,
    /// The pool is paused; deposits, withdrawals, and yield distribution are blocked.
    ContractPaused = 3,
    /// The amount provided is invalid (zero or negative).
    InvalidAmount = 4,
    /// Depositing the requested amount would exceed the max pool size cap for this token.
    PoolSizeExceeded = 5,
    /// The provider does not have enough shares to burn for a withdrawal.
    InsufficientBalance = 6,
    /// The pool does not have enough idle balance to satisfy the withdrawal.
    InsufficientLiquidity = 7,
    /// The max pool size value is invalid (negative). Discriminant 8 is intentionally skipped for historical compatibility.
    InvalidMaxPoolSize = 9,
    /// No admin has been proposed, so `accept_admin` cannot proceed.
    NoProposedAdmin = 10,
    /// The requested withdrawal cooldown exceeds the maximum allowed duration.
    CooldownTooLong = 11,
    /// `deposit` would mint fewer shares than the caller's `min_shares_out` (slippage protection).
    MinSharesNotMet = 12,
    /// `redeem`/`withdraw` would return fewer assets than the caller's `min_assets_out` (slippage protection).
    MinAssetsNotMet = 13,
    /// The computed share/asset amount for an operation rounded down to zero, so no value would actually move.
    ZeroShares = 14,
    /// The provider's withdrawal cooldown has not elapsed yet.
    WithdrawalCooldownActive = 15,
}

/// Storage keys.
///
/// v2 replaces the accumulator-style keys (Deposit, RewardDebt, ClaimableYield,
/// AccYieldPerDeposit, UnclaimedYieldPool) with a share-based (LP-token) model.
/// Yield is now implicit in the exchange rate between shares and underlying
/// assets — no separate accumulation or claim step is required.
///
/// All per-token keys carry the token address so one contract instance can
/// serve multiple token liquidity pools.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Paused,
    WithdrawalCooldown,
    /// Address of the authorized LoanManager contract permitted to disburse
    /// pooled liquidity via `disburse_loan`.
    LoanManager,
    /// token → max pool size cap (0 = unlimited)
    MaxPoolSize(Address),
    /// token → total LP shares outstanding across all providers
    TotalShares(Address),
    /// (provider, token) → LP shares held
    Shares(Address, Address),
    /// (provider, token) → ledger sequence of the most recent deposit
    DepositTimestamp(Address, Address),
    /// token → total principal deposited (net of withdrawals); used for
    /// utilisation stats and the MaxPoolSize cap
    TotalDeposits(Address),
    /// token → total principal currently deployed in approved loans
    TotalOutstanding(Address),
    /// token → internally tracked total assets (idle + outstanding) backing
    /// outstanding shares. This is the sole input to share pricing
    /// (`calc_shares_to_mint` / `calc_assets_to_redeem`) and is mutated only
    /// by `deposit`, `redeem`/`withdraw`, and `distribute_yield`. It is
    /// never derived from `token::Client::balance`, so an unsolicited
    /// direct transfer to the pool's address ("donation") cannot move the
    /// share price (#1089).
    TotalManagedAssets(Address),
    /// token → number of active depositors
    DepositorCount(Address),
    /// token → cumulative yield explicitly distributed to the pool
    TotalYieldDistributed(Address),
    ProposedAdmin,
    Version,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PoolStats {
    pub total_deposits: i128,
    pub total_shares: i128,
    pub pool_token_balance: i128,
    pub depositor_count: u32,
    pub total_yield_distributed: i128,
    /// Fraction of tracked principal currently out on loan, in basis points.
    /// Only positive when active loans have reduced pool_balance below
    /// total_deposits.
    pub utilization_bps: u32,
    /// Internally tracked total assets used for share pricing. See
    /// `DataKey::TotalManagedAssets`.
    pub total_managed_assets: i128,
}

#[contract]
pub struct LendingPool;

#[contractimpl]
impl LendingPool {
    const INSTANCE_TTL_THRESHOLD: u32 = 17280;
    const INSTANCE_TTL_BUMP: u32 = 518400;
    /// Threshold (in ledgers) below which the per-lender persistent entries
    /// (`Shares`, `DepositTimestamp`) are re-extended on access.
    const PERSISTENT_TTL_THRESHOLD: u32 = 17280;
    const CURRENT_VERSION: u32 = 3;
    const DEFAULT_WITHDRAWAL_COOLDOWN: u32 = 1_440;
    const SHARE_PRICE_SCALE: i128 = 1_000_000;
    const MAX_WITHDRAWAL_COOLDOWN_LEDGERS: u32 = 17_280 * 30;
    /// Decimals offset applied to both shares and assets before computing
    /// exchange rates: `10^3`. This is the standard ERC4626-style "virtual
    /// shares/assets" mitigation for the classic first-depositor inflation
    /// attack (#1089): it makes the share price prohibitively expensive to
    /// manipulate via a donation, because the attacker's donated assets are
    /// diluted by the offset instead of being able to round a victim's
    /// minted shares down to zero.
    const VIRTUAL_SHARES: i128 = 1_000; // 10^3
    const VIRTUAL_ASSETS: i128 = 1_000; // 10^3

    // ── TTL helpers ───────────────────────────────────────────────────────

    fn bump_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(Self::INSTANCE_TTL_THRESHOLD, Self::INSTANCE_TTL_BUMP);
    }

    /// Extend the TTL of a per-lender persistent entry (`Shares` /
    /// `DepositTimestamp`) to the network's maximum entry TTL.
    ///
    /// Unlike the instance entry, which is touched by almost every call,
    /// these keys are bumped only when their owner transacts — or when
    /// somebody reads their balance. A passive lender who deposits and then
    /// leaves the pool alone would otherwise fall below the old fixed
    /// ~30-day bump, be archived, and be forced through a `RestoreFootprint`
    /// (and its extra fee) before they could withdraw. Extending to
    /// `env.storage().max_ttl()` keeps the position alive for the longest
    /// window the network permits (`max_entry_ttl`), so it can never exceed
    /// the ledger limit (#1140).
    fn bump_persistent_ttl(env: &Env, key: &DataKey) {
        env.storage().persistent().extend_ttl(
            key,
            Self::PERSISTENT_TTL_THRESHOLD,
            env.storage().max_ttl(),
        );
    }

    // ── Storage accessors ─────────────────────────────────────────────────

    fn admin(env: &Env) -> Address {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized")
    }

    fn read_pool_balance(env: &Env, token: &Address) -> i128 {
        TokenClient::new(env, token).balance(&env.current_contract_address())
    }

    fn read_total_outstanding(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalOutstanding(token.clone()))
            .unwrap_or(0)
    }

    /// Internally tracked total assets (idle + outstanding) backing
    /// outstanding shares. This is the *only* input to share pricing.
    ///
    /// Deliberately never derived from `token::Client::balance`: reading the
    /// live balance would let anyone move the share price within a single
    /// ledger by transferring tokens directly to the pool's address,
    /// without going through `deposit`/`redeem` (see #1089, #1380). It is
    /// mutated only by `deposit` (+amount), `redeem`/`withdraw`
    /// (-assets_to_return), and `distribute_yield` (+amount) — never by
    /// `adjust_outstanding`, since moving principal between "idle" and
    /// "outstanding" does not change the total value under management.
    fn total_managed_assets(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalManagedAssets(token.clone()))
            .unwrap_or(0)
    }

    fn set_total_managed_assets(env: &Env, token: &Address, value: i128) {
        env.storage()
            .instance()
            .set(&DataKey::TotalManagedAssets(token.clone()), &value);
    }

    fn total_deposits(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalDeposits(token.clone()))
            .unwrap_or(0)
    }

    fn total_shares(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalShares(token.clone()))
            .unwrap_or(0)
    }

    fn read_shares(env: &Env, provider: &Address, token: &Address) -> i128 {
        let key = DataKey::Shares(provider.clone(), token.clone());
        let shares: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if shares > 0 {
            Self::bump_persistent_ttl(env, &key);
        }
        shares
    }

    fn read_deposit_timestamp(env: &Env, provider: &Address, token: &Address) -> Option<u32> {
        let key = DataKey::DepositTimestamp(provider.clone(), token.clone());
        let deposit_ledger: Option<u32> = env.storage().persistent().get(&key);
        if deposit_ledger.is_some() {
            Self::bump_persistent_ttl(env, &key);
        }
        deposit_ledger
    }

    fn read_depositor_count(env: &Env, token: &Address) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::DepositorCount(token.clone()))
            .unwrap_or(0)
    }

    fn total_yield_distributed(env: &Env, token: &Address) -> i128 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::TotalYieldDistributed(token.clone()))
            .unwrap_or(0)
    }

    fn withdrawal_cooldown(env: &Env) -> u32 {
        Self::bump_instance_ttl(env);
        env.storage()
            .instance()
            .get(&DataKey::WithdrawalCooldown)
            .unwrap_or(Self::DEFAULT_WITHDRAWAL_COOLDOWN)
    }

    fn assert_not_paused(env: &Env) -> Result<(), PoolError> {
        Self::bump_instance_ttl(env);
        let paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);
        if paused {
            return Err(PoolError::ContractPaused);
        }
        Ok(())
    }

    // ── Share / asset math ────────────────────────────────────────────────

    /// LP shares to mint for `amount` of deposited assets.
    ///
    /// Uses the virtual shares/assets offset (`VIRTUAL_SHARES`,
    /// `VIRTUAL_ASSETS`) so that the formula is well-defined (and correctly
    /// gives a 1-for-1 allocation) even when the pool is empty, without a
    /// special-cased first-depositor branch. The offset also means a
    /// donation-inflated `total_managed_assets_before` can no longer round a
    /// victim's minted shares down to zero — see #1089, #1380. Rounds down,
    /// in the pool's favor.
    fn calc_shares_to_mint(
        amount: i128,
        total_managed_assets_before: i128,
        cur_total_shares: i128,
    ) -> i128 {
        let shares_num = cur_total_shares
            .checked_add(Self::VIRTUAL_SHARES)
            .expect("virtual shares overflow");
        let assets_den = total_managed_assets_before
            .checked_add(Self::VIRTUAL_ASSETS)
            .expect("virtual assets overflow");
        let numerator = amount.checked_mul(shares_num).expect("share mint overflow");
        // Floor: minting fewer shares than the exact exchange rate would
        // imply protects existing holders from dilution by rounding in
        // the protocol's favor, matching `money::round_div`'s Floor mode
        // used identically for withdrawal-side redemption below.
        money::round_div(numerator, assets_den, money::RoundingMode::Floor)
            .expect("share mint overflow")
    }

    /// Underlying assets redeemable for `shares` given current pool state.
    ///
    /// Returns `shares * (total_managed_assets + VIRTUAL_ASSETS) /
    /// (total_shares + VIRTUAL_SHARES)`, rounded down, in the pool's favor.
    /// `total_managed_assets` automatically includes any yield realized via
    /// `distribute_yield` since the shares were minted.
    fn calc_assets_to_redeem(
        shares: i128,
        total_managed_assets: i128,
        cur_total_shares: i128,
    ) -> i128 {
        let assets_num = total_managed_assets
            .checked_add(Self::VIRTUAL_ASSETS)
            .expect("virtual assets overflow");
        let shares_den = cur_total_shares
            .checked_add(Self::VIRTUAL_SHARES)
            .expect("virtual shares overflow");
        let numerator = shares
            .checked_mul(assets_num)
            .expect("share redeem overflow");
        // Floor: redeeming slightly fewer assets than the exact exchange
        // rate implies leaves the residual in the pool for remaining
        // depositors rather than paying it out from thin air.
        money::round_div(numerator, shares_den, money::RoundingMode::Floor)
            .expect("share redeem overflow")
    }

    fn assert_withdrawal_cooldown_elapsed(
        env: &Env,
        provider: &Address,
        token: &Address,
    ) -> Result<(), PoolError> {
        let cooldown = Self::withdrawal_cooldown(env);
        if cooldown == 0 {
            return Ok(());
        }

        let Some(deposit_ledger) = Self::read_deposit_timestamp(env, provider, token) else {
            return Ok(());
        };

        let current_ledger = env.ledger().sequence();
        if current_ledger < deposit_ledger.saturating_add(cooldown) {
            return Err(PoolError::WithdrawalCooldownActive);
        }

        Ok(())
    }

    /// Burn `shares` and transfer the proportional underlying assets to
    /// `provider`, returning the number of assets paid out so callers can
    /// emit path-specific events. Emits the ordinary `Withdraw` event;
    /// callers that need a distinct signal (see `emergency_withdraw`) emit it
    /// themselves after this returns.
    fn redeem_shares(
        env: &Env,
        provider: &Address,
        token: &Address,
        shares: i128,
        min_assets_out: i128,
    ) -> Result<i128, PoolError> {
        if shares <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        if min_assets_out < 0 {
            return Err(PoolError::InvalidAmount);
        }

        let cur_shares = Self::read_shares(env, provider, token);
        if cur_shares < shares {
            return Err(PoolError::InsufficientBalance);
        }

        let cur_total_shares = Self::total_shares(env, token);
        // Pricing is derived from internally tracked accounting, never from
        // the live token balance — see `total_managed_assets`.
        let total_managed_before = Self::total_managed_assets(env, token);
        let assets_to_return =
            Self::calc_assets_to_redeem(shares, total_managed_before, cur_total_shares);

        if assets_to_return <= 0 {
            return Err(PoolError::ZeroShares);
        }
        if assets_to_return < min_assets_out {
            return Err(PoolError::MinAssetsNotMet);
        }

        // Liquidity is still checked against the *live* balance: this is a
        // safety upper-bound on how much the pool can actually pay out right
        // now, not a pricing input, so an inflated live balance can only
        // ever relax this check, never tighten it or move the price.
        let idle_balance = Self::read_pool_balance(env, token);
        if assets_to_return > idle_balance {
            return Err(PoolError::InsufficientLiquidity);
        }

        // CEI: update all state (Effects) before the external transfer (Interaction).
        let share_key = DataKey::Shares(provider.clone(), token.clone());
        let deposit_key = DataKey::DepositTimestamp(provider.clone(), token.clone());
        let remaining = cur_shares.checked_sub(shares).expect("share underflow");
        if remaining == 0 {
            env.storage().persistent().remove(&share_key);
            env.storage().persistent().remove(&deposit_key);
            let count = Self::read_depositor_count(env, token);
            env.storage().instance().set(
                &DataKey::DepositorCount(token.clone()),
                &count.saturating_sub(1),
            );
        } else {
            env.storage().persistent().set(&share_key, &remaining);
            Self::bump_persistent_ttl(env, &share_key);
            Self::bump_persistent_ttl(env, &deposit_key);
        }

        let new_total_shares = cur_total_shares
            .checked_sub(shares)
            .expect("total shares underflow");
        env.storage()
            .instance()
            .set(&DataKey::TotalShares(token.clone()), &new_total_shares);

        // Deduct only the proportional deposited principal, not the gross payout (which includes yield).
        // assets_to_return = shares * total_assets / cur_total_shares includes yield; total_deposits
        // tracks only principal, so we must scale by deposits, not assets.
        let total_deposits = Self::total_deposits(env, token);
        let principal_to_deduct = if cur_total_shares == 0 {
            0
        } else {
            shares
                .checked_mul(total_deposits)
                .and_then(|v| v.checked_div(cur_total_shares))
                .expect("principal deduction overflow")
        };
        let new_total_deposits = total_deposits.saturating_sub(principal_to_deduct);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits(token.clone()), &new_total_deposits);

        let new_total_managed = total_managed_before
            .checked_sub(assets_to_return)
            .expect("total managed assets underflow");
        Self::set_total_managed_assets(env, token, new_total_managed);

        // Interaction: external token transfer happens after all state is updated.
        TokenClient::new(env, token).transfer(
            &env.current_contract_address(),
            provider,
            &assets_to_return,
        );

        Self::bump_instance_ttl(env);
        // Emitted before the Withdraw event so existing event-order
        // assumptions (Withdraw/Deposit as the last emitted event) hold.
        price_updated(
            env,
            token.clone(),
            env.ledger().sequence(),
            new_total_managed,
            new_total_shares,
        );
        withdraw(
            env,
            provider.clone(),
            token.clone(),
            assets_to_return,
            shares,
        );
        Ok(assets_to_return)
    }

    // ── Admin / lifecycle ─────────────────────────────────────────────────

    pub fn initialize(env: Env, admin: Address) -> Result<(), PoolError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(PoolError::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(
            &DataKey::WithdrawalCooldown,
            &Self::DEFAULT_WITHDRAWAL_COOLDOWN,
        );
        env.storage()
            .instance()
            .set(&DataKey::Version, &Self::CURRENT_VERSION);
        Self::bump_instance_ttl(&env);
        Ok(())
    }

    pub fn version(env: Env) -> u32 {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::Version).unwrap_or(0)
    }

    pub fn get_admin(env: Env) -> Address {
        Self::admin(&env)
    }

    pub fn get_proposed_admin(env: Env) -> Option<Address> {
        Self::bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::ProposedAdmin)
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
            (old_version, new_version),
        );
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    pub fn set_max_pool_size(env: Env, token: Address, max: i128) -> Result<(), PoolError> {
        Self::admin(&env).require_auth();
        if max < 0 {
            return Err(PoolError::InvalidMaxPoolSize);
        }

        let old_max = Self::get_max_pool_size(env.clone(), token.clone());

        env.storage()
            .instance()
            .set(&DataKey::MaxPoolSize(token.clone()), &max);
        Self::bump_instance_ttl(&env);

        deposit_cap_updated(&env, token, old_max, max);
        Ok(())
    }

    pub fn set_withdrawal_cooldown(env: Env, ledgers: u32) -> Result<(), PoolError> {
        Self::admin(&env).require_auth();
        if ledgers > Self::MAX_WITHDRAWAL_COOLDOWN_LEDGERS {
            return Err(PoolError::CooldownTooLong);
        }

        let old_cooldown = Self::get_withdrawal_cooldown(env.clone());

        env.storage()
            .instance()
            .set(&DataKey::WithdrawalCooldown, &ledgers);
        Self::bump_instance_ttl(&env);

        withdrawal_cooldown_updated(&env, old_cooldown, ledgers);
        Ok(())
    }

    pub fn get_max_pool_size(env: Env, token: Address) -> i128 {
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::MaxPoolSize(token))
            .unwrap_or(0)
    }

    pub fn get_total_deposits(env: Env, token: Address) -> i128 {
        Self::total_deposits(&env, &token)
    }

    pub fn get_total_shares(env: Env, token: Address) -> i128 {
        Self::total_shares(&env, &token)
    }

    pub fn get_depositor_count(env: Env, token: Address) -> u32 {
        Self::read_depositor_count(&env, &token)
    }

    pub fn get_total_yield_distributed(env: Env, token: Address) -> i128 {
        Self::total_yield_distributed(&env, &token)
    }

    pub fn get_withdrawal_cooldown(env: Env) -> u32 {
        Self::withdrawal_cooldown(&env)
    }

    // ── Core pool operations ──────────────────────────────────────────────

    /// Deposit `amount` of `token` and receive LP shares in return.
    ///
    /// Shares are minted proportional to the current exchange rate so that
    /// existing depositors are not diluted.  Any yield already present in the
    /// pool is captured in the share price at the point of deposit, not
    /// credited to the new depositor.
    ///
    /// `min_shares_out` is the caller's slippage bound: if the computed
    /// `shares_to_mint` would be less than `min_shares_out`, the call
    /// reverts with `PoolError::MinSharesNotMet` instead of settling at a
    /// worse price than the caller expected (#1380).
    pub fn deposit(
        env: Env,
        provider: Address,
        token: Address,
        amount: i128,
        min_shares_out: i128,
    ) -> Result<(), PoolError> {
        provider.require_auth();
        Self::assert_not_paused(&env)?;

        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }
        if min_shares_out < 0 {
            return Err(PoolError::InvalidAmount);
        }

        // MaxPoolSize cap uses tracked principal, not pool balance.
        let max: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MaxPoolSize(token.clone()))
            .unwrap_or(0);
        if max > 0 {
            let total = Self::total_deposits(&env, &token);
            if total.checked_add(amount).expect("overflow") > max {
                return Err(PoolError::PoolSizeExceeded);
            }
        }

        // Snapshot pool state *before* the transfer so the share price
        // reflects internally tracked accounting, never the live token
        // balance — see `total_managed_assets`.
        let total_managed_before = Self::total_managed_assets(&env, &token);
        let cur_total_shares = Self::total_shares(&env, &token);

        let shares_to_mint =
            Self::calc_shares_to_mint(amount, total_managed_before, cur_total_shares);
        if shares_to_mint <= 0 {
            return Err(PoolError::ZeroShares);
        }
        if shares_to_mint < min_shares_out {
            return Err(PoolError::MinSharesNotMet);
        }

        TokenClient::new(&env, &token).transfer(
            &provider,
            &env.current_contract_address(),
            &amount,
        );

        // Track new depositors.
        let existing_shares = Self::read_shares(&env, &provider, &token);
        if existing_shares == 0 {
            let count = Self::read_depositor_count(&env, &token);
            env.storage()
                .instance()
                .set(&DataKey::DepositorCount(token.clone()), &(count + 1));
        }

        let new_shares = existing_shares
            .checked_add(shares_to_mint)
            .expect("shares overflow");
        let share_key = DataKey::Shares(provider.clone(), token.clone());
        env.storage().persistent().set(&share_key, &new_shares);
        Self::bump_persistent_ttl(&env, &share_key);
        // Update the cooldown timestamp.  On the first deposit we simply
        // record the current ledger.  On subsequent top-ups we compute a
        // share-weighted average of the existing and new timestamps so that
        // large fresh deposits cannot piggy-back on a stale, already-matured
        // timestamp (prevents the 1-stroop dust-deposit cooldown bypass).
        {
            let deposit_key = DataKey::DepositTimestamp(provider.clone(), token.clone());
            let current_ledger = env.ledger().sequence();
            if existing_shares == 0 {
                env.storage()
                    .persistent()
                    .set(&deposit_key, &current_ledger);
            } else {
                let old_ts =
                    Self::read_deposit_timestamp(&env, &provider, &token).unwrap_or(current_ledger);
                // weighted_ts = (old_ts * existing_shares + current_ledger * new_shares)
                //             / (existing_shares + new_shares)
                let weighted_ts = (old_ts as i128)
                    .checked_mul(existing_shares)
                    .and_then(|a| {
                        (current_ledger as i128)
                            .checked_mul(shares_to_mint)
                            .and_then(|b| a.checked_add(b))
                    })
                    .and_then(|num| num.checked_div(new_shares))
                    .expect("weighted cooldown overflow") as u32;
                env.storage().persistent().set(&deposit_key, &weighted_ts);
            }
            Self::bump_persistent_ttl(&env, &deposit_key);
        }

        let new_total_shares = cur_total_shares
            .checked_add(shares_to_mint)
            .expect("total shares overflow");
        env.storage()
            .instance()
            .set(&DataKey::TotalShares(token.clone()), &new_total_shares);

        let new_total_deposits = Self::total_deposits(&env, &token)
            .checked_add(amount)
            .expect("total deposits overflow");
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits(token.clone()), &new_total_deposits);

        let new_total_managed = total_managed_before
            .checked_add(amount)
            .expect("total managed assets overflow");
        Self::set_total_managed_assets(&env, &token, new_total_managed);

        Self::bump_instance_ttl(&env);
        // Emitted before the Deposit event so existing event-order
        // assumptions (Deposit as the last emitted event) hold.
        price_updated(
            &env,
            token.clone(),
            env.ledger().sequence(),
            new_total_managed,
            new_total_shares,
        );
        deposit(
            &env,
            provider.clone(),
            token.clone(),
            amount,
            shares_to_mint,
        );
        Ok(())
    }

    /// Read-only preview of the shares `deposit` would mint for `amount`,
    /// given the pool's current state. Performs no state change and no
    /// authentication. Callers (e.g. `backend/poolQuoter`) use this to
    /// derive `min_shares_out` off-chain before submitting a bounded
    /// `deposit`.
    pub fn preview_deposit(env: Env, token: Address, amount: i128) -> i128 {
        if amount <= 0 {
            return 0;
        }
        let total_managed = Self::total_managed_assets(&env, &token);
        let cur_total_shares = Self::total_shares(&env, &token);
        Self::calc_shares_to_mint(amount, total_managed, cur_total_shares)
    }

    /// Read-only preview of the assets `redeem`/`withdraw` would return for
    /// `shares`, given the pool's current state. Performs no state change
    /// and no authentication.
    pub fn preview_redeem(env: Env, token: Address, shares: i128) -> i128 {
        if shares <= 0 {
            return 0;
        }
        let cur_total_shares = Self::total_shares(&env, &token);
        if cur_total_shares == 0 {
            return 0;
        }
        let total_managed = Self::total_managed_assets(&env, &token);
        Self::calc_assets_to_redeem(shares, total_managed, cur_total_shares)
    }

    /// Recognize `amount` of `token` already transferred by `from` into the
    /// pool as realized yield: the sole "accrual path" that legitimately
    /// grows `total_managed_assets` (and therefore the share price) without
    /// minting shares. Unlike a bare token transfer to the pool's address,
    /// which is deliberately ignored for pricing, this performs the real
    /// transfer itself and requires `from`'s authorization, so it cannot be
    /// used to move the price at someone else's expense (#1380).
    pub fn distribute_yield(
        env: Env,
        from: Address,
        token: Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        from.require_auth();
        Self::assert_not_paused(&env)?;

        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }

        let total_managed = Self::total_managed_assets(&env, &token);
        let updated = total_managed
            .checked_add(amount)
            .ok_or(PoolError::InvalidAmount)?;
        let total_yield = Self::total_yield_distributed(&env, &token)
            .checked_add(amount)
            .ok_or(PoolError::InvalidAmount)?;
        let total_shares = Self::total_shares(&env, &token);
        let ledger_seq = env.ledger().sequence();

        Self::set_total_managed_assets(&env, &token, updated);
        env.storage()
            .instance()
            .set(&DataKey::TotalYieldDistributed(token.clone()), &total_yield);
        Self::bump_instance_ttl(&env);

        TokenClient::new(&env, &token).transfer(&from, &env.current_contract_address(), &amount);

        yield_distributed(&env, token.clone(), amount);
        price_updated(&env, token, ledger_seq, updated, total_shares);
        Ok(())
    }

    /// Returns `(shares, current_asset_value)` for `provider` in the `token` pool.
    ///
    /// Net yield = `current_asset_value - original_deposit`.  Since original
    /// deposit amounts are not stored per-depositor, callers derive yield by
    /// comparing `current_asset_value` against their own recorded cost basis.
    /// Current asset value includes proportional share of outstanding loans.
    pub fn get_depositor_yield(env: Env, provider: Address, token: Address) -> (i128, i128) {
        let shares = Self::read_shares(&env, &provider, &token);
        if shares == 0 {
            return (0, 0);
        }
        let cur_total_shares = Self::total_shares(&env, &token);
        if cur_total_shares == 0 {
            return (shares, 0);
        }
        let asset_value = Self::calc_assets_to_redeem(
            shares,
            Self::total_managed_assets(&env, &token),
            cur_total_shares,
        );
        (shares, asset_value)
    }

    /// Underlying asset value of `provider`'s LP shares (principal + yield).
    /// Includes proportional share of outstanding loans.
    pub fn get_deposit(env: Env, provider: Address, token: Address) -> i128 {
        let shares = Self::read_shares(&env, &provider, &token);
        if shares == 0 {
            return 0;
        }
        let cur_total_shares = Self::total_shares(&env, &token);
        if cur_total_shares == 0 {
            return 0;
        }
        Self::calc_assets_to_redeem(
            shares,
            Self::total_managed_assets(&env, &token),
            cur_total_shares,
        )
    }

    /// Raw LP share balance for `provider` in the `token` pool.
    pub fn get_shares(env: Env, provider: Address, token: Address) -> i128 {
        Self::read_shares(&env, &provider, &token)
    }

    /// Current LP share price scaled by `SHARE_PRICE_SCALE`.
    /// `1_000_000` means 1.0 underlying asset per share.
    /// Price includes proportional value of outstanding loans and applies
    /// the same virtual shares/assets offset as `deposit`/`redeem`, so this
    /// view is always consistent with actual settlement.
    pub fn get_share_price(env: Env, token: Address) -> i128 {
        let total_shares = Self::total_shares(&env, &token);
        if total_shares <= 0 {
            return Self::SHARE_PRICE_SCALE;
        }

        let assets_num = Self::total_managed_assets(&env, &token)
            .checked_add(Self::VIRTUAL_ASSETS)
            .expect("virtual assets overflow");
        let shares_den = total_shares
            .checked_add(Self::VIRTUAL_SHARES)
            .expect("virtual shares overflow");
        let numerator = assets_num
            .checked_mul(Self::SHARE_PRICE_SCALE)
            .expect("share price overflow");
        money::round_div(numerator, shares_den, money::RoundingMode::Floor)
            .expect("share price overflow")
    }

    /// Burn `shares` LP tokens and receive the proportional underlying assets.
    ///
    /// The redemption value is derived from internally tracked accounting
    /// (`total_managed_assets`), which automatically includes any yield
    /// realized via `distribute_yield` since the shares were minted — no
    /// separate claim step is required.
    ///
    /// `min_assets_out` is the caller's slippage bound: if the computed
    /// `assets_to_return` would be less than `min_assets_out`, the call
    /// reverts with `PoolError::MinAssetsNotMet` instead of settling at a
    /// worse price than the caller expected (#1380).
    pub fn withdraw(
        env: Env,
        provider: Address,
        token: Address,
        shares: i128,
        min_assets_out: i128,
    ) -> Result<(), PoolError> {
        provider.require_auth();
        Self::assert_not_paused(&env)?;
        Self::assert_withdrawal_cooldown_elapsed(&env, &provider, &token)?;
        // Discard the returned asset amount: the normal path signals only via
        // the ordinary `Withdraw` event emitted inside `redeem_shares`.
        Self::redeem_shares(&env, &provider, &token, shares, min_assets_out)?;
        Ok(())
    }

    /// Same as `withdraw` but bypasses the pause flag and cooldown. Still
    /// enforces `min_assets_out`.
    ///
    /// On top of the ordinary `Withdraw` event, this emits a distinct
    /// `EmergencyWithdraw` event so that indexers and monitoring can tell an
    /// emergency exit apart from a regular withdrawal (#1142).
    pub fn emergency_withdraw(
        env: Env,
        provider: Address,
        token: Address,
        shares: i128,
        min_assets_out: i128,
    ) -> Result<(), PoolError> {
        provider.require_auth();
        let assets_returned = Self::redeem_shares(&env, &provider, &token, shares, min_assets_out)?;
        emergency_withdraw(
            &env,
            provider.clone(),
            token.clone(),
            assets_returned,
            shares,
        );
        Ok(())
    }

    // ── Cooldown views ────────────────────────────────────────────────────

    /// Ledger sequence at which the provider may withdraw from `token`.
    ///
    /// Returns 0 when the cooldown is disabled, the provider has no deposit
    /// timestamp, or the cooldown has already elapsed.
    pub fn get_withdrawal_available_at(env: Env, provider: Address, token: Address) -> u32 {
        let cooldown = Self::withdrawal_cooldown(&env);
        if cooldown == 0 {
            return 0;
        }

        let Some(deposit_ledger) = Self::read_deposit_timestamp(&env, &provider, &token) else {
            return 0;
        };

        deposit_ledger.saturating_add(cooldown)
    }

    /// Number of ledgers remaining before the provider may withdraw from `token`.
    ///
    /// Returns 0 when no cooldown is active, the cooldown has already expired,
    /// or the provider has no deposit timestamp.
    pub fn get_withdraw_cooldown_left(env: Env, provider: Address, token: Address) -> u32 {
        let available_at =
            Self::get_withdrawal_available_at(env.clone(), provider.clone(), token.clone());
        if available_at == 0 {
            return 0;
        }

        let current = env.ledger().sequence();
        if current >= available_at {
            return 0;
        }
        available_at - current
    }

    // ── Queries ───────────────────────────────────────────────────────────

    pub fn get_pool_stats(env: Env, token: Address) -> PoolStats {
        let total_deposits = Self::total_deposits(&env, &token);
        let total_shares = Self::total_shares(&env, &token);
        let pool_token_balance = Self::read_pool_balance(&env, &token);
        let total_managed_assets = Self::total_managed_assets(&env, &token);
        let total_outstanding = Self::read_total_outstanding(&env, &token);

        // Utilisation: portion of tracked principal/managed assets currently out on loan.
        let utilization_bps = if total_deposits > 0 {
            // Determine borrowed amount: prefer tracked outstanding, fall back to
            // balance-derived estimate when the loan-manager address is not configured.
            let borrowed = if total_outstanding > 0 {
                total_outstanding
            } else if pool_token_balance < total_deposits {
                total_deposits - pool_token_balance
            } else {
                0
            };

            if borrowed > 0 {
                let denominator = if total_managed_assets > 0 {
                    total_managed_assets
                } else {
                    total_deposits
                };
                let numerator = borrowed
                    .checked_mul(10_000)
                    .expect("utilisation overflow");
                let bps =
                    money::round_div(numerator, denominator, money::RoundingMode::Floor)
                        .expect("utilisation overflow") as u32;
                core::cmp::min(bps, 10_000)
            } else {
                0
            }
        } else {
            0
        };

        PoolStats {
            total_deposits,
            total_shares,
            pool_token_balance,
            depositor_count: Self::read_depositor_count(&env, &token),
            total_yield_distributed: Self::total_yield_distributed(&env, &token),
            utilization_bps,
            total_managed_assets,
        }
    }

    // ── Admin governance ──────────────────────────────────────────────────

    pub fn propose_admin(env: Env, new_admin: Address) {
        let current_admin = Self::admin(&env);
        current_admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::ProposedAdmin, &new_admin);
        Self::bump_instance_ttl(&env);

        admin_proposed(&env, current_admin.clone(), new_admin.clone());
    }

    pub fn accept_admin(env: Env) -> Result<(), PoolError> {
        let previous_admin = Self::admin(&env);
        let proposed_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::ProposedAdmin)
            .ok_or(PoolError::NoProposedAdmin)?;
        proposed_admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::Admin, &proposed_admin);
        env.storage().instance().remove(&DataKey::ProposedAdmin);
        Self::bump_instance_ttl(&env);

        admin_transferred(
            &env,
            previous_admin,
            proposed_admin.clone(),
            Symbol::new(&env, "accept"),
        );
        Ok(())
    }

    pub fn set_admin(env: Env, new_admin: Address) {
        let current_admin = Self::admin(&env);
        current_admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.storage().instance().remove(&DataKey::ProposedAdmin);
        Self::bump_instance_ttl(&env);

        admin_transferred(&env, current_admin, new_admin, Symbol::new(&env, "govern"));
    }

    pub fn pause(env: Env) {
        Self::admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
        Self::bump_instance_ttl(&env);

        pool_paused(&env);
    }

    pub fn unpause(env: Env) {
        Self::admin(&env).require_auth();
        env.storage().instance().set(&DataKey::Paused, &false);
        Self::bump_instance_ttl(&env);

        pool_unpaused(&env);
    }

    pub fn is_paused(env: Env) -> bool {
        Self::bump_instance_ttl(&env);
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub fn get_total_outstanding(env: Env, token: Address) -> i128 {
        Self::read_total_outstanding(&env, &token)
    }

    /// Register (or replace) the LoanManager contract authorized to disburse
    /// pooled liquidity via `disburse_loan`.
    ///
    /// Must be called by the admin.
    pub fn set_loan_manager(env: Env, loan_manager: Address) -> Result<(), PoolError> {
        Self::admin(&env).require_auth();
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

    /// Disburse `amount` of `token` to `borrower`.
    ///
    /// Only the registered LoanManager contract may call this function. The
    /// caller is verified via `loan_manager.require_auth()`: when LoanManager
    /// invokes this cross-contract, its authorization is implicit; any direct
    /// caller cannot forge it on a live network.
    ///
    /// The transfer is executed with the pool's own authorization
    /// (`transfer(pool, borrower, amount)`), so LoanManager must never attempt
    /// `token.transfer(pool, borrower, ...)` itself — that would fail with a
    /// Soroban authorization error since the pool never authorized LoanManager
    /// to spend its tokens.
    ///
    /// Accounting: `TotalOutstanding` grows by `amount` (principal now deployed
    /// in a loan) while `TotalManagedAssets` is unchanged (idle → outstanding
    /// does not change total value under management), so share pricing is
    /// unaffected.
    pub fn disburse_loan(
        env: Env,
        token: Address,
        borrower: Address,
        amount: i128,
    ) -> Result<(), PoolError> {
        let loan_manager: Address = env
            .storage()
            .instance()
            .get(&DataKey::LoanManager)
            .ok_or(PoolError::NotInitialized)?;
        // Only the registered LoanManager may disburse. Panics with an auth
        // error for any other caller.
        loan_manager.require_auth();
        Self::assert_not_paused(&env)?;

        if amount <= 0 {
            return Err(PoolError::InvalidAmount);
        }

        let idle_balance = Self::read_pool_balance(&env, &token);
        if idle_balance < amount {
            return Err(PoolError::InsufficientLiquidity);
        }

        // Track deployed principal for utilization stats. TotalManagedAssets
        // is intentionally untouched (see `total_managed_assets` docs).
        let key = DataKey::TotalOutstanding(token.clone());
        let current = Self::read_total_outstanding(&env, &token);
        let updated = current
            .checked_add(amount)
            .expect("total outstanding overflow");
        env.storage().instance().set(&key, &updated);

        // Interaction: pool authorizes its own outflow.
        TokenClient::new(&env, &token).transfer(
            &env.current_contract_address(),
            &borrower,
            &amount,
        );

        Self::bump_instance_ttl(&env);
        loan_disbursed(&env, token, borrower, amount);
        Ok(())
    }

    pub fn adjust_outstanding(env: Env, token: Address, delta: i128) -> Result<(), PoolError> {
        if let Some(lm) = Self::get_loan_manager(env.clone()) {
            lm.require_auth();
        } else {
            Self::admin(&env).require_auth();
        }

        if delta == 0 {
            return Ok(());
        }

        // #1356: delta must be added, not subtracted — a positive delta means
        // outstanding debt grew (e.g. a new disbursement), a negative delta
        // means it shrank (e.g. a repayment). Subtracting inverted both cases.
        let key = DataKey::TotalOutstanding(token.clone());
        let current = Self::read_total_outstanding(&env, &token);
        let updated = current
            .checked_add(delta)
            .ok_or(PoolError::InvalidAmount)?;
        if updated < 0 {
            return Err(PoolError::InsufficientLiquidity);
        }

        env.storage().instance().set(&key, &updated);
        Self::bump_instance_ttl(&env);
        events::outstanding_adjusted(&env, token, delta, updated);
        Ok(())
    }

    /// Write down `amount` of unrecovered principal loss from managed assets.
    ///
    /// Called by the LoanManager when a default or underwater liquidation
    /// leaves the pool with less recoverable value than the outstanding
    /// principal it had been carrying. This keeps share price aligned with
    /// actual recoverable assets.
    pub fn record_loss(env: Env, token: Address, amount: i128) -> Result<(), PoolError> {
        if let Some(lm) = Self::get_loan_manager(env.clone()) {
            lm.require_auth();
        } else {
            Self::admin(&env).require_auth();
        }

        if amount == 0 {
            return Ok(());
        }
        if amount < 0 {
            return Err(PoolError::InvalidAmount);
        }

        let total_managed = Self::total_managed_assets(&env, &token);
        let updated = total_managed
            .checked_sub(amount)
            .ok_or(PoolError::InvalidAmount)?;
        if updated < 0 {
            return Err(PoolError::InsufficientLiquidity);
        }

        Self::set_total_managed_assets(&env, &token, updated);
        Self::bump_instance_ttl(&env);
        price_updated(
            &env,
            token,
            env.ledger().sequence(),
            updated,
            Self::total_shares(&env, &token),
        );
        Ok(())
    }

    /// Restore previously written-down managed assets when a default is reversed.
    pub fn record_recovery(env: Env, token: Address, amount: i128) -> Result<(), PoolError> {
        if let Some(lm) = Self::get_loan_manager(env.clone()) {
            lm.require_auth();
        } else {
            Self::admin(&env).require_auth();
        }

        if amount == 0 {
            return Ok(());
        }
        if amount < 0 {
            return Err(PoolError::InvalidAmount);
        }

        let total_managed = Self::total_managed_assets(&env, &token);
        let updated = total_managed
            .checked_add(amount)
            .ok_or(PoolError::InvalidAmount)?;
        Self::set_total_managed_assets(&env, &token, updated);
        Self::bump_instance_ttl(&env);
        price_updated(
            &env,
            token,
            env.ledger().sequence(),
            updated,
            Self::total_shares(&env, &token),
        );
        Ok(())
    }

    pub fn pool_balance(env: Env, token: Address) -> i128 {
        Self::read_pool_balance(&env, &token)
    }
}

#[cfg(test)]
mod test;
