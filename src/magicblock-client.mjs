import crypto from "node:crypto";
import { Connection } from "@solana/web3.js";
import { ConnectionMagicRouter } from "@magicblock-labs/ephemeral-rollups-sdk";

export const MAGIC_ROUTER_HTTP =
  process.env.MAGICBLOCK_ROUTER_RPC || "https://devnet-router.magicblock.app";
export const MAGIC_ROUTER_WS =
  process.env.MAGICBLOCK_ROUTER_WS || "wss://devnet-router.magicblock.app";
export const SOLANA_DEVNET_RPC =
  process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com";

const routerConnection = new ConnectionMagicRouter(MAGIC_ROUTER_HTTP, {
  wsEndpoint: MAGIC_ROUTER_WS,
  commitment: "confirmed",
});

const baseConnection = new Connection(SOLANA_DEVNET_RPC, "confirmed");

let cachedTelemetry = null;
let cachedAt = 0;
const TELEMETRY_TTL_MS = 20_000;

async function measureCall(fn) {
  const t0 = performance.now();
  try {
    const value = await fn();
    return {
      ok: true,
      latencyMs: Number((performance.now() - t0).toFixed(1)),
      value,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Number((performance.now() - t0).toFixed(1)),
      value: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Performs live RPC probes against MagicBlock Devnet Router (`ConnectionMagicRouter`)
 * and Solana Devnet Base Layer so judges and players see real, verifiable network telemetry.
 */
export async function getMagicBlockTelemetry({ force = false } = {}) {
  if (!force && cachedTelemetry && Date.now() - cachedAt < TELEMETRY_TTL_MS) {
    return cachedTelemetry;
  }

  const [erSlotProbe, closestValidatorProbe, baseSlotProbe] = await Promise.all([
    measureCall(() => routerConnection.getSlot("confirmed")),
    measureCall(async () => {
      if (typeof routerConnection.getClosestValidator === "function") {
        return routerConnection.getClosestValidator();
      }
      return null;
    }),
    measureCall(() => baseConnection.getSlot("confirmed")),
  ]);

  const result = {
    checkedAt: new Date().toISOString(),
    sdk: "@magicblock-labs/ephemeral-rollups-sdk (ConnectionMagicRouter)",
    endpoints: {
      magicRouterHttp: MAGIC_ROUTER_HTTP,
      magicRouterWs: MAGIC_ROUTER_WS,
      solanaDevnetHttp: SOLANA_DEVNET_RPC,
    },
    ephemeralRollup: {
      liveRpcVerified: erSlotProbe.ok,
      slot: erSlotProbe.value,
      rpcRttMs: erSlotProbe.latencyMs,
      closestValidator: closestValidatorProbe.ok ? closestValidatorProbe.value : null,
      error: erSlotProbe.error,
    },
    solanaDevnetBase: {
      liveRpcVerified: baseSlotProbe.ok,
      slot: baseSlotProbe.value,
      rpcRttMs: baseSlotProbe.latencyMs,
      error: baseSlotProbe.error,
    },
    honestDisclosure: {
      liveOnChainTelemetry:
        "Live slot and validator routing probes execute directly against MagicBlock Devnet Router (devnet-router.magicblock.app) and Solana Devnet Base Layer via ConnectionMagicRouter.",
      arenaStateExecution:
        "In 1-Click #DEMO mode, round actions are executed in an off-chain Ephemeral Rollup mirror with deterministic SHA-256 state-commitment chaining so anyone can play with zero wallet friction. The full Anchor #[ephemeral] / #[delegate] / commit_and_undelegate_accounts program is included in programs/rug_roulette/src/lib.rs.",
    },
  };

  cachedTelemetry = result;
  cachedAt = Date.now();
  return result;
}

/**
 * Deterministic cryptographic commitment hash matching the 32-byte `last_commitment`
 * field in `programs/rug_roulette/src/lib.rs`.
 */
export function computeRoundCommitment(prevHash, payload) {
  const canonical = JSON.stringify({
    prevHash: prevHash || "0".repeat(64),
    sessionId: payload.sessionId,
    round: payload.round,
    poolAddress: payload.poolAddress,
    action: payload.action,
    stakePct: payload.stakePct,
    outcome: payload.outcome,
    deltaUsdc: payload.deltaUsdc,
    bankrollUsdc: payload.bankrollUsdc,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}
