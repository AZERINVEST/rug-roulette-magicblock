# Rug Roulette — Real-Time Solana Market Survival Arena (MagicBlock Ephemeral Rollups)

> **Solana Blitz v11 by MagicBlock** — Theme: **Play the Market (Entertainment Finance)**

**Rug Roulette** turns live Solana long-tail DEX telemetry into a fast-paced, 5-round survival blitz powered by **MagicBlock Ephemeral Rollups**. Players have 15 seconds per live Solana pool to read real AMM liquidity depth, `$2.5k` constant-product price impact, 24h buy/sell skew, and pool age — then fire a sub-50ms gasless call (`LONG GEM`, `CALL RUG TRAP`, or `SMART PASS`) chained into a deterministic SHA-256 session commitment.

## Live Demo & Proof
- **Live Arena (`#DEMO`):** https://rug-roulette-magicblock.onrender.com/
- **Live Verifiable `/proof`:** https://rug-roulette-magicblock.onrender.com/proof
- **Live JSON API:** `/api/health`, `/api/telemetry`, `/api/proof`, `/api/leaderboard`

## MagicBlock Stack Integration
1. **Official SDK (`@magicblock-labs/ephemeral-rollups-sdk`):** Connects live to `ConnectionMagicRouter` (`https://devnet-router.magicblock.app`) and exposes canonical `DELEGATION_PROGRAM_ID`, `MAGIC_PROGRAM_ID`, and `MAGIC_CONTEXT_ID` on `/api/proof`.
2. **Anchor Ephemeral Rollup Program ([`programs/rug_roulette/src/lib.rs`](programs/rug_roulette/src/lib.rs)):** Complete `#[ephemeral]` + `#[delegate]` + `commit_and_undelegate_accounts` state machine for delegating an `ArenaSession` PDA to MagicBlock ER, executing gasless round ticks, and committing the final 32-byte `last_commitment` back to Solana Base Layer.
3. **Live Solana Market Feed (`src/market-feed.mjs`):** Pulls real-time Solana trending & new DEX pools via GeckoTerminal v2 with spoofed-pool filtering and graceful fallback labeling.

## Honest Disclosure (Live vs Simulated)
- **Live & Verified:** MagicBlock Devnet Router (`devnet-router.magicblock.app`) and Solana Devnet Base Layer (`api.devnet.solana.com`) slot/latency probes + live Solana DEX pool market data.
- **1-Click `#DEMO` Mirror:** To guarantee zero-friction judging without requiring a funded Devnet wallet, round actions run in a deterministic Ephemeral Rollup mirror with cryptographic SHA-256 commitment chaining matching `ArenaSession.last_commitment` in `programs/rug_roulette/src/lib.rs`.

## Run Locally & Test
```bash
npm install
npm test
npm start
```
