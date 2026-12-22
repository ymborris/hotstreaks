"""Tests for the Highlightly provider in scripts/sports.py.

No key and no network in the sandbox: HTTP is mocked at the
_hl_get_json seam, and fixtures follow the documented /matches and
/leagues response shapes (probed 2026-12-22 from Highlightly's public
docs, which include full example payloads). The free tier (100
requests/day) is paced by design: league ids resolve once into state,
completed seasons sync once, and a quota guard stops fetching when the
allowance runs low. Without HIGHLIGHTLY_API_KEY everything no-ops.
"""

import os
import sys
import unittest
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import basketball_registry as reg
import sports


def match(**kw):
    m = {
        "id": 489389,
        "week": "17",
        "stage": "Regular Season",
        "date": "2026-12-22T19:30:00.000Z",
        "country": {"code": "ES", "name": "Spain", "logo": ""},
        "homeTeam": {"id": 11, "name": "Real Madrid"},
        "awayTeam": {"id": 12, "name": "FC Barcelona"},
        "league": {"id": 1635, "season": 2026, "name": "ACB"},
        "state": {"description": "Finished", "clock": 0,
                  "score": {"current": "91 - 84", "q1": "22 - 15", "q2": "17 - 33",
                            "q3": "11 - 27", "q4": "33 - 14", "overTime": ""}},
    }
    m.update(kw)
    return m


LEAGUE_ROW = {"id": 1635, "name": "ACB",
              "country": {"code": "ES", "name": "Spain", "logo": ""},
              "seasons": [{"season": 2026}, {"season": 2025}, {"season": 2024}]}


class FakeHTTP:
    """Serves canned /leagues and /matches payloads; records URLs."""

    def __init__(self, leagues=None, pages=None):
        self.leagues = leagues if leagues is not None else [LEAGUE_ROW]
        self.pages = pages or {}          # (leagueId, season, offset) -> payload
        self.urls = []

    def __call__(self, url):
        self.urls.append(url)
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        if "/leagues" in url:
            return {"data": self.leagues,
                    "pagination": {"totalCount": len(self.leagues), "offset": 0, "limit": 100}}
        key = (int(q["leagueId"][0]), int(q["season"][0]), int(q.get("offset", ["0"])[0]))
        if key in self.pages:
            return self.pages[key]
        return {"data": [], "pagination": {"totalCount": 0, "offset": key[2], "limit": 100}}

    def urls_with(self, frag):
        return [u for u in self.urls if frag in u]


class HLBase(unittest.TestCase):
    def setUp(self):
        self._orig_get = sports._hl_get_json
        self._orig_save = sports.save_state
        self._orig_env = os.environ.get("HIGHLIGHTLY_API_KEY")
        os.environ["HIGHLIGHTLY_API_KEY"] = "test-key"
        sports._HL_CACHE.clear()
        sports._HL_DISABLED = False
        sports._HL_REMAINING = None
        sports._STATE = {}
        sports.save_state = lambda st: None   # never touch the real state file in tests

    def tearDown(self):
        sports._hl_get_json = self._orig_get
        sports.save_state = self._orig_save
        sports._HL_CACHE.clear()
        sports._HL_DISABLED = False
        sports._HL_REMAINING = None
        sports._STATE = None
        if self._orig_env is None:
            os.environ.pop("HIGHLIGHTLY_API_KEY", None)
        else:
            os.environ["HIGHLIGHTLY_API_KEY"] = self._orig_env


