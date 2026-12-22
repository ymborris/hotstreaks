#!/usr/bin/env python3
"""
Hot Streaks — multi-sport companion pipeline
===========================================

Builds data/sports.json for basketball, tennis, table tennis, ice hockey,
baseball and American football, using the same "run" (streak) shape the football
dashboard already renders.

Sources (all keyless):
  American football  nflverse games.csv   (GitHub-hosted, full history, includes
                                           closing spread and total lines)
  Baseball           statsapi.mlb.com     (official MLB, day schedules)
  Ice hockey         api-web.nhle.com     (official NHL, day schedules)
  Basketball         ESPN scoreboard      (NBA, WNBA, NCAA M/W, NBA G League,
                                           NBL, NBB, FIBA World Cup, FIBA
                                           Americas, Olympic M/W -- see
                                           scripts/basketball_registry.py for
                                           what is enabled, stubbed or excluded)
  Tennis             ESPN scoreboard      (ATP)
  Table tennis       ESPN scoreboard      (WTT)

The ESPN endpoints refuse some datacentre IP ranges. If they are unreachable the
sport is simply reported as unavailable in the output and the rest still builds.

Standard library only.

  python3 scripts/sports.py --mode full --days 3 --max-requests 400
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
HIST = os.path.join(DATA, "sports_history")
OUT = os.path.join(DATA, "sports.json")
STATE = os.path.join(DATA, "sports_state.json")
WAT = timezone(timedelta(hours=1))

try:
    from zoneinfo import ZoneInfo
    EASTERN = ZoneInfo("America/New_York")
except Exception:                       # no tzdata on the box
    EASTERN = None


def east_to_utc_ts(day: str, clock: str) -> int:
    """US Eastern wall clock (nflverse gametime) -> unix timestamp (UTC)."""
    try:
        d = datetime.strptime(day, "%Y-%m-%d")
        hh, mm = (clock or "13:00").split(":")[:2]
        naive = d.replace(hour=int(hh), minute=int(mm))
    except Exception:
        naive = datetime.strptime(day, "%Y-%m-%d")
    if EASTERN is not None:
        return int(naive.replace(tzinfo=EASTERN).timestamp())
    off = -4 if 3 < naive.month < 11 else -5      # EDT / EST
    return int(naive.replace(tzinfo=timezone(timedelta(hours=off))).timestamp())

NFLVERSE = "https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv"
NFL_SEASONS = 3            # seasons of NFL history kept (one request covers all)
MIN_STREAK = 3
RECENT_N = 6                            # run-detail lines per card
STATS_LOOKBACK = 10                     # the consistency section: last 10 games
STATS_MIN_GAMES = 8                     # at least 8 played
STATS_MIN_HITS = 8                      # the stat landed in at least 8
STATS_PER_SPORT = 260                   # entries shipped per sport
STATS_PER_TEAM = 6                      # most entries one team may contribute

# which markets the consistency section lists first: the slip-friendly ones lead,
# the stat markets SportyBet blocks on Flexi come last
MARKET_RANK = {"result": 0, "spread": 1, "total": 2, "scoring": 3, "defence": 4,
               "sets": 3, "handicap": 1, "goals": 0, "corners": 2, "cards": 3,
               "shots": 6, "fouls": 7, "throws": 8, "tackles": 9, "other": 10}
FORM_N = 5
FIXTURE_DAYS = 14          # forward window for each sport's upcoming games

HEADERS = {
    "User-Agent": ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-GB,en;q=0.9",
}

_lock = threading.Lock()
_last = [0.0]
MIN_GAP = float(os.environ.get("HOTSTREAKS_MIN_GAP", "0.06"))


def log(msg: str) -> None:
    with _lock:
        print(f"[{datetime.now(WAT).strftime('%H:%M:%S')}] {msg}", flush=True)


def _throttle():
    with _lock:
        gap = time.time() - _last[0]
        if gap < MIN_GAP:
            time.sleep(MIN_GAP - gap)
        _last[0] = time.time()


def http_text(url: str, tries: int = 3, timeout: int = 30):
    backoff = 1.5
    for attempt in range(tries):
        _throttle()
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code in (403, 401):
                raise                       # blocked - caller marks sport unavailable
            if e.code == 404:
                return None
            time.sleep(backoff)
            backoff *= 2
        except Exception:
            if attempt == tries - 1:
                return None
            time.sleep(backoff)
            backoff *= 2
    return None


def http_json(url: str, tries: int = 3, timeout: int = 30):
    t = http_text(url, tries=tries, timeout=timeout)
    if not t:
        return None
    try:
        return json.loads(t)
    except json.JSONDecodeError:
        return None


def wat_date(ts_utc: str) -> tuple[str, int]:
    """ISO UTC string -> (WAT date, epoch seconds)"""
    try:
        dt = datetime.fromisoformat(ts_utc.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return "", 0
    return dt.astimezone(WAT).strftime("%Y-%m-%d"), int(dt.timestamp())


def short(name: str) -> str:
    toks = [t for t in re.split(r"[\s\-]+", (name or "").strip()) if t]
    stop = {"fc", "sc", "ac", "as", "cf", "bc", "the"}
    while len(toks) > 1 and toks[0].lower() in stop:
        toks = toks[1:]
    if not toks:
        return (name or "?")[:3].upper()
    if len(toks) == 1:
        return re.sub(r"[^A-Za-z]", "", toks[0])[:3].upper()
    return "".join(t[0] for t in toks if t.isalnum())[:3].upper()


def slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", (s or "").lower()).strip("-")


# ==========================================================================
# Normalised game record
# ==========================================================================
# {
#   "id", "sport", "league", "date", "ts",
#   "h": {"n","s"}, "a": {"n","s"}, "hs", "as",
#   "x": {sport-specific numbers, e.g. nfl spread/total lines}
# }

def rec(gid, sport, league, iso, hname, aname, hs, as_, extra=None) -> dict:
    date, ts = wat_date(iso)
    return {
        "id": str(gid), "sport": sport, "league": league, "date": date, "ts": ts,
        "h": {"n": hname, "s": short(hname)}, "a": {"n": aname, "s": short(aname)},
        "hs": hs, "as": as_, "x": extra or {},
    }


# ==========================================================================
# Sources
# ==========================================================================

def backfill_nfl_espn(mapping: dict[str, str]) -> int:
    """Attach ESPN event ids to stored NFL rows so their stat lines can be fetched
    (nflverse publishes the id; the rows written before that was used lack it)."""
    if not mapping:
        return 0
    path = hist_path("amfootball")
    if not os.path.exists(path):
        return 0
    seen: dict[str, dict] = {}
    changed = 0
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            eid = mapping.get(str(r.get("id")))
            if eid and r.get("league") == "NFL" and not (r.get("x") or {}).get("espn"):
                r.setdefault("x", {})["espn"] = eid
                changed += 1
            seen[str(r.get("id"))] = r
    if changed:
        rows = sorted(seen.values(), key=lambda r: (r.get("date") or "", str(r.get("id"))))
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(tmp, path)
    return changed


def migrate_tennis_tours() -> int:
    """Stored tennis rows were written with the tournament as their league; the
    tour (ATP) is the league. Everything fetched before was ATP."""
    path = hist_path("tennis")
    if not os.path.exists(path):
        return 0
    seen: dict[str, dict] = {}
    fixed = 0
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            x = r.setdefault("x", {})
            if not x.get("tour"):
                x["tourney"] = x.get("tourney") or r.get("league")
                x["tour"] = "ATP"
                r["league"] = "ATP"
                fixed += 1
            seen[str(r.get("id"))] = r
    if fixed:
        rows = sorted(seen.values(), key=lambda r: (r.get("date") or "", str(r.get("id"))))
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(tmp, path)
    return fixed


def migrate_nfl_times() -> int:
    """Re-read stored NFL kickoffs as US Eastern (the old code wrote them as UTC).

    Deterministic and idempotent: rows carry x["tzfixed"] once corrected, so
    re-running does nothing. Without this the archive would keep the wrong dates
    even after the fix, and every page would still show yesterday's games.
    """
    path = hist_path("amfootball")
    if not os.path.exists(path):
        return 0
    seen: dict[str, dict] = {}
    fixed = 0
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            x = r.setdefault("x", {})
            if not x.get("tzfixed") and r.get("ts"):
                naive = datetime.fromtimestamp(r["ts"], timezone.utc).replace(tzinfo=None)
                if EASTERN is not None:
                    real = int(naive.replace(tzinfo=EASTERN).timestamp())
                else:
                    off = -4 if 3 < naive.month < 11 else -5
                    real = int(naive.replace(tzinfo=timezone(timedelta(hours=off))).timestamp())
                r["ts"] = real
                r["date"] = datetime.fromtimestamp(real, WAT).strftime("%Y-%m-%d")
                x["tzfixed"] = True
                fixed += 1
            seen[str(r.get("id"))] = r
    if fixed:
        rows = sorted(seen.values(), key=lambda r: (r.get("date") or "", str(r.get("id"))))
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(tmp, path)
    return fixed


def fetch_nfl() -> list[dict]:
    txt = http_text(NFLVERSE, timeout=60)
    if not txt:
        return []
    rows = list(csv.DictReader(io.StringIO(txt)))
    seasons = sorted({r["season"] for r in rows if r.get("season")})[-NFL_SEASONS:]
    out = []
    for r in rows:
        if r.get("season") not in seasons:
            continue
        if r.get("game_type") not in ("REG", "WC", "DIV", "CON", "SB"):
            continue
        try:
            hs, as_ = int(r["home_score"]), int(r["away_score"])
        except (TypeError, ValueError):
            hs = as_ = None                              # scheduled, not played yet
        day = r.get("gameday") or ""
        if not day:
            continue
        # gametime is US Eastern, NOT UTC: a 20:15 Thursday kickoff is 01:15 WAT
        # on Friday. Getting this wrong moved games onto the wrong day for the
        # reader, which is exactly what the site was showing.
        clock = (r.get("gametime") or "").strip()
        kickoff = east_to_utc_ts(day, clock)
        iso = datetime.fromtimestamp(kickoff, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        def fnum(key):
            v = (r.get(key) or "").strip()
            try:
                return float(v)
            except ValueError:
                return None

        out.append(rec(r.get("game_id") or f"{r['season']}{r['week']}{r['home_team']}{r['away_team']}",
                       "amfootball", "NFL", iso, r.get("home_team", ""), r.get("away_team", ""),
                       hs, as_, {"spread": fnum("spread_line"), "totalline": fnum("total_line"),
                                 "season": r.get("season"), "week": r.get("week"),
                                 "espn": (r.get("espn") or "").strip(),
                                 "tzfixed": True}))
    return out


def fetch_mlb_day(day: str) -> list[dict]:
    j = http_json(f"https://statsapi.mlb.com/api/v1/schedule?sportId=1&date={day}")
    out = []
    for d in (j or {}).get("dates", []):
        for g in d.get("games", []):
            if (g.get("status") or {}).get("detailedState") != "Final":
                continue
            t = g.get("teams") or {}
            h, a = t.get("home") or {}, t.get("away") or {}
            if h.get("score") is None or a.get("score") is None:
                continue
            out.append(rec(g.get("gamePk"), "baseball", "MLB", g.get("gameDate", ""),
                           ((h.get("team") or {}).get("name") or ""),
                           ((a.get("team") or {}).get("name") or ""),
                           int(h["score"]), int(a["score"]),
                           {"venue": (g.get("venue") or {}).get("name", "")}))
    return out


def fetch_nhl_day(day: str) -> list[dict]:
    j = http_json(f"https://api-web.nhle.com/v1/schedule/{day}")
    out = []
    for wk in (j or {}).get("gameWeek", []):
        if wk.get("date") and wk["date"] != day:
            continue                      # response spans a week - keep one day only
        for g in wk.get("games", []):
            if g.get("gameState") not in ("OFF", "FINAL"):
                continue
            h, a = g.get("homeTeam") or {}, g.get("awayTeam") or {}
            if h.get("score") is None or a.get("score") is None:
                continue
            hn = (h.get("commonName") or {}).get("default") or h.get("name") or ""
            an = (a.get("commonName") or {}).get("default") or a.get("name") or ""
            out.append(rec(g.get("id"), "icehockey", "NHL", g.get("startTimeUTC", ""),
                           hn, an, int(h["score"]), int(a["score"]),
                           {"venue": (g.get("venue") or {}).get("default", "")}))
    return out


# Basketball competitions come from scripts/basketball_registry.py: only
# competitions whose ESPN scoreboard actually returned events when probed
# are enabled there. Catalogue stubs (ACB/EuroLeague/LBA/LNB -- metadata with
# no events) and the summer leagues are recorded in the registry but stay
# disabled, so they never enter the day walker or the fixture feed.
try:
    from basketball_registry import ENABLED as _BB_ENABLED
    from basketball_registry import WINDOW_DATES as _BB_WINDOW_DATES
    from basketball_registry import BY_KEY as _BB_BY_KEY
except Exception:                                        # pragma: no cover
    _BB_ENABLED, _BB_WINDOW_DATES, _BB_BY_KEY = [], {}, {}

BASKETBALL_WINDOW_DATES = dict(_BB_WINDOW_DATES)

ESPNSRC = {
    ("basketball", _c["key"]): ("basketball", _c["provider_slug"], _c["label"])
    for _c in _BB_ENABLED if _c.get("provider", "espn") == "espn"
}
ESPNSRC.update({
    ("amfootball", "nfl"):   ("football", "nfl", "NFL"),
    ("amfootball", "ncaaf"): ("football", "college-football", "NCAA"),
    ("tennis", "atp"):       ("tennis", "atp", "ATP"),
    ("tennis", "wta"):       ("tennis", "wta", "WTA"),
})

# sport -> [(league key, label, day fetcher)] ; fetcher None = ESPN scoreboard
LEAGUE_SOURCES = {
    "amfootball": [("ncaaf", "NCAA", None)],
    "baseball": [("mlb", "MLB", None)],
    "icehockey": [("nhl", "NHL", None)],
    "basketball": [(c["key"], c["label"], None) for c in _BB_ENABLED],
    "tennis": [("atp", "ATP", None), ("wta", "WTA", None)],
}

# per-league cap on box-score (summary) lookups per run: the four established
# basketball leagues keep the full cap; newer/dormant ones get a smaller one
# so 11 basketball leagues cannot eat the whole request budget.
STATS_CAP_DEFAULT = {("basketball", "nba"), ("basketball", "wnba"),
                     ("basketball", "ncaam"), ("basketball", "ncaaw")}
LEGACY_CURSOR = {"mlb": "baseball", "nhl": "icehockey"}   # keep old backfill progress

TOUR_SLUG = {"ATP": "mens-singles", "WTA": "womens-singles"}

WEB = "https://site.web.api.espn.com/apis/site/v2/sports"
CORE = "https://sports.core.api.espn.com/v2/sports"


UPCOMING_FEEDS = ({"nba", "wnba", "ncaam", "ncaaw", "ncaaf", "atp", "wta",
                   "mlb", "nhl"}
                  | {c["key"] for c in _BB_ENABLED})


def upcoming_for(lgkey: str) -> dict[str, list[dict]]:
    """Fixture feed for a league: ESPN scoreboards, or the league's own API."""
    if lgkey == "mlb":
        return upcoming_mlb()
    if lgkey == "nhl":
        return upcoming_nhl()
    if _euroleague_provider(lgkey):
        return euroleague_upcoming(lgkey)
    if _highlightly_spec(lgkey):
        return highlightly_upcoming(lgkey)
    return espn_upcoming(lgkey)


