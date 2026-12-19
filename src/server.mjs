import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  DELEGATION_PROGRAM_ID,
  MAGIC_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
} from "@magicblock-labs/ephemeral-rollups-sdk";
import {
  computePreRoundCommitment,
  computeRoundCommitment,
  getMagicBlockTelemetry,
} from "./magicblock-client.mjs";
import { fetchLiveSolanaPools } from "./market-feed.mjs";
import {
  buildArenaDeck,
  createArenaSession,
  resolveRoundAction,
  toPublicRoundCard,
} from "./arena-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = 16 * 1024;
const MAX_SESSIONS = 300;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 120;

const sessions = new Map();
const leaderboard = [];
const ipBuckets = new Map();

function getClientIp(req) {
  // Prefer Cloudflare / Render trusted edge header; fall back to rightmost XFF hop
  // (appended by the edge proxy, not client-spoofable leftmost hop) or socket address.
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim();
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const bucket = ipBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
    ipBuckets.set(ip, { windowStart: now, count: 1 });
    if (ipBuckets.size > 1000) {
      const oldest = ipBuckets.keys().next().value;
      if (oldest) ipBuckets.delete(oldest);
    }
    return true;
  }
  bucket.count += 1;
  return bucket.count <= RATE_LIMIT_MAX;
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function recordLeaderboard(session) {
  const entry = {
    sessionId: session.sessionId,
    playerHandle: session.playerHandle,
    finalBankrollUsdc: session.bankrollUsdc,
    pnlUsdc: session.bankrollUsdc - session.startingBankrollUsdc,
    correctCalls: session.correctCalls,
    totalRounds: session.totalRounds,
    bestStreak: session.bestStreak,
    commitment: session.lastCommitment,
    settledAt: session.settledAt || new Date().toISOString(),
  };
  const idx = leaderboard.findIndex((x) => x.sessionId === session.sessionId);
  if (idx >= 0) leaderboard[idx] = entry;
  else leaderboard.push(entry);
  leaderboard.sort((a, b) => b.finalBankrollUsdc - a.finalBankrollUsdc);
  if (leaderboard.length > 25) leaderboard.length = 25;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error("Request body timeout"));
    }, 8000);

    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        clearTimeout(timer);
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      clearTimeout(timer);
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function serializeSession(session) {
  const currentCard =
    !session.settled && session.currentRound < session.deck.length
      ? toPublicRoundCard(session.deck[session.currentRound], session.currentRound)
      : null;

  return {
    sessionId: session.sessionId,
    playerHandle: session.playerHandle,
    dataSource: session.dataSource,
    executionMode: session.executionMode,
    createdAt: session.createdAt,
    settled: session.settled,
    settledAt: session.settledAt || null,
    bankrollUsdc: session.bankrollUsdc,
    startingBankrollUsdc: session.startingBankrollUsdc,
    pnlUsdc: session.bankrollUsdc - session.startingBankrollUsdc,
    currentRound: session.currentRound,
    totalRounds: session.totalRounds,
    streak: session.streak,
    bestStreak: session.bestStreak,
    correctCalls: session.correctCalls,
    lastCommitment: session.lastCommitment,
    activeCard: currentCard,
    history: session.history,
  };
}

