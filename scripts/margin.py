#!/usr/bin/env python3
"""
Hot Streaks — basketball winning-margin model
==============================================

Builds data/margin.json from the stored basketball history
(data/sports_history/basketball.jsonl, written by scripts/sports.py) and the
upcoming fixtures in data/sports.json.

For every fixture the model estimates the probability that the HOME team,
the AWAY team, or either team wins by each absolute-margin band
(1-5, 6-10, 11-15, 16-20, 21-25, 26-30, 31+ by default). Bands are
configuration (MARGIN_BANDS in scripts/basketball_registry.py); the web UI
recomputes from (expected differential, sigma) for bookmaker-specific bands.

Model (per competition -- leagues are never pooled):
  expected margin  = 0.65 * rating model + 0.25 * points model + 0.10 * HA
                     + recent-trend adjustment + shrunk head-to-head adjustment
  * Ratings: opponent-adjusted, recency-weighted point differentials fitted
    by alternating least squares together with the league home advantage
    (home advantage is estimated jointly, NOT taken as the raw mean margin,
    which in college basketball mostly reflects scheduling mismatches).
  * Points model: each team's (shrunk) scoring/conceding averages, home/away
    splits where available, against the league scoring baseline.
  * Recent trend: last-5 residuals against the rating model, shrunk x0.5.
  * Head-to-head: past meetings' residuals against current ratings, shrunk
    n/(n+6), halved, capped at +/-3 points. Kept separate from recent form
    and deliberately small -- rosters/coaches change.
  * Spread: the league's residual standard deviation around the rating
    model, shrunk towards a global prior. Probabilities come from a normal
    distribution over the signed margin with continuity correction,
    renormalised to exclude the (impossible in basketball) final tie.

Injuries/player availability are NOT used: the ESPN scoreboard pipeline
stores no reliable injury feed, so the output says so instead of inventing
it. Bookmaker odds are likewise never invented: value/EV is computed only
from odds the user types into the page.

Backtesting is walk-forward by date: a fixture is predicted only from games
dated strictly before it, refitted per day per league. No future leakage.

Standard library only.
  python3 scripts/margin.py [--skip-backtest]
"""

from __future__ import annotations

import argparse
import json
import math
import os
import statistics
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from basketball_registry import COMPETITIONS, REQUESTED_NOT_IN_CATALOGUE, MARGIN_BANDS  # noqa: E402

WAT = timezone(timedelta(hours=1))
HISTORY = os.path.join(DATA, "sports_history", "basketball.jsonl")
SPORTS = os.path.join(DATA, "sports.json")
OUT = os.path.join(DATA, "margin.json")

HALF_LIFE_DAYS = 240.0
GLOBAL_SIGMA_PRIOR = 12.5
GLOBAL_HA_PRIOR = 3.0
MIN_LEAGUE_GAMES = 12          # below this a fixture gets no prediction at all
BAND_LABELS = [f"{lo}–{hi}" if hi else f"{lo}+" for lo, hi in MARGIN_BANDS]


def log(msg: str) -> None:
    print(f"[margin] {msg}", flush=True)


def r2(x):
    return None if x is None else round(float(x), 2)


def r4(x):
    return None if x is None else round(float(x), 4)


def band_index(abs_margin: int) -> int:
    for i, (lo, hi) in enumerate(MARGIN_BANDS):
        if abs_margin >= lo and (hi is None or abs_margin <= hi):
            return i
    return len(MARGIN_BANDS) - 1


def norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def directed_probs(mu: float, sigma: float, bands=MARGIN_BANDS):
    """P(home wins by band), P(away wins by band), raw tie mass.

    Signed margin D ~ N(mu, sigma) with continuity correction; the small
    P(-0.5 < D < 0.5) tie mass is returned separately so callers can
    renormalise (a finished basketball game cannot be tied).
    """
    sigma = max(1.0, float(sigma))
    home, away = [], []
    for lo, hi in bands:
        hi_eff = hi if hi is not None else 10 ** 6
        home.append(norm_cdf((hi_eff + 0.5 - mu) / sigma)
                    - norm_cdf((lo - 0.5 - mu) / sigma))
        away.append(norm_cdf((-lo + 0.5 - mu) / sigma)
                    - norm_cdf((-hi_eff - 0.5 - mu) / sigma))
    tie = norm_cdf((0.5 - mu) / sigma) - norm_cdf((-0.5 - mu) / sigma)
    return home, away, max(0.0, tie)


def renormalise(home, away, tie):
    live = max(1e-12, 1.0 - tie)
    h = [max(0.0, x) / live for x in home]
    a = [max(0.0, x) / live for x in away]
    s = sum(h) + sum(a)
    if s > 0:
        h = [x / s for x in h]
        a = [x / s for x in a]
    return h, a