class TestRegistryWiring(HLBase):
    def test_highlightly_leagues_registered(self):
        hl = {c["key"]: c for c in reg.ENABLED if c.get("provider") == "highlightly"}
        self.assertEqual(len(hl), 17)
        for key in ("acb", "lba", "lnb", "bcl", "bbl", "lnb-prob", "bsl",
                    "greek-basket-league", "israel-premier-league", "lkl",
                    "aba-league", "fiba-europe-cup", "b-league", "cba", "pba",
                    "cebl", "liga-nacional-arg"):
            self.assertIn(key, hl)
        self.assertEqual(hl["acb"]["label"], "ACB")
        self.assertEqual(hl["acb"]["provider_country"], "ES")
        self.assertIn("Lega A", hl["lba"]["hl_names"])
        # the other providers are untouched
        espn = {c["key"] for c in reg.ENABLED if c.get("provider", "espn") == "espn"}
        self.assertEqual(len(espn), 11)
        el = {c["key"] for c in reg.ENABLED if c.get("provider") == "euroleague"}
        self.assertEqual(el, {"euroleague", "eurocup"})

    def test_requested_list_pruned(self):
        labels = [c["label"] for c in reg.REQUESTED_NOT_IN_CATALOGUE]
        self.assertEqual(labels, ["FIBA Olympic qualifying competitions"])

    def test_sports_wiring(self):
        keys = [k for k, _l, _f in sports.LEAGUE_SOURCES["basketball"]]
        self.assertEqual(len(keys), 30)
        for key in ("acb", "bcl", "bbl", "cba"):
            self.assertIn(key, keys)
        self.assertFalse(any(k[1] in keys and sports._BB_BY_KEY[k[1]].get("provider") == "highlightly"
                             for k in sports.ESPNSRC))
        self.assertIsNotNone(sports._highlightly_spec("acb"))
        self.assertIsNone(sports._highlightly_spec("nba"))
        self.assertIsNone(sports._highlightly_spec("euroleague"))


class TestNoKeyGate(HLBase):
    def test_no_key_noops_without_marking_failure(self):
        del os.environ["HIGHLIGHTLY_API_KEY"]
        sports._hl_get_json = FakeHTTP()   # must never be called
        sports._hl_get_json = self._orig_get
        self.assertEqual(sports.fetch_highlightly_day("acb", "2026-12-22"), [])
        self.assertEqual(sports.highlightly_upcoming("acb"), {})
        self.assertIsNone(sports._hl_resolve("acb"))
        # nothing recorded in state: adding the secret later works at once
        self.assertFalse(sports._STATE.get("hl_leagues"))  # diagnostics may note hl_status, but no league failure is recorded


class TestPickLeague(HLBase):
    def rows(self):
        return [
            {"id": 1, "name": "ACB", "country": {"code": "ES"}},
            {"id": 2, "name": "ACB Gold", "country": {"code": "ES"}},
            {"id": 3, "name": "ACB", "country": {"code": "US"}},
        ]

    def test_exact_match_and_country(self):
        picked = sports._hl_pick_league(self.rows(), ["ACB"], "ES")
        self.assertEqual(picked["id"], 1)

    def test_country_enforced(self):
        picked = sports._hl_pick_league(self.rows(), ["ACB Gold"], "US")
        self.assertIsNone(picked)

    def test_substring_fallback(self):
        rows = [{"id": 9, "name": "Lega Basket Serie A", "country": {"code": "IT"}}]
        picked = sports._hl_pick_league(rows, ["Lega A", "Serie A"], "IT")
        self.assertEqual(picked["id"], 9)

    def test_no_match(self):
        self.assertIsNone(sports._hl_pick_league(self.rows(), ["Z Liga"], "ES"))
        self.assertIsNone(sports._hl_pick_league([], ["ACB"], "ES"))
        self.assertIsNone(sports._hl_pick_league(None, ["ACB"], "ES"))


class TestParseMatch(HLBase):
    def test_finished_match(self):
        p = sports._hl_parse_match(match())
        self.assertEqual((p["home"], p["away"]), ("Real Madrid", "FC Barcelona"))
        self.assertEqual((p["hs"], p["as"]), (91, 84))
        self.assertTrue(p["played"])
        self.assertEqual(p["date"], "2026-12-22")
        self.assertEqual(p["id"], "hl-489389")
        self.assertEqual(p["season"], 2026)

    def test_overtime_and_awarded_are_played(self):
        ot = sports._hl_parse_match(match(state={
            "description": "Finished after over time",
            "score": {"current": "105 - 104"}}))
        self.assertTrue(ot["played"])
        self.assertEqual((ot["hs"], ot["as"]), (105, 104))
        aw = sports._hl_parse_match(match(state={
            "description": "Awarded", "score": {"current": "20 - 0"}}))
        self.assertTrue(aw["played"])

    def test_not_started(self):
        p = sports._hl_parse_match(match(state={
            "description": "Not started", "score": {"current": ""}}))
        self.assertFalse(p["played"])
        self.assertIsNone(p["hs"])

    def test_bad_score_string(self):
        p = sports._hl_parse_match(match(state={
            "description": "Finished", "score": {"current": "91:84"}}))
        self.assertTrue(p["played"])
        self.assertIsNone(p["hs"])
        self.assertIsNone(p["as"])

    def test_unusable_rejected(self):
        self.assertIsNone(sports._hl_parse_match("junk"))
        self.assertIsNone(sports._hl_parse_match(match(homeTeam={"id": 1})))
        self.assertIsNone(sports._hl_parse_match(match(date="")))


