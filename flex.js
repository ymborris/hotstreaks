/* ==========================================================================
   Hot Streaks — Flex / accumulator probability maths (pure functions).

   Loaded as a classic script before app.js in the browser (window.HSFlex)
   and require()-able in Node for tests (tests/flex.test.js).

   Payout models are deliberately separate, because bookmakers are:
   - "ordinary" accumulator: pays stake * product(odds) only if ALL legs win.
   - "fixed-odds Flex": the shape SportyBet documents for Flexible bets --
     you set how many correct selections (of N) are needed to win, and the
     odds for meeting that threshold are FIXED by the bookmaker at placement
     (the same payout whether you land exactly the threshold or every leg).
     The fixed odds cannot be derived from the leg odds, so the calculator
     asks for the book's displayed Flex odds and never invents them.
     Source: SportyBet Flexible Bet terms (sportybet.com/ng/promotions/
     content/flexible-bet): 3+ selections from different events, choose the
     correct-count needed, "odds will be fixed at 15, no matter if the
     customer wins 5 or more selections out of 7"; for some slips the
     minimum correct count scales with slip size (e.g. 20 selections -> at
     least 14 required). Country variants differ on cash-out/voids, so the
     book's own slip governs.
   - "surviving legs" (site approximation used by the daily tickets):
     if at most L legs lose, pays stake * product(odds of the WINNING legs).
     Labelled as an approximation on the page, not a bookmaker rule.
   - "custom tiers": user-entered payout multiplier for each loss count,
     read off their bookmaker's slip.
   EV for a selection entered at odds O with win probability p and stake S:
     EV = p * (O - 1) * S - (1 - p) * S  ==  S * (p * O - 1).
   ========================================================================== */