def rounded_probs(home, away):
    """Round to 4dp, nudging the largest cell so the 14 cells sum to 1."""
    h = [round(x, 4) for x in home]
    a = [round(x, 4) for x in away]
    diff = round(1.0 - (sum(h) + sum(a)), 4)
    if diff:
        cells = h + a
        k = max(range(len(cells)), key=lambda i: cells[i])
        if k < len(h):
            h[k] = round(h[k] + diff, 4)
        else:
            a[k - len(h)] = round(a[k - len(h)] + diff, 4)
    anyp = [round(h[i] + a[i], 4) for i in range(len(h))]
    diff = round(1.0 - sum(anyp), 4)
    if diff:
        k = max(range(len(anyp)), key=lambda i: anyp[i])
        anyp[k] = round(anyp[k] + diff, 4)
    return h, a, anyp


# ==========================================================================
# History loading
# ==========================================================================

def load_games(path: str = HISTORY) -> tuple[list[dict], int]:
    games, draws = [], 0
    if not os.path.exists(path):
        return games, draws
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            hs, as_ = r.get("hs"), r.get("as")
            if hs is None or as_ is None or not r.get("h") or not r.get("a"):
                continue
            try:
                hs, as_ = int(hs), int(as_)
            except (TypeError, ValueError):
                continue
            if hs == as_:
                draws += 1
                continue                      # cannot happen in a finished game
            stats = ((r.get("x") or {}).get("stats") or {})
            games.append({
                "id": str(r.get("id")), "league": r.get("league") or "",
                "date": r.get("date") or "", "ts": int(r.get("ts") or 0),
                "home": (r["h"] or {}).get("n") or "",
                "away": (r["a"] or {}).get("n") or "",
                "hs": hs, "as": as_, "margin": hs - as_,
                "stats_h": stats.get("h") or {}, "stats_a": stats.get("a") or {},
            })
    games.sort(key=lambda g: (g["date"], g["ts"], g["id"]))
    return games, draws


def team_perspectives(games: list[dict]) -> dict[str, list[dict]]:
    """league -> team -> [{date, opp, home, gf, ga, diff, reb, ast, turnForced}]"""
    out: dict[str, dict[str, list[dict]]] = defaultdict(lambda: defaultdict(list))
    for g in games:
        for side in ("home", "away"):
            other = "away" if side == "home" else "home"
            mine = g["stats_h"] if side == "home" else g["stats_a"]
            theirs = g["stats_a"] if side == "home" else g["stats_h"]
            gf = g["hs"] if side == "home" else g["as"]
            ga = g["as"] if side == "home" else g["hs"]
            out[g["league"]][g[side]].append({
                "date": g["date"], "ts": g["ts"], "opp": g[other],
                "home": side == "home", "gf": gf, "ga": ga, "diff": gf - ga,
                "reb": mine.get("reb"), "ast": mine.get("ast"),
                "turnF": theirs.get("turn"),
            })
    return out


# ==========================================================================
# League fit: ratings + home advantage + sigma (one competition at a time)
# ==========================================================================

