# Rug Roulette — Real-Time Solana Market Survival Arena (MagicBlock Ephemeral Rollups)

> **Solana Blitz v11 by MagicBlock** — Theme: **Play the Market (Entertainment Finance)**

**Rug Roulette** turns live Solana long-tail DEX telemetry into a fast-paced, 5-round survival blitz paired with **MagicBlock Ephemeral Rollups** live Devnet Router telemetry and a reference Anchor `#[ephemeral]` program. Players have 15 seconds per live Solana pool to read real AMM liquidity depth and `$2.5k` constant-product price impact while order-flow skew, pool age, and FDV/liquidity stay sealed behind a pre-round SHA-256 commitment — then fire a server-timed call (`LONG GEM`, `CALL RUG TRAP`, or `SMART PASS`) chained into a verifiable commitment receipt.

## Live Demo & Proof
- **Live Arena (`#DEMO`):** https://rug-roulette-magicblock.onrender.com/
- **Live Verifiable `/proof`:** https://rug-roulette-magicblock.onrender.com/proof
- **Live JSON API:** `/api/health`, `/api/telemetry`, `/api/proof`, `/api/leaderboard`

## MagicBlock Stack Integration
1. **Official SDK (`@magicblock-labs/ephemeral-rollups-sdk@0.20.1`):** Connects live via `ConnectionMagicRouter` (`https://devnet-router.magicblock.app`) → `getClosestValidator()` → live regional MagicBlock Ephemeral Rollup validator (`getSlot("confirmed")`), plus exposes canonical `DELEGATION_PROGRAM_ID`, `MAGIC_PROGRAM_ID`, and `MAGIC_CONTEXT_ID` on `/api/proof`.
2. **Reference Anchor Ephemeral Rollup Program ([`programs/rug_roulette/src/lib.rs`](programs/rug_roulette/src/lib.rs)):** Reference (not yet deployed to Devnet) `#[ephemeral]` + `#[delegate]` + authority co-signed `submit_round_action` + `has_one = player` `commit_and_undelegate_accounts` state machine.
3. **Verifiable Commit-Reveal & Server Clock (`src/arena-engine.mjs`, `GET /api/arena/:id/verify`):** Order-flow skew, pool age, and FDV/liquidity are sealed behind a pre-round SHA-256 commitment before the player acts, timed strictly by the server clock, and independently verifiable via `/api/arena/:id/verify`.

## Honest Disclosure (Live vs Simulated)
- **Live & Verified:** MagicBlock Devnet Router (`devnet-router.magicblock.app`) and Solana Devnet Base Layer (`api.devnet.solana.com`) slot/latency probes + live Solana DEX pool market data.
- **1-Click `#DEMO` Mirror:** To guarantee zero-friction judging without requiring a funded Devnet wallet, round actions run in a deterministic Ephemeral Rollup mirror with cryptographic SHA-256 commitment chaining matching `ArenaSession.last_commitment` in `programs/rug_roulette/src/lib.rs`.

## Run Locally & Test
```bash
npm install
npm test
npm start
```
