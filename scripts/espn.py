#!/usr/bin/env python3
"""
Hot Streaks — shared ESPN client
=================================

One place for the ESPN scoreboard/summary access both pipelines share:

  * scripts/hotstreaks.py  — FotMob fallback when FotMob refuses datacentre
                             IPs (GitHub Actions): results, stats, fixtures
  * scripts/matches.py     — the AI match feed (data/matches.json)

Endpoints (keyless, same host sports.py already uses successfully from
GitHub Actions):
  scoreboard  site.web.api.espn.com/apis/site/v2/sports/soccer/{key}/scoreboard?dates=YYYYMMDD
  summary     site.web.api.espn.com/apis/site/v2/sports/soccer/{key}/summary?event={id}

Standard library only.

  python3 scripts/espn.py --date 2026-12-10        # probe one day, print events
"""

from __future__ import annotations

import argparse
import json
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

WEB = "https://site.web.api.espn.com/apis/site/v2/sports/soccer"
WAT = timezone(timedelta(hours=1))

HEADERS = {
    "User-Agent": ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-GB,en;q=0.9",
    "Referer": "https://www.espn.com/",
}

_lock = threading.Lock()
_last = [0.0]
MIN_GAP = float(__import__("os").environ.get("HOTSTREAKS_MIN_GAP", "0.06"))

# Hotstreaks league label -> candidate ESPN soccer keys (first key that
# answers wins for that day). Labels match scripts/hotstreaks.py LEAGUES.
LEAGUES: dict[str, tuple[str, ...]] = {
    "Premier League":            ("eng.1",),
    "Championship":              ("eng.2",),
    "League One":                ("eng.3",),
    "La Liga":                   ("esp.1",),
    "Segunda División":          ("esp.2",),
    "Serie A":                   ("ita.1",),
    "Serie B":                   ("ita.2",),
    "Bundesliga":                ("ger.1",),
    "2. Bundesliga":             ("ger.2",),
    "Ligue 1":                   ("fra.1",),
    "Ligue 2":                   ("fra.2",),
    "Eredivisie":                ("ned.1",),
    "Belgian Pro League":        ("bel.1",),
    "Primeira Liga":             ("por.1",),
    "Süper Lig":                 ("tur.1",),
    "Super League Greece":       ("gre.1",),
    "Superliga":                 ("rou.1", "gre.2"),
    "Ekstraklasa":               ("pol.1",),
    "Eliteserien":               ("nor.1",),
    "Allsvenskan":               ("swe.1",),
    "Veikkausliiga":             ("fin.1",),
    "Scottish Premiership":      ("sco.1",),
    "Premier Division":          ("irl.1",),
    "Super League":              ("sui.1",),
    "Chinese Super League":      ("chn.1",),
    "MLS":                       ("usa.1",),
    "Liga MX":                   ("mex.1",),
    "Liga Profesional":          ("arg.1",),
    "J1 League":                 ("jpn.1",),
    "Saudi Pro League":          ("sau.1", "sau.2"),
    "Brasileirão":               ("bra.1",),
    "UEFA Champions League":     ("uefa.champions",),
    "UEFA Europa League":        ("uefa.europa",),
    "UEFA Conference League":    ("uefa.europa.conf", "uefa.conf", "uefa.europa_conf"),
    # second/third-wave tracked leagues — present only where ESPN carries them
    "Danish Superliga":          ("den.1",),
    "Czech First League":        ("cze.1",),
    "Israeli Premier League":    ("isr.1",),
    "Colombian Primera A":       ("col.1",),
    "Premier Soccer League":     ("rsa.1",),
    "UAE Pro League":            ("uae.1",),
    "Egyptian Premier League":   ("ega.1", "mne.1"),
    "Iraqi Stars League":        ("irq.1",),
    "Persian Gulf Pro League":   ("irn.1",),
    "Serbian Super Liga":        ("sbi.1", "srb.1"),
    "Cymru Premier":             ("wal.1",),
    "NIFL Premiership":          ("nir.1",),
    "HNL":                      ("cfr.1", "hrv.1"),
    "Bosnian Premier League":    ("bih.1",),
    "Algerian Ligue 1":          ("alg.1",),
    "Macedonian Prva Liga":      ("mkd.1",),
    "Kategoria Superiore":       ("alb.1",),
    "Armenian Premier League":   ("arm.1",),
    "Belarusian Premier League": ("blr.1",),
    "Cypriot First Division":    ("cyp.1",),
    "Eerste Divisie":            ("ned.2",),
    "Austrian Bundesliga":       ("aut.1",),
    "Besta deildin":             ("isl.1",),
    "Erovnuli Liga":             ("geo.1",),
    "Faroese Premier League":    ("far.1",),
    "Premium liiga":             ("est.1",),
    "Virsliga":                  ("lva.1",),
    "A Lyga":                    ("ltu.1",),
    "Prva Liga":                 ("svn.1", "sbi.2"),
    "Nemzeti Bajnokság I":       ("hun.1",),
    "First Professional League": ("bul.1",),
    "Ukrainian Premier League":  ("ukr.1",),
    "Russian Premier League":    ("rus.1",),
}