def fit_league(games: list[dict], iters: int = 15) -> dict:
    teams = sorted({g["home"] for g in games} | {g["away"] for g in games})
    idx = {t: i for i, t in enumerate(teams)}
    n = len(teams)
    as_of = max((g["ts"] for g in games), default=0)
    hi = [idx[g["home"]] for g in games]
    ai = [idx[g["away"]] for g in games]
    mg = [float(g["margin"]) for g in games]
    w = [0.5 ** (max(0, as_of - g["ts"]) / 86400.0 / HALF_LIFE_DAYS) for g in games]
    sum_w = sum(w) or 1.0

    ratings = [0.0] * n
    ha = GLOBAL_HA_PRIOR
    for _ in range(max(1, iters)):
        num = [0.0] * n
        den = [0.0] * n
        for k in range(len(games)):
            wk = w[k]
            h, a = hi[k], ai[k]
            num[h] += wk * (mg[k] - ha + ratings[a])
            den[h] += wk
            num[a] += wk * (-mg[k] + ha + ratings[h])
            den[a] += wk
        ratings = [(num[i] / den[i] if den[i] > 0 else 0.0) for i in range(n)]
        present = [i for i in range(n) if den[i] > 0]
        if present:
            centre = sum(ratings[i] for i in present) / len(present)
            ratings = [r - centre for r in ratings]
        resid_w = 0.0
        for k in range(len(games)):
            resid_w += w[k] * (mg[k] - (ratings[hi[k]] - ratings[ai[k]]))
        ha_raw = resid_w / sum_w
        ha = (sum_w * ha_raw + 20.0 * GLOBAL_HA_PRIOR) / (sum_w + 20.0)

    resid_var_w = 0.0
    for k in range(len(games)):
        pred = ha + ratings[hi[k]] - ratings[ai[k]]
        resid_var_w += w[k] * (mg[k] - pred) ** 2
    resid_var = resid_var_w / sum_w if games else GLOBAL_SIGMA_PRIOR ** 2
    sigma2 = (sum_w * resid_var + 100.0 * GLOBAL_SIGMA_PRIOR ** 2) / (sum_w + 100.0)
    sigma = min(24.0, max(8.0, math.sqrt(max(0.0, sigma2))))

    # per-team weighted scoring aggregates + splits
    agg: dict[str, dict] = {}
    for t in teams:
        agg[t] = {"n": 0, "nh": 0, "na": 0, "w": 0.0, "gf": 0.0, "ga": 0.0,
                  "wh": 0.0, "gfh": 0.0, "gah": 0.0, "wa": 0.0, "gfa": 0.0,
                  "gaa": 0.0, "last_ts": 0, "last_date": ""}
    total_pts_w = 0.0
    for k, g in enumerate(games):
        wk = w[k]
        total_pts_w += wk * (g["hs"] + g["as"])
        for side, gf, ga in (("home", g["hs"], g["as"]), ("away", g["as"], g["hs"])):
            slot = agg[g[side]]
            slot["n"] += 1
            slot["w"] += wk
            slot["gf"] += wk * gf
            slot["ga"] += wk * ga
            if side == "home":
                slot["nh"] += 1
                slot["wh"] += wk
                slot["gfh"] += wk * gf
                slot["gah"] += wk * ga
            else:
                slot["na"] += 1
                slot["wa"] += wk
                slot["gfa"] += wk * gf
                slot["gaa"] += wk * ga
            if g["ts"] >= slot["last_ts"]:
                slot["last_ts"] = g["ts"]
                slot["last_date"] = g["date"]
    for slot in agg.values():
        if slot["w"] > 0:
            slot["gfAvg"] = slot["gf"] / slot["w"]
            slot["gaAvg"] = slot["ga"] / slot["w"]
        else:
            slot["gfAvg"] = slot["gaAvg"] = 0.0

    # last-5 residual trend per team (shrunk), from the perspective of the team
    trend_games: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for k, g in enumerate(games):
        pred_home = ha + ratings[hi[k]] - ratings[ai[k]]
        resid_home = mg[k] - pred_home
        trend_games[g["home"]].append((resid_home, w[k]))
        trend_games[g["away"]].append((-resid_home, w[k]))
    trend: dict[str, float] = {}
    for t, lst in trend_games.items():
        last5 = lst[-5:]
        sw = sum(x[1] for x in last5) or 1.0
        raw = sum(x[0] * x[1] for x in last5) / sw
        trend[t] = max(-5.0, min(5.0, 0.5 * raw))

    # total-points spread: weighted sd of combined scores around their
    # weighted mean, shrunk toward a 20-point prior like sigma above
    if games and sum_w > 0:
        total_mean = total_pts_w / sum_w
        total_var_w = sum(w[k] * ((g["hs"] + g["as"]) - total_mean) ** 2
                          for k, g in enumerate(games))
        total_var = total_var_w / sum_w
    else:
        total_mean = 0.0
        total_var = 20.0 ** 2
    sigma_total2 = (sum_w * total_var + 100.0 * 20.0 ** 2) / (sum_w + 100.0)
    sigma_total = min(35.0, max(10.0, math.sqrt(sigma_total2)))

    return {
        "ratings": {teams[i]: ratings[i] for i in range(n)},
        "homeAdvantage": ha,
        "sigma": sigma,
        "leagueAvgPts": (total_pts_w / sum_w / 2.0) if games else 0.0,
        "sigmaTotal": sigma_total,
        "meanTotal": total_mean,
        "agg": agg,
        "trend": trend,
        "games": len(games),
        "teams": n,
    }


def _split_avgs(slot: dict, home: bool) -> tuple[float, float, int]:
    if home and slot["nh"] >= 3 and slot["wh"] > 0:
        return slot["gfh"] / slot["wh"], slot["gah"] / slot["wh"], slot["nh"]
    if not home and slot["na"] >= 3 and slot["wa"] > 0:
        return slot["gfa"] / slot["wa"], slot["gaa"] / slot["wa"], slot["na"]
    return slot["gfAvg"], slot["gaAvg"], slot["n"]