export function createAppServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    try {
      if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, {
          ok: true,
          service: "rug-roulette-magicblock",
          version: "1.1.0",
          hackathon: "Solana Blitz v11 by MagicBlock (Play the Market)",
          executionMode: "SIMULATED_ER_MIRROR",
          activeSessions: sessions.size,
          timestamp: new Date().toISOString(),
        });
      }

      if (pathname.startsWith("/api/") && !checkRateLimit(req)) {
        return sendJson(res, 429, { ok: false, error: "Rate limit exceeded. Slow down." });
      }

      if (req.method === "GET" && pathname === "/api/telemetry") {
        const telemetry = await getMagicBlockTelemetry();
        return sendJson(res, 200, telemetry);
      }

      if (req.method === "GET" && pathname === "/api/leaderboard") {
        return sendJson(res, 200, {
          count: leaderboard.length,
          entries: leaderboard,
        });
      }

      if (req.method === "GET" && pathname === "/api/proof") {
        const [telemetry, market] = await Promise.all([
          getMagicBlockTelemetry(),
          fetchLiveSolanaPools({ force: false }),
        ]);
        return sendJson(res, 200, {
          project: "Rug Roulette — Real-Time Solana Market Survival Arena",
          version: "1.1.0",
          hackathon: "Solana Blitz v11 by MagicBlock — Theme: Play the Market (Entertainment Finance)",
          executionMode: "SIMULATED_ER_MIRROR",
          magicBlockSdk: {
            package: "@magicblock-labs/ephemeral-rollups-sdk@0.20.1",
            delegationProgramId: DELEGATION_PROGRAM_ID.toBase58(),
            magicProgramId: MAGIC_PROGRAM_ID.toBase58(),
            magicContextId: MAGIC_CONTEXT_ID.toBase58(),
            anchorProgramSource: "programs/rug_roulette/src/lib.rs",
          },
          securityProperties: [
            "Verifiable SHA-256 commit-reveal hides order-flow skew, pool age, and FDV/liquidity until after commitment",
            "Server-authoritative round clock enforces 15s deadline and 5s speed bonus (client decisionMs ignored)",
            "Per-session bearer token authentication (timing-safe comparison) + per-IP rate limiting",
            "Anchor program uses `init` (non-overwritable), authority co-signed round settlement, and `has_one = player` commit guard",
          ],
          liveNetworkTelemetry: telemetry,
          liveMarketFeed: {
            source: market.source,
            fetchedAt: market.fetchedAt,
            poolsAvailable: market.pools.length,
            samplePool: market.pools[0]
              ? {
                  name: market.pools[0].name,
                  dex: market.pools[0].dex,
                  poolAddress: market.pools[0].poolAddress,
                  reserveUsd: Math.round(market.pools[0].reserveUsd),
                }
              : null,
          },
          recentSettledCommitments: leaderboard.slice(0, 5).map((e) => ({
            sessionId: e.sessionId,
            playerHandle: e.playerHandle,
            finalBankrollUsdc: e.finalBankrollUsdc,
            commitment: e.commitment,
            settledAt: e.settledAt,
          })),
        });
      }

      if (req.method === "POST" && pathname === "/api/arena/start") {
        const body = await readJsonBody(req);
        const t0 = performance.now();
        const market = await fetchLiveSolanaPools();
        const deck = buildArenaDeck(market.pools, 5);
        const session = createArenaSession({
          playerHandle: body.playerHandle || "SolTrader",
          deck,
          dataSource: market.source,
        });

        if (sessions.size >= MAX_SESSIONS) {
          // Prefer evicting settled sessions first
          let evicted = false;
          for (const [k, s] of sessions) {
            if (s.settled) {
              sessions.delete(k);
              evicted = true;
              break;
            }
          }
          if (!evicted) {
            const oldest = sessions.keys().next().value;
            if (oldest) sessions.delete(oldest);
          }
        }
        sessions.set(session.sessionId, session);

        return sendJson(res, 201, {
          ok: true,
          mirrorInitMs: Number((performance.now() - t0).toFixed(1)),
          sessionToken: session.sessionToken,
          session: serializeSession(session),
        });
      }

      if (req.method === "POST" && pathname === "/api/arena/action") {
        const body = await readJsonBody(req);
        const session = sessions.get(String(body.sessionId || ""));
        if (!session) {
          return sendJson(res, 404, { ok: false, error: "Session not found. Start a new Blitz match." });
        }
        const providedToken = req.headers["x-session-token"] || body.sessionToken;
        if (!timingSafeEqualStr(providedToken, session.sessionToken)) {
          return sendJson(res, 401, { ok: false, error: "Invalid or missing session token." });
        }
        const t0 = performance.now();
        const roundResult = resolveRoundAction(session, {
          action: body.action,
          stakePct: body.stakePct,
        });
        const mirrorTickMs = Number((performance.now() - t0).toFixed(2));
        if (session.settled) {
          recordLeaderboard(session);
        }
        return sendJson(res, 200, {
          ok: true,
          mirrorTickMs,
          roundResult,
          session: serializeSession(session),
        });
      }

      if (req.method === "GET" && pathname.startsWith("/api/arena/") && pathname.endsWith("/verify")) {
        const sid = pathname.slice("/api/arena/".length, -"/verify".length);
        const session = sessions.get(sid);
        if (!session) {
          return sendJson(res, 404, { ok: false, error: "Session not found" });
        }
        const providedToken = req.headers["x-session-token"];
        if (!session.settled && !timingSafeEqualStr(providedToken, session.sessionToken)) {
          return sendJson(res, 403, {
            ok: false,
            error: "Session is still in progress. Public verification unlocks after settlement (or provide x-session-token).",
          });
        }
        let prev = "0".repeat(64);
        const checks = session.history.map((h) => {
          const preExpected = computePreRoundCommitment(h.reveal.hiddenForensics, h.reveal.nonce);
          const preOk = preExpected === h.reveal.preRoundCommitment;
          const chainExpected = computeRoundCommitment(prev, {
            sessionId: session.sessionId,
            round: h.round,
            poolAddress: h.poolAddress,
            preRoundCommitment: h.reveal.preRoundCommitment,
            action: h.action,
            stakePct: h.stakePct,
            serverElapsedMs: h.serverElapsedMs,
            actualVerdict: h.actualVerdict,
            riskScore: h.riskScore,
            outcome: h.outcome,
            deltaUsdc: h.deltaUsdc,
            bankrollUsdc: h.bankrollAfterUsdc,
          });
          const chainOk = chainExpected === h.commitment;
          prev = h.commitment;
          return { round: h.round, preRoundCommitVerified: preOk, chainHashVerified: chainOk, commitment: h.commitment };
        });
        return sendJson(res, 200, {
          ok: true,
          sessionId: session.sessionId,
          settled: session.settled,
          allRoundsVerified: checks.every((c) => c.preRoundCommitVerified && c.chainHashVerified),
          finalCommitment: session.lastCommitment,
          checks,
        });
      }

      if (req.method === "GET" && pathname.startsWith("/api/arena/")) {
        const sid = pathname.slice("/api/arena/".length);
        const session = sessions.get(sid);
        if (!session) {
          return sendJson(res, 404, { ok: false, error: "Session not found" });
        }
        const providedToken = req.headers["x-session-token"];
        if (!timingSafeEqualStr(providedToken, session.sessionToken)) {
          return sendJson(res, 401, { ok: false, error: "Invalid or missing session token." });
        }
        return sendJson(res, 200, { ok: true, session: serializeSession(session) });
      }

      if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/" || pathname === "/proof" || pathname === "/index.html")) {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        });
        return res.end(req.method === "HEAD" ? undefined : html);
      }

      return sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal server error";
      const code =
        err?.code === "SESSION_SETTLED"
          ? 409
          : err?.code === "INVALID_ACTION" || msg.includes("Invalid")
            ? 400
            : msg.includes("Payload")
              ? 413
              : 500;
      return sendJson(res, code, { ok: false, error: code === 500 ? "Internal server error" : msg });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createAppServer();
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Rug Roulette v1.1.0 (MagicBlock ER Mirror + Live ER Telemetry) listening on http://0.0.0.0:${PORT}`);
  });
}