def league_fetcher(sport: str, lgkey: str, day: str) -> list[dict]:
    """Rows for one league on one date."""
    if lgkey == "mlb":
        return fetch_mlb_day(day)
    if lgkey == "nhl":
        return fetch_nhl_day(day)
    if _euroleague_provider(lgkey):
        return fetch_euroleague_day(lgkey, day)
    if _highlightly_spec(lgkey):
        return fetch_highlightly_day(lgkey, day)
    return fetch_espn_day(lgkey, day)


def espn_parts(lgkey: str) -> tuple[str, str, str, str]:
    for (sport, key), (path, league, label) in ESPNSRC.items():
        if key == lgkey:
            return path, league, label, sport
    raise KeyError(lgkey)


def _espn_completed(comp: dict) -> bool:
    return bool(((comp.get("status") or {}).get("type") or {}).get("completed"))


def espn_rows(lgkey: str, j: dict, day: str) -> list[dict]:
    """Extract finished games: basketball/american football rows, or tennis matches."""
    path, league, label, sport = espn_parts(lgkey)
    if sport == "tennis":
        tour = espn_parts(lgkey)[2]
        return ESPN_TENNIS_ROWS(j, day, tour, TOUR_SLUG.get(tour, "mens-singles"))
    out = []
    for ev in (j or {}).get("events", []):
        comp = (ev.get("competitions") or [{}])[0]
        if not _espn_completed(comp):
            continue
        home = away = None
        for c in comp.get("competitors", []):
            if c.get("homeAway") == "home":
                home = c
            elif c.get("homeAway") == "away":
                away = c
        if not home or not away:
            continue
        try:
            hs, as_ = int(home.get("score")), int(away.get("score"))
        except (TypeError, ValueError):
            continue
        out.append(rec(ev.get("id"), sport, label, ev.get("date", ""),
                       (home.get("team") or {}).get("displayName", ""),
                       (away.get("team") or {}).get("displayName", ""), hs, as_,
                       {"venue": (comp.get("venue") or {}).get("fullName", ""),
                        "espn": ev.get("id")}))
    return out


def ESPN_TENNIS_ROWS(j: dict, day: str, tour: str = "ATP",
                     slug: str = "mens-singles") -> list[dict]:
    """Men's singles matches. A tennis scoreboard event is a whole tournament, so
    every match carries its own date - keep only the requested day."""
    out = []
    for ev in (j or {}).get("events", []):
        tname = ev.get("name") or "ATP"
        for g in ev.get("groupings", []):
            if (g.get("grouping") or {}).get("slug") != slug:
                continue
            for m in g.get("competitions", []):
                if not _espn_completed(m):
                    continue
                d, _ts = wat_date(m.get("date", ""))
                if d != day:
                    continue
                comps = sorted(m.get("competitors") or [], key=lambda c: c.get("order", 9))
                if len(comps) < 2:
                    continue
                a, b = comps[0], comps[1]
                na = ((a.get("athlete") or {}).get("displayName") or "").strip()
                nb = ((b.get("athlete") or {}).get("displayName") or "").strip()
                if not na or not nb:
                    continue

                def sets_of(c):
                    won = games = 0
                    for ls in (c.get("linescores") or []):
                        try:
                            games += int(float(ls.get("value")))
                        except (TypeError, ValueError):
                            pass
                        if ls.get("winner"):
                            won += 1
                    return won, games

                sa, ga = sets_of(a)
                sb, gb = sets_of(b)
                if sa == sb:
                    continue
                out.append(rec(m.get("id") or f"{ev.get('id')}-{m.get('uid','')}", "tennis",
                               tour, m.get("date", ""), na, nb, sa, sb,
                               {"sets_lost": sb if sa > sb else sa, "games": ga + gb,
                                "round": (m.get("round") or {}).get("displayName", ""),
                                "venue": (ev.get("venue") or {}).get("displayName", ""),
                                "tour": tour, "tourney": tname}))
    return out


def fetch_espn_day(lgkey: str, day: str) -> list[dict]:
    """One scoreboard request per date. site.api.espn.com is blocked from
    datacentre IPs; site.web.api.espn.com is the same payload on an open host."""
    path, league, _label, _sport = espn_parts(lgkey)
    try:
        j = http_json(f"{WEB}/{path}/{league}/scoreboard?dates={day.replace('-', '')}")
    except urllib.error.HTTPError as e:
        log(f"  {lgkey}: {e.code} from site.web.api - trying core API")
        return fetch_espn_core(lgkey, day) if league == "nba" else []
    except Exception as e:
        log(f"  {lgkey}: {type(e).__name__} from site.web.api")
        return []
    return espn_rows(lgkey, j, day)


def core_events(path: str, league: str, day: str, limit: int = 60) -> list[str]:
    j = http_json(f"{CORE}/{path}/leagues/{league}/events"
                  f"?dates={day.replace('-', '')}&limit={limit}")
    return [it.get("$ref", "").split("/events/")[-1].split("?")[0]
            for it in (j or {}).get("items", []) if it.get("$ref")]


def score_of(event_id: str, path: str, league: str, comp_id: str, team_id: str):
    j = http_json(f"{CORE}/{path}/leagues/{league}/events/{event_id}"
                  f"/competitions/{comp_id}/competitors/{team_id}/score", tries=2)
    v = (j or {}).get("value", (j or {}).get("displayValue"))
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return None


def fetch_espn_core(lgkey: str, day: str) -> list[dict]:
    """Basketball fallback: names come from the event name, scores from refs."""
    path, league, label, sport = espn_parts(lgkey)
    out = []
    for eid in core_events(path, league, day):
        ev = http_json(f"{CORE}/{path}/leagues/{league}/events/{eid}", tries=2)
        if not ev:
            continue
        comp = (ev.get("competitions") or [{}])[0]
        if not (((comp.get("status") or ev.get("status") or {}).get("type") or {})
                .get("completed")):
            continue
        name = ev.get("name") or ""
        if " at " in name:
            away_name, home_name = name.split(" at ", 1)
        elif " vs " in name:
            home_name, away_name = name.split(" vs ", 1)
        else:
            continue
        comp_id = str(comp.get("id") or eid)
        home = away = None
        for c in comp.get("competitors", []):
            if c.get("homeAway") == "home":
                home = c
            elif c.get("homeAway") == "away":
                away = c
        if not home or not away:
            continue
        hs = score_of(eid, path, league, comp_id, home.get("id"))
        as_ = score_of(eid, path, league, comp_id, away.get("id"))
        if hs is None or as_ is None:
            continue
        out.append(rec(eid, sport, label, ev.get("date", ""), home_name.strip(),
                       away_name.strip(), hs, as_, {"espn": eid}))
    return out


def espn_upcoming(lgkey: str) -> dict[str, list[dict]]:
    """Unplayed games over the next FIXTURE_DAYS days, for one league."""
    path, league, label, sport = espn_parts(lgkey)
    today = datetime.now(WAT).date()
    out: dict[str, list[dict]] = {}
    for i in range(FIXTURE_DAYS):
        day = (today + timedelta(days=i)).strftime("%Y-%m-%d")
        try:
            j = http_json(f"{WEB}/{path}/{league}/scoreboard?dates={day.replace('-', '')}")
        except Exception:
            continue
        if sport == "tennis":
            slug = TOUR_SLUG.get(label, "mens-singles")
            for ev in (j or {}).get("events", []):
                tname = ev.get("name") or label
                for g in ev.get("groupings", []):
                    if (g.get("grouping") or {}).get("slug") != slug:
                        continue
                    for m in g.get("competitions", []):
                        if _espn_completed(m):
                            continue
                        d, _ts = wat_date(m.get("date", ""))
                        if d != day:
                            continue
                        comps = sorted(m.get("competitors") or [],
                                       key=lambda c: c.get("order", 9))
                        if len(comps) < 2:
                            continue
                        na = ((comps[0].get("athlete") or {}).get("displayName") or "").strip()
                        nb = ((comps[1].get("athlete") or {}).get("displayName") or "").strip()
                        for nm in (na, nb):
                            out.setdefault(nm, []).append({
                                "home": na, "away": nb, "league": label,
                                "tourney": tname, "iso": m.get("date", ""),
                                "venue": (ev.get("venue") or {}).get("displayName", "")})
            continue
        for ev in (j or {}).get("events", []):
            comp = (ev.get("competitions") or [{}])[0]
            if _espn_completed(comp):
                continue
            home = away = None
            for c in comp.get("competitors", []):
                if c.get("homeAway") == "home":
                    home = c
                elif c.get("homeAway") == "away":
                    away = c
            if not home or not away:
                continue
            hn = (home.get("team") or {}).get("displayName") or ""
            an = (away.get("team") or {}).get("displayName") or ""
            for nm in (hn, an):
                out.setdefault(nm, []).append({
                    "home": hn, "away": an, "league": label, "iso": ev.get("date", ""),
                    "venue": (comp.get("venue") or {}).get("fullName", "")})
    return out