def predict(state: dict, home: str, away: str, h2h_games: list[dict],
            fixture_ts: int = 0) -> dict:
    ha = state["homeAdvantage"]
    r_h = state["ratings"].get(home, 0.0)
    r_a = state["ratings"].get(away, 0.0)
    agg_h = state["agg"].get(home)
    agg_a = state["agg"].get(away)
    mu_rating = ha + r_h - r_a

    league_avg = state["leagueAvgPts"] or 0.0

    def off_def(slot, is_home):
        if not slot:
            return 0.0, 0.0
        gf, ga, cnt = _split_avgs(slot, is_home)
        shrink = cnt / (cnt + 8.0)
        return (gf - league_avg) * shrink, (league_avg - ga) * shrink

    off_h, defgood_h = off_def(agg_h, True)
    off_a, defgood_a = off_def(agg_a, False)
    exp_home = league_avg + (off_h + defgood_a) / 2.0 + ha / 2.0
    exp_away = league_avg + (off_a + defgood_h) / 2.0 - ha / 2.0
    mu_points = exp_home - exp_away

    trend_adj = max(-6.0, min(6.0, state["trend"].get(home, 0.0)
                              - state["trend"].get(away, 0.0)))

    # head-to-head: residual of past meetings vs current ratings, shrunk hard
    h2h_adj = 0.0
    if h2h_games:
        latest = max(g["ts"] for g in h2h_games)
        num = den = 0.0
        for g in h2h_games:
            wk = 0.5 ** (max(0, latest - g["ts"]) / 86400.0 / 730.0)
            pred_home = ha + state["ratings"].get(g["home"], 0.0) \
                - state["ratings"].get(g["away"], 0.0)
            num += wk * (g["margin"] - pred_home)
            den += wk
        if den > 0:
            mean_resid = num / den
            shrunk = mean_resid * len(h2h_games) / (len(h2h_games) + 6.0)
            h2h_adj = max(-3.0, min(3.0, 0.5 * shrunk))

    mu = 0.65 * mu_rating + 0.25 * mu_points + 0.10 * ha + trend_adj + h2h_adj

    sigma = state["sigma"]
    n_h = agg_h["n"] if agg_h else 0
    n_a = agg_a["n"] if agg_a else 0
    if n_h < 3 or n_a < 3:
        sigma *= 1.10
    if state["games"] < 60:
        sigma *= 1.05
    sigma = min(26.0, sigma)

    sigma_total = state.get("sigmaTotal") or 20.0
    if state["games"] < 60:
        sigma_total *= 1.05
    sigma_total = min(40.0, max(8.0, sigma_total))

    home_p, away_p, tie = directed_probs(mu, sigma)
    home_p, away_p = renormalise(home_p, away_p, tie)
    hp, ap, anyp = rounded_probs(home_p, away_p)

    def argmax(arr):
        k = max(range(len(arr)), key=lambda i: arr[i])
        return {"bandIndex": k, "bandLabel": BAND_LABELS[k], "p": arr[k]}

    conf_score, conf_label = confidence(state, agg_h, agg_a, mu, sigma,
                                        len(h2h_games), fixture_ts)
    return {
        "expectedDifferential": r2(mu),
        "sigma": r2(sigma),
        "expectedPointsHome": r2(exp_home),
        "expectedPointsAway": r2(exp_away),
        "expectedTotal": r2(exp_home + exp_away),
        "sigmaTotal": r2(sigma_total),
        "components": {
            "ratingHome": r2(r_h), "ratingAway": r2(r_a),
            "homeAdvantage": r2(ha),
            "muRating": r2(mu_rating), "muPoints": r2(mu_points),
            "trendAdjustment": r2(trend_adj), "h2hAdjustment": r2(h2h_adj),
        },
        "probabilities": {"home": hp, "away": ap, "any": anyp},
        "winProb": {"home": r4(sum(hp)), "away": r4(sum(ap))},
        "mostLikely": {"home": argmax(hp), "away": argmax(ap), "any": argmax(anyp)},
        "directedMostLikely": (
            {"side": "home", **argmax(hp)} if max(hp) >= max(ap)
            else {"side": "away", **argmax(ap)}),
        "confidence": {"score": conf_score, "label": conf_label},
        "sample": {
            "homeGames": n_h, "awayGames": n_a,
            "leagueGames": state["games"],
            "h2hGames": len(h2h_games),
            "homeLastDate": agg_h["last_date"] if agg_h else None,
            "awayLastDate": agg_a["last_date"] if agg_a else None,
        },
    }


def confidence(state, agg_h, agg_a, mu, sigma, h2h_n, fixture_ts):
    n_min = min(agg_h["n"] if agg_h else 0, agg_a["n"] if agg_a else 0)
    sample = 40.0 * min(1.0, n_min / 30.0)
    league = 20.0 * min(1.0, state["games"] / 300.0)
    fresh_scores = []
    for slot in (agg_h, agg_a):
        if slot and fixture_ts and slot["last_ts"]:
            days = max(0.0, (fixture_ts - slot["last_ts"]) / 86400.0)
            fresh_scores.append(20.0 * max(0.0, 1.0 - days / 90.0))
        elif slot:
            fresh_scores.append(10.0)
        else:
            fresh_scores.append(0.0)
    fresh = sum(fresh_scores) / 2.0
    h2h = 10.0 * min(1.0, h2h_n / 6.0)
    stability = 10.0 * max(0.0, min(1.0, (20.0 - sigma) / 10.0))
    score = int(round(sample + league + fresh + h2h + stability))
    score = max(0, min(100, score))
    label = "High" if score >= 70 else ("Medium" if score >= 45 else "Low")
    return score, label


def fixture_warnings(state, agg_h, agg_a, home, away, league, h2h_n, fixture_ts):
    out = []
    for name, slot in ((home, agg_h), (away, agg_a)):
        n = slot["n"] if slot else 0
        if n < 3:
            out.append(f"{name}: only {n} stored {league} game(s) -- treated as a "
                       f"league-average team, so the estimate leans on the opponent "
                       f"and the league baseline.")
        if slot and fixture_ts and slot["last_ts"]:
            days = (fixture_ts - slot["last_ts"]) / 86400.0
            if days > 45:
                out.append(f"{name} last played {slot['last_date']} "
                           f"({days:.0f} days before this fixture) -- form may be stale.")
    if state["games"] < 60:
        out.append(f"Small {league} sample ({state['games']} games): home advantage "
                   f"and spread are shrunk towards global priors.")
    if h2h_n == 0:
        out.append("No previous meetings between these teams in this competition "
                   "on file -- head-to-head adjustment is zero.")
    return out


