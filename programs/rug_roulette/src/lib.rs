use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::commit_and_undelegate_accounts;

declare_id!("RugR1tteER111111111111111111111111111111111");

/// Canonical protocol-owned Arena Oracle signer (prevents players from passing a
/// self-generated keypair as `authority` during `initialize_session`).
pub const ARENA_ORACLE_AUTHORITY: Pubkey = pubkey!("11111111111111111111111111111111");

pub const SESSION_SEED: &[u8] = b"arena_session";

#[ephemeral]
#[program]
pub mod rug_roulette {
    use super::*;

    /// Initializes a one-time 5-round Rug Roulette session PDA on Solana Base Layer.
    /// Co-signed by `authority` (the arena oracle) and fixes `STARTING_BANKROLL_USDC = 10_000`
    /// so a player cannot choose their own authority key or mint arbitrary bankroll.
    pub fn initialize_session(
        ctx: Context<InitializeSession>,
        session_id: u64,
    ) -> Result<()> {
        let session = &mut ctx.accounts.session;
        session.player = ctx.accounts.player.key();
        session.authority = ctx.accounts.authority.key();
        session.session_id = session_id;
        session.bankroll_usdc = 10_000;
        session.round = 0;
        session.streak = 0;
        session.correct_calls = 0;
        session.settled = false;
        session.last_commitment = [0u8; 32];
        Ok(())
    }

    /// Delegates the ArenaSession PDA to the MagicBlock Ephemeral Rollup validator.
    pub fn delegate_session(ctx: Context<DelegateSession>, session_id: u64) -> Result<()> {
        ctx.accounts.delegate_pda(
            &ctx.accounts.player,
            &[SESSION_SEED, ctx.accounts.player.key().as_ref(), &session_id.to_le_bytes()],
            DelegateConfig::default(),
        )?;
        Ok(())
    }

    /// Executes a gasless round call inside the Ephemeral Rollup.
    /// Requires BOTH `player` AND the session's `authority` (arena oracle) to co-sign,
    /// preventing players from forging arbitrary `delta_usdc` or `won` outcomes.
    /// `action`: 0 = PASS, 1 = LONG_GEM, 2 = CALL_RUG, 3 = TIMEOUT
    pub fn submit_round_action(
        ctx: Context<SubmitRoundAction>,
        action: u8,
        delta_usdc: i64,
        won: bool,
        round_commitment: [u8; 32],
    ) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(!session.settled, ArenaError::SessionAlreadySettled);
        require!(session.round < 5, ArenaError::MaxRoundsReached);
        require!(action <= 3, ArenaError::InvalidAction);

        let next_bankroll = if delta_usdc >= 0 {
            session.bankroll_usdc.saturating_add(delta_usdc as u64)
        } else {
            session.bankroll_usdc.saturating_sub(delta_usdc.unsigned_abs())
        };

        session.bankroll_usdc = next_bankroll;
        session.round = session.round.saturating_add(1);
        if won {
            session.streak = session.streak.saturating_add(1);
            session.correct_calls = session.correct_calls.saturating_add(1);
        } else {
            session.streak = 0;
        }
        session.last_commitment = round_commitment;
        Ok(())
    }

    /// Commits the final Ephemeral Rollup state and undelegates back to Solana Base Layer.
    /// Restricted strictly to `session.player` via `has_one = player`.
    pub fn commit_session(ctx: Context<CommitSession>) -> Result<()> {
        let session = &mut ctx.accounts.session;
        require!(!session.settled, ArenaError::SessionAlreadySettled);
        session.settled = true;
        commit_and_undelegate_accounts(
            &ctx.accounts.player,
            vec![&ctx.accounts.session.to_account_info()],
            &ctx.accounts.magic_context,
            &ctx.accounts.magic_program,
        )?;
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(session_id: u64)]
pub struct InitializeSession<'info> {
    #[account(
        init,
        payer = player,
        space = 8 + ArenaSession::INIT_SPACE,
        seeds = [SESSION_SEED, player.key().as_ref(), &session_id.to_le_bytes()],
        bump
    )]
    pub session: Account<'info, ArenaSession>,
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(address = ARENA_ORACLE_AUTHORITY)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(session_id: u64)]
pub struct DelegateSession<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    /// CHECK: PDA owned by this program and delegated to MagicBlock ER
    #[account(
        mut,
        del,
        seeds = [SESSION_SEED, player.key().as_ref(), &session_id.to_le_bytes()],
        bump
    )]
    pub pda: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct SubmitRoundAction<'info> {
    #[account(mut, has_one = player, has_one = authority)]
    pub session: Account<'info, ArenaSession>,
    pub player: Signer<'info>,
    pub authority: Signer<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct CommitSession<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, has_one = player)]
    pub session: Account<'info, ArenaSession>,
}

#[account]
#[derive(InitSpace)]
pub struct ArenaSession {
    pub player: Pubkey,
    pub authority: Pubkey,
    pub session_id: u64,
    pub bankroll_usdc: u64,
    pub round: u8,
    pub streak: u8,
    pub correct_calls: u8,
    pub settled: bool,
    pub last_commitment: [u8; 32],
}

#[error_code]
pub enum ArenaError {
    #[msg("Arena session is already settled on Base Layer.")]
    SessionAlreadySettled,
    #[msg("All 5 Blitz rounds are already completed.")]
    MaxRoundsReached,
    #[msg("Action must be 0 (PASS), 1 (LONG_GEM), 2 (CALL_RUG), or 3 (TIMEOUT).")]
    InvalidAction,
}
