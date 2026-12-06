//! Foresight — a binary prediction market with a built-in market maker.
//!
//! How it works, in plain terms:
//! * Anyone can open a market on a yes/no question by locking in an end time.
//! * One unit of collateral always backs one "complete set": 1 YES share +
//!   1 NO share. Sets can be minted or redeemed at any time before the
//!   deadline, so the vault is never undercollateralised.
//! * A constant-product pool holds YES and NO inventory and quotes both
//!   sides around the clock. Buying YES is just: mint a set, sell the NO
//!   leg into the pool (or swap directly if you already hold shares).
//! * After the end time the market authority resolves the market, and
//!   winning shares redeem 1:1 for collateral. Losing shares are worth 0.
//!
//! The implied price of YES is `reserve_no / (reserve_yes + reserve_no)`
//! read straight from the pool accounts.

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    sysvar::Sysvar,
};
use spl_token::state::Account as TokenAccount;

pub const STATE_OPEN: u8 = 0;
pub const STATE_RESOLVED: u8 = 1;
pub const OUTCOME_YES: u8 = 1;
pub const OUTCOME_NO: u8 = 2;
pub const SIDE_SELL_YES: u8 = 0;
pub const SIDE_SELL_NO: u8 = 1;
pub const FEE_BPS: u16 = 100; // 1% of every swap stays in the pool
pub const MAX_QUESTION_LEN: usize = 160;
/// 7 pubkeys (224) + market_id/end_time (16) + state/outcome/fee/bump (5)
/// + borsh string header (4) + question (160) = 409, rounded up.
pub const MARKET_SPACE: usize = 416;

#[derive(BorshSerialize, BorshDeserialize, Debug, Clone)]
pub struct Market {
    pub authority: Pubkey,
    pub market_id: u64,
    pub collateral_mint: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub vault: Pubkey,
    pub pool_yes: Pubkey,
    pub pool_no: Pubkey,
    pub end_time: i64,
    pub state: u8,
    pub outcome: u8,
    pub fee_bps: u16,
    pub bump: u8,
    pub question: String,
}

#[derive(BorshSerialize, BorshDeserialize, Debug)]
pub enum MarketInstruction {
    /// Accounts: authority(signer), market, collateral_mint, yes_mint,
    /// no_mint, vault, pool_yes, pool_no, token_program, system_program, rent
    CreateMarket {
        market_id: u64,
        question: String,
        end_time: i64,
    },
    /// Authority funds the pool: locks `amount` collateral in the vault and
    /// mints `amount` YES + `amount` NO into the pool accounts.
    /// Accounts: authority(signer), market, authority_collateral, vault,
    /// yes_mint, no_mint, pool_yes, pool_no, token_program
    SeedLiquidity { amount: u64 },
    /// Accounts: user(signer), market, user_collateral, vault, yes_mint,
    /// no_mint, user_yes, user_no, token_program
    MintSet { amount: u64 },
    /// Accounts: user(signer), market, user_yes, user_no, yes_mint,
    /// no_mint, vault, user_collateral, token_program
    RedeemSet { amount: u64 },
    /// side 0: give YES, receive NO. side 1: give NO, receive YES.
    /// Accounts: user(signer), market, user_yes, user_no, pool_yes,
    /// pool_no, token_program
    Swap {
        side: u8,
        amount_in: u64,
        min_out: u64,
    },
    /// Accounts: authority(signer), market
    Resolve { outcome: u8 },
    /// Burns every winning share the caller holds and pays 1:1 collateral.
    /// Accounts: user(signer), market, user_yes, user_no, yes_mint,
    /// no_mint, vault, user_collateral, token_program
    Claim,
}

#[derive(Debug)]
pub enum MarketError {
    MarketClosed = 6000,
    MarketNotResolved,
    AlreadyResolved,
    NotAuthority,
    BadOutcome,
    BadSide,
    ZeroAmount,
    Slippage,
    PoolTooSmall,
    QuestionTooLong,
    EndTimeInPast,
    NothingToClaim,
    AccountMismatch,
}