# ==========================================================================
# Team profiles + league baselines (section 2 of the brief)
# ==========================================================================

def _band_pcts(persps: list[dict], wins_only_diff=None):
    """% of wins in each band (of wins) and % of all games, from perspectives."""
    won = [p for p in persps if p["diff"] > 0]
    counts = [0] * len(MARGIN_BANDS)
    for p in won:
        counts[band_index(p["diff"])] += 1
    of_wins = [r2(100.0 * c / len(won)) if won else None for c in counts]
    of_all = [r2(100.0 * c / len(persps)) if persps else None for c in counts]
    return of_wins, of_all


def _split_perspective(persps):
    if not persps:
        return {"games": 0, "wins": 0, "winPct": None, "avgWinMargin": None,
                "avgLoseMargin": None, "medianWinMargin": None,
                "medianLoseMargin": None, "avgAbsDiff": None,
                "wonBandPctOfWins": [None] * len(MARGIN_BANDS),
                "wonBandPctOfAll": [None] * len(MARGIN_BANDS)}
    won = [p["diff"] for p in persps if p["diff"] > 0]
    lost = [-p["diff"] for p in persps if p["diff"] < 0]
    of_wins, of_all = _band_pcts(persps)
    return {
        "games": len(persps), "wins": len(won),
        "winPct": r2(100.0 * len(won) / len(persps)),
        "avgWinMargin": r2(statistics.mean(won)) if won else None,
        "avgLoseMargin": r2(statistics.mean(lost)) if lost else None,
        "medianWinMargin": r2(statistics.median(won)) if won else None,
        "medianLoseMargin": r2(statistics.median(lost)) if lost else None,
        "avgAbsDiff": r2(statistics.mean([abs(p["diff"]) for p in persps])),
        "wonBandPctOfWins": of_wins, "wonBandPctOfAll": of_all,
    }


def team_profile(persps: list[dict]) -> dict:
    persps = sorted(persps, key=lambda p: (p["date"], p["ts"]))
    base = _split_perspective(persps)
    home = _split_perspective([p for p in persps if p["home"]])
    away = _split_perspective([p for p in persps if not p["home"]])
    windows = {}
    for n in (5, 10, 15):
        chunk = persps[-n:]
        if chunk:
            windows[f"last{n}"] = {
                "games": len(chunk),
                "wins": sum(1 for p in chunk if p["diff"] > 0),
                "avgDiff": r2(statistics.mean([p["diff"] for p in chunk])),
                "avgAbsDiff": r2(statistics.mean([abs(p["diff"]) for p in chunk])),
                "scoredAvg": r2(statistics.mean([p["gf"] for p in chunk])),
                "concededAvg": r2(statistics.mean([p["ga"] for p in chunk])),
            }
        else:
            windows[f"last{n}"] = {"games": 0, "wins": 0, "avgDiff": None,
                                   "avgAbsDiff": None, "scoredAvg": None,
                                   "concededAvg": None}
    with_reb = [p for p in persps if p["reb"] is not None]
    with_ast = [p for p in persps if p["ast"] is not None]
    with_turn = [p for p in persps if p["turnF"] is not None]
    return {
        **base,
        "scoredAvg": r2(statistics.mean([p["gf"] for p in persps])) if persps else None,
        "concededAvg": r2(statistics.mean([p["ga"] for p in persps])) if persps else None,
        "home": home, "away": away,
        "last5": windows["last5"], "last10": windows["last10"],
        "last15": windows["last15"],
        "form": "".join("W" if p["diff"] > 0 else "L" for p in persps[-5:][::-1]),
        "lastGame": persps[-1]["date"] if persps else None,
        "boxscore": {
            "gamesWithStats": len(with_reb),
            "avgRebounds": r2(statistics.mean([p["reb"] for p in with_reb])) if with_reb else None,
            "avgAssists": r2(statistics.mean([p["ast"] for p in with_ast])) if with_ast else None,
            "avgTurnoversForced": r2(statistics.mean([p["turnF"] for p in with_turn])) if with_turn else None,
        },
        "recent": [{"date": p["date"], "opp": p["opp"], "home": p["home"],
                    "gf": p["gf"], "ga": p["ga"], "diff": p["diff"]}
                   for p in persps[-10:][::-1]],
    }


