import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DELEGATION_PROGRAM_ID,
  MAGIC_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
} from "@magicblock-labs/ephemeral-rollups-sdk";
import { getMagicBlockTelemetry } from "./magicblock-client.mjs";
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

const sessions = new Map();
const leaderboard = [];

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
    createdAt: session.createdAt,
    delegatedToEr: session.delegatedToEr,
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
          version: "1.0.0",
          hackathon: "Solana Blitz v11 by MagicBlock (Play the Market)",
          activeSessions: sessions.size,
          timestamp: new Date().toISOString(),
        });
      }

      if (req.method === "GET" && pathname === "/api/telemetry") {
        const force = url.searchParams.get("force") === "1";
        const telemetry = await getMagicBlockTelemetry({ force });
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
          getMagicBlockTelemetry({ force: false }),
          fetchLiveSolanaPools({ force: false }),
        ]);
        return sendJson(res, 200, {
          project: "Rug Roulette — Real-Time Solana Market Survival Arena",
          version: "1.0.0",
          hackathon: "Solana Blitz v11 by MagicBlock — Theme: Play the Market (Entertainment Finance)",
          magicBlockSdk: {
            package: "@magicblock-labs/ephemeral-rollups-sdk",
            delegationProgramId: DELEGATION_PROGRAM_ID.toBase58(),
            magicProgramId: MAGIC_PROGRAM_ID.toBase58(),
            magicContextId: MAGIC_CONTEXT_ID.toBase58(),
            anchorProgramSource: "programs/rug_roulette/src/lib.rs",
          },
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
          const oldest = sessions.keys().next().value;
          if (oldest) sessions.delete(oldest);
        }
        sessions.set(session.sessionId, session);

        return sendJson(res, 201, {
          ok: true,
          delegationLatencyMs: Number((performance.now() - t0).toFixed(1)),
          session: serializeSession(session),
        });
      }

      if (req.method === "POST" && pathname === "/api/arena/action") {
        const body = await readJsonBody(req);
        const session = sessions.get(String(body.sessionId || ""));
        if (!session) {
          return sendJson(res, 404, { ok: false, error: "Session not found. Start a new Blitz match." });
        }
        const t0 = performance.now();
        const roundResult = resolveRoundAction(session, {
          action: body.action,
          stakePct: body.stakePct,
          decisionMs: body.decisionMs,
        });
        const erTickMs = Number((performance.now() - t0).toFixed(2));
        if (session.settled) {
          recordLeaderboard(session);
        }
        return sendJson(res, 200, {
          ok: true,
          erTickMs,
          roundResult,
          session: serializeSession(session),
        });
      }

      if (req.method === "GET" && pathname.startsWith("/api/arena/")) {
        const sid = pathname.slice("/api/arena/".length);
        const session = sessions.get(sid);
        if (!session) {
          return sendJson(res, 404, { ok: false, error: "Session not found" });
        }
        return sendJson(res, 200, { ok: true, session: serializeSession(session) });
      }

      // Serve SPA for / and /proof
      if (req.method === "GET" && (pathname === "/" || pathname === "/proof" || pathname === "/index.html")) {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        return res.end(html);
      }

      return sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal server error";
      const code = msg.includes("Payload") ? 413 : msg.includes("Invalid") ? 400 : 500;
      return sendJson(res, code, { ok: false, error: msg });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createAppServer();
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Rug Roulette (MagicBlock ER Arena) listening on http://0.0.0.0:${PORT}`);
  });
}