# ---------------------------------------------------------- EuroLeague feed
# EuroLeague (E) and EuroCup (U) come from EuroLeague Basketball's public
# Competition Engine feed (api-live.euroleague.net), not ESPN: ESPN lists
# EuroLeague in its catalogue but returns no events for it (verified
# 2026-12-22), and does not list EuroCup at all. The feed is season based
# -- one request returns a whole season's games -- so seasons are fetched
# once per run into a cache (current season + previous two) and the day
# walker filters by date. The feed is public and unauthenticated but
# unofficial: it wants a browser-like User-Agent (HEADERS already sends
# one) and rate-limits if hammered; we make ~8 requests per run, and any
# failure degrades to "no games" for that league rather than failing the
# run. Parsing is defensive about field names, and a game whose score
# cannot be parsed is skipped -- never fabricated.
EL_BASE = "https://api-live.euroleague.net/v2/competitions"
EL_SEASONS = 3                      # current season + previous two
_EL_CACHE: dict[str, dict[str, list[dict]]] = {}
_EL_LAST_ERROR = None
_EL_LOCK = threading.Lock()


def _el_get(url: str):
    global _EL_LAST_ERROR
    try:
        return http_json(url)
    except Exception as e:          # http_text raises on 403/401 (blocked)
        _EL_LAST_ERROR = f"{type(e).__name__}({getattr(e, 'code', '')})"
        log(f"  euroleague feed: {type(e).__name__} for {url}")
        return None


def _el_list(payload) -> list:
    """Games/seasons list out of whatever envelope the feed returns."""
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for k in ("data", "games", "items", "results", "content"):
            v = payload.get(k)
            if isinstance(v, list):
                return v
    return []


def _el_int(v):
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return None


def _el_team(g: dict, keys) -> dict:
    for k in keys:
        t = g.get(k)
        if isinstance(t, dict):
            return t
    return {}


def _el_score(g: dict, team: dict, top_keys, team_keys, quarter_keys):
    """Total points for one side: direct score fields first, then a
    quarter-by-quarter list (4 entries = quarters, 5 = quarters + total)."""
    for src, keys in ((g, top_keys), (team, team_keys)):
        for k in keys:
            v = _el_int(src.get(k)) if isinstance(src, dict) else None
            if v is not None:
                return v
    for src in (g, team):
        for k in quarter_keys:
            qs = src.get(k) if isinstance(src, dict) else None
            if isinstance(qs, list) and qs:
                vals = [_el_int(x) for x in qs]
                if any(v is None for v in vals):
                    continue
                if len(vals) >= 5 and sum(vals[:4]) == vals[4]:
                    return vals[4]
                if len(vals) == 4:
                    return sum(vals)
                if len(vals) == 5:
                    return sum(vals[:4])
    return None


def _el_parse_game(g, code: str, season: str, idx: int):
    """One raw feed game -> normalised dict, or None if unusable."""
    if not isinstance(g, dict):
        return None
    home = _el_team(g, ("localTeam", "local", "homeTeam", "home", "teamLocal"))
    away = _el_team(g, ("roadTeam", "road", "awayTeam", "away", "teamRoad"))

    def tname(t: dict) -> str:
        # the real feed nests the club (local.club.name); local itself
        # carries score/partials but no name
        cands = [t]
        if isinstance(t, dict):
            for sub in ("club", "team"):
                if isinstance(t.get(sub), dict):
                    cands.append(t[sub])
        for src in cands:
            for k in ("name", "editorialName", "abbreviatedName", "displayName", "fullName"):
                v = src.get(k) or ""
                if isinstance(v, str) and v.strip():
                    return v.strip()
        return ""

    hn, an = tname(home), tname(away)
    iso = ""
    for k in ("dateTimeUTC", "utcDate", "dateUTC", "dateUtc", "date", "dateTimeLocal"):
        v = g.get(k)
        if isinstance(v, str) and v:
            iso = v
            break
    if not hn or not an or not iso:
        return None
    hs = _el_score(g, home,
                   ("scoreLocal", "localScore", "homeScore", "pointsLocal", "localPoints"),
                   ("points", "score", "totalPoints", "pointsTotal"),
                   ("localPointsByQuarter", "pointsByQuarterLocal", "homePointsByQuarter"))
    as_ = _el_score(g, away,
                    ("scoreRoad", "roadScore", "awayScore", "pointsRoad", "roadPoints"),
                    ("points", "score", "totalPoints", "pointsTotal"),
                    ("roadPointsByQuarter", "pointsByQuarterRoad", "awayPointsByQuarter"))
    venue = g.get("venue")
    venue = venue.get("name", "") if isinstance(venue, dict) else (venue or g.get("venueName", "") or "")
    date, ts = wat_date(iso)
    gc = g.get("gameCode") or g.get("game_code") or g.get("code") or idx
    return {"id": f"euro-{code}-{season}-{gc}", "season": season,
            "date": date, "ts": ts, "iso": iso, "home": hn, "away": an,
            "hs": hs, "as": as_, "played": g.get("played"),
            "venue": str(venue or ""),
            "round": str(g.get("round") or g.get("roundName") or "")}


def _el_shape(v, depth: int = 0):
    """Compact structural sketch of a raw feed value (keys + short
    scalar samples) for state-file diagnostics."""
    if depth > 3:
        return type(v).__name__
    if isinstance(v, dict):
        return {k: _el_shape(x, depth + 1) for k, x in list(v.items())[:24]}
    if isinstance(v, list):
        return ["list", len(v), _el_shape(v[0], depth + 1) if v else None]
    if isinstance(v, str):
        return f"str:{v[:24]}"
    return v


def _euroleague_ensure(code: str) -> dict[str, list[dict]]:
    """Crash-guarded entry point for the season sync: records entry
    (and any failure) into state el_status so a silent provider
    failure is diagnosable from the state file, and never lets a
    feed problem abort the basketball pipeline."""
    if isinstance(_STATE, dict):
        _STATE.setdefault("el_status", {})[code] = {"entered_at": datetime.now(WAT).isoformat(timespec="seconds")}
        save_state(_STATE)
    try:
        return _euroleague_ensure_inner(code)
    except Exception as e:
        if isinstance(_STATE, dict):
            _STATE.setdefault("el_status", {})[code] = {"error": f"{type(e).__name__}: {e}"}
            save_state(_STATE)
        log(f"  euroleague {code}: sync failed ({type(e).__name__}: {e}) -- continuing without it")
        _EL_CACHE[code] = {}
        return {}


def _euroleague_ensure_inner(code: str) -> dict[str, list[dict]]:
    """Season cache for one competition code ('E'/'U'): the newest
    EL_SEASONS seasons, parsed. Fetched once per process, lock-guarded
    because the day walker calls from a thread pool."""
    cached = _EL_CACHE.get(code)
    if cached is not None:
        return cached
    with _EL_LOCK:
        cached = _EL_CACHE.get(code)
        if cached is not None:
            return cached
        seasons: dict[str, list[dict]] = {}
        codes = [str(s.get("code")) for s in _el_list(_el_get(f"{EL_BASE}/{code}/seasons"))
                 if isinstance(s, dict) and s.get("code")]
        if not codes and isinstance(_STATE, dict):
            _STATE.setdefault("el_status", {})[code] = {"error": _EL_LAST_ERROR or "empty_seasons", "seasons_seen": 0}
            save_state(_STATE)
        for sc in sorted(codes, reverse=True)[:EL_SEASONS]:
            payload = _el_get(f"{EL_BASE}/{code}/seasons/{sc}/games")
            raw = _el_list(payload)
            if raw and isinstance(_STATE, dict) and f"{code}:sample" not in _STATE.get("el_status", {}):
                _STATE.setdefault("el_status", {})[f"{code}:sample"] = _el_shape(raw[0])
            parsed = [p for i, g in enumerate(raw)
                      if (p := _el_parse_game(g, code, sc, i))]
            seasons[sc] = parsed
            if isinstance(_STATE, dict):
                _STATE.setdefault("el_status", {})[f"{code}:{sc}"] = {"parsed": len(parsed), "raw": len(raw), "fetch_ok": payload is not None}
            log(f"  euroleague {code} {sc}: {len(parsed)} games parsed ({len(raw)} raw)")
        _EL_CACHE[code] = seasons
        return seasons


def _euroleague_provider(lgkey: str):
    """Competition code ('E'/'U') if this league is served by the
    EuroLeague feed, else None (ESPN leagues fall through)."""
    c = _BB_BY_KEY.get(lgkey) or {}
    return c.get("provider_slug") if c.get("provider") == "euroleague" else None


def fetch_euroleague_day(lgkey: str, day: str) -> list[dict]:
    """Played games (WAT date == day) for a EuroLeague-feed league."""
    code = _euroleague_provider(lgkey)
    if not code:
        return []
    label = (_BB_BY_KEY.get(lgkey) or {}).get("label", lgkey)
    out = []
    for games in _euroleague_ensure(code).values():
        for p in games:
            if (day and p["date"] != day) or p["played"] is False:
                continue
            hs, as_ = p["hs"], p["as"]
            if hs is None or as_ is None or (hs == 0 and as_ == 0):
                continue
            out.append(rec(p["id"], "basketball", label, p["iso"],
                           p["home"], p["away"], hs, as_,
                           {"venue": p["venue"], "euroleague": p["id"],
                            "round": p["round"]}))
    return out


def euroleague_upcoming(lgkey: str) -> dict[str, list[dict]]:
    """Unplayed games in the next FIXTURE_DAYS days, keyed by both teams
    (same shape as espn_upcoming)."""
    code = _euroleague_provider(lgkey)
    if not code:
        return {}
    label = (_BB_BY_KEY.get(lgkey) or {}).get("label", lgkey)
    today = datetime.now(WAT).date()
    last = today + timedelta(days=FIXTURE_DAYS)
    out: dict[str, list[dict]] = {}
    for games in _euroleague_ensure(code).values():
        for p in games:
            if p["played"] is True or not p["date"]:
                continue
            try:
                d = datetime.strptime(p["date"], "%Y-%m-%d").date()
            except ValueError:
                continue
            if d < today or d > last:
                continue
            for nm in (p["home"], p["away"]):
                out.setdefault(nm, []).append({
                    "home": p["home"], "away": p["away"], "league": label,
                    "iso": p["iso"], "venue": p["venue"]})
    return out