impl From<MarketError> for ProgramError {
    fn from(e: MarketError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

fn err<T>(e: MarketError) -> Result<T, ProgramError> {
    Err(e.into())
}

/// Constant-product quote with the fee taken on the way in.
/// Returns how many shares leave the pool, or None if the trade is empty.
pub fn quote_out(reserve_in: u64, reserve_out: u64, amount_in: u64, fee_bps: u16) -> Option<u64> {
    if reserve_in == 0 || reserve_out == 0 || amount_in == 0 {
        return None;
    }
    let eff_in = (amount_in as u128) * (10_000u128 - fee_bps as u128) / 10_000u128;
    if eff_in == 0 {
        return None;
    }
    let k = (reserve_in as u128) * (reserve_out as u128);
    let new_in = (reserve_in as u128) + eff_in;
    // ceil division keeps the pool whole: it never pays out a fraction extra
    let new_out = (k + new_in - 1) / new_in;
    let out = (reserve_out as u128).checked_sub(new_out)?;
    if out == 0 || out >= reserve_out as u128 {
        return None;
    }
    Some(out as u64)
}

pub fn market_seeds<'a>(authority: &'a Pubkey, market_id: &'a [u8; 8]) -> [&'a [u8]; 3] {
    [b"market", authority.as_ref(), market_id]
}

fn pda_signer_seeds<'a>(
    authority: &'a Pubkey,
    market_id: &'a [u8; 8],
    bump: &'a [u8; 1],
) -> [&'a [u8]; 4] {
    [b"market", authority.as_ref(), market_id, bump]
}

fn load_market(account: &AccountInfo) -> Result<Market, ProgramError> {
    let data = account.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    Market::deserialize(&mut slice).map_err(|_| ProgramError::InvalidAccountData)
}

fn save_market(account: &AccountInfo, market: &Market) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    let bytes = borsh::to_vec(market)?;
    data[..bytes.len()].copy_from_slice(&bytes);
    Ok(())
}

fn token_amount(account: &AccountInfo) -> Result<u64, ProgramError> {
    let acc = TokenAccount::unpack(&account.try_borrow_data()?)?;
    Ok(acc.amount)
}

fn check_token_account(
    account: &AccountInfo,
    mint: &Pubkey,
    owner: &Pubkey,
) -> Result<(), ProgramError> {
    let acc = TokenAccount::unpack(&account.try_borrow_data()?)?;
    if &acc.mint != mint || &acc.owner != owner {
        return err(MarketError::AccountMismatch);
    }
    Ok(())
}

fn create_pda_account<'a>(
    payer: &AccountInfo<'a>,
    account: &AccountInfo<'a>,
    space: usize,
    owner: &Pubkey,
    seeds: &[&[u8]],
    system_program: &AccountInfo<'a>,
) -> ProgramResult {
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(space);
    invoke_signed(
        &system_instruction::create_account(payer.key, account.key, lamports, space as u64, owner),
        &[payer.clone(), account.clone(), system_program.clone()],
        &[seeds],
    )
}

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    input: &[u8],
) -> ProgramResult {
    let ix = MarketInstruction::try_from_slice(input)
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    match ix {
        MarketInstruction::CreateMarket {
            market_id,
            question,
            end_time,
        } => create_market(program_id, accounts, market_id, question, end_time),
        MarketInstruction::SeedLiquidity { amount } => seed_liquidity(program_id, accounts, amount),
        MarketInstruction::MintSet { amount } => mint_set(program_id, accounts, amount),
        MarketInstruction::RedeemSet { amount } => redeem_set(program_id, accounts, amount),
        MarketInstruction::Swap {
            side,
            amount_in,
            min_out,
        } => swap(program_id, accounts, side, amount_in, min_out),
        MarketInstruction::Resolve { outcome } => resolve(program_id, accounts, outcome),
        MarketInstruction::Claim => claim(program_id, accounts),
    }
}

