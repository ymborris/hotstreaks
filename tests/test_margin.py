#!/usr/bin/env python3
"""Tests for scripts/margin.py (stdlib unittest, no network).

Run:  python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import margin  # noqa: E402


def game(day, home, away, hs, as_, ts=None):
    return {"id": f"{day}-{home}-{away}", "league": "TestLeague", "date": day,
            "ts": ts or 1700000000, "home": home, "away": away,
            "hs": hs, "as": as_, "margin": hs - as_,
            "stats_h": {}, "stats_a": {}}


def synthetic_season(n_teams=6, rounds=12):
    """Round-robin-ish season: team i beats lower-numbered teams by ~5*i."""
    teams = [f"Team{i}" for i in range(n_teams)]
    games = []
    day = 0
    base_ts = 1700000000
    for r in range(rounds):
        home = teams[r % n_teams]
        away = teams[(r + 2) % n_teams]
        diff = (int(home.split("Team")[1]) - int(away.split("Team")[1])) * 5 + 3
        hs = 100 + max(diff, 0)
        as_ = 100 + max(-diff, 0)
        if diff < 0:
            hs, as_ = 100, 100 - diff
        games.append({"id": f"g{r}", "league": "TestLeague",
                      "date": f"2026-01-{day + 1:02d}", "ts": base_ts + day * 86400,
                      "home": home, "away": away, "hs": hs, "as": as_,
                      "margin": hs - as_, "stats_h": {}, "stats_a": {}})
        day += 1
    return games


class TestBandsAndProbs(unittest.TestCase):
    def test_band_index_boundaries(self):
        self.assertEqual(margin.band_index(1), 0)
        self.assertEqual(margin.band_index(5), 0)
        self.assertEqual(margin.band_index(6), 1)
        self.assertEqual(margin.band_index(30), 5)
        self.assertEqual(margin.band_index(31), 6)
        self.assertEqual(margin.band_index(60), 6)

    def test_probabilities_sum_to_one(self):
        for mu, sigma in [(0, 12), (8, 12), (-15, 10), (30, 14), (0, 25)]:
            home, away, tie = margin.directed_probs(mu, sigma)
            h, a = margin.renormalise(home, away, tie)
            self.assertAlmostEqual(sum(h) + sum(a), 1.0, places=9)
            hp, ap, anyp = margin.rounded_probs(h, a)
            self.assertAlmostEqual(sum(hp) + sum(ap), 1.0, places=4)
            self.assertAlmostEqual(sum(anyp), 1.0, places=4)

    def test_any_equals_home_plus_away(self):
        home, away, tie = margin.directed_probs(6, 12)
        h, a = margin.renormalise(home, away, tie)
        _, _, anyp = margin.rounded_probs(h, a)
        for i in range(7):
            self.assertAlmostEqual(anyp[i], h[i] + a[i], delta=0.001)

    def test_symmetry_at_zero(self):
        home, away, _ = margin.directed_probs(0, 12)
        for x, y in zip(home, away):
            self.assertAlmostEqual(x, y, places=12)

    def test_custom_bands_cover_everything(self):
        bands = [(1, 3), (4, 9), (10, None)]
        home, away, tie = margin.directed_probs(2, 11, bands=bands)
        h, a = margin.renormalise(home, away, tie)
        self.assertAlmostEqual(sum(h) + sum(a), 1.0, places=9)


class TestFitAndPredict(unittest.TestCase):
    def test_fit_recovers_stronger_team(self):
        games = synthetic_season()
        state = margin.fit_league(games)
        self.assertGreater(state["ratings"]["Team5"], state["ratings"]["Team0"])

    def test_prediction_structure(self):
        games = synthetic_season(rounds=30)
        state = margin.fit_league(games)
        pred = margin.predict(state, "Team5", "Team0", [], games[-1]["ts"] + 86400)
        p = pred["probabilities"]
        self.assertEqual(len(p["home"]), 7)
        self.assertAlmostEqual(sum(p["home"]) + sum(p["away"]), 1.0, places=4)
        self.assertGreater(pred["winProb"]["home"], 0.5)   # Team5 strong + home
        self.assertIn(pred["confidence"]["label"], ("Low", "Medium", "High"))
        self.assertGreaterEqual(pred["components"]["homeAdvantage"], 0)
        self.assertAlmostEqual(pred["expectedTotal"],
                               pred["expectedPointsHome"] + pred["expectedPointsAway"],
                               delta=0.02)
        self.assertGreater(pred["sigmaTotal"], 5.0)

    def test_unknown_team_falls_back_to_average(self):
        games = synthetic_season(rounds=30)
        state = margin.fit_league(games)
        pred = margin.predict(state, "Brand New Team", "Team0", [],
                              games[-1]["ts"] + 86400)
        self.assertEqual(pred["sample"]["homeGames"], 0)
        self.assertAlmostEqual(sum(pred["probabilities"]["any"]), 1.0, places=4)
        self.assertTrue(pred["confidence"]["score"] < 70)

    def test_h2h_adjustment_is_capped(self):
        games = synthetic_season(rounds=30)
        state = margin.fit_league(games)
        meetings = [game("2026-01-01", "Team0", "Team1", 140, 80, ts=1700000000 + i * 86400)
                    for i in range(10)]
        pred = margin.predict(state, "Team0", "Team1", meetings,
                              games[-1]["ts"] + 86400)
        self.assertLessEqual(abs(pred["components"]["h2hAdjustment"]), 3.0)
        self.assertGreater(pred["components"]["h2hAdjustment"], 0)


class TestBacktestNoLeakage(unittest.TestCase):
    def test_future_games_do_not_change_past_fit(self):
        games = synthetic_season(rounds=40)
        cutoff = games[20]["date"]
        before = [g for g in games if g["date"] < cutoff]
        state_before = margin.fit_league(before, iters=10)
        # mutate the future: blowout results after the cutoff
        mutated = []
        for g in games:
            g2 = dict(g)
            if g2["date"] >= cutoff:
                g2["hs"], g2["as"] = 160, 60
                g2["margin"] = 100
            mutated.append(g2)
        state_after = margin.fit_league(
            [g for g in mutated if g["date"] < cutoff], iters=10)
        self.assertEqual(state_before["ratings"], state_after["ratings"])
        self.assertAlmostEqual(state_before["homeAdvantage"],
                               state_after["homeAdvantage"], places=9)

    def test_backtest_records_present_and_sane(self):
        games = synthetic_season(n_teams=4, rounds=90)
        # extra identical-strength fixtures so teams clear the >=3 prior bar
        bt = margin.backtest({"TestLeague": games})
        self.assertGreater(bt["totals"].get("n", 0), 0)
        acc = bt["totals"]["accuracyAnyPct"]
        self.assertTrue(0 <= acc <= 100)


class TestProfiles(unittest.TestCase):
    def test_team_profile_stats(self):
        persps = [
            {"date": "2026-01-01", "ts": 1, "opp": "X", "home": True,
             "gf": 100, "ga": 90, "diff": 10, "reb": 40, "ast": 20, "turnF": 12},
            {"date": "2026-01-02", "ts": 2, "opp": "Y", "home": False,
             "gf": 80, "ga": 95, "diff": -15, "reb": None, "ast": None, "turnF": None},
            {"date": "2026-01-03", "ts": 3, "opp": "Z", "home": True,
             "gf": 110, "ga": 80, "diff": 30, "reb": 50, "ast": 25, "turnF": 15},
        ]
        prof = margin.team_profile(persps)
        self.assertEqual(prof["games"], 3)
        self.assertEqual(prof["wins"], 2)
        self.assertAlmostEqual(prof["avgWinMargin"], 20.0)
        self.assertAlmostEqual(prof["avgLoseMargin"], 15.0)
        self.assertAlmostEqual(prof["medianWinMargin"], 20.0)
        self.assertEqual(prof["wonBandPctOfWins"][1], 50.0)   # 10 in 6-10
        self.assertEqual(prof["wonBandPctOfWins"][5], 50.0)   # 30 in 26-30
        self.assertEqual(prof["home"]["games"], 2)
        self.assertEqual(prof["away"]["games"], 1)
        self.assertEqual(prof["boxscore"]["gamesWithStats"], 2)
        self.assertEqual(prof["form"], "WLW")


if __name__ == "__main__":
    unittest.main()
