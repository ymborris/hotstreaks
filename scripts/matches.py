#!/usr/bin/env python3
"""
Hot Streaks AI — match feed builder
====================================

Builds data/matches.json: the upcoming-match feed for the SoccerGPT-style app.

Sources (all keyless):
  Fixtures   ESPN soccer scoreboard (site.web.api.espn.com — works from
             datacentre IPs where FotMob blocks GitHub Actions runners)
  History    data/history/*.jsonl (FotMob archive built by hotstreaks.py)
  Run types  scripts/hotstreaks.py TYPES (80 markets) — reused, not duplicated

For every upcoming match it emits:
  - top3: the 3 highest-confidence picks (confidence order, safe + optimistic
    odds; optimistic is always >= 1.80)
  - form: last-10 comparison (goals, conceded, xG, shots, possession)
  - timing: 1H vs 2H goal split + HT over rates (from stored HT scores)
  - metrics: per-market explorer (corners, fouls, tackles, throws, shots,
    cards, goals) — every metric is clickable even when not in top3
  - starred: which picks are also live Hotstreaks streaks / 8-of-10

Standard library only.

  python3 scripts/matches.py --days 7
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import unicodedata
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
HIST = os.path.join(DATA, "history")
OUT = os.path.join(DATA, "matches.json")
WAT = timezone(timedelta(hours=1))

sys.path.insert(0, os.path.join(ROOT, "scripts"))
import espn as ESPN  # noqa: E402  (shared scoreboard client: throttle, retries)
import hotstreaks as HS  # noqa: E402  (reuse TYPES, build_rows, estimate, baselines)

# markets shown in the metric explorer, in display order
EXPLORER_MARKETS = [
    ("goals", "Goals / 1X2"),
    ("corners", "Corners"),
    ("cards", "Bookings"),
    ("fouls", "Fouls"),
    ("shots", "Total shots"),
    ("shots_on_target", "Shots on target"),
    ("xg", "Expected goals"),
    ("saves", "Goalkeeper saves"),
    ("throws", "Throw-ins"),
    ("tackles", "Tackles"),
    ("handicap", "Handicap"),
    ("other", "Other"),
]

TEAM_SCORE_TYPES = {"wins", "losses", "winless", "unbeaten", "scoring", "failed_score", "clean_sheets"}


def analysis_market(t: dict) -> str:
    return {"sot": "shots_on_target", "xg": "xg", "saves": "saves"}.get(t.get("key"), t["market"])


def is_team_pick(t: dict) -> bool:
    return (t.get("src") == "t" or t["scope"] != "any" or
            t["id"] in TEAM_SCORE_TYPES or t["market"] == "handicap")


MARGIN = 0.055          # same 5.5% margin as the Hotstreaks price book
PROB_CAP = 0.90
OPTIMISTIC_FLOOR = 1.80  # user requirement: optimistic odds at least 1.80


def log(msg: str) -> None:
    print(f"[{datetime.now(WAT).strftime('%H:%M:%S')}] {msg}", flush=True)


def norm(name: str) -> str:
    """Normalise a team name for ESPN<->FotMob matching."""
    s = unicodedata.normalize("NFKD", (name or "").lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"\b(fc|cf|sc|ac|club|united|city|real|deportivo|atletico|sporting|benfica|porto)\b", "", s)
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return s


def espn_fixtures(days: int) -> list[dict]:
    """Upcoming ESPN soccer fixtures for the next `days` days.

    Goes through the shared scripts/espn.py client: all tracked leagues
    (67 candidate keys), global throttle, retry, postponed-match filtering.
    """
    today = datetime.now(WAT).date()
    out: list[dict] = []
    seen: set[str] = set()
    for i in range(days + 1):
        day = (today + timedelta(days=i)).strftime("%Y-%m-%d")
        for e in ESPN.fetch_day(day):
            f = ESPN.parse_event(e)
            if not f or f["fin"] or not f.get("id"):
                continue
            fid = f"espn-{f['id']}"
            if fid in seen:                     # late kickoffs can repeat across days
                continue
            seen.add(fid)
            try:
                when = datetime.fromisoformat(f["utc"].replace("Z", "+00:00"))
            except ValueError:
                continue
            local = when.astimezone(WAT)
            comp = (e["event"].get("competitions") or [{}])[0]
            venue = comp.get("venue") or {}
            officials = [{"name": o.get("displayName") or o.get("fullName") or o.get("name"), "role": o.get("role") or ""}
                         for o in comp.get("officials") or []]
            out.append({
                "id": fid,
                "league": f["lg"],
                "espnKey": f.get("key"),
                "utc": f["utc"],
                "ts": int(when.timestamp()),
                "date": f["date"],
                "kickoffLabel": f"{local.strftime('%a %d %b')} · {local.strftime('%H:%M')}",
                "today": f["date"] == today.strftime("%Y-%m-%d"),
                "home": {"name": f["h"]["name"], "short": f["h"]["short"], "espnId": f["h"].get("espnId")},
                "away": {"name": f["a"]["name"], "short": f["a"]["short"], "espnId": f["a"].get("espnId")},
                "venue": f.get("venue") or "",
                "venueCity": (venue.get("address") or {}).get("city"),
                "officials": [o for o in officials if o["name"]],
            })
    out.sort(key=lambda m: m["ts"])
    return out


def team_index(teams: dict) -> dict[str, int]:
    """normalised name -> team_id (first wins)."""
    idx: dict[str, int] = {}
    for tid, slot in teams.items():
        for cand in (slot.get("name") or "", slot.get("short") or ""):
            k = norm(cand)
            if k and k not in idx:
                idx[k] = tid
    return idx


def find_team(name: str, idx: dict[str, int]) -> int | None:
    k = norm(name)
    if k in idx:
        return idx[k]
    # token-overlap fallback (e.g. "Manchester City" vs "Man City")
    toks = set(k.split())
    best, best_score = None, 0
    for cand, tid in idx.items():
        ct = set(cand.split())
        if not toks or not ct:
            continue
        score = len(toks & ct) / max(len(toks | ct), 1)
        if score > best_score and score >= 0.5:
            best, best_score = tid, score
    return best


def last10(rows: list[dict]) -> list[dict]:
    return rows[-10:]


def avg(vals: list) -> float | None:
    vals = [v for v in vals if v is not None]
    return round(sum(vals) / len(vals), 2) if vals else None


def form_compare(rows_h: list[dict], rows_a: list[dict]) -> dict:
    def agg(rows: list[dict]) -> dict:
        r10 = last10(rows)
        return {
            "games": len(r10),
            "gf": sum(r["gf"] for r in r10),
            "ga": sum(r["ga"] for r in r10),
            "gfPer": avg([r["gf"] for r in r10]),
            "gaPer": avg([r["ga"] for r in r10]),
            "xgPer": avg([r["t"].get("xg") for r in r10]),
            "shotsPer": avg([r["t"].get("shots") for r in r10]),
            "sotPer": avg([r["t"].get("sot") for r in r10]),
            "possPer": avg([r["t"].get("poss") for r in r10]),
            # last-10 per-game averages for the full stat sheet (corners,
            # fouls, bookings, tackles, throw-ins, keeper saves)
            "cornersPer": avg([r["t"].get("corners") for r in r10]),
            "foulsPer": avg([r["t"].get("fouls") for r in r10]),
            "cardsPer": avg([
                ((r["t"].get("yellows") or 0) + (r["t"].get("reds") or 0))
                if (r["t"].get("yellows") is not None or r["t"].get("reds") is not None)
                else None for r in r10]),
            "tacklesPer": avg([r["t"].get("tackles") for r in r10]),
            "throwsPer": avg([r["t"].get("throws") for r in r10]),
            "savesPer": avg([r["t"].get("saves") for r in r10]),
            "form": "".join(r["res"] for r in r10[-5:]),
        }
    return {"home": agg(rows_h), "away": agg(rows_a)}


def goal_timing(rows: list[dict]) -> dict:
    """1H vs 2H goal split from stored HT scores (honest: halves, not 15-min)."""
    h1 = h2 = 0
    n = 0
    ht_over05 = ht_over15 = 0
    for r in rows:
        if r["ht_total"] is None:
            continue
        n += 1
        h1 += r["ht_total"]
        h2 += max(r["total"] - r["ht_total"], 0)
        ht_over05 += 1 if r["ht_total"] > 0.5 else 0
        ht_over15 += 1 if r["ht_total"] > 1.5 else 0
    return {
        "games": n,
        "firstHalf": h1,
        "secondHalf": h2,
        "htOver05Pct": round(ht_over05 / n * 100, 1) if n else None,
        "htOver15Pct": round(ht_over15 / n * 100, 1) if n else None,
    }


def price(hits: int, n: int, base: float) -> tuple[float, float]:
    """Shrunk probability + safe/optimistic odds. Returns (p, safe, optimistic)."""
    p = (hits + HS.SHRINK_K * base) / (n + HS.SHRINK_K)
    p = min(max(p, HS.P_MIN), PROB_CAP)
    safe = max(HS.ODDS_FLOOR, round((1 / p) * (1 - MARGIN), 2))
    optimistic = round(max(OPTIMISTIC_FLOOR, (1 / p) * 1.15), 2)
    return p, safe, optimistic


def baseline_for(baselines: dict, league: str | None, t: dict) -> float:
    """Competition baseline for a type, falling back to a neutral 0.5."""
    if league:
        b = baselines.get((league, t["id"]))
        if b:
            return b
    # any competition's baseline for this type
    for (lg, tid), b in baselines.items():
        if tid == t["id"]:
            return b
    return 0.5


def scope_ok(t: dict, is_home: bool) -> bool:
    """A scope type only applies to the side that actually has that venue."""
    sc = t.get("scope", "any")
    return sc == "any" or (sc == "home" and is_home) or (sc == "away" and not is_home)


def metric_explorer(rows: list[dict], baselines: dict, league: str | None,
                    is_home: bool) -> list[dict]:
    """Per-market best line over the last 10 + recommendation.

    Every market is scored even when it is not in the top 3, so the explorer
    can answer for corners / fouls / tackles / ... on demand.
    """
    out: list[dict] = []
    for market, label in EXPLORER_MARKETS:
        types = [t for t in HS.TYPES if analysis_market(t) == market and scope_ok(t, is_home)]
        best = None
        for t in types:
            hits, n = HS.hit_stats(rows, t, t.get("scope", "any"))
            if n < 5:
                continue
            base = baseline_for(baselines, league, t)
            p, safe, optimistic = price(hits, n, base)
            cand = {
                "type": t["id"], "label": t["label"], "market": market,
                "side": ("home" if is_home else "away") if is_team_pick(t) else "match",
                "hits": hits, "games": n, "pct": round(hits / n * 100, 1),
                "confidence": round(p * 100, 1),
                "safeOdds": safe, "optimisticOdds": optimistic,
            }
            if best is None or cand["confidence"] > best["confidence"]:
                best = cand
        if best:
            best["marketLabel"] = label
            out.append(best)
    out.sort(key=lambda m: -m["confidence"])
    return out


def top3_picks(rows_h: list[dict], rows_a: list[dict], baselines: dict,
               streak_keys: set, stats_keys: set, leagues: tuple) -> list[dict]:
    """Top 3 picks for the fixture, confidence order, diverse markets.

    Match-level types are evaluated once (labelled "match"); team-level types
    are evaluated for the side that actually plays in that venue this fixture.
    """
    cands: list[dict] = []

    def add(t: dict, rows: list[dict], side: str, league: str | None) -> None:
        hits, n = HS.hit_stats(rows, t, t.get("scope", "any"))
        if n < 8:
            return
        base = baseline_for(baselines, league, t)
        p, safe, optimistic = price(hits, n, base)
        cands.append({
            "type": t["id"], "label": t["label"], "market": analysis_market(t),
            "side": side, "hits": hits, "games": n,
            "confidence": round(p * 100, 1),
            "safeOdds": safe, "optimisticOdds": optimistic,
            "starred": (t["id"] in streak_keys) or (t["id"] in stats_keys),
        })

    done: set = set()
    for t in HS.TYPES:
        if is_team_pick(t):
            if rows_h and scope_ok(t, True):
                add(t, rows_h, "home", leagues[0])
            if rows_a and scope_ok(t, False):
                add(t, rows_a, "away", leagues[1])
        elif t["id"] not in done and rows_h:
            done.add(t["id"])
            add(t, rows_h, "match", leagues[0])

    cands.sort(key=lambda c: -c["confidence"])
    picks: list[dict] = []
    seen_markets: set = set()
    for c in cands:
        if c["market"] in seen_markets and len(picks) < 3:
            continue  # keep the 3 picks spread across markets where possible
        picks.append(c)
        seen_markets.add(c["market"])
        if len(picks) == 3:
            break
    return picks


def half_diff(first, second):
    return first - second if first is not None and second is not None and min(first, second) >= 0 else None


def market_samples(rows_h: list[dict], rows_a: list[dict]) -> dict:
    """Recent observed counts, kept separate by historical sample and scope."""
    out = {}
    for side, rows in (("home", rows_h), ("away", rows_a)):
        columns = {
            "goals_match": lambda r: r["total"], "goals_team": lambda r: r["gf"],
            "corners_match": lambda r: r["m"].get("corners"),
            "corners_team": lambda r: r["t"].get("corners"),
            "fouls_match": lambda r: r["m"].get("fouls"),
            "fouls_team": lambda r: r["t"].get("fouls"),
            "tackles_match": lambda r: r["m"].get("tackles"),
            "tackles_team": lambda r: r["t"].get("tackles"),
            "throws_match": lambda r: r["m"].get("throws"),
            "throws_team": lambda r: r["t"].get("throws"),
            "cards_match": lambda r: r["m"].get("cards"),
            "cards_team": lambda r: r["t"].get("cards"),
            "first_half_goals_match": lambda r: r.get("ht_total"),
            "shots_on_target_match": lambda r: r["m"].get("sot"),
            "shots_on_target_team": lambda r: r["t"].get("sot"),
            "shots_match": lambda r: r["m"].get("shots"),
            "shots_team": lambda r: r["t"].get("shots"),
            "offsides_match": lambda r: r["m"].get("offsides"),
            "offsides_team": lambda r: r["t"].get("offsides"),
            "first_half_win_team": lambda r: int(r["ht_diff"] > 0) if r["ht_diff"] is not None else None,
            "first_half_draw_match": lambda r: int(r["ht_diff"] == 0) if r["ht_diff"] is not None else None,
            "goal_kicks_match": lambda r: r["m"].get("goal_kicks"),
            "goal_kicks_team": lambda r: r["t"].get("goal_kicks"),
            "first_half_corners_match": lambda r: r["m"].get("corners_1h"),
            "half_corners_match": lambda r: half_diff(r["m"].get("corners_1h"), r["m"].get("corners_2h")),
            "half_goals_match": lambda r: half_diff(r.get("ht_total"), r["total"] - r["ht_total"] if r.get("ht_total") is not None else None),
            "draw_match": lambda r: int(r["gf"] == r["ga"]),
            "team_win_team": lambda r: int(r["gf"] > r["ga"]),
            "handicap_team": lambda r: r["gf"] - r["ga"],
            "btts2_match": lambda r: int(r["gf"] >= 2 and r["ga"] >= 2),
            "btts_match": lambda r: int(r["gf"] > 0 and r["ga"] > 0),
        }
        out[side] = {key: [v for r in reversed(rows) if (v := get(r)) is not None][:HS.LOOKBACK]
                     for key, get in columns.items()}
        # Use recent appearances for players seen in the latest covered lineup.
        latest = next((r["players"] for r in reversed(rows[-3:]) if r["players"]), {})
        scorers = []
        for pid, player in latest.items():
            appearances = [r["players"][pid]["scored"] for r in reversed(rows[-HS.LOOKBACK:])
                           if pid in r["players"]][:10]
            if len(appearances) >= 5 and any(appearances):
                scorers.append({"name": player["name"], "hits": sum(appearances), "games": len(appearances)})
        if scorers:
            out[side]["player_to_score"] = scorers
    return out


def build_feed(days: int) -> int:
    """Build data/matches.json. Called by the CLI and by hotstreaks.py at the
    end of every pipeline run (the workflow's own step cannot be added from
    every environment — see README). Never raises on a dead source: if ESPN
    returns nothing while a good feed is already on disk, the old file stays.
    """
    have = HS.load_history()
    log(f"history on file: {len(have)} matches")
    teams = HS.build_rows(have)
    idx = team_index(teams)
    baselines = HS.build_baselines(have)
    log(f"teams indexed: {len(teams)}")

    # streak / consistency keys for starring (from the last streaks.json build)
    streak_keys: set = set()
    stats_keys: set = set()
    try:
        d = json.load(open(OUT.replace("matches.json", "streaks.json")))
        streak_keys = {s["type"] for s in d.get("streaks") or []}
        stats_keys = {s["type"] for s in d.get("stats") or []}
    except Exception:
        pass

    fixtures = espn_fixtures(days)
    log(f"ESPN fixtures: {len(fixtures)} matches in the next {days} days")
    if not fixtures:
        # 67 leagues over a week always have games — an empty result means the
        # source was unreachable. Never clobber a working feed with that.
        try:
            old = json.load(open(OUT))
            if (old.get("matchCount") or 0) > 0:
                log(f"WARNING: ESPN unreachable — keeping the existing feed "
                    f"({old['matchCount']} matches, built {old.get('generatedAt')})")
                return 0
        except Exception:
            pass
        log("WARNING: no fixtures — ESPN unreachable and no previous feed on disk")

    matches: list[dict] = []
    for fx in fixtures:
        hid = find_team(fx["home"]["name"], idx)
        aid = find_team(fx["away"]["name"], idx)
        rows_h = teams[hid]["rows"] if hid else []
        rows_a = teams[aid]["rows"] if aid else []
        lg_h = teams[hid].get("league") if hid else fx["league"]
        lg_a = teams[aid].get("league") if aid else fx["league"]
        picks = (top3_picks(rows_h, rows_a, baselines, streak_keys, stats_keys,
                            (lg_h, lg_a))
                 if (rows_h or rows_a) else [])
        matches.append({
            **fx,
            "homeId": hid, "awayId": aid,
            "hasHistory": bool(rows_h and rows_a),
            "top3": picks,
            "form": form_compare(rows_h, rows_a),
            "timing": {"home": goal_timing(rows_h), "away": goal_timing(rows_a)},
            "marketSamples": market_samples(rows_h, rows_a),
            "metrics": {
                "home": metric_explorer(rows_h, baselines, lg_h, True),
                "away": metric_explorer(rows_a, baselines, lg_a, False),
            },
        })

    payload = {
        "generatedAt": datetime.now(WAT).isoformat(timespec="seconds"),
        "source": "ESPN fixtures + Hotstreaks history (FotMob archive)",
        "horizonDays": days,
        "matchCount": len(matches),
        "withHistory": sum(1 for m in matches if m["hasHistory"]),
        "matches": matches,
        "note": ("Picks are model estimates from each team's last-10 hit rates "
                 "(shrunk to the competition mean, capped at 90%). Safe odds = "
                 "break-even minus 5.5% margin; optimistic odds are floored at "
                 "1.80. Only take a leg if the book's price is at or above the "
                 "safe odds."),
    }
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
    log(f"wrote {OUT}: {len(matches)} matches, {payload['withHistory']} with history")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Hot Streaks AI match feed")
    ap.add_argument("--days", type=int, default=7, help="fixture horizon in days")
    args = ap.parse_args()
    return build_feed(args.days)


if __name__ == "__main__":
    raise SystemExit(main())
