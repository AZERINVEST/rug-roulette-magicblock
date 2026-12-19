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
import { FALLBACK_POOLS } from "../src/market-feed.mjs";
import { createAppServer } from "../src/server.mjs";

test("analyzePoolRisk classifies deep balanced Solana pool as GEM", () => {
  const solPool = FALLBACK_POOLS[0];
  const res = analyzePoolRisk(solPool);
  assert.equal(res.verdict, "GEM");
  assert.ok(res.riskScore < 35, `Expected riskScore < 35, got ${res.riskScore}`);
  assert.ok(res.priceImpactPct < 0.2);
});

test("analyzePoolRisk classifies thin one-sided fresh pool as RUG_TRAP", () => {
  const trapPool = FALLBACK_POOLS[2];
  const res = analyzePoolRisk(trapPool);
  assert.equal(res.verdict, "RUG_TRAP");
  assert.ok(res.riskScore >= 60, `Expected riskScore >= 60, got ${res.riskScore}`);
  assert.ok(res.signals.some((s) => s.severity === "CRITICAL"));
});

test("toPublicRoundCard strips hidden verdict and riskScore (anti-cheat)", () => {
  const deck = buildArenaDeck(FALLBACK_POOLS, 5);
  assert.equal(deck.length, 5);
  const card = toPublicRoundCard(deck[0], 0);
  assert.equal("verdict" in card, false);
  assert.equal("riskScore" in card, false);
  assert.equal("signals" in card, false);
  assert.equal(card.round, 1);
  assert.ok(card.poolAddress.length > 10);
});

test("resolveRoundAction updates bankroll, streak, and deterministic SHA-256 commitment chain", () => {
  const gemEntry = { pool: FALLBACK_POOLS[0], analysis: analyzePoolRisk(FALLBACK_POOLS[0]) };
  const trapEntry = { pool: FALLBACK_POOLS[2], analysis: analyzePoolRisk(FALLBACK_POOLS[2]) };
  const session = createArenaSession({
    playerHandle: "TestPilot",
    deck: [gemEntry, trapEntry],
    dataSource: "unit-test",
  });

  const prevHash = session.lastCommitment;
  const r1 = resolveRoundAction(session, { action: "LONG_GEM", stakePct: 25, decisionMs: 3200 });
  assert.equal(r1.outcome, "WIN");
  assert.ok(r1.deltaUsdc > 0);
  assert.equal(session.streak, 1);
  assert.notEqual(session.lastCommitment, prevHash);
  assert.equal(session.lastCommitment.length, 64);

  const r2 = resolveRoundAction(session, { action: "CALL_RUG", stakePct: 25, decisionMs: 2800 });
  assert.equal(r2.outcome, "WIN");
  assert.equal(session.streak, 2);
  assert.equal(session.settled, true);
  assert.ok(session.bankrollUsdc > STARTING_BANKROLL_USDC);
});

test("HTTP server serves /api/health, /api/proof, and full 5-round arena flow", async () => {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.service, "rug-roulette-magicblock");

    const startRes = await fetch(`${base}/api/arena/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ playerHandle: "AuditBot" }),
    });
    assert.equal(startRes.status, 201);
    const started = await startRes.json();
    assert.equal(started.ok, true);
    assert.equal(started.session.totalRounds, 5);
    assert.ok(started.session.activeCard);

    let session = started.session;
    for (let i = 0; i < 5; i++) {
      const actRes = await fetch(`${base}/api/arena/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: session.sessionId,
          action: i % 2 === 0 ? "LONG_GEM" : "CALL_RUG",
          stakePct: 25,
          decisionMs: 4100,
        }),
      });
      assert.equal(actRes.status, 200);
      const act = await actRes.json();
      assert.equal(act.ok, true);
      session = act.session;
    }

    assert.equal(session.settled, true);

    const lbRes = await fetch(`${base}/api/leaderboard`);
    const lb = await lbRes.json();
    assert.ok(lb.entries.some((e) => e.sessionId === session.sessionId));

    const proofRes = await fetch(`${base}/api/proof`);
    assert.equal(proofRes.status, 200);
    const proof = await proofRes.json();
    assert.equal(proof.magicBlockSdk.package, "@magicblock-labs/ephemeral-rollups-sdk");
    assert.ok(proof.magicBlockSdk.delegationProgramId.length > 20);
  } finally {
    server.close();
  }
});