# map every candidate key back to its label for key-first lookups
KEY_TO_LABEL: dict[str, str] = {}
for _label, _keys in LEAGUES.items():
    for _k in _keys:
        KEY_TO_LABEL.setdefault(_k, _label)

# stat keys hotstreaks.py understands -> candidate ESPN boxscore stat names
STAT_ALIASES: dict[str, tuple[str, ...]] = {
    "poss":     ("possessionPct", "possession", "ballPossession"),
    "xg":       ("expectedGoals", "xg", "expectedGoalsScored"),
    "shots":    ("totalShots", "shots", "shotsTotal"),
    "sot":      ("shotsOnTarget", "shotsOnTargetTotal"),
    "soff":     ("shotsOffTarget",),
    "blocked":  ("blockedShots",),
    "goal_kicks": ("goalKicks", "totalGoalKicks", "goalKicksTaken"),
    "corners_1h": ("firstHalfCornerKicks", "firstHalfCorners"),
    "corners_2h": ("secondHalfCornerKicks", "secondHalfCorners"),
    "corners":  ("cornerKicks", "corners", "wonCorners"),
    "yellows":  ("yellowCards", "yellowCardsReceived"),
    "reds":     ("redCards", "redCardsReceived"),
    "fouls":    ("fouls", "foulsCommitted"),
    "offsides": ("offsides", "offside"),
    "throws":   ("throwIns", "throws"),
    "tackles":  ("tackles", "tacklesWon"),
    "ints":     ("interceptions",),
    "saves":    ("saves", "keeperSaves"),
}

_log = lambda msg: print(msg, flush=True)  # noqa: E731


def log(msg: str) -> None:
    with _lock:
        _log(f"[ESPN] {msg}")


def _throttle() -> None:
    with _lock:
        gap = time.time() - _last[0]
        if gap < MIN_GAP:
            time.sleep(MIN_GAP - gap)
        _last[0] = time.time()


def http_json(url: str, tries: int = 3, timeout: int = 25):
    """GET JSON with small backoff. None on 404 / give-up."""
    backoff = 1.0
    for attempt in range(tries):
        _throttle()
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code in (429, 500, 502, 503, 504, 520, 522, 524):
                time.sleep(backoff)
                backoff *= 2
                continue
            return None
        except Exception:                       # timeouts, resets, bad JSON
            if attempt == tries - 1:
                return None
            time.sleep(backoff)
            backoff *= 2
    return None


