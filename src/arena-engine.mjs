import crypto from "node:crypto";
import { computePreRoundCommitment, computeRoundCommitment } from "./magicblock-client.mjs";

export const STARTING_BANKROLL_USDC = 10_000;
export const TOTAL_ROUNDS = 5;
export const REFERENCE_ORDER_USD = 2_500;
export const ROUND_DEADLINE_MS = 16_500; // 15s UI timer + 1.5s network grace
export const SPEED_BONUS_WINDOW_MS = 5_000;

/**
 * Deterministic quantitative pool risk analyzer (adapted from SolRisk math).
 * Produces a 0-100 risk score, classification (`GEM` | `CAUTION` | `RUG_TRAP`),
 * and exact human-readable forensic signals revealed after the player commits.
 */
export function analyzePoolRisk(pool) {
  const reserveUsd = Math.max(0, Number(pool?.reserveUsd || 0));
  const volume24hUsd = Math.max(0, Number(pool?.volume24hUsd || 0));
  const fdvUsd = Math.max(0, Number(pool?.fdvUsd || 0));
  const buys = Math.max(0, Number(pool?.txns24hBuys || 0));
  const sells = Math.max(0, Number(pool?.txns24hSells || 0));
  const totalTxns = buys + sells;
  const priceChange24hPct = Number(pool?.priceChange24hPct || 0);
  const poolAgeHours = Math.max(0.1, Number(pool?.poolAgeHours || 24));

  const halfReserve = reserveUsd / 2;
  const priceImpactPct =
    halfReserve > 0
      ? Number(((REFERENCE_ORDER_USD / (halfReserve + REFERENCE_ORDER_USD)) * 100).toFixed(2))
      : 100;

  const buyRatioPct = totalTxns > 0 ? Number(((buys / totalTxns) * 100).toFixed(1)) : 50;
  const fdvToLiquidity = reserveUsd > 0 && fdvUsd > 0 ? Number((fdvUsd / reserveUsd).toFixed(1)) : 0;
  const volToLiquidity = reserveUsd > 0 ? Number((volume24hUsd / reserveUsd).toFixed(2)) : 0;

  let riskScore = 10;
  const signals = [];

  if (reserveUsd < 20_000) {
    riskScore += 36;
    signals.push({
      severity: "CRITICAL",
      label: "Thin liquidity trap",
      detail: `Only $${Math.round(reserveUsd).toLocaleString()} pool reserve ($2.5k order causes ${priceImpactPct}% slippage).`,
    });
  } else if (reserveUsd < 75_000) {
    riskScore += 20;
    signals.push({
      severity: "WARN",
      label: "Shallow pool depth",
      detail: `$${Math.round(reserveUsd).toLocaleString()} reserve (${priceImpactPct}% impact on $2.5k trade).`,
    });
  } else {
    signals.push({
      severity: "SAFE",
      label: "Deep AMM liquidity",
      detail: `$${Math.round(reserveUsd).toLocaleString()} reserve (${priceImpactPct}% slippage on $2.5k).`,
    });
  }

  if (totalTxns >= 20 && (buyRatioPct >= 88 || buyRatioPct <= 15)) {
    riskScore += 28;
    signals.push({
      severity: "CRITICAL",
      label: buyRatioPct >= 88 ? "Honeypot / sell-block skew" : "Panic dump / rug exit",
      detail: `Extreme 24h order-flow imbalance: ${buys} buys vs ${sells} sells (${buyRatioPct}% buys).`,
    });
  } else if (totalTxns >= 20 && (buyRatioPct >= 75 || buyRatioPct <= 28)) {
    riskScore += 12;
    signals.push({
      severity: "WARN",
      label: "Skewed order flow",
      detail: `${buys} buys vs ${sells} sells (${buyRatioPct}% buys).`,
    });
  } else {
    signals.push({
      severity: "SAFE",
      label: "Balanced two-way market",
      detail: `${buys} buys / ${sells} sells (${buyRatioPct}% buy ratio).`,
    });
  }

  if (poolAgeHours < 12) {
    riskScore += 18;
    signals.push({
      severity: "CRITICAL",
      label: "Fresh unvetted pool",
      detail: `Pool age is only ${poolAgeHours}h — peak rug-pull window.`,
    });
  } else if (poolAgeHours < 72) {
    riskScore += 8;
    signals.push({
      severity: "WARN",
      label: "Young pool",
      detail: `Pool live for ${poolAgeHours}h.`,
    });
  }

  if (fdvToLiquidity > 40) {
    riskScore += 14;
    signals.push({
      severity: "WARN",
      label: "Stretched FDV / Liquidity",
      detail: `FDV is ${fdvToLiquidity}x pool reserve — fragile exit liquidity.`,
    });
  }

  if (Math.abs(priceChange24hPct) > 90) {
    riskScore += 16;
    signals.push({
      severity: "CRITICAL",
      label: priceChange24hPct > 0 ? "Parabolic blow-off risk" : "Active drawdown collapse",
      detail: `24h move is ${priceChange24hPct > 0 ? "+" : ""}${priceChange24hPct.toFixed(1)}%.`,
    });
  } else if (Math.abs(priceChange24hPct) > 40) {
    riskScore += 8;
    signals.push({
      severity: "WARN",
      label: "Elevated volatility",
      detail: `24h move is ${priceChange24hPct > 0 ? "+" : ""}${priceChange24hPct.toFixed(1)}%.`,
    });
  }

  riskScore = Math.max(0, Math.min(100, Math.round(riskScore)));

  let verdict = "GEM";
  if (riskScore >= 60) {
    verdict = "RUG_TRAP";
  } else if (riskScore >= 35) {
    verdict = "CAUTION";
  }

  return {
    riskScore,
    verdict,
    priceImpactPct,
    buyRatioPct,
    fdvToLiquidity,
    volToLiquidity,
    signals,
  };
}