fn create_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_id: u64,
    question: String,
    end_time: i64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let authority = next_account_info(iter)?;
    let market_ai = next_account_info(iter)?;
    let collateral_mint = next_account_info(iter)?;
    let yes_mint = next_account_info(iter)?;
    let no_mint = next_account_info(iter)?;
    let vault = next_account_info(iter)?;
    let pool_yes = next_account_info(iter)?;
    let pool_no = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let rent_ai = next_account_info(iter)?;

    if !authority.is_signer {
        return err(MarketError::NotAuthority);
    }
    if question.len() > MAX_QUESTION_LEN {
        return err(MarketError::QuestionTooLong);
    }
    let now = Clock::get()?.unix_timestamp;
    if end_time <= now {
        return err(MarketError::EndTimeInPast);
    }

    let id_bytes = market_id.to_le_bytes();
    let (market_key, bump) = Pubkey::find_program_address(
        &market_seeds(authority.key, &id_bytes),
        program_id,
    );
    if market_key != *market_ai.key {
        return err(MarketError::AccountMismatch);
    }
    let bump_arr = [bump];
    let signer = pda_signer_seeds(authority.key, &id_bytes, &bump_arr);

    create_pda_account(
        authority,
        market_ai,
        MARKET_SPACE,
        program_id,
        &signer,
        system_program,
    )?;

    // Share tokens use the same decimals as the collateral so 1 share is
    // always exactly 1 unit of collateral at resolution.
    let collateral = spl_token::state::Mint::unpack(&collateral_mint.try_borrow_data()?)?;
    let decimals = collateral.decimals;

    for (mint_ai, seed) in [(yes_mint, b"yes".as_slice()), (no_mint, b"no".as_slice())] {
        let (mint_key, mint_bump) =
            Pubkey::find_program_address(&[seed, market_ai.key.as_ref()], program_id);
        if mint_key != *mint_ai.key {
            return err(MarketError::AccountMismatch);
        }
        let mint_bump_arr = [mint_bump];
        let mint_seeds: [&[u8]; 3] = [seed, market_ai.key.as_ref(), &mint_bump_arr];
        create_pda_account(
            authority,
            mint_ai,
            spl_token::state::Mint::LEN,
            &spl_token::id(),
            &mint_seeds,
            system_program,
        )?;
        invoke(
            &spl_token::instruction::initialize_mint(
                &spl_token::id(),
                mint_ai.key,
                market_ai.key,
                None,
                decimals,
            )?,
            &[mint_ai.clone(), rent_ai.clone()],
        )?;
    }

    for (acct_ai, mint_ai, seed) in [
        (vault, collateral_mint, b"vault".as_slice()),
        (pool_yes, yes_mint, b"pool_yes".as_slice()),
        (pool_no, no_mint, b"pool_no".as_slice()),
    ] {
        let (acct_key, acct_bump) =
            Pubkey::find_program_address(&[seed, market_ai.key.as_ref()], program_id);
        if acct_key != *acct_ai.key {
            return err(MarketError::AccountMismatch);
        }
        let acct_bump_arr = [acct_bump];
        let acct_seeds: [&[u8]; 3] = [seed, market_ai.key.as_ref(), &acct_bump_arr];
        create_pda_account(
            authority,
            acct_ai,
            spl_token::state::Account::LEN,
            &spl_token::id(),
            &acct_seeds,
            system_program,
        )?;
        invoke(
            &spl_token::instruction::initialize_account(
                &spl_token::id(),
                acct_ai.key,
                mint_ai.key,
                market_ai.key,
            )?,
            &[
                acct_ai.clone(),
                mint_ai.clone(),
                market_ai.clone(),
                rent_ai.clone(),
            ],
        )?;
    }

    let market = Market {
        authority: *authority.key,
        market_id,
        collateral_mint: *collateral_mint.key,
        yes_mint: *yes_mint.key,
        no_mint: *no_mint.key,
        vault: *vault.key,
        pool_yes: *pool_yes.key,
        pool_no: *pool_no.key,
        end_time,
        state: STATE_OPEN,
        outcome: 0,
        fee_bps: FEE_BPS,
        bump,
        question,
    };
    save_market(market_ai, &market)?;
    msg!("market created: {}", market_ai.key);
    Ok(())
}

fn require_open_trading(market: &Market) -> ProgramResult {
    if market.state != STATE_OPEN {
        return err(MarketError::MarketClosed);
    }
    if Clock::get()?.unix_timestamp >= market.end_time {
        return err(MarketError::MarketClosed);
    }
    Ok(())
}

fn market_signer<'a>(market: &'a Market, id_bytes: &'a [u8; 8], bump_arr: &'a [u8; 1]) -> [&'a [u8]; 4] {
    pda_signer_seeds(&market.authority, id_bytes, bump_arr)
}

