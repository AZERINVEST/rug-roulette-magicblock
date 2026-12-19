import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzePoolRisk,
  buildArenaDeck,
  createArenaSession,
  resolveRoundAction,
  toPublicRoundCard,
  STARTING_BANKROLL_USDC,
} from "../src/arena-engine.mjs";
import { computePreRoundCommitment } from "../src/magicblock-client.mjs";
import { FALLBACK_POOLS } from "../src/market-feed.mjs";
import { createAppServer } from "../src/server.mjs";

test("analyzePoolRisk classifies deep balanced Solana pool as GEM", () => {
  const res = analyzePoolRisk(FALLBACK_POOLS[0]);
  assert.equal(res.verdict, "GEM");
  assert.ok(res.riskScore < 35);
  assert.ok(res.priceImpactPct < 0.2);
});

test("analyzePoolRisk classifies thin one-sided fresh pool as RUG_TRAP", () => {
  const res = analyzePoolRisk(FALLBACK_POOLS[2]);
  assert.equal(res.verdict, "RUG_TRAP");
  assert.ok(res.riskScore >= 60);
  assert.ok(res.signals.some((s) => s.severity === "CRITICAL"));
});

test("Commit-reveal seals hidden forensics before action and verifies SHA-256 on reveal", () => {
  const deck = buildArenaDeck(FALLBACK_POOLS, 5);
  const card = toPublicRoundCard(deck[0], 0);
  // Hidden decision-critical fields MUST NOT leak to client before commit
  assert.equal("verdict" in card, false);
  assert.equal("riskScore" in card, false);
  assert.equal("txns24hBuys" in card, false);
  assert.equal("txns24hSells" in card, false);
  assert.equal("poolAgeHours" in card, false);
  assert.equal("fdvUsd" in card, false);
  assert.equal(card.preRoundCommitment.length, 64);

  const session = createArenaSession({ playerHandle: "Verifier", deck, dataSource: "test", nowMs: 1_000_000 });
  const r1 = resolveRoundAction(session, { action: "LONG_GEM", stakePct: 25, nowMs: 1_003_000 });
  assert.equal(r1.reveal.preRoundCommitment, card.preRoundCommitment);
  const recomputed = computePreRoundCommitment(r1.reveal.hiddenForensics, r1.reveal.nonce);
  assert.equal(recomputed, card.preRoundCommitment);
});

test("Server clock enforces speed bonus & timeout (ignores client decisionMs spoofing)", () => {
  const deck = buildArenaDeck([FALLBACK_POOLS[0], FALLBACK_POOLS[1]], 2);
  const session = createArenaSession({ playerHandle: "ClockCheck", deck, dataSource: "test", nowMs: 10_000 });

  // 8s elapsed on server -> NO speed bonus even if client tried to spoof decisionMs=1
  const r1 = resolveRoundAction(session, { action: "LONG_GEM", stakePct: 25, decisionMs: 1, nowMs: 18_000 });
  assert.equal(r1.serverElapsedMs, 8000);
  assert.equal(r1.speedBonus, 1.0);

  // 20s elapsed on server (> 16.5s deadline) -> forced TIMEOUT
  const r2 = resolveRoundAction(session, { action: "LONG_GEM", stakePct: 25, nowMs: 38_000 });
  assert.equal(r2.action, "TIMEOUT");
  assert.equal(r2.outcome, "TIMEOUT");
  assert.ok(r2.deltaUsdc < 0);
});

test("HTTP server enforces sessionToken auth, 409 on settled session, and live MagicBlock ER proof", async () => {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const startRes = await fetch(`${base}/api/arena/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ playerHandle: "AuditBot" }),
    });
    assert.equal(startRes.status, 201);
    const started = await startRes.json();
    assert.ok(started.sessionToken && started.sessionToken.length === 32);
    assert.equal(started.session.executionMode, "SIMULATED_ER_MIRROR");

    // Unsettled /verify without token must return 403
    const earlyVerRes = await fetch(`${base}/api/arena/${started.session.sessionId}/verify`);
    assert.equal(earlyVerRes.status, 403);

    // Reject missing/invalid sessionToken with 401
    const unauthRes = await fetch(`${base}/api/arena/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: started.session.sessionId, action: "LONG_GEM" }),
    });
    assert.equal(unauthRes.status, 401);

    // Complete 5 rounds with valid sessionToken
    let session = started.session;
    for (let i = 0; i < 5; i++) {
      const actRes = await fetch(`${base}/api/arena/action`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-session-token": started.sessionToken,
        },
        body: JSON.stringify({
          sessionId: session.sessionId,
          action: i % 2 === 0 ? "LONG_GEM" : "CALL_RUG",
          stakePct: 25,
        }),
      });
      assert.equal(actRes.status, 200);
      const act = await actRes.json();
      assert.ok(typeof act.mirrorTickMs === "number");
      session = act.session;
    }
    assert.equal(session.settled, true);

    // Duplicate action after settlement returns 409
    const dupRes = await fetch(`${base}/api/arena/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-token": started.sessionToken,
      },
      body: JSON.stringify({ sessionId: session.sessionId, action: "PASS" }),
    });
    assert.equal(dupRes.status, 409);

    // Verify independent commit-reveal + chain endpoint
    const verRes = await fetch(`${base}/api/arena/${session.sessionId}/verify`);
    assert.equal(verRes.status, 200);
    const ver = await verRes.json();
    assert.equal(ver.allRoundsVerified, true);
    assert.equal(ver.checks.length, 5);

    // Live /api/proof verifies MagicBlock ER validator slot (not Method not found!)
    const proofRes = await fetch(`${base}/api/proof`);
    assert.equal(proofRes.status, 200);
    const proof = await proofRes.json();
    assert.equal(proof.version, "1.1.0");
    assert.equal(proof.executionMode, "SIMULATED_ER_MIRROR");
    assert.equal(proof.liveNetworkTelemetry.ephemeralRollup.liveRpcVerified, true);
    assert.ok(proof.liveNetworkTelemetry.ephemeralRollup.slot > 0);
  } finally {
    server.close();
  }
});
