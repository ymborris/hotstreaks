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

A league is only claimed as supported once its provider actually returns
fixtures/results -- catalogue presence alone never enables a league.

Status meanings
---------------
enabled            Events verified on the scoreboard (probed 2026-12-22);
                   the pipeline walks it day by day.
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
    # --------------------------------- ESPN catalogue stubs (no event feed)
    {"key": "acb", "label": "ACB (Spain)", "provider_slug": "acb",
     "enabled": False, "status": "catalogue_stub",
     "note": ("NOT enabled: ESPN lists 'ACB Copa del Rey' metadata but the "
              "scoreboard returned an empty calendar and zero events for "
              "in-season December 2026 dates probed on 2026-12-22. ACB's "
              "own api2.acb.com API exists but needs an API key shipped in "
              "the site bundle, and ACB's terms restrict database reuse, "
              "so it is deliberately not wired. Do not claim ACB coverage "
              "until events actually flow through an approved source.")},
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
    {"key": "lba", "label": "Lega Basket Serie A (Italy)", "provider_slug": "lba",
     "enabled": False, "status": "catalogue_stub",
     "note": ("NOT enabled: ESPN lists 'Lega Basket Serie A' metadata but the "
              "scoreboard returned an empty calendar and zero events for "
              "in-season December 2026 dates probed on 2026-12-22.")},
    {"key": "lnb", "label": "LNB (unconfirmed listing)", "provider_slug": "lnb",
     "enabled": False, "status": "catalogue_stub",
     "note": ("NOT enabled: ESPN lists this slug as 'Liga Nacional de "
              "Baloncesto' (which does not confirm France's Betclic Élite) "
              "with an empty calendar and zero events in December 2026 "
              "probes. Ambiguous and eventless -- not claimed.")},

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

# Requested priority competitions that ESPN's core basketball catalogue did
# not list at all when verified on 2026-12-22 (21 leagues). Recorded so the
# site can say honestly "not available from the current provider" instead of
# implying coverage. Add a provider slug here only after probing it.
REQUESTED_NOT_IN_CATALOGUE = [
    {"label": "Basketball Champions League (BCL)", "region": "Europe / FIBA"},
    {"label": "FIBA Europe Cup", "region": "Europe / FIBA"},
    {"label": "France: Pro B", "region": "France"},
    {"label": "Germany: Basketball Bundesliga (BBL)", "region": "Germany"},
    {"label": "Türkiye: Basketbol Süper Ligi", "region": "Türkiye"},
    {"label": "Greece: Greek Basket League", "region": "Greece"},
    {"label": "Israel: Israeli Basketball Premier League", "region": "Israel"},
    {"label": "Lithuania: LKL", "region": "Lithuania"},
    {"label": "Adriatic League (ABA)", "region": "Adriatic"},
    {"label": "Japan: B.League", "region": "Japan"},
    {"label": "China: CBA", "region": "China"},
    {"label": "Philippines: PBA", "region": "Philippines"},
    {"label": "Canada: CEBL", "region": "Canada"},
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
