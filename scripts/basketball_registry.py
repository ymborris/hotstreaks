#!/usr/bin/env python3
"""
Hot Streaks — basketball competition registry
==============================================

One scalable registry for every basketball competition Hot Streaks knows
about. Adding a league is a registry entry, not a rewrite: ``enabled``
competitions flow into ``scripts/sports.py`` (ESPN source map, day walker,
upcoming fixtures) and into ``scripts/margin.py`` (competition baselines),
while disabled ones are reported with the reason they are not enabled.

Two providers feed the enabled competitions:

- ESPN's keyless scoreboard (``site.web.api.espn.com``), the host the
  existing NBA/NCAA pipeline already uses. ESPN's core API catalogue
  (``sports.core.api.espn.com/v2/sports/basketball/leagues``) listed 21
  basketball leagues when verified on 2026-12-22; ACB, LBA and LNB are
  catalogue stubs there (metadata, empty calendar, no events) and stay
  disabled. ESPN also lists EuroLeague but returns no events for it, so
  EuroLeague/EuroCup come from the second provider instead.
- EuroLeague Basketball's public Competition Engine feed
  (``api-live.euroleague.net``), the same unauthenticated JSON behind
  euroleaguebasketball.net: seasons and full-season games lists for
  ``E`` (EuroLeague) and ``U`` (EuroCup). Verified 2026-12-22 -- the
  seasons endpoints list E2026/U2026 as current and the E games endpoint
  returns the complete 380-game schedule with scores. Competitions served
  by this provider carry ``"provider": "euroleague"`` and their
  ``provider_slug`` is the competition code, not an ESPN slug.
- Highlightly's Basketball API (``basketball.highlightly.net``): a
  free-tier aggregator (100 requests/day, no card) covering 340+ leagues
  including ACB, BBL, LNB, Lega A, BSL, Greek Basket League, B.League and
  CBA. Key-gated via the ``HIGHLIGHTLY_API_KEY`` env var (a GitHub Actions
  secret); without a key the fetcher no-ops and these competitions stay
  honestly at ``enabled_no_data_yet``. League ids are discovered at
  runtime by name (``hl_names`` candidates + optional
  ``provider_country``), never guessed. The daily quota is paced by
  design: seasons sync once into state, completed seasons are then
  skipped, and a quota guard stops fetching when the day's allowance
  runs low.

A league is only claimed as supported once its provider actually returns
fixtures/results -- catalogue presence alone never enables a league.

Status meanings
---------------
enabled            Provider verified to return events (probed 2026-12-22),
                   or -- for Highlightly entries -- attempted nightly when
                   HIGHLIGHTLY_API_KEY is set. margin.py only reports a
                   league as supported once games are actually stored.
catalogue_stub     ESPN lists the league but returns no events/calendar.
excluded_exhibition ESPN carries it, but the squads are exhibition/summer
                   sides sharing NBA franchise names, which would corrupt
                   the NBA team histories.
not_in_catalogue   Requested competition that ESPN does not list at all.

``window_dates`` are verified calendar dates for dormant tournaments whose
short window a generic day-walker could step over. The sports pipeline
fetches any window date it has not already stored (tracked in
data/sports_state.json), so enabling a future tournament is a registry edit.

Labels are load-bearing: "NBA", "WNBA", "NCAA men" and "NCAA women" must stay
byte-identical to the labels already stored in data/sports_history/
basketball.jsonl, or existing history would split in two.
"""

from __future__ import annotations

