/* Tests for flex.js -- run: node --test tests/flex.test.js */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const F = require("../flex.js");

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} !~= ${b}`);

test("win distribution: two fair legs", () => {
  const d = F.winDistribution([0.5, 0.5]);
  near(d[0], 0.25); near(d[1], 0.5); near(d[2], 0.25);
  near(d.reduce((a, b) => a + b, 0), 1);
});

test("win distribution: certainty edges", () => {
  assert.deepEqual(F.winDistribution([1, 0]), [0, 1, 0]);
});

test("ordinary accumulator", () => {
  const legs = [{ odds: 2, p: 0.5 }, { odds: 2, p: 0.5 }];
  const o = F.ordinary(legs, 10);
  near(o.totalOdds, 4);
  near(o.pAll, 0.25);
  near(o.expectedPayout, 10);          // fair game: 10 * 4 * 0.25
  near(o.expectedNet, 0);
  near(o.breakEvenUniformP, 0.5);
});

test("surviving-legs DP matches brute force for small slips", () => {
  const legs = [
    { odds: 1.8, p: 0.6 }, { odds: 2.2, p: 0.45 },
    { odds: 1.5, p: 0.7 }, { odds: 3.0, p: 0.3 },
  ];
  const maxLosses = 1;
  let brute = 0;
  for (let mask = 0; mask < 16; mask++) {
    let prob = 1, mult = 1, losses = 0;
    legs.forEach((l, i) => {
      if (mask & (1 << i)) { prob *= l.p; mult *= l.odds; } else { prob *= 1 - l.p; losses++; }
    });
    if (losses <= maxLosses) brute += prob * mult;
  }
  const dp = F.survivingLegs(legs, maxLosses, 100);
  near(dp.expectedPayout, 100 * brute, 1e-9);
});

test("surviving-legs with all must win equals ordinary expectation", () => {
  const legs = [{ odds: 1.9, p: 0.55 }, { odds: 2.4, p: 0.4 }, { odds: 1.6, p: 0.8 }];
  const a = F.survivingLegs(legs, 0, 25);
  const b = F.ordinary(legs, 25);
  near(a.expectedPayout, b.expectedPayout, 1e-9);
});

test("fixed-odds Flex: probabilities without bookmaker odds", () => {
  const legs = Array.from({ length: 5 }, () => ({ odds: 2, p: 0.5 }));
  const fx = F.fixedFlex(legs, 100, 3, null);
  near(fx.pMeet, 0.5);                 // P(>=3 of 5 fair) = 16/32
  near(fx.pExceed, 0.1875);            // P(>=4) = 6/32
  assert.equal(fx.expectedPayout, null);   // never invent the book's fixed odds
});

test("fixed-odds Flex: payout is threshold-based, not all-win based", () => {
  const legs = [
    { odds: 1.5, p: 1 }, { odds: 1.5, p: 1 }, { odds: 9, p: 0.5 },
  ];
  // need 2 of 3, book fixes Flex odds at 3.0: two certain legs meet it always
  const fx = F.fixedFlex(legs, 10, 2, 3.0);
  near(fx.pMeet, 1);
  near(fx.expectedPayout, 30);         // 10 * 3.0, even though the 9.0 leg may lose
  near(fx.breakEvenProb, 1 / 3);
});

test("uniform break-even p solves P(>=K) = target", () => {
  const p = F.uniformBreakEvenP(5, 3, 0.5);
  near(p, 0.5, 1e-6);                  // symmetric case
  const dist = F.winDistribution(new Array(6).fill(0.6));
  near(F.tailProb(dist, 4), 0.54432, 1e-9);
});

test("tier expectation refuses missing tiers", () => {
  const legs = [{ odds: 2, p: 0.5 }, { odds: 2, p: 0.5 }];
  const missing = F.tierExpectation(legs, 10, [4, null, 0]);
  assert.equal(missing.expectedPayout, null);
  assert.deepEqual(missing.missingLossCounts, [1]);
  const full = F.tierExpectation(legs, 10, [4, 1.5, 0]);
  // losses 0 (p .25)->40, 1 (p .5)->15, 2 (p .25)->0  => 10*(.25*4 + .5*1.5) = 17.5
  near(full.expectedPayout, 17.5);
});

test("expected value formula", () => {
  const ev = F.expectedValue(0.6, 2.0, 100);
  near(ev.ev, 20);                     // 0.6*100 - 0.4*100
  near(ev.evPerUnitStake, 0.2);
  near(ev.breakEvenOdds, 1 / 0.6);
  const ev2 = F.expectedValue(0.4, 2.0, 100);
  assert.ok(ev2.ev < 0);
});

test("invalid legs rejected", () => {
  assert.equal(F.ordinary([{ odds: 0.5, p: 0.5 }], 10), null);
  assert.equal(F.ordinary([{ odds: 2, p: 1.5 }], 10), null);
  assert.equal(F.summarise([], 10, 1, null, 0), null);
});

test("summarise includes Flex 3 / Flex 4 style thresholds where applicable", () => {
  const legs = Array.from({ length: 6 }, () => ({ odds: 1.8, p: 0.55 }));
  const s = F.summarise(legs, 50, 5, 4.0, 1);
  const ks = s.thresholdTable.map((r) => r.threshold);
  assert.ok(ks.includes(3) && ks.includes(4) && ks.includes(6) && ks.includes(5));
  for (let i = 1; i < ks.length; i++) assert.ok(ks[i] > ks[i - 1]);
});