def num(value):
    """'57%' / '1.88' / 12 / None -> int | float | None."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    m = re.search(r"-?\d+(?:\.\d+)?", str(value).replace(",", ""))
    if not m:
        return None
    f = float(m.group(0))
    return int(f) if f.is_integer() else f


def to_wat_date(utc_iso: str) -> str:
    if not utc_iso:
        return ""
    try:
        dt = datetime.fromisoformat(utc_iso.replace("Z", "+00:00"))
    except ValueError:
        return utc_iso[:10]
    return dt.astimezone(WAT).strftime("%Y-%m-%d")


def _status_name(ev: dict) -> str:
    return (((ev.get("status") or {}).get("type") or {}).get("name") or "").upper()


def fetch_day(date_str: str) -> list[dict]:
    """All soccer events ESPN reports for one WAT date, any tracked league.

    Returns raw ESPN event dicts tagged with our league label:
      {"event": {...}, "label": "<Hotstreaks league label>", "key": "<espn key>"}
    One scoreboard request per candidate key; keys that 404 are skipped.
    Candidate keys are probed in parallel (the throttle stays global), so a
    67-key sweep takes ~4 s instead of ~20 s.
    """
    ymd = date_str.replace("-", "")

    def one(item):
        label, keys = item
        for key in keys:
            payload = http_json(f"{WEB}/{key}/scoreboard?dates={ymd}")
            if payload is not None:
                return [(ev, label, key) for ev in (payload.get("events") or [])]
        return []

    with ThreadPoolExecutor(max_workers=6) as ex:
        chunks = list(ex.map(one, LEAGUES.items()))
    return [{"event": ev, "label": lb, "key": ky}
            for chunk in chunks for (ev, lb, ky) in chunk]


def is_finished(ev: dict) -> bool:
    return bool(((ev.get("status") or {}).get("type") or {}).get("completed"))


def is_dropped(ev: dict) -> bool:
    """Postponed / cancelled / abandoned — never store these."""
    name = _status_name(ev)
    return any(w in name for w in ("POSTPON", "CANCEL", "ABANDON"))


def parse_event(entry: dict) -> dict | None:
    """Scoreboard event -> hotstreaks fixture shape (id/lg/utc/h/a/sc/fin).

    Team ids are NOT resolved here — the caller maps display names onto its
    own id space (see hotstreaks.espn_team_map / matches.find_team).
    """
    ev = entry["event"]
    if is_dropped(ev):
        return None
    comp = (ev.get("competitions") or [{}])[0]
    teams = comp.get("competitors") or []
    if len(teams) != 2:
        return None
    home = next((t for t in teams if t.get("homeAway") == "home"), None)
    away = next((t for t in teams if t.get("homeAway") == "away"), None)
    if not home or not away:
        return None
    hname = ((home.get("team") or {}).get("displayName") or "").strip()
    aname = ((away.get("team") or {}).get("displayName") or "").strip()
    if not hname or not aname:
        return None
    utc = ev.get("date") or ""
    if not utc:
        return None
    finished = is_finished(ev)
    hs = num(home.get("score"))
    as_ = num(away.get("score"))
    if finished and (hs is None or as_ is None):
        return None
    venue = ((comp.get("venue") or {}).get("fullName") or "").strip() or None
    return {
        "id": ev.get("id"),
        "lg": entry["label"],
        "key": entry.get("key"),         # league key: fetch_summary(event, key)
        "ctry": None,                    # caller fills from its own map
        "utc": utc,
        "date": to_wat_date(utc),
        "h": {"name": hname, "short": ((home.get("team") or {}).get("shortDisplayName") or hname),
              "espnId": (home.get("team") or {}).get("id")},
        "a": {"name": aname, "short": ((away.get("team") or {}).get("shortDisplayName") or aname),
              "espnId": (away.get("team") or {}).get("id")},
        "sc": [int(hs), int(as_)] if finished else None,
        "fin": finished,
        "venue": venue,
        "src": "espn",
    }


def scoring_appearances(summary: dict) -> dict:
    out = {}
    for team in summary.get("rosters") or []:
        side = {"home": "h", "away": "a"}.get(team.get("homeAway"))
        if not side:
            continue
        players = {}
        for entry in team.get("roster") or []:
            stats = {s.get("name"): num(s.get("value", s.get("displayValue")))
                     for s in entry.get("stats") or []}
            athlete = entry.get("athlete") or {}
            pid = athlete.get("id")
            name = athlete.get("displayName") or athlete.get("fullName")
            goals = stats.get("totalGoals")
            if pid and name and (stats.get("appearances") or 0) > 0 and goals is not None:
                players[f"espn:{pid}"] = {"name": name, "scored": int(goals > 0)}
        if players:
            out[side] = players
    return out


def fetch_summary(event_id, league_key: str) -> dict | None:
    """Match summary -> {'ht': [h,a]|None, 'stt': {'h': {...}, 'a': {...}}}.

    Same shape hotstreaks.parse_details produces, so records built from ESPN
    are indistinguishable to the streak engine. Stats ESPN does not carry
    (throws/tackles/interceptions for most leagues) stay None — row_missing()
    then simply skips that run type for the row.
    """
    j = http_json(f"{WEB}/{league_key}/summary?event={event_id}", tries=2)
    if not j:
        return None

    # ---- team boxscore stats -------------------------------------------
    stt: dict[str, dict] = {"h": {}, "a": {}}
    sides: dict[str, dict] = {}
    for t in ((j.get("boxscore") or {}).get("teams") or []):
        side = t.get("homeAway") or ((t.get("team") or {}).get("homeAway"))
        if side in ("home", "away"):
            sides["h" if side == "home" else "a"] = t
    for side, t in sides.items():
        flat = {}
        for s in (t.get("statistics") or []):
            name = s.get("name")
            value = s.get("value", s.get("displayValue"))
            if name:
                flat[name] = value
            if (s.get("label") or "").strip().casefold() == "goal kicks":
                flat.setdefault("goalKicks", value)
        for key, aliases in STAT_ALIASES.items():
            got = None
            for alias in aliases:
                if alias in flat:
                    got = num(flat[alias])
                    break
            if key == "goal_kicks" and (not isinstance(got, int) or got < 0):
                continue
            if got is not None:
                if key == "poss" and isinstance(got, float):
                    got = round(got, 1)
                stt[side][key] = got
        # cards always exist as yellows/reds; derive the combined bucket
        for side2 in stt:
            y, r = stt[side2].get("yellows"), stt[side2].get("reds")
            if y is not None or r is not None:
                stt[side2]["cards"] = (y or 0) + (r or 0)

    # ---- half-time score (several ESPN shapes, best effort) -------------
    ht = None
    comp = ((j.get("header") or {}).get("competitions") or [{}])[0]
    try:
        per_team = {}
        for c in comp.get("competitors") or []:
            side = "h" if c.get("homeAway") == "home" else "a"
            ls = c.get("linescores") or []
            if ls:
                per_team[side] = num(ls[0].get("value", ls[0].get("score")))
        if "h" in per_team and "a" in per_team and per_team["h"] is not None \
                and per_team["a"] is not None:
            ht = [int(per_team["h"]), int(per_team["a"])]
    except Exception:
        ht = None
    if ht is None:
        try:
            periods = ((j.get("linescore") or {}).get("periods")) or []
            p1 = next((p for p in periods if p.get("number") == 1), None)
            if p1:
                hh = num((p1.get("home") or {}).get("score", (p1.get("home") or {}).get("value")))
                aa = num((p1.get("away") or {}).get("score", (p1.get("away") or {}).get("value")))
                if hh is not None and aa is not None:
                    ht = [int(hh), int(aa)]
        except Exception:
            ht = None

    if ht is None and all(not v for v in stt.values()):
        return None
    return {"ht": ht, "stt": stt, "players": scoring_appearances(j)}


def norm_name(s: str) -> str:
    """'Atlético Madrid' -> 'atletico madrid' (accent-free, lower, collapsed)."""
    import unicodedata
    s = unicodedata.normalize("NFKD", (s or "").lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def team_maps(have: dict) -> tuple[dict[str, int], dict[int, dict]]:
    """Stored history -> (normalised name -> team id, team id -> team object).

    Team objects keep the history's canonical n/s/l so ESPN-sourced records
    read exactly like FotMob ones to the streak engine.
    """
    name2id: dict[str, int] = {}
    id2obj: dict[int, dict] = {}
    for rec in have.values():
        for side in ("h", "a"):
            t = rec.get(side) or {}
            tid = t.get("id")
            if tid is None:
                continue
            id2obj.setdefault(tid, {"id": tid, "n": t.get("n") or "",
                                    "s": t.get("s") or "", "l": t.get("l") or ""})
            for cand in (t.get("n"), t.get("s"), t.get("l")):
                k = norm_name(cand or "")
                if k and k not in name2id:
                    name2id[k] = tid
    return name2id, id2obj


def match_team(name: str, short: str, idx: dict[str, int]) -> int | None:
    """Map an ESPN display name onto a stored team id (exact, then tokens)."""
    for cand in (name, short):
        k = norm_name(cand or "")
        if k in idx:
            return idx[k]
    toks = set(norm_name(name).split())
    if not toks:
        return None
    best, best_score = None, 0.0
    for cand, tid in idx.items():
        ct = set(cand.split())
        if not ct:
            continue
        score = len(toks & ct) / max(len(toks | ct), 1)
        if score > best_score and score >= 0.55:
            best, best_score = tid, score
    return best


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="ESPN soccer probe")
    ap.add_argument("--date", required=True, help="YYYY-MM-DD (WAT)")
    args = ap.parse_args()
    entries = fetch_day(args.date)
    print(f"{args.date}: {len(entries)} events across tracked leagues")
    fin = 0
    for e in entries:
        fx = parse_event(e)
        if not fx:
            continue
        if fx["fin"]:
            fin += 1
        print(f"  {'FIN' if fx['fin'] else 'UP ':3} {fx['date']} {fx['lg'][:28]:28} "
              f"{fx['h']['name']} vs {fx['a']['name']} "
              f"{fx['sc'] if fx['sc'] is not None else ''}")
    print(f"finished: {fin}")