fn seed_liquidity(program_id: &Pubkey, accounts: &[AccountInfo], amount: u64) -> ProgramResult {
    let iter = &mut accounts.iter();
    let authority = next_account_info(iter)?;
    let market_ai = next_account_info(iter)?;
    let authority_collateral = next_account_info(iter)?;
    let vault = next_account_info(iter)?;
    let yes_mint = next_account_info(iter)?;
    let no_mint = next_account_info(iter)?;
    let pool_yes = next_account_info(iter)?;
    let pool_no = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;

    let market = load_market(market_ai)?;
    if market_ai.owner != program_id || !authority.is_signer || market.authority != *authority.key {
        return err(MarketError::NotAuthority);
    }
    require_open_trading(&market)?;
    if amount == 0 {
        return err(MarketError::ZeroAmount);
    }
    if *vault.key != market.vault || *yes_mint.key != market.yes_mint || *no_mint.key != market.no_mint
        || *pool_yes.key != market.pool_yes || *pool_no.key != market.pool_no
    {
        return err(MarketError::AccountMismatch);
    }
    check_token_account(authority_collateral, &market.collateral_mint, authority.key)?;

    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            authority_collateral.key,
            vault.key,
            authority.key,
            &[],
            amount,
        )?,
        &[authority_collateral.clone(), vault.clone(), authority.clone()],
    )?;

    let id_bytes = market.market_id.to_le_bytes();
    let bump_arr = [market.bump];
    let signer = market_signer(&market, &id_bytes, &bump_arr);
    for (mint_ai, pool_ai) in [(yes_mint, pool_yes), (no_mint, pool_no)] {
        invoke_signed(
            &spl_token::instruction::mint_to(
                &spl_token::id(),
                mint_ai.key,
                pool_ai.key,
                market_ai.key,
                &[],
                amount,
            )?,
            &[mint_ai.clone(), pool_ai.clone(), market_ai.clone()],
            &[&signer],
        )?;
    }
    msg!("liquidity seeded: {}", amount);
    Ok(())
}

fn mint_set(program_id: &Pubkey, accounts: &[AccountInfo], amount: u64) -> ProgramResult {
    let iter = &mut accounts.iter();
    let user = next_account_info(iter)?;
    let market_ai = next_account_info(iter)?;
    let user_collateral = next_account_info(iter)?;
    let vault = next_account_info(iter)?;
    let yes_mint = next_account_info(iter)?;
    let no_mint = next_account_info(iter)?;
    let user_yes = next_account_info(iter)?;
    let user_no = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;

    let market = load_market(market_ai)?;
    if market_ai.owner != program_id || !user.is_signer {
        return err(MarketError::NotAuthority);
    }
    require_open_trading(&market)?;
    if amount == 0 {
        return err(MarketError::ZeroAmount);
    }
    if *vault.key != market.vault || *yes_mint.key != market.yes_mint || *no_mint.key != market.no_mint {
        return err(MarketError::AccountMismatch);
    }
    check_token_account(user_collateral, &market.collateral_mint, user.key)?;
    check_token_account(user_yes, &market.yes_mint, user.key)?;
    check_token_account(user_no, &market.no_mint, user.key)?;

    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            user_collateral.key,
            vault.key,
            user.key,
            &[],
            amount,
        )?,
        &[user_collateral.clone(), vault.clone(), user.clone()],
    )?;

    let id_bytes = market.market_id.to_le_bytes();
    let bump_arr = [market.bump];
    let signer = market_signer(&market, &id_bytes, &bump_arr);
    for (mint_ai, dest) in [(yes_mint, user_yes), (no_mint, user_no)] {
        invoke_signed(
            &spl_token::instruction::mint_to(
                &spl_token::id(),
                mint_ai.key,
                dest.key,
                market_ai.key,
                &[],
                amount,
            )?,
            &[mint_ai.clone(), dest.clone(), market_ai.clone()],
            &[&signer],
        )?;
    }
    Ok(())
}