/**
 * Selects a balanced 5-round deck from live pools and pre-commits hidden forensic fields
 * (`txns24hBuys`, `txns24hSells`, `buyRatioPct`, `poolAgeHours`, `fdvUsd`, `fdvToLiquidity`)
 * behind a verifiable SHA-256 commit-reveal hash so clients cannot compute the verdict beforehand.
 */
export function buildArenaDeck(pools, count = TOTAL_ROUNDS) {
  const analyzed = pools.map((pool) => {
    const analysis = analyzePoolRisk(pool);
    const hiddenForensics = {
      txns24hBuys: pool.txns24hBuys,
      txns24hSells: pool.txns24hSells,
      buyRatioPct: analysis.buyRatioPct,
      poolAgeHours: pool.poolAgeHours,
      fdvUsd: Math.round(pool.fdvUsd),
      fdvToLiquidity: analysis.fdvToLiquidity,
    };
    const nonce = crypto.randomBytes(16).toString("hex");
    const preRoundCommitment = computePreRoundCommitment(hiddenForensics, nonce);
    return { pool, analysis, hiddenForensics, nonce, preRoundCommitment };
  });

  const gems = analyzed.filter((x) => x.analysis.verdict === "GEM");
  const traps = analyzed.filter((x) => x.analysis.verdict === "RUG_TRAP");
  const cautions = analyzed.filter((x) => x.analysis.verdict === "CAUTION");

  const shuffle = (arr) => {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };

  const deck = [];
  const g = shuffle(gems);
  const t = shuffle(traps);
  const c = shuffle(cautions);

  while (deck.length < count && (g.length || t.length || c.length)) {
    if (g.length && deck.length < count) deck.push(g.pop());
    if (t.length && deck.length < count) deck.push(t.pop());
    if (c.length && deck.length < count) deck.push(c.pop());
  }

  return shuffle(deck).slice(0, count);
}

/**
 * Public round card sent to the client BEFORE commitment.
 * Intentionally omits hidden forensic inputs (order-flow skew, pool age, FDV/liquidity)
 * and publishes `preRoundCommitment` (SHA-256) for post-action commit-reveal verification.
 */
export function toPublicRoundCard(entry, roundIndex) {
  const { pool, analysis, preRoundCommitment } = entry;
  return {
    round: roundIndex + 1,
    totalRounds: TOTAL_ROUNDS,
    poolAddress: pool.poolAddress,
    name: pool.name,
    symbol: pool.symbol,
    dex: pool.dex,
    priceUsd: pool.priceUsd,
    reserveUsd: Math.round(pool.reserveUsd),
    volume24hUsd: Math.round(pool.volume24hUsd),
    priceChange24hPct: Number(pool.priceChange24hPct.toFixed(1)),
    priceImpactPct: analysis.priceImpactPct,
    preRoundCommitment,
    hiddenFieldsSealed: ["txns24hBuys", "txns24hSells", "buyRatioPct", "poolAgeHours", "fdvUsd", "fdvToLiquidity"],
  };
}

export function createArenaSession({ playerHandle = "GuestTrader", deck, dataSource, nowMs = Date.now() }) {
  const sessionId = `rr_${crypto.randomBytes(6).toString("hex")}`;
  const sessionToken = crypto.randomBytes(16).toString("hex");
  return {
    sessionId,
    sessionToken,
    playerHandle: String(playerHandle || "GuestTrader").slice(0, 28),
    dataSource,
    executionMode: "SIMULATED_ER_MIRROR",
    createdAt: new Date(nowMs).toISOString(),
    roundStartedAtMs: nowMs,
    settled: false,
    bankrollUsdc: STARTING_BANKROLL_USDC,
    startingBankrollUsdc: STARTING_BANKROLL_USDC,
    currentRound: 0,
    totalRounds: deck.length,
    streak: 0,
    bestStreak: 0,
    correctCalls: 0,
    lastCommitment: "0".repeat(64),
    deck,
    history: [],
  };
}

/**
 * Evaluates a player's round call using the SERVER-AUTHORITATIVE clock (`nowMs - session.roundStartedAtMs`).
 * Never trusts client-supplied `decisionMs`. Forces `TIMEOUT` if elapsed exceeds `ROUND_DEADLINE_MS`.
 */