class TestFetchAndEnsure(HLBase):
    def test_pagination(self):
        orig_page = sports.HL_PAGE
        sports.HL_PAGE = 2
        try:
            m1, m2, m3 = match(id=1), match(id=2), match(id=3)
            fake = FakeHTTP(pages={
                (1635, 2026, 0): {"data": [m1, m2],
                                  "pagination": {"totalCount": 3, "offset": 0, "limit": 2}},
                (1635, 2026, 2): {"data": [m3],
                                  "pagination": {"totalCount": 3, "offset": 2, "limit": 2}},
            })
            sports._hl_get_json = fake
            games = sports._hl_fetch_season(1635, 2026)
            self.assertEqual([g["id"] for g in games], ["hl-1", "hl-2", "hl-3"])
            self.assertEqual(len(fake.urls_with("/matches")), 2)
            self.assertIn("offset=2", fake.urls_with("/matches")[1])
        finally:
            sports.HL_PAGE = orig_page

    def test_failed_page_discards_season(self):
        fake = FakeHTTP(pages={
            (1635, 2026, 0): {"data": [match(id=1)] * 1,
                              "pagination": {"totalCount": 5, "offset": 0, "limit": 100}},
        })
        # force a failure on the second page by making totalCount large
        # but returning None via the disabled flag mid-fetch
        def flaky(url):
            if "offset=0" in url:
                return fake(url)
            sports._HL_DISABLED = True
            return None
        sports._hl_get_json = flaky
        orig_page = sports.HL_PAGE
        sports.HL_PAGE = 1
        try:
            self.assertIsNone(sports._hl_fetch_season(1635, 2026))
        finally:
            sports.HL_PAGE = orig_page

    def test_resolve_caches_in_state(self):
        fake = FakeHTTP()
        sports._hl_get_json = fake
        entry = sports._hl_resolve("acb")
        self.assertEqual(entry["id"], 1635)
        self.assertEqual(entry["seasons"], [2026, 2025, 2024])
        again = sports._hl_resolve("acb")
        self.assertEqual(again["id"], 1635)
        self.assertEqual(len(fake.urls_with("/leagues")), 1)   # second call from cache

    def test_completed_season_skipped(self):
        sports._STATE = {"hl_leagues": {"acb": {"id": 1635, "seasons": [2026, 2025]}},
                        "hl_synced": {"acb": [2025]}}
        fake = FakeHTTP(pages={
            (1635, 2026, 0): {"data": [match(id=7)],
                              "pagination": {"totalCount": 1, "offset": 0, "limit": 100}},
        })
        sports._hl_get_json = fake
        out = sports._highlightly_ensure("acb")
        self.assertEqual(set(out), {2026})
        self.assertFalse(any("season=2025" in u for u in fake.urls_with("/matches")))

    def test_day_filter_and_upcoming(self):
        today = sports.datetime.now(sports.WAT).date()

        def iso(days_ahead):
            from datetime import time as dtime
            dt = (sports.datetime.combine(today + sports.timedelta(days=days_ahead),
                                          dtime(18, 30), tzinfo=sports.WAT)
                  .astimezone(sports.timezone.utc))
            return dt.strftime("%Y-%m-%dT%H:%M:%SZ")

        played = sports._hl_parse_match(match(date=iso(0)))
        future = sports._hl_parse_match(match(
            id=99, date=iso(2),
            state={"description": "Not started", "score": {"current": ""}}))
        sports._HL_CACHE["acb"] = {2026: [played, future]}
        rows = sports.fetch_highlightly_day("acb", str(today))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["league"], "ACB")
        self.assertEqual(rows[0]["x"]["highlightly"], "hl-489389")
        up = sports.highlightly_upcoming("acb")
        self.assertEqual(set(up), {"Real Madrid", "FC Barcelona"})
        self.assertEqual(up["Real Madrid"][0]["iso"], iso(2))