(function (global) {
  "use strict";

  function isNum(x) { return typeof x === "number" && Number.isFinite(x); }

  /* legs: [{odds, p}] with odds > 1, 0 <= p <= 1. Returns null when invalid. */
  function validLegs(legs) {
    if (!Array.isArray(legs) || !legs.length) return null;
    for (const l of legs) {
      if (!l || !isNum(l.odds) || !isNum(l.p) || l.odds <= 1 || l.p < 0 || l.p > 1) return null;
    }
    return legs;
  }

  /* Poisson-binomial: dist[k] = P(exactly k legs win), independent legs. */
  function winDistribution(ps) {
    let dist = [1];
    for (const p of ps) {
      const next = new Array(dist.length + 1).fill(0);
      for (let k = 0; k < dist.length; k++) {
        next[k] += dist[k] * (1 - p);
        next[k + 1] += dist[k] * p;
      }
      dist = next;
    }
    return dist;
  }

  function tailProb(dist, threshold) {
    let s = 0;
    for (let k = Math.max(0, threshold); k < dist.length; k++) s += dist[k];
    return s;
  }

  function totalOdds(legs) {
    return legs.reduce((a, l) => a * l.odds, 1);
  }

  /* Ordinary accumulator (all legs must win). */
  function ordinary(legs, stake) {
    if (!validLegs(legs) || !isNum(stake) || stake < 0) return null;
    const dist = winDistribution(legs.map((l) => l.p));
    const pAll = dist[dist.length - 1];
    const odds = totalOdds(legs);
    const expectedPayout = stake * odds * pAll;
    return {
      n: legs.length, totalOdds: odds, pAll,
      expectedPayout,
      expectedNet: expectedPayout - stake,
      breakEvenUniformP: legs.length ? Math.pow(1 / odds, 1 / legs.length) : null,
    };
  }

  /* Surviving-legs model: payout = stake * product(winning legs' odds) when
     losses <= maxLosses, else 0. Exact DP over loss count: each leg either
     wins (multiplies the running product by odds_i with prob p_i) or loses
     (prob 1-p_i, product unchanged). Expected payout = sum over states. */
  function survivingLegs(legs, maxLosses, stake) {
    if (!validLegs(legs) || !isNum(stake) || stake < 0 ||
        !Number.isInteger(maxLosses) || maxLosses < 0 || maxLosses > legs.length) return null;
    let dp = new Array(maxLosses + 1).fill(0);
    dp[0] = 1;
    for (const l of legs) {
      const next = new Array(maxLosses + 1).fill(0);
      for (let losses = 0; losses <= maxLosses; losses++) {
        if (!dp[losses]) continue;
        next[losses] += dp[losses] * l.p * l.odds;              // leg wins
        if (losses + 1 <= maxLosses) next[losses + 1] += dp[losses] * (1 - l.p); // leg loses
      }
      dp = next;
    }
    const multiplier = dp.reduce((a, b) => a + b, 0);
    const expectedPayout = stake * multiplier;
    return { maxLosses, expectedPayout, expectedNet: expectedPayout - stake, multiplier };
  }

  /* Uniform per-leg probability p* that makes P(>=K wins) hit a target,
     by bisection (monotone in p). For break-even Flex odds questions. */
  function uniformBreakEvenP(n, threshold, targetProb) {
    if (!Number.isInteger(n) || n < 1 || threshold < 1 || threshold > n ||
        !isNum(targetProb) || targetProb <= 0 || targetProb >= 1) return null;
    let lo = 0, hi = 1;
    for (let i = 0; i < 200; i++) {
      const mid = (lo + hi) / 2;
      const dist = winDistribution(new Array(n).fill(mid));
      if (tailProb(dist, threshold) < targetProb) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }

  /* Fixed-odds Flex (SportyBet shape): threshold K correct of N pays the
     book's fixed Flex odds, however many more than K land. flexOdds may be
     null (book's price not entered) -- probabilities still compute, payout
     figures stay null rather than being invented. */
  function fixedFlex(legs, stake, threshold, flexOdds) {
    if (!validLegs(legs) || !isNum(stake) || stake < 0 ||
        !Number.isInteger(threshold) || threshold < 1 || threshold > legs.length) return null;
    const dist = winDistribution(legs.map((l) => l.p));
    const pMeet = tailProb(dist, threshold);
    const pExceed = threshold < legs.length ? tailProb(dist, threshold + 1) : 0;
    const hasOdds = isNum(flexOdds) && flexOdds >= 1;
    const expectedPayout = hasOdds ? stake * flexOdds * pMeet : null;
    return {
      n: legs.length, threshold, pMeet, pExceed,
      pExact: dist[threshold] || 0,
      flexOdds: hasOdds ? flexOdds : null,
      expectedPayout,
      expectedNet: expectedPayout === null ? null : expectedPayout - stake,
      breakEvenProb: hasOdds && flexOdds > 0 ? 1 / flexOdds : null,
      breakEvenUniformP: hasOdds && flexOdds > 1
        ? uniformBreakEvenP(legs.length, threshold, 1 / flexOdds) : null,
    };
  }

  /* Custom tiers: tiers[losses] = payout multiplier (entered from the
     bookmaker's slip) or null when that outcome's price was not entered.
     Returns null expected payout listing the missing tiers. */
  function tierExpectation(legs, stake, tiers) {
    if (!validLegs(legs) || !isNum(stake) || stake < 0 || !Array.isArray(tiers)) return null;
    const dist = winDistribution(legs.map((l) => l.p));   // index = wins
    const n = legs.length;
    const missing = [];
    let expectedPayout = 0;
    for (let losses = 0; losses <= n; losses++) {
      const pLosses = dist[n - losses];
      const mult = tiers[losses];
      if (mult === undefined || mult === null) {
        if (pLosses > 0) missing.push(losses);
        continue;
      }
      if (!isNum(mult) || mult < 0) return null;
      expectedPayout += pLosses * mult;
    }
    if (missing.length) {
      return { expectedPayout: null, expectedNet: null, missingLossCounts: missing };
    }
    expectedPayout *= stake;
    return { expectedPayout, expectedNet: expectedPayout - stake, missingLossCounts: [] };
  }

  /* Expected value of a single selection: EV = p * netProfit - (1-p) * stake,
     netProfit = (odds - 1) * stake. Returns per-unit-stake EV too. */
  function expectedValue(p, odds, stake) {
    if (!isNum(p) || !isNum(odds) || odds <= 0 || !isNum(stake) || stake < 0) return null;
    const netProfit = (odds - 1) * stake;
    return {
      ev: p * netProfit - (1 - p) * stake,
      evPerUnitStake: p * odds - 1,
      breakEvenOdds: p > 0 ? 1 / p : null,
    };
  }

  function summarise(legs, stake, threshold, flexOdds, maxLosses) {
    if (!validLegs(legs)) return null;
    const ps = legs.map((l) => l.p);
    const dist = winDistribution(ps);
    return {
      n: legs.length,
      totalOdds: totalOdds(legs),
      distributionWins: dist,
      expectedWins: ps.reduce((a, b) => a + b, 0),
      ordinary: ordinary(legs, stake),
      surviving: Number.isInteger(maxLosses) ? survivingLegs(legs, maxLosses, stake) : null,
      fixedFlex: fixedFlex(legs, stake, threshold, flexOdds),
      // thresholds worth comparing (Flex 3 / Flex 4 style): probabilities
      // only -- each threshold carries its own bookmaker fixed odds.
      thresholdTable: [1, 2, 3, 4, legs.length - 2, legs.length - 1, legs.length]
        .filter((k, i, arr) => k >= 1 && k <= legs.length && arr.indexOf(k) === i)
        .sort((a, b) => a - b)
        .map((k) => ({
          threshold: k,
          pMeet: tailProb(dist, k),
          pExceed: k < legs.length ? tailProb(dist, k + 1) : 0,
        })),
    };
  }

  const api = {
    validLegs, winDistribution, tailProb, totalOdds,
    ordinary, survivingLegs, fixedFlex, tierExpectation,
    uniformBreakEvenP, expectedValue, summarise,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.HSFlex = api;
})(typeof window !== "undefined" ? window : globalThis);