export function resolveRoundAction(session, { action, stakePct = 25, nowMs = Date.now() }) {
  if (session.settled || session.currentRound >= session.deck.length) {
    const err = new Error("Arena session is already complete.");
    err.code = "SESSION_SETTLED";
    throw err;
  }

  let normalizedAction = String(action || "PASS").toUpperCase();
  if (!["LONG_GEM", "CALL_RUG", "PASS", "TIMEOUT"].includes(normalizedAction)) {
    const err = new Error("Invalid action. Use LONG_GEM, CALL_RUG, PASS, or TIMEOUT.");
    err.code = "INVALID_ACTION";
    throw err;
  }

  const serverElapsedMs = Math.max(0, Math.round(nowMs - session.roundStartedAtMs));
  if (serverElapsedMs > ROUND_DEADLINE_MS) {
    normalizedAction = "TIMEOUT";
  }

  const clampedStakePct = [10, 25, 50].includes(Number(stakePct)) ? Number(stakePct) : 25;
  const entry = session.deck[session.currentRound];
  const { pool, analysis, hiddenForensics, nonce, preRoundCommitment } = entry;

  const stakeUsdc = Math.round((session.bankrollUsdc * clampedStakePct) / 100);
  const streakMultiplier =
    session.streak >= 3 ? 2.0 : session.streak === 2 ? 1.5 : session.streak === 1 ? 1.25 : 1.0;
  const speedBonus =
    normalizedAction !== "TIMEOUT" && serverElapsedMs <= SPEED_BONUS_WINDOW_MS ? 1.15 : 1.0;
  const combinedMultiplier = Math.min(1.75, Number((streakMultiplier * speedBonus).toFixed(3)));

  let outcome = "WRONG";
  let deltaUsdc = 0;

  if (normalizedAction === "TIMEOUT") {
    outcome = "TIMEOUT";
    deltaUsdc = -Math.round(session.bankrollUsdc * 0.08);
    session.streak = 0;
  } else if (normalizedAction === "PASS") {
    if (analysis.verdict === "CAUTION") {
      outcome = "SMART_PASS";
      deltaUsdc = Math.round(350 * streakMultiplier);
      session.streak += 1;
      session.correctCalls += 1;
    } else {
      outcome = "SAFE_PASS";
      deltaUsdc = 0;
      session.streak = 0;
    }
  } else if (normalizedAction === "LONG_GEM") {
    if (analysis.verdict === "GEM") {
      outcome = "WIN";
      deltaUsdc = Math.round(stakeUsdc * 0.65 * combinedMultiplier);
      session.streak += 1;
      session.correctCalls += 1;
    } else if (analysis.verdict === "CAUTION") {
      outcome = "PARTIAL";
      deltaUsdc = Math.round(stakeUsdc * 0.15);
      session.streak = 0;
    } else {
      outcome = "RUGGED";
      deltaUsdc = -Math.round(stakeUsdc * 0.85);
      session.streak = 0;
    }
  } else if (normalizedAction === "CALL_RUG") {
    if (analysis.verdict === "RUG_TRAP") {
      outcome = "WIN";
      deltaUsdc = Math.round(stakeUsdc * 0.75 * combinedMultiplier);
      session.streak += 1;
      session.correctCalls += 1;
    } else if (analysis.verdict === "CAUTION") {
      outcome = "PARTIAL";
      deltaUsdc = Math.round(stakeUsdc * 0.2);
      session.streak = 0;
    } else {
      outcome = "WRONG";
      deltaUsdc = -Math.round(stakeUsdc * 0.55);
      session.streak = 0;
    }
  }

  session.bankrollUsdc = Math.max(0, session.bankrollUsdc + deltaUsdc);
  session.bestStreak = Math.max(session.bestStreak, session.streak);

  const roundNumber = session.currentRound + 1;
  const commitment = computeRoundCommitment(session.lastCommitment, {
    sessionId: session.sessionId,
    round: roundNumber,
    poolAddress: pool.poolAddress,
    preRoundCommitment,
    action: normalizedAction,
    stakePct: clampedStakePct,
    serverElapsedMs,
    actualVerdict: analysis.verdict,
    riskScore: analysis.riskScore,
    outcome,
    deltaUsdc,
    bankrollUsdc: session.bankrollUsdc,
  });

  session.lastCommitment = commitment;
  session.currentRound += 1;
  session.roundStartedAtMs = nowMs;
  if (session.currentRound >= session.deck.length || session.bankrollUsdc === 0) {
    session.settled = true;
    session.settledAt = new Date(nowMs).toISOString();
  }

  const record = {
    round: roundNumber,
    poolAddress: pool.poolAddress,
    poolName: pool.name,
    dex: pool.dex,
    action: normalizedAction,
    stakePct: clampedStakePct,
    stakeUsdc,
    serverElapsedMs,
    streakMultiplier,
    speedBonus,
    outcome,
    deltaUsdc,
    bankrollAfterUsdc: session.bankrollUsdc,
    actualVerdict: analysis.verdict,
    riskScore: analysis.riskScore,
    signals: analysis.signals,
    reveal: {
      preRoundCommitment,
      nonce,
      hiddenForensics,
    },
    commitment,
    committedAt: new Date(nowMs).toISOString(),
  };

  session.history.push(record);
  return record;
}