def league_baseline(games: list[dict], state: dict | None) -> dict:
    if not games:
        return {"games": 0}
    margins = [g["margin"] for g in games]
    totals = [g["hs"] + g["as"] for g in games]
    abs_m = [abs(m) for m in margins]
    any_counts = [0] * len(MARGIN_BANDS)
    home_counts = [0] * len(MARGIN_BANDS)
    away_counts = [0] * len(MARGIN_BANDS)
    home_wins = 0
    for m in margins:
        any_counts[band_index(abs(m))] += 1
        if m > 0:
            home_wins += 1
            home_counts[band_index(m)] += 1
        else:
            away_counts[band_index(-m)] += 1
    n = len(games)
    away_wins = n - home_wins
    return {
        "games": n,
        "teams": len({g["home"] for g in games} | {g["away"] for g in games}),
        "dateFrom": min(g["date"] for g in games),
        "dateTo": max(g["date"] for g in games),
        "meanTotal": r2(statistics.mean(totals)),
        "sdTotal": r2(statistics.pstdev(totals)) if n > 1 else None,
        "meanSignedMargin": r2(statistics.mean(margins)),
        "medianAbsMargin": r2(statistics.median(abs_m)),
        "homeWinPct": r2(100.0 * home_wins / n),
        "anyBandPct": [r2(100.0 * c / n) for c in any_counts],
        "homeWinBandPctOfHomeWins": [r2(100.0 * c / home_wins) if home_wins else None
                                     for c in home_counts],
        "awayWinBandPctOfAwayWins": [r2(100.0 * c / away_wins) if away_wins else None
                                     for c in away_counts],
        "modelHomeAdvantage": r2(state["homeAdvantage"]) if state else None,
        "modelSigma": r2(state["sigma"]) if state else None,
    }


# ==========================================================================
# Walk-forward backtest (no leakage: fit only on strictly earlier dates)
# ==========================================================================

def _summarise(records: list[dict]) -> dict:
    if not records:
        return {"n": 0}
    n = len(records)
    acc_any = sum(1 for r in records if r["pred_any"] == r["actual_any"]) / n
    acc_dir = sum(1 for r in records if r["pred_dir"] == r["actual_dir"]) / n
    brier_any = sum(sum((p - (1.0 if i == r["actual_any"] else 0.0)) ** 2
                        for i, p in enumerate(r["probs_any"])) for r in records) / n
    brier_dir = sum(sum((p - (1.0 if i == r["actual_dir"] else 0.0)) ** 2
                        for i, p in enumerate(r["probs_dir"])) for r in records) / n
    logloss = sum(-math.log(max(1e-9, r["probs_any"][r["actual_any"]]))
                  for r in records) / n
    mae = sum(abs(r["mu"] - r["margin"]) for r in records) / n
    return {
        "n": n,
        "accuracyAnyPct": r2(100.0 * acc_any),
        "accuracyDirectedPct": r2(100.0 * acc_dir),
        "brierAny": round(brier_any, 4),
        "brierDirected": round(brier_dir, 4),
        "logLossAny": round(logloss, 4),
        "meanAbsErrorPts": r2(mae),
    }


def backtest(games_by_league: dict[str, list[dict]]) -> dict:
    all_records: list[dict] = []
    by_league: dict[str, dict] = {}
    recent: list[dict] = []
    for league, games in sorted(games_by_league.items()):
        if len(games) < 80:
            continue
        by_date: dict[str, list[dict]] = defaultdict(list)
        for g in games:
            by_date[g["date"]].append(g)
        prior: list[dict] = []
        records: list[dict] = []
        h2h_index: dict[frozenset, list[dict]] = defaultdict(list)
        for day in sorted(by_date):
            todays = by_date[day]
            if len(prior) >= 60:
                state = fit_league(prior, iters=10)
                counts = {t: s["n"] for t, s in state["agg"].items()}
                for g in todays:
                    if counts.get(g["home"], 0) < 3 or counts.get(g["away"], 0) < 3:
                        continue
                    meetings = h2h_index.get(frozenset((g["home"], g["away"])), [])
                    pred = predict(state, g["home"], g["away"], meetings, g["ts"])
                    probs = pred["probabilities"]
                    directed = probs["home"] + probs["away"]
                    actual_abs = abs(g["margin"])
                    actual_any = band_index(actual_abs)
                    actual_dir = (actual_any if g["margin"] > 0
                                  else len(MARGIN_BANDS) + actual_any)
                    records.append({
                        "mu": pred["expectedDifferential"],
                        "margin": g["margin"],
                        "probs_any": probs["any"],
                        "probs_dir": directed,
                        "pred_any": pred["mostLikely"]["any"]["bandIndex"],
                        "pred_dir": max(range(len(directed)),
                                        key=lambda i: directed[i]),
                        "actual_any": actual_any,
                        "actual_dir": actual_dir,
                        "confidence": pred["confidence"]["score"],
                        "confLabel": pred["confidence"]["label"],
                    })
                    recent.append({
                        "date": g["date"], "league": league,
                        "home": g["home"], "away": g["away"],
                        "actualMargin": g["margin"],
                        "expectedDifferential": pred["expectedDifferential"],
                        "actualBand": BAND_LABELS[actual_any]
                        + ("" if g["margin"] > 0 else " (away)"),
                        "predictedAnyBand": pred["mostLikely"]["any"]["bandLabel"],
                        "hit": pred["mostLikely"]["any"]["bandIndex"] == actual_any,
                    })
            prior.extend(todays)
            for g in todays:
                h2h_index[frozenset((g["home"], g["away"]))].append(g)
        if records:
            by_league[league] = _summarise(records)
            all_records.extend(records)

    totals = _summarise(all_records)
    # calibration by confidence label
    by_conf = []
    for label in ("Low", "Medium", "High"):
        subset = [r for r in all_records if r["confLabel"] == label]
        if not subset:
            continue
        hit_dir = sum(1 for r in subset if r["pred_dir"] == r["actual_dir"])
        mean_max = statistics.mean([max(r["probs_dir"]) for r in subset])
        by_conf.append({
            "label": label, "n": len(subset),
            "accuracyDirectedPct": r2(100.0 * hit_dir / len(subset)),
            "meanPredictedTopProbPct": r2(100.0 * mean_max),
        })
    # per-category (any-team bands): precision / recall
    by_cat = []
    for i, label in enumerate(BAND_LABELS):
        support = sum(1 for r in all_records if r["actual_any"] == i)
        predicted = sum(1 for r in all_records if r["pred_any"] == i)
        hits = sum(1 for r in all_records
                   if r["pred_any"] == i and r["actual_any"] == i)
        by_cat.append({
            "band": label, "support": support, "predicted": predicted,
            "precisionPct": r2(100.0 * hits / predicted) if predicted else None,
            "recallPct": r2(100.0 * hits / support) if support else None,
        })
    recent.sort(key=lambda r: r["date"], reverse=True)
    return {
        "method": ("Walk-forward by date, per competition: each game is predicted "
                   "from a model fitted only on games dated strictly before it "
                   "(same-day games excluded), requiring at least 60 prior league "
                   "games and 3 prior games for each team."),
        "oddsNote": ("The stored history contains no bookmaker odds, so no "
                     "hypothetical historical returns/ROI are calculated."),
        "totals": totals,
        "byLeague": by_league,
        "byConfidence": by_conf,
        "byCategory": by_cat,
        "recent": recent[:50],
    }


