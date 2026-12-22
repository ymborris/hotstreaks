"""Tests for the EuroLeague public-feed provider in scripts/sports.py.

The sandbox cannot reach api-live.euroleague.net, so these tests pin the
parser against the response shapes probed on 2026-12-22 (seasons list in
a ``data`` envelope; games carrying local/road teams, a ``played`` flag,
local + UTC datetimes, and integer scores) and exercise the candidate
field-name variants the defensive parser accepts, because the feed is
unofficial and its exact keys may drift. A game whose score cannot be
parsed must be skipped, never fabricated.
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import basketball_registry as reg
import sports


def game(**kw):
    g = {
        "gameCode": 378,
        "played": True,
        "dateTimeLocal": "2026-12-22T20:30:00",
        "dateTimeUTC": "2026-12-22T19:30:00Z",
        "localTeam": {"code": "BAR", "name": "FC Barcelona"},
        "roadTeam": {"code": "PAR", "name": "Partizan Mozzart Bet Belgrade"},
        "scoreLocal": 91,
        "scoreRoad": 84,
        "venue": {"name": "PALAU BLAUGRANA", "code": "AMH"},
        "round": 17,
    }
    g.update(kw)
    return g


class TestRegistry(unittest.TestCase):
    def test_euroleague_and_eurocup_enabled_via_feed(self):
        el = reg.BY_KEY["euroleague"]
        self.assertTrue(el["enabled"])
        self.assertEqual(el["provider"], "euroleague")
        self.assertEqual(el["provider_slug"], "E")
        self.assertEqual(el["label"], "EuroLeague")
        ec = reg.BY_KEY["eurocup"]
        self.assertTrue(ec["enabled"])
        self.assertEqual(ec["provider"], "euroleague")
        self.assertEqual(ec["provider_slug"], "U")
        self.assertEqual(ec["label"], "EuroCup")

    def test_espn_enabled_set_unchanged(self):
        espn = {c["key"] for c in reg.ENABLED if c.get("provider", "espn") == "espn"}
        self.assertEqual(espn, {"nba", "wnba", "ncaam", "ncaaw", "gleague", "nbl",
                                "nbb", "fiba", "fiba-americas", "olympics-men",
                                "olympics-women"})

    def test_eurocup_no_longer_requested_missing(self):
        labels = [c["label"] for c in reg.REQUESTED_NOT_IN_CATALOGUE]
        self.assertNotIn("EuroCup", labels)
        # BCL likewise moved out when it was wired via Highlightly
        self.assertNotIn("Basketball Champions League (BCL)", labels)

    def test_sports_wiring(self):
        bb = sports.LEAGUE_SOURCES["basketball"]
        keys = [k for k, _label, _f in bb]
        self.assertIn("euroleague", keys)
        self.assertIn("eurocup", keys)
        self.assertIn("euroleague", sports.UPCOMING_FEEDS)
        # EuroLeague-feed leagues must NOT be in the ESPN source map,
        # or espn_parts/stats would treat game codes as ESPN event ids.
        self.assertFalse(any(k[1] == "euroleague" for k in sports.ESPNSRC))
        self.assertFalse(any(k[1] == "eurocup" for k in sports.ESPNSRC))
        with self.assertRaises(KeyError):
            sports.espn_parts("euroleague")


class TestListEnvelope(unittest.TestCase):
    def test_envelopes(self):
        self.assertEqual(sports._el_list([1, 2]), [1, 2])
        self.assertEqual(sports._el_list({"data": [1]}), [1])
        self.assertEqual(sports._el_list({"games": [2]}), [2])
        self.assertEqual(sports._el_list(None), [])
        self.assertEqual(sports._el_list("junk"), [])
        self.assertEqual(sports._el_list({"nope": []}), [])


class TestParseGame(unittest.TestCase):
    def test_played_game_top_level_scores(self):
        p = sports._el_parse_game(game(), "E", "E2026", 0)
        self.assertIsNotNone(p)
        self.assertEqual(p["home"], "FC Barcelona")
        self.assertEqual(p["away"], "Partizan Mozzart Bet Belgrade")
        self.assertEqual((p["hs"], p["as"]), (91, 84))
        self.assertIs(p["played"], True)
        self.assertEqual(p["date"], "2026-12-22")   # WAT date of 19:30Z
        self.assertEqual(p["id"], "euro-E-E2026-378")
        self.assertEqual(p["venue"], "PALAU BLAUGRANA")

    def test_team_level_points_variant(self):
        g = game()
        del g["scoreLocal"], g["scoreRoad"]
        g["localTeam"] = {"name": "FC Barcelona", "points": 88}
        g["roadTeam"] = {"name": "Partizan Mozzart Bet Belgrade", "points": 79}
        p = sports._el_parse_game(g, "E", "E2026", 0)
        self.assertEqual((p["hs"], p["as"]), (88, 79))

    def test_quarter_lists_variant(self):
        g = game()
        del g["scoreLocal"], g["scoreRoad"]
        g["localPointsByQuarter"] = [25, 20, 22, 24]          # sums to 91
        g["roadPointsByQuarter"] = [20, 21, 20, 23, 84]       # quarters + total
        p = sports._el_parse_game(g, "E", "E2026", 0)
        self.assertEqual((p["hs"], p["as"]), (91, 84))

    def test_local_road_keys_and_name_fallbacks(self):
        g = game(localTeam=None, roadTeam=None)
        g["local"] = {"editorialName": "Barca SC"}
        g["road"] = {"abbreviatedName": "Partizan"}
        p = sports._el_parse_game(g, "E", "E2026", 0)
        self.assertEqual((p["home"], p["away"]), ("Barca SC", "Partizan"))

    def test_unplayed_game_parsed_but_flagged(self):
        p = sports._el_parse_game(game(played=False, scoreLocal=0, scoreRoad=0),
                                  "E", "E2026", 0)
        self.assertIs(p["played"], False)
        self.assertEqual((p["hs"], p["as"]), (0, 0))

    def test_missing_score_stays_none(self):
        g = game()
        del g["scoreLocal"], g["scoreRoad"]
        p = sports._el_parse_game(g, "E", "E2026", 0)
        self.assertIsNone(p["hs"])
        self.assertIsNone(p["as"])

    def test_unusable_games_rejected(self):
        self.assertIsNone(sports._el_parse_game("junk", "E", "E2026", 0))
        self.assertIsNone(sports._el_parse_game(game(localTeam={}, roadTeam={}),
                                                "E", "E2026", 0))
        g = game()
        del g["dateTimeUTC"], g["dateTimeLocal"]
        self.assertIsNone(sports._el_parse_game(g, "E", "E2026", 0))


class TestDayAndUpcoming(unittest.TestCase):
    def setUp(self):
        sports._EL_CACHE.clear()

    def tearDown(self):
        sports._EL_CACHE.clear()

    def seed(self, *raw_games):
        parsed = [sports._el_parse_game(g, "E", "E2026", i)
                  for i, g in enumerate(raw_games)]
        sports._EL_CACHE["E"] = {"E2026": [p for p in parsed if p]}

    def test_fetch_day_filters(self):
        today = game()
        other_day = game(gameCode=371, dateTimeUTC="2026-12-20T19:30:00Z",
                         dateTimeLocal="2026-12-20T20:30:00")
        unplayed = game(gameCode=380, played=False, scoreLocal=0, scoreRoad=0)
        no_score = game(gameCode=372)
        del no_score["scoreLocal"], no_score["scoreRoad"]
        self.seed(today, other_day, unplayed, no_score)
        rows = sports.fetch_euroleague_day("euroleague", "2026-12-22")
        self.assertEqual(len(rows), 1)
        r = rows[0]
        self.assertEqual(r["league"], "EuroLeague")
        self.assertEqual(r["h"]["n"], "FC Barcelona")
        self.assertEqual((r["hs"], r["as"]), (91, 84))
        self.assertEqual(r["x"]["euroleague"], "euro-E-E2026-378")
        # routing through the generic league fetcher works identically
        via = sports.league_fetcher("basketball", "euroleague", "2026-12-22")
        self.assertEqual(len(via), 1)
        # and an ESPN league never touches this provider
        self.assertIsNone(sports._euroleague_provider("nba"))
        self.assertIsNone(sports._euroleague_provider("nope"))

    def test_upcoming_window(self):
        today = sports.datetime.now(sports.WAT).date()

        def iso(days_ahead):
            from datetime import time as dtime
            dt = (sports.datetime.combine(today + sports.timedelta(days=days_ahead),
                                          dtime(18, 30), tzinfo=sports.WAT)
                  .astimezone(sports.timezone.utc))
            return dt.strftime("%Y-%m-%dT%H:%M:%SZ")

        soon = game(gameCode=381, played=False, scoreLocal=0, scoreRoad=0,
                    dateTimeUTC=iso(2), dateTimeLocal=iso(2))
        played = game(gameCode=382, dateTimeUTC=iso(3), dateTimeLocal=iso(3))
        far = game(gameCode=383, played=False, scoreLocal=0, scoreRoad=0,
                   dateTimeUTC=iso(40), dateTimeLocal=iso(40))
        self.seed(soon, played, far)
        up = sports.euroleague_upcoming("euroleague")
        self.assertEqual(set(up), {"FC Barcelona", "Partizan Mozzart Bet Belgrade"})
        for rows in up.values():
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["league"], "EuroLeague")
            self.assertEqual(rows[0]["iso"], iso(2))
        via = sports.upcoming_for("euroleague")
        self.assertEqual(set(via), set(up))


if __name__ == "__main__":
    unittest.main()


class TestRealFeedShape(unittest.TestCase):
    """Parser against the live feed's actual game shape (sampled from
    the API via state diagnostics, 2026-12-22): teams nest under
    local/road -> club.name, totals at local.score / road.score,
    utcDate for the kickoff instant."""

    def test_real_shape_parses(self):
        g = {
            "id": "b4377faa-0f7f-445d-a2c6-d66d20f6", "gameCode": 379,
            "played": True, "round": 17, "roundName": "Round 17",
            "utcDate": "2026-12-22T18:30:00Z", "date": "2026-12-22T20:30:00",
            "localDate": "2026-12-22T20:30:00",
            "local": {"club": {"name": "FC Barcelona", "abbreviatedName": "FC Barcelona",
                                "editorialName": "Barca", "code": "BAR"},
                      "score": 91,
                      "partials": {"partials1": 22, "partials2": 20, "partials3": 25,
                                   "partials4": 24, "extraPeriods": {}}},
            "road": {"club": {"name": "Partizan Mozzart Bet Belgrade", "code": "PAR"},
                     "score": 84,
                     "partials": {"partials1": 20, "partials2": 21, "partials3": 19,
                                  "partials4": 24, "extraPeriods": {}}},
        }
        p = sports._el_parse_game(g, "E", "E2026", 0)
        self.assertIsNotNone(p)
        self.assertEqual(p["home"], "FC Barcelona")
        self.assertEqual(p["away"], "Partizan Mozzart Bet Belgrade")
        self.assertEqual((p["hs"], p["as"]), (91, 84))
        self.assertEqual(p["played"], True)
        self.assertEqual(p["date"], "2026-12-22")
        self.assertEqual(p["id"], "euro-E-E2026-379")


class TestSeasonCacheImport(unittest.TestCase):
    """Empty day string = return every played game in the season
    cache (used by the main loop's one-pass bulk import)."""

    def setUp(self):
        sports._EL_CACHE.clear()

    def tearDown(self):
        sports._EL_CACHE.clear()

    def test_empty_day_returns_all_played(self):
        sports._EL_CACHE["E"] = {"E2026": [
            {"id": "euro-E-E2026-1", "date": "2026-12-20", "iso": "2026-12-20T18:00:00Z", "ts": 0, "season": "E2026", "played": True,
             "hs": 90, "as": 80, "home": "A", "away": "B", "venue": "", "round": "1"},
            {"id": "euro-E-E2026-2", "date": "2026-12-21", "iso": "2026-12-21T18:00:00Z", "ts": 0, "season": "E2026", "played": False,
             "hs": 0, "as": 0, "home": "C", "away": "D", "venue": "", "round": "1"},
        ]}
        rows = sports.fetch_euroleague_day("euroleague", "")
        self.assertEqual(len(rows), 1)
        self.assertEqual(sports.fetch_euroleague_day("euroleague", "2026-12-21"), [])
        self.assertEqual(len(sports.fetch_euroleague_day("euroleague", "2026-12-20")), 1)