fn redeem_set(program_id: &Pubkey, accounts: &[AccountInfo], amount: u64) -> ProgramResult {
    let iter = &mut accounts.iter();
    let user = next_account_info(iter)?;
    let market_ai = next_account_info(iter)?;
    let user_yes = next_account_info(iter)?;
    let user_no = next_account_info(iter)?;
    let yes_mint = next_account_info(iter)?;
    let no_mint = next_account_info(iter)?;
    let vault = next_account_info(iter)?;
    let user_collateral = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;

    let market = load_market(market_ai)?;
    if market_ai.owner != program_id || !user.is_signer {
        return err(MarketError::NotAuthority);
    }
    require_open_trading(&market)?;
    if amount == 0 {
        return err(MarketError::ZeroAmount);
    }
    if *vault.key != market.vault || *yes_mint.key != market.yes_mint || *no_mint.key != market.no_mint {
        return err(MarketError::AccountMismatch);
    }
    check_token_account(user_yes, &market.yes_mint, user.key)?;
    check_token_account(user_no, &market.no_mint, user.key)?;
    check_token_account(user_collateral, &market.collateral_mint, user.key)?;

    for (mint_ai, src) in [(yes_mint, user_yes), (no_mint, user_no)] {
        invoke(
            &spl_token::instruction::burn(
                &spl_token::id(),
                src.key,
                mint_ai.key,
                user.key,
                &[],
                amount,
            )?,
            &[src.clone(), mint_ai.clone(), user.clone()],
        )?;
    }

    let id_bytes = market.market_id.to_le_bytes();
    let bump_arr = [market.bump];
    let signer = market_signer(&market, &id_bytes, &bump_arr);
    invoke_signed(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            vault.key,
            user_collateral.key,
            market_ai.key,
            &[],
            amount,
        )?,
        &[vault.clone(), user_collateral.clone(), market_ai.clone()],
        &[&signer],
    )?;
    Ok(())
}

fn swap(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    side: u8,
    amount_in: u64,
    min_out: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let user = next_account_info(iter)?;
    let market_ai = next_account_info(iter)?;
    let user_yes = next_account_info(iter)?;
    let user_no = next_account_info(iter)?;
    let pool_yes = next_account_info(iter)?;
    let pool_no = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;

    let market = load_market(market_ai)?;
    if market_ai.owner != program_id || !user.is_signer {
        return err(MarketError::NotAuthority);
    }
    require_open_trading(&market)?;
    if amount_in == 0 {
        return err(MarketError::ZeroAmount);
    }
    if *pool_yes.key != market.pool_yes || *pool_no.key != market.pool_no {
        return err(MarketError::AccountMismatch);
    }
    check_token_account(user_yes, &market.yes_mint, user.key)?;
    check_token_account(user_no, &market.no_mint, user.key)?;

    let reserve_yes = token_amount(pool_yes)?;
    let reserve_no = token_amount(pool_no)?;
    let (reserve_in, reserve_out, src, dst, pool_in, pool_out) = match side {
        SIDE_SELL_YES => (reserve_yes, reserve_no, user_yes, user_no, pool_yes, pool_no),
        SIDE_SELL_NO => (reserve_no, reserve_yes, user_no, user_yes, pool_no, pool_yes),
        _ => return err(MarketError::BadSide),
    };
    let out = quote_out(reserve_in, reserve_out, amount_in, market.fee_bps)
        .ok_or(ProgramError::from(MarketError::PoolTooSmall))?;
    if out < min_out {
        return err(MarketError::Slippage);
    }

    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            src.key,
            pool_in.key,
            user.key,
            &[],
            amount_in,
        )?,
        &[src.clone(), pool_in.clone(), user.clone()],
    )?;

    let id_bytes = market.market_id.to_le_bytes();
    let bump_arr = [market.bump];
    let signer = market_signer(&market, &id_bytes, &bump_arr);
    invoke_signed(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            pool_out.key,
            dst.key,
            market_ai.key,
            &[],
            out,
        )?,
        &[pool_out.clone(), dst.clone(), market_ai.clone()],
        &[&signer],
    )?;
    msg!("swap side={} in={} out={}", side, amount_in, out);
    Ok(())
}