# ==========================================================================
# Main build
# ==========================================================================

def main() -> int:
    ap = argparse.ArgumentParser(description="Basketball winning-margin model")
    ap.add_argument("--history", default=HISTORY)
    ap.add_argument("--sports", default=SPORTS)
    ap.add_argument("--out", default=OUT)
    ap.add_argument("--min-league-games", type=int, default=MIN_LEAGUE_GAMES)
    ap.add_argument("--skip-backtest", action="store_true")
    args = ap.parse_args()

    games, draws = load_games(args.history)
    by_league: dict[str, list[dict]] = defaultdict(list)
    for g in games:
        by_league[g["league"]].append(g)
    log(f"{len(games)} stored games across {len(by_league)} competitions "
        f"({', '.join(f'{k}:{len(v)}' for k, v in sorted(by_league.items()))})")

    perspectives = team_perspectives(games)
    teams_out: dict[str, dict] = {}
    for league in sorted(perspectives):
        teams_out[league] = {}
        for team in sorted(perspectives[league]):
            teams_out[league][team] = team_profile(perspectives[league][team])

    states: dict[str, dict] = {}
    baselines: dict[str, dict] = {}
    for league, lgames in sorted(by_league.items()):
        states[league] = fit_league(lgames, iters=20)
        baselines[league] = league_baseline(lgames, states[league])

    # upcoming fixtures from sports.json (built by scripts/sports.py)
    fixtures_in = []
    try:
        sports_payload = json.load(open(args.sports, encoding="utf-8"))
        fixtures_in = (sports_payload.get("sports", {})
                       .get("basketball", {}).get("fixtures") or [])
    except Exception as e:
        log(f"WARNING: could not read {args.sports} ({e}); fixtures list will be empty")

    h2h_all: dict[tuple, list[dict]] = defaultdict(list)
    for g in games:
        h2h_all[(g["league"], frozenset((g["home"], g["away"])))].append(g)

    fixtures_out = []
    for fx in fixtures_in:
        home = fx.get("homeTeam") or ""
        away = fx.get("awayTeam") or ""
        league = fx.get("comp") or ""
        key = f"basketball|{fx.get('ts')}|{home}|{away}"
        base = {
            "key": key, "ts": fx.get("ts"), "date": fx.get("date"),
            "kickoffLabel": fx.get("kickoffLabel") or "",
            "league": league, "home": home, "away": away,
            "venue": fx.get("venue") or "",
        }
        lgames = by_league.get(league) or []
        if league not in states or len(lgames) < args.min_league_games:
            reason = (f"no stored {league} history yet" if not lgames else
                      f"only {len(lgames)} stored {league} games (minimum "
                      f"{args.min_league_games} for a model prediction)")
            fixtures_out.append({**base, "prediction": None,
                                 "unavailableReason": reason,
                                 "sample": {"homeGames": 0, "awayGames": 0,
                                            "leagueGames": len(lgames),
                                            "h2hGames": 0},
                                 "warnings": [reason]})
            continue
        state = states[league]
        meetings = sorted(h2h_all.get((league, frozenset((home, away))), []),
                          key=lambda g: (g["date"], g["ts"]), reverse=True)
        agg_h = state["agg"].get(home)
        agg_a = state["agg"].get(away)
        pred = predict(state, home, away, meetings, int(fx.get("ts") or 0))
        pred["warnings"] = fixture_warnings(state, agg_h, agg_a, home, away,
                                            league, len(meetings),
                                            int(fx.get("ts") or 0))
        fixtures_out.append({
            **base, "prediction": pred,
            "h2h": [{"date": g["date"], "home": g["home"], "away": g["away"],
                     "hs": g["hs"], "as": g["as"], "marginHome": g["margin"]}
                    for g in meetings[:10]],
        })
    fixtures_out.sort(key=lambda f: (f.get("ts") or 0))

    # competition registry status, computed from what is actually stored
    overall_last = max((g["date"] for g in games), default="")
    competitions_out = []
    for c in COMPETITIONS:
        lgames = by_league.get(c["label"]) or []
        nxt = [fx for fx in fixtures_in if (fx.get("comp") or "") == c["label"]]
        if not c.get("enabled"):
            status = c["status"]
        elif not lgames:
            status = "enabled_no_data_yet"
        elif len(lgames) < 20:
            status = "supported_limited"
        elif nxt:
            status = "supported_active"
        elif overall_last and lgames and \
                (datetime.strptime(overall_last, "%Y-%m-%d")
                 - datetime.strptime(max(g["date"] for g in lgames), "%Y-%m-%d")).days > 60:
            status = "supported_dormant"
        else:
            status = "supported_active"
        competitions_out.append({
            "key": c["key"], "label": c["label"],
            "providerSlug": c.get("provider_slug"),
            "enabled": bool(c.get("enabled")), "status": status,
            "note": c.get("note", ""),
            "games": len(lgames),
            "teams": len({g["home"] for g in lgames} | {g["away"] for g in lgames}) if lgames else 0,
            "lastGame": max((g["date"] for g in lgames), default=None),
            "nextGame": min((fx.get("date") for fx in nxt if fx.get("date")),
                            default=None),
            "fixtures": len(nxt),
        })
    for c in REQUESTED_NOT_IN_CATALOGUE:
        competitions_out.append({
            "key": None, "label": c["label"], "providerSlug": None,
            "enabled": False, "status": "not_in_provider_catalogue",
            "note": ("Requested competition; no wired provider currently "
                     "serves it (absent from ESPN's catalogue and no other "
                     "verified free feed wired yet), so it is not claimed "
                     "as supported."),
            "region": c.get("region"), "games": 0, "teams": 0,
            "lastGame": None, "nextGame": None, "fixtures": 0,
        })

    bt = {"totals": {"n": 0}} if args.skip_backtest else backtest(dict(by_league))
    if not args.skip_backtest:
        log(f"backtest: {bt.get('totals', {}).get('n', 0)} games evaluated")

    payload = {
        "generatedAt": datetime.now(WAT).isoformat(timespec="seconds"),
        "source": ("Stored results history (ESPN scoreboards + EuroLeague "
                   "and Highlightly feeds; data/sports_history/"
                   "basketball.jsonl) + fixtures from data/sports.json"),
        "bands": [{"label": BAND_LABELS[i], "lo": lo, "hi": hi}
                  for i, (lo, hi) in enumerate(MARGIN_BANDS)],
        "model": {
            "description": ("Per-competition opponent-adjusted point-differential "
                            "ratings with jointly estimated home advantage, blended "
                            "with a shrunk points-scored/conceded model, a last-5 "
                            "residual trend and a heavily shrunk head-to-head "
                            "residual; probabilities from a normal signed-margin "
                            "distribution using each league's residual spread."),
            "weights": {"rating": 0.65, "points": 0.25, "homeAdvantageRemainder": 0.10,
                        "trend": "additive, last-5 residuals x0.5, capped",
                        "headToHead": "additive, residuals shrunk n/(n+6), halved, capped +-3"},
            "recencyHalfLifeDays": HALF_LIFE_DAYS,
            "injuries": "unavailable -- the results pipelines store no injury feed",
            "odds": "none stored or invented -- value is judged only against odds the user enters",
        },
        "dataQuality": {
            "historyGames": len(games),
            "historyAsOf": overall_last or None,
            "excludedDraws": draws,
            "fixtures": len(fixtures_out),
            "withPrediction": sum(1 for f in fixtures_out if f.get("prediction")),
        },
        "competitions": competitions_out,
        "leagues": baselines,
        "teams": teams_out,
        "fixtures": fixtures_out,
        "backtest": bt,
    }
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        fh.write("\n")
    log(f"wrote {args.out}: {len(fixtures_out)} fixtures, "
        f"{payload['dataQuality']['withPrediction']} with predictions, "
        f"{sum(len(v) for v in teams_out.values())} team profiles")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