# ---------------------------------------------------------- Highlightly feed
# The long tail of world basketball (ACB, BCL, BBL, LNB Élite, Lega A,
# BSL, Greek Basket League, Japan B.League, CBA, ...) comes from the
# Highlightly Basketball API's free tier: 100 requests/day, no card,
# key-gated. ESPN does not serve these leagues (catalogue stubs or
# absent -- probed 2026-12-22) and Sofascore blocks datacentre IPs.
# The key lives in the HIGHLIGHTLY_API_KEY env var (a GitHub Actions
# secret); without it these leagues no-op. Provider diagnostics
# (key presence, host, quota, resolved ids) persist into
# data/sports_state.json hl_status/el_status -- check there first
# when a league shows no data. Without a key every function below
# no-ops, so registering a
# league can never break the run. Quota pacing: league ids + season
# lists resolve once into state, completed seasons fetch once then are
# skipped, the current season refetches nightly (pages of 100), and a
# guard stops all Highlightly fetching when the daily allowance runs
# low (x-ratelimit-requests-remaining header). League ids are
# discovered by name at runtime -- never guessed -- and a league
# Highlightly does not carry stays honestly at no_data_yet.
HL_BASE = "https://basketball.highlightly.net"
HL_RAPIDAPI_BASE = "https://basketball-highlightly.p.rapidapi.com"
_HL_STATUS: dict = {}
_HL_KEY_CHECKED = False
HL_SEASONS = 2                # current + previous season per league
HL_PAGE = 100                 # matches page size (also the maximum)
HL_MAX_PAGES = 6              # hard cap per season fetch
_HL_CACHE: dict[str, dict[int, list[dict]]] = {}
_HL_LOCK = threading.Lock()
_HL_DISABLED = False
_HL_REMAINING = None
_STATE = None                 # set by main(); persists HL discovery/sync state
# (NB: STATE above is the state-file PATH constant -- do not clobber it)


def _hl_note(**kw):
    """Record Highlightly diagnostics into state (persisted by the
    normal state checkpoints) so a run's outcome can be inspected in
    data/sports_state.json without Actions log access."""
    _HL_STATUS.update(kw)
    if isinstance(_STATE, dict):
        _STATE.setdefault("hl_status", {}).update(_HL_STATUS)


def _hl_probe_key():
    """Once per run: record whether the API key actually arrived, so
    a missing or misnamed repository secret is diagnosable from the
    state file alone."""
    global _HL_KEY_CHECKED
    if _HL_KEY_CHECKED:
        return
    _HL_KEY_CHECKED = True
    present = bool(os.environ.get("HIGHLIGHTLY_API_KEY"))
    _hl_note(key_present=present, checked_at=datetime.now(WAT).isoformat(timespec="seconds"))
    log(f"  highlightly: API key {'present' if present else 'ABSENT -- set the HIGHLIGHTLY_API_KEY repository secret'}")
    if _STATE is not None:
        save_state(_STATE)