class TestQuotaGuards(HLBase):
    def test_remaining_below_threshold_disables(self):
        sports._HL_REMAINING = 10
        self.assertIsNone(sports._hl_get_json("https://basketball.highlightly.net/matches"))
        self.assertTrue(sports._HL_DISABLED)

    def test_401_disables(self):
        orig = urllib.request.urlopen

        def boom(url, timeout=None):
            raise urllib.error.HTTPError(url, 401, "Unauthorized", None, None)
        urllib.request.urlopen = boom
        try:
            self.assertIsNone(sports._hl_get_json("https://basketball.highlightly.net/matches"))
            self.assertTrue(sports._HL_DISABLED)
        finally:
            urllib.request.urlopen = orig

    def test_429_disables_without_matching_failure(self):
        orig = urllib.request.urlopen

        def boom(url, timeout=None):
            raise urllib.error.HTTPError(url, 429, "Too Many", None, None)
        urllib.request.urlopen = boom
        try:
            self.assertIsNone(sports._hl_get_json("https://basketball.highlightly.net/matches"))
            self.assertTrue(sports._HL_DISABLED)
            # resolve must not record a 7-day failure while disabled
            self.assertIsNone(sports._hl_resolve("acb"))
            self.assertFalse(sports._STATE.get("hl_leagues"))  # diagnostics may note hl_status, but no league failure is recorded
        finally:
            urllib.request.urlopen = orig


if __name__ == "__main__":
    unittest.main()


class TestHighlightlyDiagnostics(unittest.TestCase):
    """State-file diagnostics + RapidAPI-host fallback."""

    def setUp(self):
        self._orig_save = sports.save_state
        self._orig_env = os.environ.get("HIGHLIGHTLY_API_KEY")
        self._orig_urlopen = urllib.request.urlopen
        self._orig_base = sports.HL_BASE
        sports.save_state = lambda st: None
        sports._STATE = {}
        sports._HL_DISABLED = False
        sports._HL_REMAINING = None
        sports._HL_KEY_CHECKED = False
        sports._HL_STATUS.clear()
        sports.HL_BASE = "https://basketball.highlightly.net"

    def tearDown(self):
        sports.save_state = self._orig_save
        urllib.request.urlopen = self._orig_urlopen
        sports.HL_BASE = self._orig_base
        sports._HL_DISABLED = False
        sports._HL_KEY_CHECKED = False
        sports._HL_STATUS.clear()
        if self._orig_env is None:
            os.environ.pop("HIGHLIGHTLY_API_KEY", None)
        else:
            os.environ["HIGHLIGHTLY_API_KEY"] = self._orig_env

    def test_missing_key_noted_in_state(self):
        os.environ.pop("HIGHLIGHTLY_API_KEY", None)
        sports._HL_KEY_CHECKED = False
        self.assertIsNone(sports._hl_resolve("acb"))
        self.assertEqual(sports._STATE["hl_status"]["key_present"], False)

    def test_rapidapi_fallback_on_direct_401(self):
        os.environ["HIGHLIGHTLY_API_KEY"] = "test-key"
        calls = []

        class Resp:
            headers = {}

            def read(self):
                return b'{"data": []}'

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake_urlopen(req, timeout=30):
            calls.append(req.full_url)
            if "rapidapi.com" not in req.full_url:
                raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", None, None)
            return Resp()

        urllib.request.urlopen = fake_urlopen
        j = sports._hl_get_json(sports.HL_BASE + "/leagues?leagueName=ACB")
        self.assertEqual(j, {"data": []})
        self.assertEqual(sports.HL_BASE, sports.HL_RAPIDAPI_BASE)
        self.assertEqual(sports._STATE["hl_status"]["host"], sports.HL_RAPIDAPI_BASE)
        self.assertEqual(sports._STATE["hl_status"]["key_present"], True)
        self.assertEqual(len(calls), 2)

    def test_both_hosts_401_disables_and_notes(self):
        os.environ["HIGHLIGHTLY_API_KEY"] = "test-key"

        def boom(req, timeout=30):
            raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", None, None)

        urllib.request.urlopen = boom
        j = sports._hl_get_json("https://basketball.highlightly.net/leagues?leagueName=ACB")
        self.assertIsNone(j)
        self.assertTrue(sports._HL_DISABLED)
        self.assertEqual(sports._STATE["hl_status"]["disabled_reason"], "http_403")
