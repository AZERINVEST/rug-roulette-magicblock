import crypto from "node:crypto";
import { Connection } from "@solana/web3.js";
import { ConnectionMagicRouter } from "@magicblock-labs/ephemeral-rollups-sdk";

export const MAGIC_ROUTER_HTTP =
  process.env.MAGICBLOCK_ROUTER_RPC || "https://devnet-router.magicblock.app";
export const MAGIC_ROUTER_WS =
  process.env.MAGICBLOCK_ROUTER_WS || "wss://devnet-router.magicblock.app";
export const FALLBACK_ER_VALIDATOR_HTTP =
  process.env.MAGICBLOCK_ER_RPC || "https://devnet-eu.magicblock.app";
export const SOLANA_DEVNET_RPC =
  process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com";

const routerConnection = new ConnectionMagicRouter(MAGIC_ROUTER_HTTP, {
  wsEndpoint: MAGIC_ROUTER_WS,
  commitment: "confirmed",
});

const baseConnection = new Connection(SOLANA_DEVNET_RPC, "confirmed");

let cachedTelemetry = null;
let cachedAt = 0;
let inFlightProbe = null;
const TELEMETRY_TTL_MS = 25_000;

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
 * Performs live RPC probes against MagicBlock Devnet Router (`ConnectionMagicRouter`),
 * resolves the closest Ephemeral Rollup validator (`getClosestValidator()`),
 * and queries `getSlot("confirmed")` on BOTH the live ER validator and Solana Devnet Base Layer.
 * Concurrent requests share a single in-flight probe (prevents upstream amplification).
 */
export async function getMagicBlockTelemetry() {
  if (cachedTelemetry && Date.now() - cachedAt < TELEMETRY_TTL_MS) {
    return cachedTelemetry;
  }
  if (inFlightProbe) return inFlightProbe;

  inFlightProbe = (async () => {
    try {
      const [closestValidatorProbe, baseSlotProbe] = await Promise.all([
        measureCall(() => routerConnection.getClosestValidator()),
        measureCall(() => baseConnection.getSlot("confirmed")),
      ]);

      const validator = closestValidatorProbe.ok ? closestValidatorProbe.value : null;
      const rawFqdn = validator?.fqdn || FALLBACK_ER_VALIDATOR_HTTP;
      const erValidatorUrl = rawFqdn.startsWith("http") ? rawFqdn : `https://${rawFqdn}`;
      const erConn = new Connection(erValidatorUrl, "confirmed");
      const erSlotProbe = await measureCall(() => erConn.getSlot("confirmed"));

      const result = {
        checkedAt: new Date().toISOString(),
        cacheTtlMs: TELEMETRY_TTL_MS,
        sdk: "@magicblock-labs/ephemeral-rollups-sdk@0.20.1 (ConnectionMagicRouter)",
        endpoints: {
          magicRouterHttp: MAGIC_ROUTER_HTTP,
          magicRouterWs: MAGIC_ROUTER_WS,
          erValidatorHttp: erValidatorUrl,
          solanaDevnetHttp: SOLANA_DEVNET_RPC,
        },
        ephemeralRollup: {
          liveRpcVerified: erSlotProbe.ok,
          slot: erSlotProbe.value,
          rpcRttMs: erSlotProbe.latencyMs,
          routerDiscoveryRttMs: closestValidatorProbe.latencyMs,
          closestValidator: validator,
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
            `Live MagicBlock Router discovery (\`getClosestValidator\`) + live Ephemeral Rollup validator slot probe (${erValidatorUrl}) + Solana Devnet Base Layer slot probe execute directly via \`@magicblock-labs/ephemeral-rollups-sdk@0.20.1\`.`,
          arenaStateExecution:
            "1-Click #DEMO runs in `SIMULATED_ER_MIRROR` mode (in-memory Node.js state mirror with tamper-evident commit-reveal, server-enforced clock, and deterministic SHA-256 commitment chaining) so judges can test with zero wallet friction. Reference Anchor program (`programs/rug_roulette/src/lib.rs`) defines the `#[ephemeral]` / `#[delegate]` / authority co-signed settlement / `commit_and_undelegate_accounts` lifecycle.",
        },
      };

      cachedTelemetry = result;
      cachedAt = Date.now();
      return result;
    } finally {
      inFlightProbe = null;
    }
  })();

  return inFlightProbe;
}

/**
 * Verifiable pre-round SHA-256 commitment over hidden market forensics + random nonce.
 * Published BEFORE the player acts; revealed AFTER so anyone can independently verify
 * the hidden inputs were not altered post-hoc.
 */
export function computePreRoundCommitment(hiddenForensics, nonce) {
  const canonical = JSON.stringify({ hiddenForensics, nonce });
  return crypto.createHash("sha256").update(canonical).digest("hex");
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
    preRoundCommitment: payload.preRoundCommitment,
    action: payload.action,
    stakePct: payload.stakePct,
    serverElapsedMs: payload.serverElapsedMs,
    actualVerdict: payload.actualVerdict,
    riskScore: payload.riskScore,
    outcome: payload.outcome,
    deltaUsdc: payload.deltaUsdc,
    bankrollUsdc: payload.bankrollUsdc,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}