# internal key (stable, used in cursors/state), display label (stored in
# history files), ESPN provider slug, enabled flag, status, note, windows.
COMPETITIONS = [
    # ---------------------------------------------------- already supported
    {"key": "nba", "label": "NBA", "provider_slug": "nba", "enabled": True,
     "status": "enabled",
     "note": "Existing pipeline league; ESPN scoreboard events verified."},
    {"key": "wnba", "label": "WNBA", "provider_slug": "wnba", "enabled": True,
     "status": "enabled",
     "note": "Existing pipeline league; ESPN scoreboard events verified."},
    {"key": "ncaam", "label": "NCAA men", "provider_slug": "mens-college-basketball",
     "enabled": True, "status": "enabled",
     "note": "Existing pipeline league; ESPN scoreboard events verified."},
    {"key": "ncaaw", "label": "NCAA women", "provider_slug": "womens-college-basketball",
     "enabled": True, "status": "enabled",
     "note": "Existing pipeline league; ESPN scoreboard events verified."},

    # ------------------------------------------- newly verified from ESPN
    {"key": "gleague", "label": "NBA G League", "provider_slug": "nba-development",
     "enabled": True, "status": "enabled",
     "note": ("Verified 2026-12-22: scoreboard returned completed games on "
              "2026-12-20 (e.g. Raptors 905 at Salt Lake City Stars).")},
    {"key": "nbl", "label": "NBL", "provider_slug": "nbl", "enabled": True,
     "status": "enabled",
     "note": ("Verified 2026-12-22: Australia's National Basketball League; "
              "scoreboard returned completed games on 2026-12-20 "
              "(Perth Wildcats at Cairns Taipans).")},
    {"key": "nbb", "label": "NBB", "provider_slug": "nbb", "enabled": True,
     "status": "enabled",
     "note": ("Verified 2026-12-22: Brazil's Novo Basquete Brasil; "
              "scoreboard returned the 2026-12-15 fixture "
              "(Flamengo at Corinthians).")},
    {"key": "fiba", "label": "FIBA World Cup", "provider_slug": "fiba",
     "enabled": True, "status": "enabled",
     "note": ("Verified 2026-12-22: ESPN's 2026 season under this slug is the "
              "FIBA Women's World Cup (4-13 Sep 2026 calendar, incl. the "
              "3rd-place game Spain-Germany on 2026-09-13). Dormant between "
              "tournaments; window_dates below are the verified calendar."),
     "window_dates": ["2026-09-04", "2026-09-05", "2026-09-06", "2026-09-07",
                      "2026-09-08", "2026-09-09", "2026-09-10", "2026-09-12",
                      "2026-09-13"]},
    {"key": "fiba-americas", "label": "FIBA Americas", "provider_slug": "fiba-americas",
     "enabled": True, "status": "enabled",
     "note": ("Verified 2026-12-22: scoreboard returned a completed game on "
              "2026-12-15 (Argentina at Bahamas). Sparse qualifier windows -- "
              "treat as limited historical data until samples build up.")},
    {"key": "olympics-men", "label": "Olympics men",
     "provider_slug": "mens-olympics-basketball", "enabled": True,
     "status": "enabled",
     "note": ("Verified 2026-12-22: Paris 2024 scoreboard complete "
              "(27 Jul - 10 Aug 2024 game dates verified). Dormant until the "
              "next Olympics."),
     "window_dates": ["2024-07-27", "2024-07-28", "2024-07-30", "2024-07-31",
                      "2024-08-02", "2024-08-03", "2024-08-06", "2024-08-08",
                      "2024-08-10"]},
    {"key": "olympics-women", "label": "Olympics women",
     "provider_slug": "womens-olympics-basketball", "enabled": True,
     "status": "enabled",
     "note": ("Verified 2026-12-22: Paris 2024 calendar and core-API events "
              "verified (medal games on 2024-08-11). Dormant until the next "
              "Olympics."),
     "window_dates": ["2024-07-28", "2024-07-29", "2024-07-31", "2024-08-01",
                      "2024-08-03", "2024-08-04", "2024-08-07", "2024-08-09",
                      "2024-08-11"]},

    # ------------------------------------ EuroLeague-feed competitions
    # ---------------------- Highlightly-served competitions (free tier)
    {"key": "acb", "label": "ACB", "provider": "highlightly",
     "provider_slug": "ACB", "provider_country": "ES",
     "hl_names": ["ACB", "Liga ACB"],
     "enabled": True, "status": "enabled",
     "note": ("Spain's Liga ACB via the Highlightly Basketball API (free "
              "tier). ESPN lists ACB but returns no events; ACB's own "
              "api2.acb.com needs a site-bundle key and its terms restrict "
              "database reuse, so it stays unwired. Enabled here means "
              "'attempted nightly when HIGHLIGHTLY_API_KEY is set' -- "
              "supported only once games are actually stored.")},
    {"key": "euroleague", "label": "EuroLeague", "provider": "euroleague",
     "provider_slug": "E", "enabled": True, "status": "enabled",
     "note": ("Served by EuroLeague Basketball's public feed "
              "(api-live.euroleague.net), NOT ESPN: ESPN lists a Euroleague "
              "league id but returns an empty calendar and zero events "
              "(probed 2026-12-22). The official feed was verified the same "
              "day: its seasons endpoint lists E2026 (2026-27) as current "
              "and the games endpoint returns the full 380-game schedule "
              "with scores. sports.py syncs the current season plus the "
              "previous two; the day-walker backfills over the first runs.")},
    {"key": "eurocup", "label": "EuroCup", "provider": "euroleague",
     "provider_slug": "U", "enabled": True, "status": "enabled",
     "note": ("EuroLeague Basketball's second-tier club competition, same "
              "public feed as EuroLeague (competition code U). Verified "
              "2026-12-22: the seasons endpoint lists U2026 (2026-27) as "
              "current. Previously recorded as not-in-catalogue because "
              "ESPN does not list it at all.")},
    {"key": "lba", "label": "Lega Basket Serie A", "provider": "highlightly",
     "provider_slug": "Lega A", "provider_country": "IT",
     "hl_names": ["Lega A", "Lega Basket Serie A", "Serie A"],
     "enabled": True, "status": "enabled",
     "note": ("Italy's Lega Basket Serie A via Highlightly ('Lega A'). "
              "ESPN lists it but returns no events (probed 2026-12-22).")},
    {"key": "lnb", "label": "LNB Élite", "provider": "highlightly",
     "provider_slug": "LNB", "provider_country": "FR",
     "hl_names": ["LNB", "LNB Élite", "Betclic Élite", "Pro A"],
     "enabled": True, "status": "enabled",
     "note": ("France's LNB Élite via Highlightly ('LNB'). ESPN's 'lnb' slug "
              "was an ambiguous, eventless listing (probed 2026-12-22) and "
              "is not what serves this competition.")},

    # More Highlightly-served competitions. Discovery is by name at
    # runtime; a league Highlightly does not carry stays honestly at
    # enabled_no_data_yet instead of being faked.
    {"key": "bcl", "label": "Basketball Champions League",
     "provider": "highlightly", "provider_slug": "Basketball Champions League",
     "hl_names": ["Basketball Champions League", "Champions League"],
     "enabled": True, "status": "enabled",
     "note": "FIBA's Basketball Champions League via Highlightly."},
    {"key": "bbl", "label": "BBL", "provider": "highlightly",
     "provider_slug": "BBL", "provider_country": "DE",
     "hl_names": ["BBL", "Basketball Bundesliga"],
     "enabled": True, "status": "enabled",
     "note": "Germany's Basketball Bundesliga via Highlightly."},
    {"key": "lnb-prob", "label": "Pro B", "provider": "highlightly",
     "provider_slug": "Pro B", "provider_country": "FR",
     "hl_names": ["Pro B"],
     "enabled": True, "status": "enabled",
     "note": "France's Pro B (second tier) via Highlightly."},
    {"key": "bsl", "label": "Basketbol Süper Ligi", "provider": "highlightly",
     "provider_slug": "BSL", "provider_country": "TR",
     "hl_names": ["BSL", "Basketbol Süper Ligi", "Turkish Basketball Super League"],
     "enabled": True, "status": "enabled",
     "note": "Türkiye's Basketbol Süper Ligi via Highlightly ('BSL')."},
    {"key": "greek-basket-league", "label": "Greek Basket League",
     "provider": "highlightly", "provider_slug": "Basket League",
     "provider_country": "GR",
     "hl_names": ["Basket League", "Greek Basket League", "Greek Basket League A1"],
     "enabled": True, "status": "enabled",
     "note": "Greece's top league via Highlightly ('Basket League')."},
    {"key": "israel-premier-league", "label": "Israeli Premier League",
     "provider": "highlightly", "provider_slug": "Premier League",
     "provider_country": "IL",
     "hl_names": ["Premier League", "Israeli Premier League", "Ligat HaAl"],
     "enabled": True, "status": "enabled",
     "note": ("Israel's top league via Highlightly; the IL country code "
              "disambiguates the generic 'Premier League' name.")},
    {"key": "lkl", "label": "LKL", "provider": "highlightly",
     "provider_slug": "LKL", "provider_country": "LT",
     "hl_names": ["LKL", "Lithuanian Basketball League"],
     "enabled": True, "status": "enabled",
     "note": "Lithuania's LKL via Highlightly."},
    {"key": "aba-league", "label": "ABA League", "provider": "highlightly",
     "provider_slug": "ABA League",
     "hl_names": ["ABA League", "Adriatic League"],
     "enabled": True, "status": "enabled",
     "note": "Adriatic ABA League via Highlightly."},
    {"key": "fiba-europe-cup", "label": "FIBA Europe Cup",
     "provider": "highlightly", "provider_slug": "FIBA Europe Cup",
     "hl_names": ["FIBA Europe Cup"],
     "enabled": True, "status": "enabled",
     "note": "FIBA Europe Cup via Highlightly; discovery decides (may be absent)."},
    {"key": "b-league", "label": "Japan B.League", "provider": "highlightly",
     "provider_slug": "B.League", "provider_country": "JP",
     "hl_names": ["B.League", "B League"],
     "enabled": True, "status": "enabled",
     "note": "Japan's B.League via Highlightly."},
    {"key": "cba", "label": "CBA", "provider": "highlightly",
     "provider_slug": "CBA", "provider_country": "CN",
     "hl_names": ["CBA", "Chinese Basketball Association"],
     "enabled": True, "status": "enabled",
     "note": "China's CBA via Highlightly."},
    {"key": "pba", "label": "PBA", "provider": "highlightly",
     "provider_slug": "PBA", "provider_country": "PH",
     "hl_names": ["PBA", "Philippine Basketball Association"],
     "enabled": True, "status": "enabled",
     "note": "Philippines PBA via Highlightly."},
    {"key": "cebl", "label": "CEBL", "provider": "highlightly",
     "provider_slug": "CEBL", "provider_country": "CA",
     "hl_names": ["CEBL", "Canadian Elite Basketball League"],
     "enabled": True, "status": "enabled",
     "note": "Canada's CEBL via Highlightly."},
    {"key": "liga-nacional-arg", "label": "Liga Nacional (Argentina)",
     "provider": "highlightly", "provider_slug": "Liga Nacional",
     "provider_country": "AR", "hl_names": ["Liga Nacional"],
     "enabled": True, "status": "enabled",
     "note": "Argentina's Liga Nacional via Highlightly."},

    # -------------------------------------- ESPN summer leagues (excluded)
    {"key": "nba-summer-california", "label": "NBA California Classic",
     "provider_slug": "nba-summer-california", "enabled": False,
     "status": "excluded_exhibition",
     "note": ("ESPN carries it, but summer-league squads use NBA franchise "
              "names; pooling them would corrupt NBA team histories. "
              "Excluded deliberately.")},
    {"key": "nba-summer-las-vegas", "label": "NBA Summer League (Las Vegas)",
     "provider_slug": "nba-summer-las-vegas", "enabled": False,
     "status": "excluded_exhibition",
     "note": "Excluded for the same franchise-name collision as the California Classic."},
    {"key": "nba-summer-orlando", "label": "NBA Summer League (Orlando)",
     "provider_slug": "nba-summer-orlando", "enabled": False,
     "status": "excluded_exhibition",
     "note": "Excluded for the same franchise-name collision as the California Classic."},
    {"key": "nba-summer-sacramento", "label": "NBA Summer League (Sacramento)",
     "provider_slug": "nba-summer-sacramento", "enabled": False,
     "status": "excluded_exhibition",
     "note": "Excluded for the same franchise-name collision as the California Classic."},
    {"key": "nba-summer-utah", "label": "NBA Summer League (Utah)",
     "provider_slug": "nba-summer-utah", "enabled": False,
     "status": "excluded_exhibition",
     "note": "Excluded for the same franchise-name collision as the California Classic."},
    {"key": "nba-summer-golden-state", "label": "NBA Summer League (Golden State)",
     "provider_slug": "nba-summer-golden-state", "enabled": False,
     "status": "excluded_exhibition",
     "note": "Excluded for the same franchise-name collision as the California Classic."},
]

# Requested competitions no wired provider currently serves. (The BCL,
# FIBA Europe Cup, European domestics, Japan, China etc. moved into
# COMPETITIONS as Highlightly entries on 2026-12-22; discovery by name
# decides whether Highlightly actually carries each one, and until games
# are stored their status stays enabled_no_data_yet.) Recorded so the
# site can say honestly "not available from a wired provider" instead of
# implying coverage.
REQUESTED_NOT_IN_CATALOGUE = [
    {"label": "FIBA Olympic qualifying competitions", "region": "International"},
]

ENABLED = [c for c in COMPETITIONS if c.get("enabled")]
BY_KEY = {c["key"]: c for c in COMPETITIONS}
BY_LABEL = {c["label"]: c for c in COMPETITIONS}
WINDOW_DATES = {c["key"]: list(c["window_dates"]) for c in COMPETITIONS
                if c.get("window_dates")}

# Default winning-margin bands (home or away perspective, absolute margin).
# margin.py turns these into directed/any-team probabilities; the web UI can
# recompute from (expected differential, sigma) for bookmaker-specific bands.
MARGIN_BANDS = [(1, 5), (6, 10), (11, 15), (16, 20), (21, 25), (26, 30), (31, None)]