def _hl_get_json(url: str):
    """One Highlightly GET with quota pacing. Returns parsed JSON or
    None (no key / quota exhausted / auth failure / transport error) --
    never raises, so a Highlightly outage cannot fail the run."""
    global _HL_DISABLED, _HL_REMAINING, HL_BASE
    if _HL_DISABLED:
        return None
    _hl_probe_key()
    key = os.environ.get("HIGHLIGHTLY_API_KEY")
    if not key:
        return None
    if _HL_REMAINING is not None and _HL_REMAINING < 15:
        log("  highlightly: daily quota nearly exhausted -- skipping remaining fetches this run")
        _HL_DISABLED = True
        _hl_note(disabled_reason="quota_low")
        return None
    parts = urllib.parse.urlsplit(url)
    suffix = parts.path + (("?" + parts.query) if parts.query else "")
    hosts = [HL_BASE] if HL_BASE == HL_RAPIDAPI_BASE else [HL_BASE, HL_RAPIDAPI_BASE]
    rem = None
    body = None
    for base in hosts:
        headers = {**HEADERS, "x-rapidapi-key": key}
        if base == HL_RAPIDAPI_BASE:
            headers["x-rapidapi-host"] = "basketball-highlightly.p.rapidapi.com"
        req = urllib.request.Request(base + suffix, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                rem = _el_int(r.headers.get("x-ratelimit-requests-remaining"))
                body = r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code in (401, 403) and base != hosts[-1]:
                log(f"  highlightly: HTTP {e.code} via direct host -- retrying via RapidAPI host")
                continue
            if e.code in (401, 403):
                _HL_DISABLED = True
                _hl_note(disabled_reason=f"http_{e.code}", host=base)
                log(f"  highlightly: HTTP {e.code} (missing/invalid key?) -- disabled this run; check the HIGHLIGHTLY_API_KEY secret")
            elif e.code == 429:
                _HL_DISABLED = True
                _hl_note(disabled_reason="http_429_quota", host=base)
                log("  highlightly: HTTP 429 (daily quota exhausted) -- disabled this run")
            else:
                log(f"  highlightly: HTTP {e.code} for {url}")
                _hl_note(last_http=e.code, host=base)
            return None
        except Exception as e:
            log(f"  highlightly: {type(e).__name__} for {url}")
            _hl_note(last_error=type(e).__name__, host=base)
            return None
        HL_BASE = base
        _hl_note(host=base)
        break
    if rem is not None:
        _HL_REMAINING = rem if _HL_REMAINING is None else min(_HL_REMAINING, rem)
        _hl_note(remaining=_HL_REMAINING)
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        log(f"  highlightly: non-JSON response for {url}")
        return None


def _hl_pick_league(rows, names, country):
    """Best /leagues match: exact name first, then substring; the
    country code (when given) is always enforced."""
    def norm(v):
        return " ".join(str(v or "").lower().split())
    pool = []
    for r in rows or []:
        if not isinstance(r, dict) or r.get("id") is None:
            continue
        cc = ((r.get("country") or {}).get("code") or "")
        if country and cc and cc.upper() != str(country).upper():
            continue
        pool.append(r)
    for c in [norm(n) for n in names]:
        for r in pool:
            if norm(r.get("name")) == c:
                return r
    for c in [norm(n) for n in names]:
        for r in pool:
            if c and c in norm(r.get("name")):
                return r
    return None


def _hl_resolve(lgkey: str):
    """League id + seasons for a registry key, cached in state.
    Returns the cache entry dict, or None (no key configured / not
    found -- failures retry after 7 days, and are never recorded while
    no key is set, so adding the secret lights leagues up at once)."""
    _hl_probe_key()
    if not os.environ.get("HIGHLIGHTLY_API_KEY") or _HL_DISABLED:
        return None
    spec = _BB_BY_KEY.get(lgkey) or {}
    st = _STATE if isinstance(_STATE, dict) else {}
    store = st.setdefault("hl_leagues", {})
    entry = store.get(lgkey) or {}
    if entry.get("id") and entry.get("seasons"):
        return entry
    if entry.get("failed_at"):
        try:
            failed = datetime.strptime(entry["failed_at"], "%Y-%m-%d").date()
            if (datetime.now(WAT).date() - failed).days < 7:
                return None
        except (TypeError, ValueError):
            pass
    names = spec.get("hl_names") or [spec.get("provider_slug")]
    country = spec.get("provider_country")
    picked = None
    for nm in names:
        if _HL_DISABLED:
            break
        q = {"leagueName": nm, "limit": HL_PAGE}
        if country:
            q["countryCode"] = country
        j = _hl_get_json(f"{HL_BASE}/leagues?{urllib.parse.urlencode(q)}")
        picked = _hl_pick_league(_el_list(j), names, country)
        if picked:
            break
    if picked:
        seasons = sorted({int(s["season"]) for s in (picked.get("seasons") or [])
                          if isinstance(s, dict) and _el_int(s.get("season")) is not None},
                         reverse=True)
        entry = {"id": picked["id"], "name": picked.get("name", ""),
                 "seasons": seasons,
                 "resolved_at": str(datetime.now(WAT).date())}
        log(f"  highlightly {lgkey}: league id {picked['id']} "
            f"({picked.get('name')}), seasons {seasons[:3]}")
    elif not _HL_DISABLED:
        entry = {"failed_at": str(datetime.now(WAT).date())}
        log(f"  highlightly {lgkey}: no league matched {names} -- retries in 7 days")
    else:
        return None
    store[lgkey] = entry
    if entry.get("id"):
        _HL_STATUS.setdefault("resolved", {})[lgkey] = entry["id"]
        _hl_note()
    if _STATE is not None:
        save_state(_STATE)
    return entry if entry.get("id") else None


def _hl_parse_match(m):
    """One /matches item -> normalised dict, or None if unusable.
    Scores arrive as state.score.current, a "105 - 104" string."""
    if not isinstance(m, dict):
        return None
    hn = ((m.get("homeTeam") or {}).get("name") or "").strip()
    an = ((m.get("awayTeam") or {}).get("name") or "").strip()
    iso = m.get("date") or ""
    if not hn or not an or not isinstance(iso, str) or not iso:
        return None
    state = m.get("state") or {}
    desc = state.get("description") or ""
    hs = as_ = None
    cur = (state.get("score") or {}).get("current") or ""
    mm = re.match(r"\s*(\d+)\s*-\s*(\d+)\s*$", cur) if isinstance(cur, str) else None
    if mm:
        hs, as_ = int(mm.group(1)), int(mm.group(2))
    date, ts = wat_date(iso)
    lg = m.get("league") or {}
    return {"id": f"hl-{m.get('id')}", "season": lg.get("season"),
            "date": date, "ts": ts, "iso": iso, "home": hn, "away": an,
            "hs": hs, "as": as_,
            "played": desc in ("Finished", "Finished after over time", "Awarded"),
            "venue": "",
            "round": str(m.get("week") or m.get("stage") or "")}


def _hl_fetch_season(league_id, season):
    """All matches of one league-season via pagination (capped), or
    None if the fetch failed part-way (partial data is discarded so a
    later run retries the whole season)."""
    games, offset = [], 0
    for _page in range(HL_MAX_PAGES):
        q = {"leagueId": league_id, "season": season, "limit": HL_PAGE, "offset": offset}
        j = _hl_get_json(f"{HL_BASE}/matches?{urllib.parse.urlencode(q)}")
        if j is None:
            return None
        rows = _el_list(j)
        for m in rows:
            p = _hl_parse_match(m)
            if p:
                games.append(p)
        total = (j.get("pagination") or {}).get("totalCount") if isinstance(j, dict) else None
        offset += len(rows)
        if not rows or len(rows) < HL_PAGE:
            break
        if isinstance(total, int) and offset >= total:
            break
    return games


def _highlightly_ensure(lgkey: str) -> dict[int, list[dict]]:
    """Crash guard: a Highlightly failure must never abort the run."""
    try:
        return _highlightly_ensure_inner(lgkey)
    except Exception as e:
        _hl_note(**{f"error_{lgkey}": f"{type(e).__name__}: {e}"})
        log(f"  highlightly {lgkey}: sync failed ({type(e).__name__}: {e}) -- continuing without it")
        _HL_CACHE[lgkey] = {}
        return {}


def _highlightly_ensure_inner(lgkey: str) -> dict[int, list[dict]]:
    """Season cache for one Highlightly league: newest HL_SEASONS
    seasons, completed ones only once (state-tracked)."""
    cached = _HL_CACHE.get(lgkey)
    if cached is not None:
        return cached
    with _HL_LOCK:
        cached = _HL_CACHE.get(lgkey)
        if cached is not None:
            return cached
        out: dict[int, list[dict]] = {}
        _HL_CACHE[lgkey] = out
        info = _hl_resolve(lgkey)
        if not info:
            return out
        st = _STATE if isinstance(_STATE, dict) else {}
        synced = set(st.setdefault("hl_synced", {}).get(lgkey) or [])
        for si, season in enumerate(info["seasons"][:HL_SEASONS]):
            if si > 0 and season in synced:
                continue
            games = _hl_fetch_season(info["id"], season)
            if games is None:
                continue
            out[season] = games
            _HL_STATUS.setdefault("seasons", {})[f"{lgkey}:{season}"] = len(games)
            _hl_note()
            log(f"  highlightly {lgkey} season {season}: {len(games)} matches")
            if si > 0:
                synced.add(season)
                st["hl_synced"][lgkey] = sorted(synced)
                if _STATE is not None:
                    save_state(_STATE)
        return out


def _highlightly_spec(lgkey: str):
    c = _BB_BY_KEY.get(lgkey) or {}
    return c if c.get("provider") == "highlightly" else None


def fetch_highlightly_day(lgkey: str, day: str) -> list[dict]:
    """Played games (WAT date == day) for a Highlightly league."""
    if not _highlightly_spec(lgkey):
        return []
    label = (_BB_BY_KEY.get(lgkey) or {}).get("label", lgkey)
    out = []
    for games in _highlightly_ensure(lgkey).values():
        for p in games:
            if (day and p["date"] != day) or not p["played"]:
                continue
            hs, as_ = p["hs"], p["as"]
            if hs is None or as_ is None or (hs == 0 and as_ == 0):
                continue
            out.append(rec(p["id"], "basketball", label, p["iso"],
                           p["home"], p["away"], hs, as_,
                           {"highlightly": p["id"], "round": p["round"]}))
    return out


def highlightly_upcoming(lgkey: str) -> dict[str, list[dict]]:
    """Unplayed games in the next FIXTURE_DAYS days (same shape as
    espn_upcoming)."""
    if not _highlightly_spec(lgkey):
        return {}
    label = (_BB_BY_KEY.get(lgkey) or {}).get("label", lgkey)
    today = datetime.now(WAT).date()
    last = today + timedelta(days=FIXTURE_DAYS)
    out: dict[str, list[dict]] = {}
    for games in _highlightly_ensure(lgkey).values():
        for p in games:
            if p["played"] or not p["date"]:
                continue
            try:
                d = datetime.strptime(p["date"], "%Y-%m-%d").date()
            except ValueError:
                continue
            if d < today or d > last:
                continue
            for nm in (p["home"], p["away"]):
                out.setdefault(nm, []).append({
                    "home": p["home"], "away": p["away"], "league": label,
                    "iso": p["iso"], "venue": p["venue"]})
    return out


# ---------------------------------------------------------------- match stats
STAT_KEYS = {
    "turnovers": "turn", "netPassingYards": "pass", "totalYards": "tot",
    "interceptions": "ints", "totalRebounds": "reb", "assists": "ast",
    "rushingYards": "rush", "fumblesLost": "fum",
}


def espn_match_stats(lgkey: str, event_id: str) -> dict:
    """{home name: {key: value}, away name: {...}} from the summary endpoint."""
    path, league, _label, sport = espn_parts(lgkey)
    try:
        j = http_json(f"{WEB}/{path}/{league}/summary?event={event_id}", tries=2)
    except Exception:
        return {}
    out = {}
    for team in (j or {}).get("boxscore", {}).get("teams", []):
        name = (team.get("team") or {}).get("displayName") or ""
        vals = {}
        for entry in team.get("statistics", []):
            key = STAT_KEYS.get(entry.get("name"))
            if not key:
                continue
            v = entry.get("value")
            if v in (None, "-"):
                try:
                    v = float(entry.get("displayValue", "").replace(",", ""))
                except (TypeError, ValueError):
                    continue
            try:
                vals.setdefault(key, int(float(v)))
            except (TypeError, ValueError):
                pass
        if name and vals:
            out[name] = vals
    return out


def refresh_match_stats(sport: str, lgkey: str, cap: int, budget: list[int]) -> int:
    """Fill in team statistics for stored games that came from ESPN.

    Results are one request per day, so streaks and fixtures work immediately;
    the richer stat lines fill in as this runs. Capped per run so a first
    backfill cannot eat the whole request budget.
    """
    path = hist_path(sport)
    if not os.path.exists(path):
        return 0
    rows = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            rows.append(r)
    # newest first: the recent games are the ones streaks are judged on
    todo = [r for r in reversed(rows)
            if (r.get("league") == espn_parts(lgkey)[2] and r.get("x", {}).get("espn")
                and "stats" not in r.get("x", {}))][:cap]
    done = 0
    for r in todo:
        if budget[0] >= 1500:
            break
        budget[0] += 1
        st = espn_match_stats(lgkey, r["x"]["espn"])
        if not st:
            continue
        r["x"]["stats"] = {"h": st.get(r["h"]["n"], {}), "a": st.get(r["a"]["n"], {})}
        done += 1
    if done:
        seen = {str(r.get("id")): r for r in rows}
        ordered = sorted(seen.values(), key=lambda r: (r.get("date") or "", str(r.get("id"))))
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            for r in ordered:
                fh.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(tmp, path)
    return done


SOURCE = {
    "amfootball": ("American football", "NFL · NCAA", fetch_nfl),
    "baseball": ("Baseball", "MLB", fetch_mlb_day),
    "icehockey": ("Ice hockey", "NHL", fetch_nhl_day),
    "basketball": ("Basketball", "NBA · NCAA · EuroLeague · world leagues", lambda d: None),
    "tennis": ("Tennis", "ATP", lambda d: None),
}
DAY_SOURCES = {"baseball", "icehockey", "basketball", "tennis"}


# ==========================================================================
# Run types per sport  (a handful each - these sports simply offer less)
# ==========================================================================

def _score_fmt(r, _=None):
    return f"{r['gf']}-{r['ga']}"


def _total_fmt(r, _=None):
    return f"{r['total']} total"


def _ats_fmt(r, _=None):
    line = r["x"].get("spread")
    return f"ATS {'' if line is None else ('+' if line > 0 else '')}{line:g}" if line is not None else _score_fmt(r)


def _ou_fmt(r, _=None):
    line = r["x"].get("totalline")
    return f"{r['total']} pts (line {line:g})" if line is not None else _total_fmt(r)


def line_type(tid, label, market, polarity, key, val, op=">", scope="any", fmt=None):
    def pred(r, key=key, val=val, op=op):
        v = r.get(key)
        if v is None:
            return False
        return v > val if op == ">" else v < val
    return {"id": tid, "label": label, "market": market, "polarity": polarity,
            "scope": scope, "pred": pred, "fmt": fmt or _total_fmt}


def result_type(tid, label, market, polarity, pred, scope="any", fmt=None):
    return {"id": tid, "label": label, "market": market, "polarity": polarity,
            "scope": scope, "pred": pred, "fmt": fmt or _score_fmt}


TYPES = {
    "amfootball": [
        result_type("wins", "Straight wins", "result", "hot", lambda r: r["res"] == "W"),
        result_type("losses", "Straight losses", "result", "cold", lambda r: r["res"] == "L"),
        result_type("home_wins", "Straight home wins", "result", "hot",
                    lambda r: r["res"] == "W", scope="home"),
        result_type("away_wins", "Straight away wins", "result", "hot",
                    lambda r: r["res"] == "W", scope="away"),
        result_type("unbeaten", "Unbeaten run", "result", "hot", lambda r: r["res"] != "L"),
        result_type("winless", "Winless run", "result", "cold", lambda r: r["res"] != "W"),
        line_type("team_20", "Team 20+ points", "scoring", "hot", "gf", 19.5),
        line_type("team_27", "Team 27+ points", "scoring", "hot", "gf", 26.5),
        line_type("team_30", "Team 30+ points", "scoring", "hot", "gf", 29.5),
        line_type("allow_u20", "Team allows under 20", "defence", "hot", "ga", 19.5, op="<"),
        line_type("total_o44", "Over 44.5 points", "total", "spicy", "total", 44.5),
        line_type("total_u44", "Under 44.5 points", "total", "spicy", "total", 44.5, op="<"),
        line_type("total_o50", "Over 50.5 points", "total", "spicy", "total", 50.5),
        result_type("covers", "Covers the spread", "spread", "hot", lambda r: bool(r["x"].get("covers"))),
        result_type("no_cover", "Fails to cover", "spread", "cold",
                    lambda r: r["x"].get("covers") is False, fmt=_ats_fmt),
        result_type("over_line", "Goes over the total line", "total", "spicy",
                    lambda r: bool(r["x"].get("over")), fmt=_ou_fmt),
        result_type("under_line", "Goes under the total line", "total", "spicy",
                    lambda r: r["x"].get("over") is False, fmt=_ou_fmt),
        result_type("btts20", "Both teams 20+", "scoring", "spicy",
                    lambda r: r["gf"] >= 20 and r["ga"] >= 20),
        # stats-based (NFL and college share these once the stat line is loaded)
        line_type("takeaways2", "Forces 2+ turnovers", "defence", "hot", "oppturn", 2,
                  fmt=lambda r, _=None: f"{r.get('oppturn', 0)} takeaways"),
        line_type("pass300", "Team 300+ passing yards", "scoring", "hot", "pass", 300,
                  fmt=lambda r, _=None: f"{r.get('pass', 0)} pass yds"),
        line_type("total_yards450", "Team 450+ total yards", "scoring", "hot", "tot", 450,
                  fmt=lambda r, _=None: f"{r.get('tot', 0)} yds"),
    ],
    "baseball": [
        result_type("wins", "Straight wins", "result", "hot", lambda r: r["res"] == "W"),
        result_type("losses", "Straight losses", "result", "cold", lambda r: r["res"] == "L"),
        result_type("home_wins", "Straight home wins", "result", "hot",
                    lambda r: r["res"] == "W", scope="home"),
        result_type("away_wins", "Straight away wins", "result", "hot",
                    lambda r: r["res"] == "W", scope="away"),
        result_type("unbeaten", "Unbeaten run", "result", "hot", lambda r: r["res"] != "L"),
        line_type("team_4", "Team 4+ runs", "scoring", "hot", "gf", 3.5),
        line_type("team_5", "Team 5+ runs", "scoring", "hot", "gf", 4.5),
        line_type("allow_u3", "Team allows 3 or fewer", "defence", "hot", "ga", 3.5, op="<"),
        line_type("total_o85", "Over 8.5 runs", "total", "spicy", "total", 8.5),
        line_type("total_u85", "Under 8.5 runs", "total", "spicy", "total", 8.5, op="<"),
        line_type("total_o95", "Over 9.5 runs", "total", "spicy", "total", 9.5),
    ],
    "icehockey": [
        result_type("wins", "Straight wins", "result", "hot", lambda r: r["res"] == "W"),
        result_type("losses", "Straight losses", "result", "cold", lambda r: r["res"] == "L"),
        result_type("home_wins", "Straight home wins", "result", "hot",
                    lambda r: r["res"] == "W", scope="home"),
        result_type("away_wins", "Straight away wins", "result", "hot",
                    lambda r: r["res"] == "W", scope="away"),
        result_type("unbeaten", "Unbeaten run (60 min)", "result", "hot", lambda r: r["res"] != "L"),
        line_type("team_3", "Team 3+ goals", "scoring", "hot", "gf", 2.5),
        line_type("team_4", "Team 4+ goals", "scoring", "hot", "gf", 3.5),
        line_type("allow_u3", "Team allows 2 or fewer", "defence", "hot", "ga", 2.5, op="<"),
        line_type("total_o55", "Over 5.5 goals", "total", "spicy", "total", 5.5),
        line_type("total_u55", "Under 5.5 goals", "total", "spicy", "total", 5.5, op="<"),
        line_type("total_o65", "Over 6.5 goals", "total", "spicy", "total", 6.5),
    ],
    "basketball": [
        result_type("wins", "Straight wins", "result", "hot", lambda r: r["res"] == "W"),
        result_type("losses", "Straight losses", "result", "cold", lambda r: r["res"] == "L"),
        result_type("home_wins", "Straight home wins", "result", "hot",
                    lambda r: r["res"] == "W", scope="home"),
        result_type("away_wins", "Straight away wins", "result", "hot",
                    lambda r: r["res"] == "W", scope="away"),
        result_type("unbeaten", "Unbeaten run", "result", "hot", lambda r: r["res"] != "L"),
        line_type("team_100", "Team 100+ points", "scoring", "hot", "gf", 99.5),
        line_type("team_110", "Team 110+ points", "scoring", "hot", "gf", 109.5),
        line_type("team_120", "Team 120+ points", "scoring", "hot", "gf", 119.5),
        line_type("total_o210", "Over 210.5 points", "total", "spicy", "total", 210.5),
        line_type("total_o220", "Over 220.5 points", "total", "spicy", "total", 220.5),
        line_type("total_u210", "Under 210.5 points", "total", "spicy", "total", 210.5, op="<"),
        # stats-based (NBA and college share these once the stat line is loaded)
        line_type("takeaways15", "Forces 15+ turnovers", "defence", "hot", "oppturn", 15,
                  fmt=lambda r, _=None: f"{r.get('oppturn', 0)} forced"),
        line_type("reb40", "Team 40+ rebounds", "scoring", "hot", "reb", 40,
                  fmt=lambda r, _=None: f"{r.get('reb', 0)} reb"),
        line_type("ast25", "Team 25+ assists", "scoring", "hot", "ast", 25,
                  fmt=lambda r, _=None: f"{r.get('ast', 0)} ast"),
    ],
    "tennis": [
        result_type("wins", "Straight wins", "result", "hot", lambda r: r["res"] == "W"),
        result_type("losses", "Straight losses", "result", "cold", lambda r: r["res"] == "L"),
        result_type("unbeaten", "Unbeaten run", "result", "hot", lambda r: r["res"] != "L"),
        line_type("straight_sets", "Won without dropping a set", "sets", "hot",
                  "sets_lost", 0.5, op="<", fmt=lambda r, _=None: f"{r.get('games')} games"),
    ],
    "tabletennis": [
        result_type("wins", "Straight wins", "result", "hot", lambda r: r["res"] == "W"),
        result_type("losses", "Straight losses", "result", "cold", lambda r: r["res"] == "L"),
        result_type("unbeaten", "Unbeaten run", "result", "hot", lambda r: r["res"] != "L"),
        line_type("team_3", "Won 3+ games", "scoring", "hot", "gf", 2.5),
    ],
}

MARKETS = {
    "amfootball": [{"id": "result", "label": "Result"}, {"id": "scoring", "label": "Scoring"},
                   {"id": "defence", "label": "Defence"}, {"id": "total", "label": "Totals"},
                   {"id": "spread", "label": "Spread"}],
    "baseball": [{"id": "result", "label": "Result"}, {"id": "scoring", "label": "Scoring"},
                 {"id": "defence", "label": "Defence"}, {"id": "total", "label": "Totals"}],
    "icehockey": [{"id": "result", "label": "Result"}, {"id": "scoring", "label": "Scoring"},
                  {"id": "defence", "label": "Defence"}, {"id": "total", "label": "Totals"}],
    "basketball": [{"id": "result", "label": "Result"}, {"id": "scoring", "label": "Scoring"},
                   {"id": "total", "label": "Totals"}, {"id": "defence", "label": "Defence"}],
    "tennis": [{"id": "result", "label": "Result"}, {"id": "sets", "label": "Sets"}],
    "tabletennis": [{"id": "result", "label": "Result"}, {"id": "scoring", "label": "Scoring"}],
}


# ==========================================================================
# History store (one file per sport)
# ==========================================================================

def hist_path(sport: str) -> str:
    return os.path.join(HIST, f"{sport}.jsonl")


def load_history(sport: str) -> dict[str, dict]:
    out: dict[str, dict] = {}
    p = hist_path(sport)
    if not os.path.exists(p):
        return out
    with open(p, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            out[r["id"]] = r
    return out


def append_history(sport: str, records: list[dict]) -> int:
    if not records:
        return 0
    os.makedirs(HIST, exist_ok=True)
    records = sorted(records, key=lambda r: (r["date"], r["id"]))
    with open(hist_path(sport), "a", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")
    return len(records)


# ==========================================================================
# Streak engine (generic)
# ==========================================================================

def side_rows(games: list[dict], sport: str) -> dict[str, dict]:
    """team name -> {games[...], league, rows[...]}"""
    teams: dict[str, dict] = {}
    for g in sorted(games, key=lambda x: (x["date"], x["id"])):
        if g["hs"] is None or g["as"] is None:
            continue
        for side in ("h", "a"):
            other = "a" if side == "h" else "h"
            gf = g["hs"] if side == "h" else g["as"]
            ga = g["as"] if side == "h" else g["hs"]
            x = dict(g.get("x") or {})
            stats = ((g.get("x") or {}).get("stats") or {})
            mine = stats.get("h" if side == "h" else "a") or {}
            theirs = stats.get("a" if side == "h" else "h") or {}
            for k, v in mine.items():
                x[k] = v
            if theirs.get("turn") is not None:
                x["oppturn"] = theirs["turn"]          # turnovers the opponent gave up
            elif theirs.get("ints") is not None or theirs.get("fum") is not None:
                x["oppturn"] = (theirs.get("ints") or 0) + (theirs.get("fum") or 0)
            if sport == "amfootball":
                spread = x.get("spread")
                margin = gf - ga
                if spread is not None:
                    # nflverse: spread_line is the home line; positive = home receiving points
                    home_line = spread if side == "h" else -spread
                    x["covers"] = (margin + home_line) > 0
            row = {
                "date": g["date"], "ts": g["ts"], "opp": g[other]["n"],
                "opp_id": g[other]["s"], "home": side == "h", "gf": gf, "ga": ga,
                "total": gf + ga,
                "res": "W" if gf > ga else ("L" if gf < ga else "D"),
                "x": x, "league": g["league"],
            }
            # stat-line fields belong on the row itself: the run-type predicates
            # (line_type) read r["pass"], r["reb"], r["oppturn"] ...
            for k, v in mine.items():
                row[k] = v
            if "oppturn" in x:
                row["oppturn"] = x["oppturn"]
            slot = teams.setdefault(g[side]["n"], {"name": g[side]["n"], "short": g[side]["s"],
                                                   "league": g["league"], "rows": []})
            slot["rows"].append(row)
            slot["league"] = g["league"]

    for slot in teams.values():
        slot["rows"].sort(key=lambda r: (r["date"], 0 if r["home"] else 1))
    return teams


def basketball_point_samples(games: list[dict], fixtures: list[dict]) -> dict:
    """Recent team and combined scores for each scheduled basketball team."""
    names = {f[key] for f in fixtures if f for key in ("homeTeam", "awayTeam") if f.get(key)}
    teams = side_rows(games, "basketball")
    out = {}
    for name in sorted(names & teams.keys()):
        rows = teams[name]["rows"][-10:][::-1]
        out[name] = {"basketball_points_team": [r["gf"] for r in rows],
                     "basketball_points_match": [r["total"] for r in rows]}
    return out


def build_sport_stats(sport: str, games: list[dict], upcoming: dict[str, list[dict]],
                       streak_keys: set, market_rank: dict[str, int]) -> list[dict]:
    """The consistency section for one sport: 8+ hits in the last 10 games.

    Streaks are consecutive; this is the hit rate. A team that won 8 of its last
    10 - even with the last two lost - shows up here and not in the streaks list,
    and a live 3-game run with only 3 hits in 10 shows up in streaks only.
    Entries in both carry a star.
    """
    teams = side_rows(games, sport)
    today = datetime.now(WAT).strftime("%Y-%m-%d")
    out: list[dict] = []
    for name, slot in teams.items():
        rows = slot["rows"]
        if len(rows) < STATS_MIN_GAMES:
            continue
        nxt = next_game(upcoming.get(name, []), name, today)
        form = "".join(r["res"] for r in rows[-FORM_N:][::-1])
        picked: list[dict] = []
        for t in TYPES[sport]:
            scope = t.get("scope", "any")
            hits = seen = 0
            run: list[tuple[dict, bool]] = []
            for r in reversed(rows):
                if scope == "home" and not r["home"]:
                    continue
                if scope == "away" and r["home"]:
                    continue
                seen += 1
                hit = bool(t["pred"](r))
                if hit:
                    hits += 1
                if len(run) < STATS_LOOKBACK:
                    run.append((r, hit))
                if seen >= STATS_LOOKBACK:
                    break
            if seen < STATS_MIN_GAMES or hits < STATS_MIN_HITS:
                continue
            streak_len = 0
            for r in reversed(rows):
                if scope == "home" and not r["home"]:
                    continue
                if scope == "away" and r["home"]:
                    continue
                if t["pred"](r):
                    streak_len += 1
                else:
                    break
            picked.append({
                "id": f"{slug(name)}-{t['id']}-stats",
                "team": name, "teamShort": slot["short"],
                "league": slot["league"], "country": None,
                "type": t["id"], "typeLabel": t["label"], "scope": scope,
                "market": t["market"], "polarity": t["polarity"],
                "hits": hits, "games": seen,
                "pct": round(hits * 100.0 / seen, 1),
                "streak": streak_len,
                "alsoStreak": (name, t["id"]) in streak_keys,
                "form": form,
                "recent": [{"date": r["date"], "opp": r["opp"], "home": r["home"],
                            "score": _score_fmt(r), "result": r["res"], "hit": hit,
                            "stat": _safe(t["fmt"], r)} for r, hit in run],
                "next": nxt, "matches": [],
            })
        picked.sort(key=lambda e: (-e["hits"], -e["pct"],
                                   market_rank.get(e["market"], 9), e["typeLabel"]))
        out.extend(picked[:STATS_PER_TEAM])

    out.sort(key=lambda e: (-e["hits"], -e["pct"], market_rank.get(e["market"], 9), e["team"]))
    starred = [e for e in out if e["alsoStreak"]]
    plain = [e for e in out if not e["alsoStreak"]]
    keep = starred[: int(STATS_PER_SPORT * 0.7)] + plain[: STATS_PER_SPORT - int(STATS_PER_SPORT * 0.7)]
    keep.sort(key=lambda e: (-e["hits"], -e["pct"], 0 if e["alsoStreak"] else 1,
                             market_rank.get(e["market"], 9), e["team"]))
    return keep


def build_sport_streaks(sport: str, games: list[dict], upcoming: dict[str, list[dict]]) -> list[dict]:
    teams = side_rows(games, sport)
    today = datetime.now(WAT).strftime("%Y-%m-%d")
    out = []
    for name, slot in teams.items():
        rows = slot["rows"]
        if len(rows) < MIN_STREAK:
            continue
        form = "".join(r["res"] for r in rows[-FORM_N:][::-1])
        nxt = next_game(upcoming.get(name, []), name, today)
        for t in TYPES[sport]:
            scope = t.get("scope", "any")
            length, run = 0, []
            for r in reversed(rows):
                if scope == "home" and not r["home"]:
                    continue
                if scope == "away" and r["home"]:
                    continue
                if t["pred"](r):
                    length += 1
                    if len(run) < RECENT_N:
                        run.append(r)
                else:
                    break
            if length < MIN_STREAK:
                continue
            out.append({
                "id": f"{slug(name)}-{t['id']}",
                "team": name, "teamShort": slot["short"],
                "league": slot["league"], "country": None,
                "type": t["id"], "typeLabel": t["label"], "scope": scope,
                "market": t["market"], "length": length, "polarity": t["polarity"],
                "form": form,
                "recent": [{"date": r["date"], "opp": r["opp"], "home": r["home"],
                            "score": _score_fmt(r), "result": r["res"],
                            "stat": _safe(t["fmt"], r)} for r in run],
                "next": nxt, "matches": [],
            })
    out.sort(key=lambda s: (-s["length"], s["team"], s["type"]))
    return out


def _safe(fmt, row) -> str:
    try:
        v = fmt(row, None)
        return str(v) if v is not None else ""
    except Exception:
        return ""


def next_game(entries: list[dict], team: str, today: str) -> dict | None:
    now = datetime.now(timezone.utc)
    best = None
    for g in entries:
        try:
            when = datetime.fromisoformat((g.get("iso") or "").replace("Z", "+00:00"))
        except ValueError:
            continue
        if when < now - timedelta(hours=3):
            continue
        if best is None or when < best[0]:
            best = (when, g)
    if not best:
        return None
    when, g = best
    home = g["home"] == team
    local = when.astimezone(WAT)
    return {
        "date": local.strftime("%Y-%m-%d"), "ts": int(when.timestamp()),
        "hours": round((when - now).total_seconds() / 3600.0, 2),
        "kickoffLabel": f"{local.strftime('%a %d %b')} · {local.strftime('%H:%M')}",
        "opponent": g["away"] if home else g["home"],
        "home": home, "venue": g.get("venue") or "",
        "comp": g.get("league") or "",
        "homeTeam": g["home"], "awayTeam": g["away"],
        "headline": f"{g['home']} vs {g['away']}" + (f" · {g['tourney']}" if g.get("tourney") else ""),
        "today": local.strftime("%Y-%m-%d") == today,
    }


# ==========================================================================
# Upcoming games (next fixtures for each sport)
# ==========================================================================

def upcoming_nfl(games: list[dict]) -> dict[str, list[dict]]:
    """nflverse ships the full schedule, so future rows are already in the CSV."""
    out: dict[str, list[dict]] = {}
    for g in games:
        if g.get("hs") is not None or not g.get("ts"):
            continue
        iso = ""
        if g.get("ts"):
            iso = datetime.fromtimestamp(g["ts"], timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        for side in ("h", "a"):
            out.setdefault(g[side]["n"], []).append({
                "home": g["h"]["n"], "away": g["a"]["n"], "league": "NFL",
                "iso": iso, "venue": g["x"].get("venue", ""),
            })
    return out


def upcoming_mlb() -> dict[str, list[dict]]:
    today = datetime.now(WAT).date()
    out: dict[str, list[dict]] = {}
    for i in range(FIXTURE_DAYS):
        day = (today + timedelta(days=i)).strftime("%Y-%m-%d")
        j = http_json(f"https://statsapi.mlb.com/api/v1/schedule?sportId=1&date={day}")
        for d in (j or {}).get("dates", []):
            for g in d.get("games", []):
                state = (g.get("status") or {}).get("detailedState", "")
                if state in ("Final", "Cancelled", "Postponed"):
                    continue
                t = g.get("teams") or {}
                hn = ((t.get("home") or {}).get("team") or {}).get("name", "")
                an = ((t.get("away") or {}).get("team") or {}).get("name", "")
                for nm in (hn, an):
                    out.setdefault(nm, []).append({
                        "home": hn, "away": an, "league": "MLB",
                        "iso": g.get("gameDate", ""),
                        "venue": (g.get("venue") or {}).get("name", "")})
    return out


def upcoming_nhl() -> dict[str, list[dict]]:
    today = datetime.now(WAT).date()
    out: dict[str, list[dict]] = {}
    for i in range(FIXTURE_DAYS):
        day = (today + timedelta(days=i)).strftime("%Y-%m-%d")
        j = http_json(f"https://api-web.nhle.com/v1/schedule/{day}")
        for wk in (j or {}).get("gameWeek", []):
            for g in wk.get("games", []):
                if g.get("gameState") in ("OFF", "FINAL"):
                    continue
                hn = ((g.get("homeTeam") or {}).get("commonName") or {}).get("default", "")
                an = ((g.get("awayTeam") or {}).get("commonName") or {}).get("default", "")
                for nm in (hn, an):
                    out.setdefault(nm, []).append({
                        "home": hn, "away": an, "league": "NHL",
                        "iso": g.get("startTimeUTC", ""),
                        "venue": (g.get("venue") or {}).get("default", "")})
    return out



# ==========================================================================
# Pricing: model odds for every sport, so selections can join the tickets
# ==========================================================================

MARGIN = 0.055
P_MAX = 0.90
ODDS_FLOOR = 1.02
SHRINK_K = 6.0
LOOKBACK = 20


def hit_rate(rows: list[dict], t: dict, scope: str) -> tuple[int, int]:
    hits = considered = 0
    for r in reversed(rows):
        if scope == "home" and not r["home"]:
            continue
        if scope == "away" and r["home"]:
            continue
        considered += 1
        if t["pred"](r):
            hits += 1
        if considered >= LOOKBACK:
            break
    return hits, considered


def sport_baselines(games: list[dict], sport: str) -> dict:
    """sport+type -> base rate, measured over all stored games."""
    agg: dict[str, list[int]] = {}
    for slot in side_rows(games, sport).values():
        for r in slot["rows"]:
            for t in TYPES[sport]:
                if any(m in BASELINE_SKIP for m in (t["market"],)):
                    continue
                k = t["id"]
                a = agg.setdefault(k, [0, 0])
                a[0] += 1
                if t["pred"](r):
                    a[1] += 1
    return {k: (v[1] / v[0]) for k, v in agg.items() if v[0] >= 25}


BASELINE_SKIP = {"spread"}          # line-dependent, base rate is meaningless


def price_sport(sport: str, games: list[dict], baselines: dict) -> dict[str, dict]:
    """team -> {type_id: price}"""
    out: dict[str, dict] = {}
    teams = side_rows(games, sport)
    for name, slot in teams.items():
        rows = slot["rows"]
        if len(rows) < 4:
            continue
        per: dict[str, dict] = {}
        for t in TYPES[sport]:
            if t["market"] in BASELINE_SKIP:
                continue
            hits, n = hit_rate(rows, t, t.get("scope", "any"))
            if n < 3:
                continue
            base = baselines.get(t["id"], 0.5)
            p = (hits + SHRINK_K * base) / (n + SHRINK_K)
            p_used = min(max(p, 0.01), P_MAX)
            per[t["id"]] = {
                "hits": hits, "n": n, "base": round(base, 3),
                "p": round(p, 4), "pUsed": round(p_used, 4),
                "fair": round(1.0 / p_used, 2),
                "odds": max(ODDS_FLOOR, round((1.0 / p_used) * (1.0 - MARGIN), 2)),
                "record": f"{hits}/{n}",
            }
        out[name] = per
    return out


def sport_selections(sport: str, games: list[dict], upcoming: dict, pricebook: dict,
                     window_hours: float = 26) -> list[dict]:
    """Priced runs whose next match kicks off inside the window."""
    now = time.time()
    limit = now + window_hours * 3600
    streaks = build_sport_streaks(sport, games, upcoming)
    out = []
    for run in streaks:
        nxt = run.get("next")
        if not nxt or not nxt.get("ts"):
            continue
        if not (now - 1800 <= nxt["ts"] <= limit):
            continue
        prices = pricebook.get(run["team"])
        if not prices:
            continue
        scope = run.get("scope", "any")
        if scope == "home" and not nxt["home"]:
            continue
        if scope == "away" and nxt["home"]:
            continue
        price = prices.get(run["type"])
        if not price or price["n"] < 8:
            continue
        out.append({
            "sport": sport, "league": run["league"], "country": run["league"],
            "team": run["team"], "opponent": nxt["opponent"], "home": nxt["home"],
            "headline": nxt["headline"], "ts": nxt["ts"], "date": nxt["date"],
            "type": run["type"], "typeLabel": run["typeLabel"], "market": run["market"],
            "polarity": run["polarity"], "run": run["length"], "form": run["form"],
            "confidence": round(price["p"] * 100, 1), "p": price["p"],
            "odds": price["odds"], "fairOdds": price["fair"], "record": price["record"],
            "fixtureId": f"{run['id']}-{nxt['ts']}",
        })
    return out

# ==========================================================================
# Orchestration
# ==========================================================================

def load_state() -> dict:
    if os.path.exists(STATE):
        try:
            with open(STATE, encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:
            pass
    return {}


def save_state(st: dict):
    os.makedirs(DATA, exist_ok=True)
    with open(STATE, "w", encoding="utf-8") as fh:
        json.dump(st, fh, indent=1, sort_keys=True)
        fh.write("\n")


def days_between(start: str, end: str) -> list[str]:
    a = datetime.strptime(start, "%Y-%m-%d").date()
    b = datetime.strptime(end, "%Y-%m-%d").date()
    return [(a + timedelta(days=i)).strftime("%Y-%m-%d") for i in range((b - a).days + 1)]


def collect(sport: str, days: list[str], max_requests: int, budget: list[int]) -> tuple[int, list[dict]]:
    """Fetch day schedules for a day-based sport. Returns (new_records, games_since)."""
    fetch = SOURCE[sport][2]
    have = load_history(sport)
    new, games = [], []
    with ThreadPoolExecutor(max_workers=4) as ex:
        for day, rows in zip(days, ex.map(fetch, days)):
            games.extend(rows)
            for r in rows:
                if r["id"] not in have:
                    new.append(r)
    return (append_history(sport, new) if new else 0), games


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["full", "daily", "backfill"], default="full")
    ap.add_argument("--days", type=int, default=3, help="recent days refreshed each run")
    ap.add_argument("--chunk-days", type=int, default=30, help="backfill chunk size")
    ap.add_argument("--max-requests", type=int, default=1500)
    ap.add_argument("--sport-budget", type=int, default=420,
                    help="max requests for any single sport in one run")
    ap.add_argument("--stats-cap", type=int, default=140,
                    help="per-league match-stat lookups allowed in one run")
    ap.add_argument("--max-minutes", type=float, default=60)
    ap.add_argument("--horizon-days", type=int, default=430, help="how far back to build")
    args = ap.parse_args()

    t0 = time.time()
    deadline = t0 + args.max_minutes * 60
    today = datetime.now(WAT).date()
    os.makedirs(DATA, exist_ok=True)
    state = load_state()
    global _STATE
    _STATE = state
    log(f"multi-sport pipeline — mode={args.mode}")

    sports_out: dict[str, dict] = {}
    selections: list[dict] = []

    fixed = migrate_nfl_times()
    if fixed:
        log(f"re-dated {fixed} stored NFL kickoffs from US Eastern to WAT")
    tours = migrate_tennis_tours()
    if tours:
        log(f"tagged {tours} stored tennis matches with their tour")

    for sport, (label, league_label, _f) in SOURCE.items():
        try:
            # each sport may hold several leagues: NFL + NCAA, NBA + NCAA, ...
            sport_budget = [0]
            games = []

            if sport == "amfootball":
                # nflverse covers the NFL in one request (results + closing lines)
                nfl_all = fetch_nfl()
                if not nfl_all:
                    raise RuntimeError("no nfl rows")
                have = load_history(sport)
                fresh = [g for g in nfl_all if g.get("hs") is not None and g["id"] not in have]
                if fresh:
                    append_history(sport, fresh)
                all_rows = nfl_all
                games.extend(g for g in nfl_all if g.get("hs") is not None)
                tagged = backfill_nfl_espn({g["id"]: g["x"].get("espn")
                                            for g in nfl_all if g.get("x", {}).get("espn")})
                if tagged:
                    log(f"  nfl: tagged {tagged} stored games with their ESPN id")
                # NFL rows can carry stat lines too (nflverse publishes the ESPN id)
                nfl_done = refresh_match_stats(sport, "nfl", args.stats_cap, budget=[0])
                if nfl_done:
                    log(f"  nfl: {nfl_done} match stat lines added")
                up = upcoming_nfl(nfl_all)
            else:
                all_rows, up = [], {}

            # every league that is walked day by day. The sport's request budget is
            # split evenly, so a deep backfill in one league (the NBA) cannot starve
            # a league that is playing right now (the WNBA).
            leagues_of_sport = LEAGUE_SOURCES[sport]
            per_league = max(40, args.sport_budget // max(1, len(leagues_of_sport)))
            for lgkey, lgname, _fetcher in leagues_of_sport:
                cur = (state.get("cursor", {}).get(lgkey)
                       or state.get("cursor", {}).get(LEGACY_CURSOR.get(lgkey, "")))
                first = (today - timedelta(days=args.days))
                if not cur:
                    cur = str(first)
                budget = [0]
                league_games: list[dict] = []

                def fetch_day(day: str, lgkey=lgkey, cap=per_league):
                    if (budget[0] >= min(args.max_requests, cap)
                            or sport_budget[0] >= args.sport_budget
                            or time.time() > deadline):
                        return []
                    budget[0] += 1
                    sport_budget[0] += 1
                    return league_fetcher(sport, lgkey, day)

                have_league = load_history(sport)
                # Season-cache providers (EuroLeague feed, Highlightly):
                # import every played game they hold in one pass instead
                # of day-walking -- their cursors may already sit at the
                # floor from the pre-launch era, which would starve the
                # walker. Dedupe against have_league happens below.
                bulk_imported = False
                if sport == "basketball" and (_euroleague_provider(lgkey) or _highlightly_spec(lgkey)):
                    bulk = league_fetcher(sport, lgkey, "")
                    if bulk:
                        league_games.extend(bulk)
                        bulk_imported = True
                        state.setdefault("cursor", {})[lgkey] = str(today - timedelta(days=max(args.horizon_days, 900)))
                        save_state(state)
                        log(f"  {lgkey}: season-cache import -> {len(bulk)} played games")
                recent = [] if bulk_imported else days_between(str(first), str(today))
                with ThreadPoolExecutor(max_workers=4) as ex:
                    for rows in ex.map(fetch_day, recent):
                        league_games.extend(rows or [])

                # dormant tournaments (Olympics, FIBA World Cup): their whole
                # competition fits in a few verified calendar dates that the
                # generic walker could step over. Fetch each registry window
                # date once; a date is only marked done when it returned
                # games, so a source outage retries on the next run.
                for wday in BASKETBALL_WINDOW_DATES.get(lgkey, []):
                    done_windows = state.setdefault("bbwindows", {}).setdefault(lgkey, [])
                    if wday in done_windows:
                        continue
                    got = fetch_day(wday) or []
                    if got:
                        league_games.extend(got)
                        done_windows.append(wday)
                        save_state(state)
                        log(f"  {lgkey}: tournament window {wday} -> {len(got)} games")

                cursor = datetime.strptime(cur, "%Y-%m-%d").date()
                floor = today - timedelta(days=max(args.horizon_days, 900))
                while (budget[0] < min(args.max_requests, per_league) and time.time() < deadline
                       and cursor > floor):
                    c_end = cursor - timedelta(days=1)
                    c_start = max(c_end - timedelta(days=args.chunk_days - 1), floor)
                    chunk = days_between(str(c_start), str(c_end))
                    if not chunk:
                        break
                    got = []
                    with ThreadPoolExecutor(max_workers=4) as ex:
                        for rows in ex.map(fetch_day, chunk):
                            got.extend(rows or [])
                    cursor = c_start
                    if not got:
                        # off-season: step over the dead stretch with a cheap 3-day
                        # probe instead of burning a request per empty day
                        while cursor > floor:
                            probe_start = max(cursor - timedelta(days=120), floor)
                            probe_days = days_between(str(probe_start),
                                                      str(probe_start + timedelta(days=2)))
                            found = []
                            for d in probe_days:
                                found.extend(fetch_day(d) or [])
                            cursor = probe_start
                            if found:
                                got.extend(found)
                                break
                        log(f"  {lgkey}: skipped inactive stretch to {cursor}")
                    else:
                        league_games.extend(got)
                    state.setdefault("cursor", {})[lgkey] = str(cursor)
                    save_state(state)
                    log(f"  {lgkey}: walked back to {cursor} ({budget[0]} requests)")

                fresh = [g for g in league_games if g["id"] not in have_league]
                if fresh:
                    append_history(sport, fresh)
                games.extend(league_games)
                log(f"  {lgkey}: {len(league_games)} games this window, {len(fresh)} new")
                if lgkey in UPCOMING_FEEDS:
                    for team, rows in upcoming_for(lgkey).items():
                        up.setdefault(team, []).extend(rows)
                    if any(k[1] == lgkey for k in ESPNSRC):
                        cap = (args.stats_cap if (sport, lgkey) in STATS_CAP_DEFAULT
                               or sport != "basketball"
                               else min(args.stats_cap, 50))
                        done = refresh_match_stats(sport, lgkey, cap, budget)
                        if done:
                            log(f"  {lgkey}: {done} match stat lines added")

            available, reason = True, None

            # one shared history keeps the sport's teams together (NFL + NCAA)
            allgames = list(load_history(sport).values())

            streaks = build_sport_streaks(sport, allgames, up)
            teams = len({g[side]["n"] for g in allgames for side in ("h", "a")})
            stats_list: list[dict] = []
            if allgames:
                baselines = sport_baselines(allgames, sport)
                pricebook = price_sport(sport, allgames, baselines)
                sells = sport_selections(sport, allgames, up, pricebook)
                selections.extend(sells)
                log(f"  {sport}: {len(sells)} priced selections inside 24h")
                # the consistency section, plus the model's chance of it landing
                # next time so the page can sort by likelihood
                streak_keys = {(st["team"], st["type"]) for st in streaks}
                stats_list = build_sport_stats(sport, allgames, up, streak_keys, MARKET_RANK)
                for st in streaks + stats_list:
                    pk = (pricebook.get(st["team"]) or {}).get(st["type"])
                    if pk:
                        st["confidence"] = round(pk["p"] * 100, 1)
                        st["fairOdds"] = pk["fair"]
                        st["record"] = pk.get("record") or f"{pk['hits']}/{pk['n']}"
                log(f"  {sport}: {len(stats_list)} consistency entries "
                    f"(8+ of the last 10 games)")
            as_of = max((g["date"] for g in allgames if g.get("date")), default=str(today))
            lgs = sorted({g.get("league") for g in allgames if g.get("league")})
            # per-league status: what the page needs to explain a quiet league
            league_info = []
            if sport == "amfootball":
                nfl_games = [g for g in allgames if g.get("league") == "NFL"]
                league_info.append({
                    "key": "nfl", "label": "NFL", "games": len(nfl_games),
                    "runs": sum(1 for st in streaks if st["league"] == "NFL"),
                    "lastGame": max((g.get("date") or "" for g in nfl_games), default=None),
                    "nextGame": min((r.get("iso") or "" for rows in up.values() for r in rows
                                     if (r.get("iso") or "") and r.get("league") == "NFL"),
                                    default=None),
                })
            for lgkey, lgname, _f in LEAGUE_SOURCES.get(sport, []):
                label_of = lgname
                lg_games = [g for g in allgames if g.get("league") == label_of]
                lg_last = max((g.get("date") or "" for g in lg_games), default=None)
                lg_next = min((r.get("iso") or "" for team, rows in up.items()
                               if team in {g[side]["n"] for g in lg_games for side in ("h", "a")}
                               for r in rows if r.get("league") == label_of
                               and (r.get("iso") or "")), default=None)
                if sport == "amfootball" and lgkey == "nfl":
                    label_of = "NFL"
                    lg_games = [g for g in allgames if g.get("league") == "NFL"]
                    lg_last = max((g.get("date") or "" for g in lg_games), default=None)
                    lg_next = min((r.get("iso") or "" for rows in up.values() for r in rows
                                   if (r.get("iso") or "")), default=None)
                # honest status: a league is only "supported" once games are
                # actually stored; dormant tournaments say so instead of
                # vanishing, and a just-enabled league with no data yet says
                # that too (its first backfill is still pending).
                if not lg_games:
                    lg_status = "no_data_yet"
                elif lg_next:
                    lg_status = "active"
                elif lg_last and (today - datetime.strptime(lg_last, "%Y-%m-%d").date()).days <= 60:
                    lg_status = "active"
                else:
                    lg_status = "dormant_or_offseason"
                league_info.append({
                    "key": lgkey, "label": label_of, "games": len(lg_games),
                    "runs": sum(1 for st in streaks if st["league"] == label_of),
                    "lastGame": lg_last, "nextGame": lg_next,
                    "status": lg_status,
                    "providerSlug": (_BB_BY_KEY.get(lgkey) or {}).get("provider_slug"),
                })
            fixtures = {}
            fixture_day = datetime.now(WAT).date().isoformat()
            for schedule in up.values():
                for game in schedule:
                    key = (game.get("iso"), game.get("home"), game.get("away"))
                    if key in fixtures or not all(key):
                        continue
                    fixtures[key] = next_game([game], game["home"], fixture_day)
            sports_out[sport] = {
                "fixtures": sorted((f for f in fixtures.values() if f), key=lambda f: f["ts"]),
                "key": sport, "label": label,
                "league": " · ".join(lgs) if lgs else league_label,
                "leaguesList": lgs,
                "leagueInfo": league_info,
                "available": available, "reason": reason,
                "asOf": as_of, "eventCount": len(allgames), "teamCount": teams,
                "streakCount": len(streaks),
                "leagues": sorted({s["league"] for s in streaks}),
                "types": [{"id": t["id"], "label": t["label"], "market": t["market"],
                           "polarity": t["polarity"]} for t in TYPES[sport]],
                "markets": MARKETS[sport],
                "streaks": streaks,
                "stats": stats_list,
                "statsCount": len(stats_list),
            }
            if sport == "basketball":
                section = sports_out[sport]
                section["pointSamples"] = basketball_point_samples(allgames, section["fixtures"])
            log(f"  {sport}: {len(streaks)} runs from {len(allgames)} games")
        except urllib.error.HTTPError as e:
            log(f"  {sport}: source refused ({e.code}) — reported as unavailable")
            sports_out[sport] = {"key": sport, "label": label, "league": league_label,
                                 "available": False,
                                 "reason": f"source returned HTTP {e.code} from this network",
                                 "streaks": [], "types": [], "markets": MARKETS[sport],
                                 "leagues": [], "asOf": None, "eventCount": 0,
                                 "teamCount": 0, "streakCount": 0,
                                 "stats": [], "statsCount": 0}
        except Exception as e:
            log(f"  {sport}: failed ({type(e).__name__}: {str(e)[:60]})")
            sports_out[sport] = {"key": sport, "label": label, "league": league_label,
                                 "available": False, "reason": f"{type(e).__name__}",
                                 "streaks": [], "types": [], "markets": MARKETS[sport],
                                 "leagues": [], "asOf": None, "eventCount": 0,
                                 "teamCount": 0, "streakCount": 0,
                                 "stats": [], "statsCount": 0}

    with open(os.path.join(DATA, "selections_sports.json"), "w", encoding="utf-8") as fh:
        json.dump({"generatedAt": datetime.now(WAT).isoformat(timespec="seconds"),
                   "horizonHours": 24, "count": len(selections),
                   "selections": selections}, fh, ensure_ascii=False,
                  separators=(",", ":"))
    log(f"{len(selections)} sports selections inside 24h -> data/selections_sports.json")

    payload = {
        "generatedAt": datetime.now(WAT).isoformat(timespec="seconds"),
        "sports": sports_out,
        "order": ["amfootball", "basketball", "baseball", "icehockey", "tennis"],
    }
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        fh.write("\n")
    ok = [s for s, v in sports_out.items() if v["available"]]
    log(f"wrote {OUT}: {len(ok)}/{len(SOURCE)} sports available — "
        + ", ".join(f"{s}:{sports_out[s]['streakCount']}" for s in ok))
    log(f"finished in {time.time() - t0:.0f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