fn resolve(program_id: &Pubkey, accounts: &[AccountInfo], outcome: u8) -> ProgramResult {
    let iter = &mut accounts.iter();
    let authority = next_account_info(iter)?;
    let market_ai = next_account_info(iter)?;

    let mut market = load_market(market_ai)?;
    if market_ai.owner != program_id || !authority.is_signer || market.authority != *authority.key {
        return err(MarketError::NotAuthority);
    }
    if market.state != STATE_OPEN {
        return err(MarketError::AlreadyResolved);
    }
    if outcome != OUTCOME_YES && outcome != OUTCOME_NO {
        return err(MarketError::BadOutcome);
    }
    if Clock::get()?.unix_timestamp < market.end_time {
        return err(MarketError::MarketClosed);
    }
    market.state = STATE_RESOLVED;
    market.outcome = outcome;
    save_market(market_ai, &market)?;
    msg!("market resolved: outcome={}", outcome);
    Ok(())
}

fn claim(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let user = next_account_info(iter)?;
    let market_ai = next_account_info(iter)?;
    let user_yes = next_account_info(iter)?;
    let user_no = next_account_info(iter)?;
    let yes_mint = next_account_info(iter)?;
    let no_mint = next_account_info(iter)?;
    let vault = next_account_info(iter)?;
    let user_collateral = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;

    let market = load_market(market_ai)?;
    if market_ai.owner != program_id || !user.is_signer {
        return err(MarketError::NotAuthority);
    }
    if market.state != STATE_RESOLVED {
        return err(MarketError::MarketNotResolved);
    }
    if *vault.key != market.vault || *yes_mint.key != market.yes_mint || *no_mint.key != market.no_mint {
        return err(MarketError::AccountMismatch);
    }
    check_token_account(user_collateral, &market.collateral_mint, user.key)?;

    let (win_acct, win_mint) = if market.outcome == OUTCOME_YES {
        (user_yes, yes_mint)
    } else {
        (user_no, no_mint)
    };
    check_token_account(win_acct, win_mint.key, user.key)?;
    let amount = token_amount(win_acct)?;
    if amount == 0 {
        return err(MarketError::NothingToClaim);
    }

    invoke(
        &spl_token::instruction::burn(
            &spl_token::id(),
            win_acct.key,
            win_mint.key,
            user.key,
            &[],
            amount,
        )?,
        &[win_acct.clone(), win_mint.clone(), user.clone()],
    )?;

    let id_bytes = market.market_id.to_le_bytes();
    let bump_arr = [market.bump];
    let signer = market_signer(&market, &id_bytes, &bump_arr);
    invoke_signed(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            vault.key,
            user_collateral.key,
            market_ai.key,
            &[],
            amount,
        )?,
        &[vault.clone(), user_collateral.clone(), market_ai.clone()],
        &[&signer],
    )?;
    msg!("claimed {}", amount);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_balanced_pool() {
        // 1000/1000 pool, sell 1000 with 1% fee -> eff 990,
        // out = 1000 - ceil(1_000_000 / 1990) = 1000 - 503 = 497
        assert_eq!(quote_out(1000, 1000, 1000, 100), Some(497));
    }

    #[test]
    fn quote_no_fee_is_plain_cpmm() {
        // sell 100 into 1000/1000 at zero fee -> out = 1000 - ceil(1e6/1100) = 1000-910 = 90
        assert_eq!(quote_out(1000, 1000, 100, 0), Some(90));
        // and the same trade with the 1% fee pays strictly less at size
        assert_eq!(quote_out(1000, 1000, 1000, 0), Some(500));
    }

    #[test]
    fn quote_rejects_empty() {
        assert_eq!(quote_out(0, 1000, 100, 100), None);
        assert_eq!(quote_out(1000, 0, 100, 100), None);
        assert_eq!(quote_out(1000, 1000, 0, 100), None);
    }

    #[test]
    fn quote_never_drains_pool() {
        let out = quote_out(1000, 1000, 10_000_000, 100).unwrap();
        assert!(out < 1000);
    }

    #[test]
    fn quote_price_moves_with_flow() {
        // selling YES pushes YES price down: a second equal trade gets less NO
        let first = quote_out(1000, 1000, 100, 100).unwrap();
        let second = quote_out(1000 + 100, 1000 - first, 100, 100).unwrap();
        assert!(second < first);
    }
}
