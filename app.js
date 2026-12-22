/* ==========================================================================
   Hot Streaks app — Home match feed, Match outlook, Track, multi-AI failover.
   Data: data/matches.json (football, built nightly by scripts/matches.py) and
   data/sports.json (other sports). The streaks dashboard stays in index.html
   and boots lazily through window.HS_DASH.ensureStreaks().
   ========================================================================== */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const SPORT_ICON = {
    football: "⚽", basketball: "🏀", tennis: "🎾", baseball: "⚾",
    icehockey: "🏒", amfootball: "🏈", tabletennis: "🏓",
  };
  const HOME_SPORTS = [
    ["all", "All"], ["football", "⚽ Football"], ["basketball", "🏀 Basketball"],
    ["amfootball", "🏈 Am. football"], ["icehockey", "🏒 Ice hockey"],
    ["tennis", "🎾 Tennis"], ["baseball", "⚾ Baseball"],
  ];

  // Hotstreaks league label -> candidate ESPN soccer keys (mirror of
  // scripts/espn.py LEAGUES) so the browser can hit the summary API for a
  // fixture straight from the feed, before the nightly rebuild adds a key.
  const LEAGUE_KEYS = {
    "Premier League": ["eng.1"], "Championship": ["eng.2"], "League One": ["eng.3"],
    "La Liga": ["esp.1"], "Segunda División": ["esp.2"], "Serie A": ["ita.1"],
    "Serie B": ["ita.2"], "Bundesliga": ["ger.1"], "2. Bundesliga": ["ger.2"],
    "Ligue 1": ["fra.1"], "Ligue 2": ["fra.2"], "Eredivisie": ["ned.1"],
    "Belgian Pro League": ["bel.1"], "Primeira Liga": ["por.1"], "Süper Lig": ["tur.1"],
    "Super League Greece": ["gre.1"], "Superliga": ["rou.1", "gre.2"],
    "Ekstraklasa": ["pol.1"], "Eliteserien": ["nor.1"], "Allsvenskan": ["swe.1"],
    "Veikkausliiga": ["fin.1"], "Scottish Premiership": ["sco.1"],
    "Premier Division": ["irl.1"], "Super League": ["sui.1"],
    "Chinese Super League": ["chn.1"], "MLS": ["usa.1"], "Liga MX": ["mex.1"],
    "Liga Profesional": ["arg.1"], "J1 League": ["jpn.1"],
    "Saudi Pro League": ["sau.1", "sau.2"], "Brasileirão": ["bra.1"],
    "UEFA Champions League": ["uefa.champions"], "UEFA Europa League": ["uefa.europa"],
    "UEFA Conference League": ["uefa.europa.conf", "uefa.conf", "uefa.europa_conf"],
    "Danish Superliga": ["den.1"], "Czech First League": ["cze.1"],
    "Israeli Premier League": ["isr.1"], "Colombian Primera A": ["col.1"],
    "Premier Soccer League": ["rsa.1"], "UAE Pro League": ["uae.1"],
    "Egyptian Premier League": ["ega.1", "mne.1"], "Iraqi Stars League": ["irq.1"],
    "Persian Gulf Pro League": ["irn.1"], "Serbian Super Liga": ["sbi.1", "srb.1"],
    "Cymru Premier": ["wal.1"], "NIFL Premiership": ["nir.1"],
    "HNL": ["cfr.1", "hrv.1"], "Bosnian Premier League": ["bih.1"],
    "Algerian Ligue 1": ["alg.1"], "Macedonian Prva Liga": ["mkd.1"],
    "Kategoria Superiore": ["alb.1"], "Armenian Premier League": ["arm.1"],
    "Belarusian Premier League": ["blr.1"], "Cypriot First Division": ["cyp.1"],
    "Eerste Divisie": ["ned.2"], "Austrian Bundesliga": ["aut.1"],
    "Besta deildin": ["isl.1"], "Erovnuli Liga": ["geo.1"],
    "Faroese Premier League": ["far.1"], "Premium liiga": ["est.1"],
    "Virsliga": ["lva.1"], "A Lyga": ["ltu.1"], "Prva Liga": ["svn.1", "sbi.2"],
    "Nemzeti Bajnokság I": ["hun.1"], "First Professional League": ["bul.1"],
    "Ukrainian Premier League": ["ukr.1"], "Russian Premier League": ["rus.1"],
  };

  let footballFeed = { matches: [] };
  let sportsPayload = null;
  let sportsLoad = "loading";
  let otherCards = [];
  let allCards = [];
  const ANALYSIS_MARKETS = { corners: "Corners", btts: "Both teams to score", btts2: "Both teams to score 2+ (GG+2)", team_win: "Team to win", draw: "Match draw", handicap: "Handicap",
    first_half_win: "First-half win", first_half_draw: "First-half draw", offsides: "Offsides", player_to_score: "Player to score",
    half_goals: "Half with more goals", half_corners: "Half with more corners", goal_kicks: "Goal kicks", fouls: "Fouls", cards: "Cards", goals: "Goals",
    tackles: "Tackles", throws: "Throw-ins", first_half_goals: "First-half goals",
    first_half_corners: "First-half corners", saves: "Goalkeeper saves", shots: "Total shots", shots_on_target: "Shots on target" };
  let homeSport = "all";
  let current = null;          // match open in the outlook
  let aiBusy = false;
  let aiAutoRetried = false; // one silent re-ask per outlook when providers rate-limit

  /* ------------------------------------------------------------- utils -- */
  // WAT (UTC+1) calendar date for a ms timestamp or now
  function watDate(ms) {
    return new Date((ms ?? Date.now()) + 3600e3).toISOString().slice(0, 10);
  }

  function cdText(ts) {
    const hrs = (ts * 1000 - Date.now()) / 3600e3;
    if (hrs <= 0) return "started";
    if (hrs < 1) return `${Math.max(0, Math.round(hrs * 60))}m`;
    if (hrs < 48) return `${hrs.toFixed(1)}h`;
    return `${(hrs / 24).toFixed(1)}d`;
  }

  function dayLabel(date) {
    const today = watDate();
    const tmr = watDate(Date.now() + 864e5);
    if (date === today) return ["Today", true];
    if (date === tmr) return ["Tomorrow", false];
    const d = new Date(`${date}T12:00:00Z`);
    if (isNaN(d)) return [date, false];
    return [d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" }), false];
  }

  function formDots(s, reverse) {
    if (!s) return '<span class="g">—</span>';
    const chars = reverse ? [...s].reverse() : [...s];
    return chars.map((c) => `<span class="dot-${c}">${c}</span>`).join("");
  }

  // same pricing rules as scripts/matches.py: safe = break-even − 5.5%,
  // optimistic floored at 1.80 (never shown below it)
  function oddsFromConf(conf) {
    const p = Math.min(0.9, Math.max(0.02, (conf || 0) / 100));
    const safe = Math.max(1.02, (1 / p) * 0.945);
    const opt = Math.max(1.8, (1 / p) * 1.15);
    return [safe.toFixed(2), opt.toFixed(2)];
  }

  function tickCountdowns() {
    document.querySelectorAll(".cd[data-ts]").forEach((el) => {
      el.textContent = cdText(+el.dataset.ts);
    });
  }

  /* ------------------------------------------------------------ track --- */
  const Track = {
    all() {
      try { return JSON.parse(localStorage.getItem("hs_track") || "{}"); } catch { return {}; }
    },
    save(o) { localStorage.setItem("hs_track", JSON.stringify(o)); },
    key(m, p) { return `${m.key}|${p.type}`; },
    has(m, p) { return !!this.all()[this.key(m, p)]; },
    toggle(m, p) {
      const a = this.all();
      const k = this.key(m, p);
      if (a[k]) delete a[k];
      else a[k] = {
        matchKey: m.key, sport: m.sport,
        matchLabel: `${m.home.name} vs ${m.away.name}`,
        league: m.league, ts: m.ts, date: m.date, kickoffLabel: m.kickoffLabel,
        pick: {
          type: p.type, label: p.label, market: p.market, side: p.side, team: p.team || m[p.side]?.name || "",
          confidence: p.confidence, safeOdds: p.safeOdds, optimisticOdds: p.optimisticOdds,
        },
        addedAt: Date.now(),
      };
      this.save(a);
      badge();
    },
    unstar(k) { const a = this.all(); delete a[k]; this.save(a); badge(); },
    count() { return Object.keys(this.all()).length; },
  };

  function badge() {
    const n = Track.count();
    const b = $("trackBadge");
    b.textContent = n;
    b.classList.toggle("hidden", n === 0);
  }

  function starBtn(m, p, cls) {
    const on = Track.has(m, p);
    return `<button class="${cls}${on ? " on" : ""}" data-star="${esc(p.type)}"
      title="${on ? "Remove from Track" : "Add to Track"}" aria-label="Star pick">★</button>`;
  }

  /* ------------------------------------------------------- normalising -- */
  function normalizeFootball(feed) {
    return (feed.matches || []).map((m) => ({
      key: m.id,
      sport: "football",
      league: m.league,
      ts: m.ts,
      date: m.date,
      kickoffLabel: m.kickoffLabel,
      venue: m.venue || "",
      home: { name: m.home.name, form: m.form?.home?.form || "" },
      away: { name: m.away.name, form: m.form?.away?.form || "" },
      hasHistory: !!m.hasHistory,
      top3: (m.top3 || []).map((p) => ({ ...p })),
      pool: null,
      form: m.form || null,
      timing: m.timing || null,
      metrics: m.metrics || null,
      raw: m,
    }));
  }

  function normalizeOther(payload) {
    const out = [];
    for (const [sport, sec] of Object.entries(payload.sports || {})) {
      if (sport === "football" || !sec || !sec.available) continue;
      const groups = new Map();
      // stats first: when the same team+type exists as a consistency entry and
      // a live streak, the stats entry carries hits/games — richer for the UI
      const entries = [
        ...(sec.stats || []).map((e) => ({ e, live: false })),
        ...(sec.streaks || []).map((e) => ({ e, live: true })),
      ];
      for (const { e, live } of [...entries, ...(sec.fixtures || []).map((next) => ({ e: { next, league: next.comp }, live: false }))]) {
        const n = e.next;
        if (!n || typeof n.ts !== "number" || !n.homeTeam || !n.awayTeam) continue;
        const key = `${sport}|${n.ts}|${n.homeTeam}|${n.awayTeam}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            key, sport, league: e.league, ts: n.ts,
            date: n.date || watDate(n.ts * 1000),
            kickoffLabel: n.kickoffLabel || "",
            venue: n.venue || "",
            home: { name: n.homeTeam, form: "" },
            away: { name: n.awayTeam, form: "" },
            hasHistory: false,
            pool: [], top3: [], form: null, timing: null, metrics: null,
          };
          if (sport === "basketball") g.raw = { marketSamples: {
            home: sec.pointSamples?.[n.homeTeam], away: sec.pointSamples?.[n.awayTeam],
          } };
          groups.set(key, g);
        }
        if (!e.team) continue;
        g.hasHistory = true;
        if (e.team === n.homeTeam) g.home.form = e.form || g.home.form;
        else if (e.team === n.awayTeam) g.away.form = e.form || g.away.form;
        g.pool.push({ e, live });
      }
      for (const g of groups.values()) {
        const seen = new Map();
        for (const { e, live } of g.pool) {
          if (/^(?:(?:home|away)_)?losses$/.test(e.type)) continue;
          const id = `${e.team}|${e.type}`;
          if (seen.has(id)) continue;              // stats entry already won
          const [safe, opt] = oddsFromConf(e.confidence || 0);
          seen.set(id, {
            type: e.type, label: e.typeLabel, market: e.market || "",
            side: e.team === g.home.name ? "home" : "away",
            team: e.team,
            hits: e.hits ?? null, games: e.games ?? null,
            confidence: e.confidence || 0,
            safeOdds: safe, optimisticOdds: opt,
            starred: !!live || !!e.alsoStreak,
            recent: e.recent || [],
            record: e.record || (e.hits != null ? `${e.hits}/${e.games}` : ""),
          });
        }
        g.runs = g.pool.filter(({ live }) => live).map(({ e }) => e);
        g.pool = [...seen.values()].sort((a, b) => b.confidence - a.confidence);
        g.top3 = g.pool.slice(0, 3);
        out.push(g);
      }
    }
    return out;
  }

  // ---- home filters: the streaks dashboard's toolset for the AI feed ----
  const hf = { q: "", sort: "kickoff", when: "all", status: "upcoming", picks: false, market: "", polarity: "", type: "", league: "", min: "", view: "cards" };
  const footballRuns = new Map();
  let homeRunsLoading = false;
  let homeRunsLoaded = false;
  const runKey = (ts, home, away) => JSON.stringify([ts, home, away]);
  async function loadHomeRuns() {
    if (homeRunsLoading || homeRunsLoaded) return;
    homeRunsLoading = true;
    const status = $("homeRunStatus");
    status.textContent = "Loading football streak filters…";
    try {
      const data = await loadData();
      for (const r of data.streaks || []) {
        if (!r.next) continue;
        const key = runKey(r.next.ts, r.next.homeTeam, r.next.awayTeam);
        if (!footballRuns.has(key)) footballRuns.set(key, []);
        footballRuns.get(key).push(r);
      }
      homeRunsLoaded = true;
      status.textContent = "";
      rebuild();
    } catch { status.textContent = "Football streaks couldn’t load. Close and reopen Filters to retry."; }
    finally { homeRunsLoading = false; }
  }
  const basketballPointLines = [50, 60, 70, 80, 90, 100, 120, 140, 150, 160, 170, 180, 190, 200];
  const lineOptions = {
    basketball_points: {
      match: [...basketballPointLines, 210.5, 220.5],
      team: [...basketballPointLines, 99.5, 109.5, 119.5].sort((a, b) => a - b),
    },
    fouls: { match: [18.5, 20.5, 22.5, 24.5, 26.5], team: [8.5, 9.5, 10.5, 11.5, 12.5, 13.5] },
    tackles: { match: [24.5, 26.5, 28.5, 30.5, 32.5, 34.5], team: [12.5, 13.5, 14.5, 15.5, 16.5, 17.5] },
    throws: { match: [31.5, 33.5, 35.5, 37.5, 39.5, 41.5, 43.5], team: [15.5, 16.5, 17.5, 18.5, 19.5, 20.5, 21.5] },
    cards: { match: [2.5, 3.5, 4.5, 5.5, 6.5], team: [0.5, 1.5, 2.5, 3.5] },
    goals: { match: [0.5, 1.5, 2.5, 3.5, 4.5], team: [0.5, 1.5, 2.5, 3.5] },
    corners: { match: [6.5, 7.5, 8.5, 9.5, 10.5, 11.5, 12.5], team: [2.5, 3.5, 4.5, 5.5, 6.5, 7.5] },
    shots_on_target: { match: [4.5, 5.5, 6.5, 7.5, 8.5, 9.5, 10.5, 11.5, 12.5], team: [1.5, 2.5, 3.5, 4.5, 5.5, 6.5] },
    shots: { match: [15.5, 18.5, 20.5, 22.5, 23.5, 24.5, 26.5, 28.5, 30.5], team: [5.5, 7.5, 9.5, 10.5, 11.5, 12.5, 14.5, 16.5] },
    offsides: { match: [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5], team: [0.5, 1.5, 2.5, 3.5, 4.5] },
    first_half_draw: {}, first_half_win: { team: [], individual: true }, player_to_score: { team: [], individual: true },
    goal_kicks: { match: [11.5, 13.5, 15.5, 17.5, 19.5, 21.5], team: [3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5] },
    first_half_corners: { match: [2.5, 3.5, 4.5, 5.5, 6.5] },
    first_half_goals: { match: [0.5, 1.5, 2.5] }, btts: {}, btts2: {}, draw: {},
    half_goals: {}, half_corners: {}, team_win: { team: [], individual: true },
    handicap: { team: [-3.5, -2.5, -1.5, -0.5, 0.5, 1.5, 2.5, 3.5], individual: true },
  };
  const SPORT_MARKETS = {
    basketball: { basketball_points: "Points", basketball_rebounds: "Rebounds", basketball_assists: "Assists", basketball_turnovers: "Forced turnovers", basketball_result: "Match winner" },
    amfootball: { amfootball_points: "Points", amfootball_passing: "Passing yards", amfootball_yards: "Total yards", amfootball_turnovers: "Takeaways", amfootball_spread: "Spread", amfootball_result: "Match winner" },
    icehockey: { icehockey_goals: "Hockey goals", icehockey_result: "Match winner" },
    baseball: { baseball_runs: "Runs", baseball_result: "Match winner" },
    tennis: { tennis_sets: "Straight sets", tennis_result: "Match winner" },
  };
  const marketName = (id) => ANALYSIS_MARKETS[id] || Object.values(SPORT_MARKETS).find((v) => v[id])?.[id] || "";
  const marketSport = (id) => ANALYSIS_MARKETS[id] ? "football" : Object.keys(SPORT_MARKETS).find((sport) => SPORT_MARKETS[sport][id]);
  const scoreUnits = { basketball: "points", amfootball: "points", icehockey: "goals", baseball: "runs" };
  function sportLine(m, p) {
    const unit = scoreUnits[m.sport];
    const t = p.type;
    const stat = { reb40: "rebounds", ast25: "assists", takeaways15: "turnovers", takeaways2: "turnovers", pass300: "passing", total_yards450: "yards" }[t];
    let name, scope = p.side, direction, threshold, pick;
    const total = /^total_([ou])/.exec(t);
    const team = /^team_(\d+)$/.exec(t);
    if (unit && (total || team)) {
      const line = /(?:Over|Under) ([\d.]+)/i.exec(p.label);
      threshold = total ? +line?.[1] : +team[1] - 0.5;
      if (!Number.isFinite(threshold)) return null;
      scope = total ? "match" : p.side;
      direction = total?.[1] === "u" ? "under" : "over";
      name = m.sport === "icehockey" ? "goals" : unit;
      pick = `${scope === "match" ? "Match" : p.team} total ${unit} — ${direction} ${threshold}`;
    } else if (stat) {
      name = stat; direction = "over";
      threshold = +/\d+/.exec(t)[0] - 0.5;
      pick = `${p.team} — ${p.label.replace(/^Team /i, "")}`;
    } else if (t === "straight_sets") {
      name = "sets"; pick = `${p.team} to win in straight sets`;
    } else if (t === "covers" || t === "no_cover") {
      name = "spread"; pick = `${p.team} — ${t === "covers" ? "to cover the spread" : "not to cover the spread"}`;
    } else if (/^(?:(?:home|away)_)?wins$/.test(t)) {
      name = "result"; pick = `${p.team} to win`;
    } else return null;
    return { ...p, market: `${m.sport}_${name}`, scope, direction, threshold, pick };
  }
  function sportCandidates(m, market) {
    return (m.pool || []).map((p) => sportLine(m, p)).filter((p) => p?.market === market && p.confidence > 0);
  }
  function sportSuggestion(m, market, filter) {
    const picks = sportCandidates(m, market).filter((p) => pricedSafe(p) && (!filter.scope || p.scope === filter.scope) &&
      (!filter.line || p.threshold === +filter.line) && (!filter.direction || p.direction === filter.direction));
    const p = picks.sort((a,b) => b.confidence - a.confidence)[0];
    return p ? { market, pick: p.pick, local: true, pct: p.confidence, odds: p.safeOdds,
      reason: `${p.hits}/${p.games} sampled matches · model ${p.confidence}%` } : null;
  }

  const drawMarket = (market) => market === "draw" || market === "first_half_draw";
  const winMarket = (market) => market === "team_win" || market === "first_half_win";
  const binaryMarket = (market) => market === "btts" || market === "btts2" || drawMarket(market);
  const halfMarket = (market) => market === "half_goals" || market === "half_corners";
  const signedLine = (n) => n > 0 ? `+${n}` : String(n);
  const lineFilter = { line: "", direction: "", scope: "" };
  function resetLineFilter() { Object.assign(lineFilter, { line: "", direction: "", scope: "" }); }
  const isIndividualScope = (scope) => scope === "home" || scope === "away";
  const matchesLineScope = (actual, selected) => !selected || (selected === "individual" ? isIndividualScope(actual) : actual === selected);
  // Keep native selects mounted: background feed refreshes must not close an
  // open picker or reset a selection while the user is choosing a line.
  function syncHomeSelect(el, placeholder, choices, value) {
    const markup = `<option value="">${esc(placeholder)}</option>` + choices.map(([id, label]) =>
      `<option value="${esc(id)}">${esc(label)}</option>`).join("");
    if (el.dataset.options !== markup) {
      el.innerHTML = markup;
      el.dataset.options = markup;
    }
    if (el.value !== value) el.value = value;
  }

  const HOME_SELECTION_KEY = "hotstreaks-home-analysis-v1";
  function saveHomeSelection() {
    try { sessionStorage.setItem(HOME_SELECTION_KEY, JSON.stringify({ sport: homeSport, market: hf.type, ...lineFilter })); } catch { /* storage optional */ }
  }
  function restoreHomeSelection() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(HOME_SELECTION_KEY));
      if (!saved || !HOME_SPORTS.some(([key]) => key === saved.sport)) return;
      homeSport = saved.sport;
      if (marketSport(saved.market) && (homeSport === "all" || marketSport(saved.market) === homeSport)) {
        hf.type = saved.market;
        for (const key of Object.keys(lineFilter)) if (typeof saved[key] === "string") lineFilter[key] = saved[key];
        $("homeAdvanced").open = true;
      }
    } catch { /* storage optional */ }
  }

  function renderLineFilters() {
    const config = lineOptions[hf.type];
    const sportMarket = !config && marketSport(hf.type) && marketSport(hf.type) !== "football";
    const pool = sportMarket ? homeScope().flatMap((m) => sportCandidates(m, hf.type)) : [];
    const scoped = pool.filter((p) => matchesLineScope(p.scope, lineFilter.scope));
    const levels = [...new Set(scoped.map((p) => p.threshold).filter(Number.isFinite))].sort((a,b) => a-b);
    const options = {
      line: (sportMarket ? levels : (config?.[lineFilter.scope || config.individual ? "team" : "match"] || [])).map((n) => [n, hf.type === "handicap" ? signedLine(n) : n]),
      direction: drawMarket(hf.type) ? [["no", "No draw"]] : binaryMarket(hf.type) ? [["yes", "Yes"], ["no", "No"]] : halfMarket(hf.type) ? [["first", "First half"], ["second", "Second half"]] : [["over", "Over"], ["under", "Under"]],
      scope: [["match", "Match total"], ["individual", "Any individual team / player"], ["home", "Home team / player"], ["away", "Away team / player"]].filter(([key]) => sportMarket ? pool.some((p) => matchesLineScope(p.scope, key)) : key !== "match"),
    };
    for (const key of Object.keys(options)) {
      $(`home-${key}-field`).hidden = sportMarket ? (key === "scope" ? !options.scope.length : !levels.length) : !config || (key === "direction" && config.individual) || (key === "line" && !options.line.length) || (key === "scope" && !config.team);
      const el = $(`home-${key}`);
      const choices = options[key].filter(([v]) => !(key === "scope" && config?.individual && v === "individual"));
      // Don't discard non-football selections while their feed is loading.
      if ((!sportMarket || sportsLoad === "ready") && lineFilter[key] && !choices.some(([v]) => String(v) === lineFilter[key])) lineFilter[key] = "";
      syncHomeSelect(el, key === "line" ? "Any line" : key === "scope"
        ? (sportMarket ? "Any scope" : config?.individual ? "Any individual team / player" : "Match total")
        : drawMarket(hf.type) ? "Draw" : "Either", choices, lineFilter[key]);
    }
  }

  function detailedSuggestion(m, market, filter = {}) {
    const data = m.raw?.marketSamples;
    if (!data || !lineOptions[market] || market === "player_to_score" || marketSport(market) !== m.sport) return null;
    const side = filter.scope || "match";
    if (lineOptions[market].individual && !isIndividualScope(side)) return null;
    const key = `${market}_${side === "match" ? "match" : "team"}`;
    const histories = (side === "match" ? ["home", "away"] : [side]).flatMap((name) => {
      const arr = data[name]?.[key];
      return arr?.length >= 5 ? [[name, filter.lastTen ? arr.slice(0, 10) : arr]] : [];
    });
    const samples = histories.map(([, arr]) => arr);
    if (!samples.length || (side === "match" && (samples.length !== 2 || !hasBothMarketAverages(m, market)))) return null;
    // Average the two matchup histories equally, not as independent fixtures.
    const lines = binaryMarket(market) || halfMarket(market) || winMarket(market) ? [null] : filter.line ? [+filter.line] : lineOptions[market][side === "match" ? "match" : "team"];
    const directions = winMarket(market) ? ["yes"] : market === "handicap" ? ["cover"] : filter.direction ? [filter.direction] : drawMarket(market) ? ["yes"] : binaryMarket(market) ? ["yes", "no"] : halfMarket(market) ? ["first", "second"] : ["over", "under"];
    let best;
    for (const line of lines) for (const dir of directions) {
      const pushes = market === "basketball_points" ? samples.map((arr) => arr.filter((n) => n === line).length) : samples.map(() => 0);
      const counts = samples.map((arr, i) => [arr.filter((n) => dir === "yes" ? n === 1 : dir === "no" ? n === 0 : dir === "first" ? n > 0 : dir === "second" ? n < 0 : dir === "cover" ? n + line > 0 : dir === "over" ? n > line : n < line).length, arr.length - pushes[i]]);
      if (counts.some(([, games]) => games === 0)) continue;
      const pushCount = pushes.reduce((a, b) => a + b, 0);
      const pct = Math.round(100 * counts.reduce((sum, [hits, n]) => sum + hits / n, 0) / counts.length);
      if (best && best.pct >= pct) continue;
      const scope = side === "match" ? "Match" : m[side].name;
      const stat = market.startsWith("first_half_") ? `first-half ${market.slice(11)}` : market === "shots" ? "total shots" : market === "shots_on_target" ? "shots on target" : market === "basketball_points" ? "total points" : market === "throws" ? "total throw-ins" : `total ${market.replaceAll("_", " ")}`;
      best = { market, pick: market === "first_half_draw" ? (dir === "yes" ? "First half to end in a draw" : "First half not to end in a draw") : market === "draw" ? (dir === "yes" ? "Match to end in a draw" : "Match not to end in a draw") : binaryMarket(market) ? `${marketName(market)} — ${dir === "yes" ? "Yes" : "No"}` : halfMarket(market) ? `${dir === "first" ? "First" : "Second"} half to have more ${market === "half_goals" ? "goals" : "corners"}` : winMarket(market) ? `${scope} to win${market === "first_half_win" ? " the first half" : ""}` : market === "handicap" ? `${scope} handicap ${signedLine(line)}` : `${scope} ${stat} — ${dir} ${line}`,
        scope: side, samples: Object.fromEntries(counts.map(([hits, games], i) => [histories[i][0], { hits, games }])), local: true, pct, verdict: pct >= 75 ? "BACK" : pct >= 60 ? "DOWNGRADE" : "AVOID",
        reason: `${counts.map(([hits, n]) => `${hits}/${n}`).join(" and ")} in recent samples · ${pct}% observed hit rate${pushCount ? ` · ${pushCount} push${pushCount === 1 ? "" : "es"} excluded` : ""}` };
    }
    return best;
  }

  const HOME_FIELDS = ["market", "polarity", "type", "league", "min", "view"];
  const homeScope = () => allCards.filter((c) => homeSport === "all" || c.sport === homeSport);
  function refreshHomeOptions() {
    const cards = homeScope();
    const runs = cards.flatMap((c) => c.runs || []);
    const fields = {
      league: cards.map((c) => [c.league, c.league]),
      market: runs.map((r) => [r.market, r.market]),
      type: Object.entries(homeSport === "all" ? Object.assign({}, ANALYSIS_MARKETS, ...Object.values(SPORT_MARKETS))
        : homeSport === "football" ? ANALYSIS_MARKETS : SPORT_MARKETS[homeSport] || {}),
    };
    for (const [key, entries] of Object.entries(fields)) {
      const choices = new Map(entries.filter(([id]) => id));
      const input = $(`home-${key}`);
      syncHomeSelect(input, key === "type" ? "All markets" : "All",
        [...choices].sort((a,b) => String(a[1]).localeCompare(String(b[1]))), hf[key]);
    }
  }
  const matchingRuns = (c) => (c.runs || []).filter((r) =>
    (!hf.market || r.market === hf.market) && (!hf.polarity || r.polarity === hf.polarity) &&
    (!hf.min || r.length >= +hf.min));
  let homeRange = { from: 0, to: 24 };
  const HOME_WHEN = [["all", "Any kickoff"], ["1", "Next 1h"], ["3", "Next 3h"], ["6", "Next 6h"],
    ["12", "Next 12h"], ["24", "Next 24h"], ["72", "3 days"], ["168", "7 days"], ["720", "30 days"], ["custom", "Custom range"]];
  const HOME_SORT = [["kickoff", "Kickoff"], ["likely", "Most likely"], ["league", "League"], ["length", "Longest streak"], ["runs", "Most streaks"], ["team", "Team"]];

  const HOME_STATUS = [["upcoming", "Upcoming"], ["started", "Started"], ["all", "All matches"]];
  function renderHomeFilters() {
    $("homeStatus").innerHTML = HOME_STATUS.map(([key, label]) =>
      `<button type="button" class="chip ${hf.status === key ? "active" : ""}" data-status="${key}" aria-pressed="${hf.status === key}">${label}</button>`).join("");
    $("homeStartedNote").hidden = hf.status === "upcoming";
    $("homeCustomRange").hidden = hf.when !== "custom" || hf.status === "started";
    const sort = $("homeSort");
    if (sort) {
      sort.innerHTML = HOME_SORT.map(([k, l]) =>
        `<button data-hsort="${k}" class="${hf.sort === k ? "active" : ""}">${l}</button>`).join("");
    }
    const when = $("homeWhen");
    if (when) {
      when.innerHTML = HOME_WHEN.map(([k, l]) =>
        `<button class="chip ${hf.when === k ? "active" : ""}" data-hwhen="${k}" ${hf.status === "started" ? "disabled" : ""}>${l}</button>`).join("")
        + `<button class="chip ${hf.picks ? "active" : ""}" data-hpicks="1">With stats highlights</button>`;
    }
  }

  function bindHomeFilters() {
    $("homeStatus").addEventListener("click", (e) => {
      const button = e.target.closest("button[data-status]");
      if (!button) return;
      hf.status = button.dataset.status;
      renderHomeFilters();
      $("homeStatus").querySelector(`[data-status="${hf.status}"]`)?.focus();
      renderHome();
    });
    $("homeCustomRange").addEventListener("submit", (e) => {
      e.preventDefault();
      const from = $("homeRangeFrom").valueAsNumber;
      const to = $("homeRangeTo").valueAsNumber;
      if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) {
        $("homeRangeNote").textContent = "End must be later than start.";
        return;
      }
      homeRange = { from, to };
      $("homeRangeNote").textContent = `Applied: ${from}–${to} hours from now.`;
      renderHome();
    });
    $("homeAdvanced").addEventListener("toggle", (e) => {
      if (e.target.open) loadHomeRuns();
    });
    for (const key of HOME_FIELDS) $(`home-${key}`).addEventListener("change", (e) => {
      hf[key] = e.target.value;
      if (key === "type") { resetLineFilter(); saveHomeSelection(); }
      renderHome();
    });
    for (const key of Object.keys(lineFilter)) $(`home-${key}`).addEventListener("change", (e) => {
      lineFilter[key] = e.target.value;
      renderHome();
      saveHomeSelection();
    });
    $("homeReset").addEventListener("click", () => {
      for (const key of HOME_FIELDS) $(`home-${key}`).value = hf[key] = key === "view" ? "cards" : "";
      resetLineFilter();
      renderLineFilters();
      $("homeSearch").value = hf.q = "";
      saveHomeSelection();
      Object.assign(hf, { sort: "kickoff", when: "all", status: "upcoming", picks: false });
      renderHomeFilters();
      renderHome();
    });
    const q = $("homeSearch");
    if (q) {
      q.addEventListener("input", () => { hf.q = q.value.trim().toLowerCase(); renderHome(); });
    }
    const sort = $("homeSort");
    if (sort) {
      sort.addEventListener("click", (e) => {
        const b = e.target.closest("button[data-hsort]");
        if (!b) return;
        hf.sort = b.dataset.hsort;
        if (hf.sort === "length" || hf.sort === "runs") loadHomeRuns();
        renderHomeFilters();
        renderHome();
      });
    }
    const when = $("homeWhen");
    if (when) {
      when.addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        if (b.dataset.hwhen) hf.when = b.dataset.hwhen;
        else if (b.dataset.hpicks) hf.picks = !hf.picks;
        else return;
        renderHomeFilters();
        renderHome();
      });
    }
  }

  function rebuild() {
    allCards = [...normalizeFootball(footballFeed).map((c) => ({ ...c,
      runs: footballRuns.get(runKey(c.ts, c.home.name, c.away.name)) || [],
    })), ...otherCards];
    renderHome();
  }

  /* -------------------------------------------------------------- home -- */
  function renderSportChips() {
    $("homeSports").innerHTML = HOME_SPORTS
      .map(([id, label]) => `<button class="chip ${id === homeSport ? "active" : ""}" data-hs="${id}">${label}</button>`)
      .join("");
  }

  // plain-language pick labels — "Covers +1.5 (not beaten by 2+)" reads as
  // "Handicap home +1.5": never say "covers", name the market plainly.
  function pickMarket(p) {
    const type = p.type || "";
    if (/^(?:(?:team|home|away|match)_)?sot_/.test(type) || /\b(?:SOT|shots on target)\b/i.test(p.label || "")) return "shots_on_target";
    if (type.startsWith("saves_") || /\bsaves\b/i.test(p.label || "")) return "saves";
    if (/\bshots\b/i.test(p.label || "")) return "shots";
    if (type.includes("xg_")) return "xg";
    if (type.startsWith("ht_")) return "first_half_goals";
    return p.market;
  }

  function pickSide(p, sampleSide) {
    if (p.side && p.side !== "match") return p.side;
    const type = p.type || "";
    if (type.startsWith("home_")) return "home";
    if (type.startsWith("away_")) return "away";
    if (p.scope === "team" || /^(team|saves|ints|poss|handicap)_/.test(type) ||
        /^(?:Team|Keeper) /i.test(p.label || "") || /^(?:wins|losses|winless|unbeaten|scoring|failed_score|clean_sheets)$/.test(type)) return sampleSide || (p.side === "match" ? "home" : "");
    return "match";
  }

  function lbl(p, m, sampleSide) {
    if (!p) return "";
    const raw = String(p.label || "");
    const side = pickSide(p, sampleSide);
    const team = side === "match" ? "" : (p.team || m?.[side]?.name || "");
    const market = pickMarket(p);
    const line = /\b(over|under)\s+(\d+(?:\.\d+)?)/i.exec(raw);
    const threshold = line ? `${line[1].toLowerCase()} ${line[2]}` : "";
    if (line && market === "saves") return `${team ? `${team} goalkeeper` : "Goalkeeper"} saves — ${threshold}`;
    if (line && market === "shots_on_target") return `${team || "Match"} shots on target — ${threshold}`;
    if (line && market === "shots") return `${team || "Match"} total shots — ${threshold}`;
    if (line && market === "first_half_goals") return `Match first-half goals — ${threshold}`;
    if (line && market === "xg") return `${team || "Match"} expected goals (xG) — ${threshold}`;
    if (line && ["goals", "corners", "fouls", "cards", "tackles", "throws"].includes(market)) {
      const metric = /\byellows?\b/i.test(raw) ? "yellow cards" : ANALYSIS_MARKETS[market].toLowerCase();
      return `${team || "Match"} total ${metric} — ${threshold}`;
    }
    const label = raw.replace(/^Covers /, "Handicap ").replace(/^(?:Team|Home|Away)\s+/i, "");
    if (team && /^(?:(?:home|away)_)?wins$/.test(p.type)) return `${team} to win`;
    if (team && /^(?:(?:home|away)_)?unbeaten$/.test(p.type)) return `${team} to win or draw`;
    if (team) return `${team} — ${label}`;
    if (p.type === "btts") return "Match — both teams to score";
    if (p.type === "no_draw") return "Match — either team to win (no draw)";
    return side === "match" ? `Match — ${label}` : label;
  }
  // optimistic + safe as a PAIR of two different selections — different lines
  // inside one market are fine, the identical pick twice is not.
  // approximate-odds display: prices are model estimates, so they read as
  // ">1.8" (take at or above), never as exact bookmaker quotes
  function appx(x) {
    return ">" + Number((+x || 0).toFixed(2));
  }

  // the REAL optimistic price — the feed floors optimisticOdds at 1.80, which
  // fakes "1.8" on picks no bookmaker would price there (over 1.5 goals at
  // 95% is ~1.21, not 1.8). Bookmakers genuinely offer ≥1.80 only when the
  // modelled chance is ≤ ~64% — that is what may call itself optimistic.
  const MIN_ESTIMATED_ODDS = 1.2;
  const MIN_OPTIMISTIC_ODDS = 1.8;
  const eligibleOdds = (odds) => Number.isFinite(Number(odds)) && Number(odds) >= MIN_ESTIMATED_ODDS;
  const pricedSafe = (p) => eligibleOdds(p?.safeOdds);
  const optimisticEligible = (p) => p?.confidence > 0 && rawOptOdds(p) >= MIN_OPTIMISTIC_ODDS;
  function eligibleAnalysisPicks(m) {
    return [...(m.top3 || []), ...finderPool(m)].filter(pricedSafe)
      .filter((p, i, all) => all.findIndex((q) => q.type === p.type) === i)
      .sort((a,b) => b.confidence - a.confidence).slice(0, 3);
  }

  function rawOptOdds(p) {
    const c = Math.min(90, Math.max(2, p.confidence || 0));
    return (1 / (c / 100)) * 1.15;
  }

  // optimistic + safe as a PAIR of two different selections — different lines
  // inside one market are fine, the identical pick twice is not. The optimistic
  // member must be a line that REALLY prices ≥1.80 (raw, unfloored), backed by
  // its own hit rate; the safe member is the strongest different pick.
  function pairFor(m, market) {
    const picks = [];
    const seen = new Set();
    const withSide = (side) => (m?.metrics?.[side] || []).map((p) => ({ ...p, side: pickSide(p, side) }));
    const groups = [m?.top3 || [], withSide("home"), withSide("away"), m?.pool || []];
    for (const g of groups) {
      for (const p of g) {
        if (p && (!market || familyMarket(m, p, market)) && p.type && Number.isFinite(p.confidence) && p.confidence > 0 && !seen.has(p.type)) { seen.add(p.type); picks.push(p); }
      }
    }
    if (!picks.length) return { opt: null, safe: null, optOdds: null };
    const byConf = (a, b) => (b.confidence || 0) - (a.confidence || 0);
    const qualified = picks.filter((p) => optimisticEligible(p)).sort(byConf);
    const opt = qualified[0] || null;
    const safe = picks.filter((p) => p.type !== opt?.type && pricedSafe(p)).sort(byConf)[0] || null;
    return { opt, safe, optOdds: opt ? rawOptOdds(opt) : null };
  }

  function lossNotes(m) {
    const notes = new Map();
    for (const r of matchingRuns(m)) {
      if (!/^(?:(?:home|away)_)?losses$/.test(r.type)) continue;
      const home = r.team === m.home.name;
      if (r.type === "home_losses" && !home || r.type === "away_losses" && home) continue;
      if ((notes.get(r.team)?.length || 0) < r.length) notes.set(r.team, r);
    }
    return [...notes.values()].map((r) => {
      const opponent = r.team === m.home.name ? m.away.name : m.home.name;
      return `${opponent} to win (${r.team} has lost ${r.length} in a row${r.type === "home_losses" ? " at home" : r.type === "away_losses" ? " away" : ""})`;
    });
  }

  function familyMarket(m, p, market) {
    if (m.sport !== "football") return sportLine(m, p)?.market === market;
    const type = pickMarket(p);
    if (market === "goals") return type === "first_half_goals" || (type === "goals" && /\b(?:over|under)\s+\d/i.test(p.label));
    return type === market;
  }

  const homeReviewKey = (m, market = hf.type) => market ? JSON.stringify([m.key, "family", market, lineFilter.line, lineFilter.direction, lineFilter.scope]) : m.key;
  function homeReviewCandidates(m, market) {
    if (!market) return localSuggestions(m);
    const exact = homeCandidate(m);
    const related = [];
    if (m.sport === "football") {
      const markets = market === "goals" ? [market, "first_half_goals"] : [market];
      for (const key of markets) {
        const config = lineOptions[key];
        if (!config?.match) continue;
        for (const scope of config.team ? ["", "home", "away"] : [""]) {
          for (const line of config[scope ? "team" : "match"]) {
            if (key === market && lineFilter.line && Math.abs(line - +lineFilter.line) > 1) continue;
            const pick = detailedSuggestion(m, key, { scope, line: String(line), direction: lineFilter.direction });
            if (pick) related.push(pick);
          }
        }
      }
    } else {
      for (const p of sportCandidates(m, market).filter(pricedSafe)) related.push({ market, pick: p.pick, pct: p.confidence,
        odds: p.safeOdds, local: true, reason: `${p.hits}/${p.games} sampled matches` });
    }
    related.sort((a,b) => b.pct - a.pct);
    const seen = new Set();
    const differentScopes = market === "goals" ? [related.find((p) => p.market === "first_half_goals"),
      related.find((p) => p.pick.startsWith(m.home.name + " ")), related.find((p) => p.pick.startsWith(m.away.name + " "))] : [];
    return [exact, ...differentScopes, ...related].filter((p) => p && !seen.has(p.pick) && seen.add(p.pick)).slice(0, 8);
  }

  const metricAverages = { goals: "gfPer", corners: "cornersPer", cards: "cardsPer", fouls: "foulsPer",
    tackles: "tacklesPer", throws: "throwsPer", saves: "savesPer", shots: "shotsPer", shots_on_target: "sotPer", xg: "xgPer" };

  function hasBothMarketAverages(m, market) {
    const key = metricAverages[market];
    return !key || m.sport !== "football" || ["home", "away"].every((side) => Number.isFinite(m.form?.[side]?.[key]));
  }

  function statHighlights(m) {
    const market = hf.type;
    if (market === "player_to_score") {
      if (m.sport !== "football") return [];
      return ["home", "away"].filter((side) => matchesLineScope(side, lineFilter.scope)).flatMap((scope) =>
        (m.raw?.marketSamples?.[scope]?.player_to_score || []).map(({ name, hits, games }) => {
          const pct = Math.round(100 * hits / games);
          return { market, scope, player: name, pick: `${name} to score anytime`, pct,
            reason: `Scored in ${hits}/${games} recent appearances · ${pct}% observed · lineup not confirmed` };
        }));
    }
    if (market && lineOptions[market]) {
      const scopes = lineFilter.scope === "individual" || (!lineFilter.scope && lineOptions[market].individual) ? ["home", "away"] : [lineFilter.scope];
      return scopes.map((scope) => detailedSuggestion(m, market, { ...lineFilter, scope, lastTen: true }))
        .filter(Boolean).sort((a,b) => b.pct - a.pct);
    }
    const selectedScope = market ? (lineFilter.scope || (marketSport(market) === "football" ? "match" : "")) : "";
    const pool = m.sport === "football"
      ? ["home", "away"].flatMap((side) => (m.metrics?.[side] || []).map((p) => ({ ...p, sample: side, scope: pickSide(p, side), market: pickMarket(p), text: lbl(p, m, side) })))
      : (m.pool || []).map((p) => sportLine(m, p)).filter(Boolean).map((p) => ({ ...p, sample: p.side, text: p.pick }));
    const lines = new Map();
    for (const p of pool) {
      if (!p.games || p.hits == null || (market && p.market !== market) || !matchesLineScope(p.scope, selectedScope)) continue;
      if (market && lineFilter.direction && p.direction !== lineFilter.direction) continue;
      if (market && lineFilter.line && p.threshold !== +lineFilter.line) continue;
      if (!lines.has(p.text)) lines.set(p.text, { market: p.market, pick: p.text, scope: p.scope, samples: {} });
      lines.get(p.text).samples[p.sample] = { hits: p.hits, games: p.games };
    }
    const paired = [];
    if (!market && m.raw?.marketSamples) {
      for (const key of ["goals", "corners"]) {
        const samples = m.raw.marketSamples;
        if (!['home', 'away'].every((side) => samples[side]?.[`${key}_match`]?.length >= 5)) continue;
        const avgs = [m.form?.home?.[metricAverages[key]], m.form?.away?.[metricAverages[key]]];
        if (!avgs.every(Number.isFinite)) continue;
        const combined = avgs[0] + avgs[1];
        const line = [...lineOptions[key].match].reverse().find((n) => n < combined);
        if (line != null) {
          const p = detailedSuggestion(m, key, { line: String(line), direction: "over", lastTen: true });
          if (p) paired.push(p);
        }
      }
    }
    const metricPicks = [...lines.values()].filter((p) => p.scope !== "match" || (p.samples.home && p.samples.away && hasBothMarketAverages(m, p.market)))
      .map((p) => {
        const samples = Object.values(p.samples);
        return { ...p, pct: Math.round(100 * samples.reduce((acc, x) => acc + x.hits / x.games, 0) / samples.length),
          reason: samples.map((x) => `${x.hits}/${x.games}`).join(" and ") + " recent matches" };
      });
    const unique = new Map();
    for (const p of [...paired, ...metricPicks]) if (!unique.has(p.pick)) unique.set(p.pick, p);
    return [...unique.values()].sort((a,b) => b.pct - a.pct).slice(0, 3);
  }

  function homeHighlights(m) {
    return m.displayPicks ?? statHighlights(m);
  }

  function homeResults(m) {
    const picks = statHighlights(m);
    if (hf.type && picks.some((p) => isIndividualScope(p.scope))) {
      return ["home", "away"].flatMap((side) => {
        const displayPicks = picks.filter((p) => p.scope === side);
        if (hf.type === "player_to_score") return displayPicks.map((pick) => ({ ...m, displaySide: side, displayPicks: [pick] }));
        return displayPicks.length ? [{ ...m, displaySide: side, displayPicks }] : [];
      });
    }
    return picks.length || !(hf.type || hf.picks) ? [{ ...m, displayPicks: picks }] : [];
  }

  function statsHighlightsHtml(m, picks = homeHighlights(m)) {
    const missing = hf.type === "half_corners" || hf.type === "first_half_corners" ? "Not enough recorded corner counts by half for both teams." : hf.type === "goal_kicks" ? "Not enough recorded goal-kick counts for the selected scope." : "Not enough stored data for this selection.";
    return `<div class="picks stat-highlights"><div class="picks-head"><span>${hf.type ? esc(marketName(hf.type)) : "Top stats highlights"}</span></div>
      ${picks.length ? picks.map((p) => {
        const stat = metricAverages[p.market];
        const sampledAverage = (side, key) => {
          const sample = m.raw?.marketSamples?.[side]?.[key]?.slice(0, 10);
          return sample?.length ? +(sample.reduce((a,b) => a+b, 0) / sample.length).toFixed(1) : null;
        };
        const avgs = ["home", "away"].map((side) => ["goal_kicks", "offsides"].includes(p.market)
          ? sampledAverage(side, `${p.market}_${p.scope === "match" ? "match" : "team"}`) : stat ? m.form?.[side]?.[stat] : p.market === "first_half_goals" ? (() => {
          const sample = m.raw?.marketSamples?.[side]?.first_half_goals_match?.slice(0, 10);
          return sample?.length ? +(sample.reduce((a,b) => a+b, 0) / sample.length).toFixed(1) : null;
        })() : null);
        const rates = ["home", "away"].map((side) => { const x = p.samples?.[side]; return x ? Math.round(100 * x.hits / x.games) : null; });
        const side = hf.type && isIndividualScope(p.scope) ? p.scope : null;
        const avg = side ? avgs[side === "home" ? 0 : 1] : null;
        const bars = side ? (Number.isFinite(avg) ? `<div class="sug-reason">${esc(m[side].name)} · last 10 average: ${avg}</div>` : "")
          : avgs.some((v) => v != null) ? cmpRow(p.market === "first_half_goals" ? "Recent first-half match averages · home history / away history" : (["goal_kicks", "offsides"].includes(p.market) ? "Recent match-total averages · home history / away history" : "Last 10 averages · home / away"), ...avgs)
          : rates.some((v) => v != null) ? cmpRow("Observed hit rate · home / away history", ...rates, "%", true) : "";
        return `<div class="stat-highlight"><strong>${esc(p.pick)}</strong><div class="sug-reason">${esc(p.reason)}${p.samples && !p.reason.includes("%") ? ` · ${p.pct}% observed` : ""}</div>${bars}</div>`;
      }).join("") : `<div class="no-picks">${missing}</div>`}</div>`;
  }

  function matchCard(m) {
    const picks = homeHighlights(m);
    const side = m.displaySide;
    const other = m.sport !== "football";
    const lgTag = other
      ? `<span class="lg-tag other">${SPORT_ICON[m.sport] || ""} ${esc(m.league)}</span>`
      : `<span class="lg-tag">${esc(m.league)}</span>`;
    return `<article class="mcard" data-open="${esc(m.key)}">
      <div class="mcard-top">${lgTag}<span>${esc(m.kickoffLabel)}</span>
        <span class="cd" data-ts="${m.ts}">${cdText(m.ts)}</span></div>
      ${side ? `<div class="mcard-teams"><div class="tm"><b>${esc(m[side].name)}</b><div class="form-dots">${formDots(m[side].form)}</div><span class="team-bar-key ${side}" aria-hidden="true"></span></div></div>` : `<div class="mcard-teams">
        <div class="tm"><b>${esc(m.home.name)}</b><div class="form-dots">${formDots(m.home.form)}</div><span class="team-bar-key home" aria-hidden="true"></span></div>
        <span class="vs">VS</span>
        <div class="tm away"><b>${esc(m.away.name)}</b><div class="form-dots">${formDots(m.away.form, true)}</div><span class="team-bar-key away" aria-hidden="true"></span></div>
      </div>`}
      ${statsHighlightsHtml(m, picks)}
      <button class="open-outlook">View match outlook →</button>
    </article>`;
  }

  let homeKickoffTimer;
  const isUpcoming = (c, now) => Number.isFinite(c.ts) && c.ts > now;

  function matchesHomeStatus(c, now, mode) {
    return Number.isFinite(c.ts) && (mode === "all" || isUpcoming(c, now) === (mode === "upcoming"));
  }

  function renderHome() {
    clearTimeout(homeKickoffTimer);
    const now = Date.now() / 1000;
    refreshHomeOptions();
    renderLineFilters();
    const scope = homeScope();
    let cards = scope.filter((c) => matchesHomeStatus(c, now, hf.status));
    if (hf.type) cards = cards.filter((c) => c.sport === marketSport(hf.type));
    const runFilter = hf.market || hf.polarity || hf.min;
    if (hf.league) cards = cards.filter((c) => c.league === hf.league);
    if (runFilter) cards = cards.filter((c) => matchingRuns(c).length);
    // kickoff window (streaks-dashboard style)
    if (hf.status !== "started" && hf.when !== "all") {
      const custom = hf.when === "custom";
      const end = now + (custom ? homeRange.to : +hf.when) * 3600;
      const start = custom ? now + homeRange.from * 3600 : -Infinity;
      cards = cards.filter((c) => c.ts >= start && c.ts <= end);
    }

    if (hf.q) {
      cards = cards.filter((c) =>
        `${c.home.name} ${c.away.name} ${c.league}`.toLowerCase().includes(hf.q));
    }
    cards = cards.flatMap(homeResults);
    const resultLabel = hf.type === "player_to_score" ? "player result" : cards.some((c) => c.displaySide) ? "team result" : "match";
    if (hf.sort === "likely") {
      const scores = new Map(cards.map((c) => [c, homeHighlights(c)[0]?.pct ?? -1]));
      cards.sort((a, b) => scores.get(b) - scores.get(a) || a.ts - b.ts);
    } else if (hf.sort === "length" || hf.sort === "runs") {
      const score = (c) => hf.sort === "length" ? Math.max(0, ...matchingRuns(c).map((r) => r.length)) : matchingRuns(c).length;
      cards.sort((a,b) => score(b) - score(a) || a.ts - b.ts);
    } else if (hf.sort === "team") {
      cards.sort((a,b) => a[a.displaySide || "home"].name.localeCompare(b[b.displaySide || "home"].name) || a.ts - b.ts);
    } else if (hf.sort === "league") {
      cards.sort((a, b) => String(a.league).localeCompare(String(b.league)) || a.ts - b.ts);
    } else {
      cards.sort((a, b) => a.ts - b.ts);
    }
    const feed = $("homeFeed");
    if (!cards.length) {
      if (homeSport !== "all" && homeSport !== "football" && sportsLoad !== "ready") {
        feed.innerHTML = sportsLoad === "loading" ? `<div class="feed-empty">Loading the sports schedule…</div>`
          : `<div class="feed-empty">Couldn’t load the sports schedule. <button class="chip" id="sportsRetry">Retry</button></div>`;
        const retry = $("sportsRetry");
        if (retry) retry.onclick = loadSportsFeed;
      } else if (footballFeed?.failed && (homeSport === "football" || homeSport === "all")) {
        feed.innerHTML = `<div class="feed-empty"><b>Couldn't load matches — connection problem.</b><br>
            The app already retried twice. Check your network and press Retry.</div>
          <div style="text-align:center;margin-top:10px">
            <button class="btn-solid" id="feedRetry">Retry</button></div>`;
      } else if (hf.type === "player_to_score") {
        feed.innerHTML = `<div class="feed-empty"><b>No qualifying player scoring history for these fixtures.</b><br>A player needs at least five recorded appearances and a goal in those appearances. Try a wider kickoff range or clear the team search.</div>`;
      } else if (hf.type === "goal_kicks") {
        feed.innerHTML = `<div class="feed-empty"><b>Not enough recorded goal kicks for the selected scope.</b><br>Missing stats are not estimated.</div>`;
      } else if (hf.type) {
        feed.innerHTML = `<div class="feed-empty"><b>No fixtures with enough data for the selected ${esc(marketName(hf.type))} filters.</b><br>Change the line, scope, or kickoff range to see other fixtures.</div>`;
      } else if (hf.q || (hf.status !== "started" && hf.when !== "all") || hf.picks || runFilter || hf.league) {
        feed.innerHTML = `<div class="feed-empty"><b>No matches match those filters.</b><br>
          Clear the search or widen the kickoff window.</div>`;
      } else {
        feed.innerHTML = `<div class="feed-empty"><b>${hf.status === "started" ? "No started fixtures in the current feed." : hf.status === "all" ? "No fixtures in the current feed." : "No upcoming fixtures."}</b></div>`;
      }
      const fr = $("feedRetry");
      if (fr) fr.onclick = retryFeed;
    } else if (hf.view === "table") {
      feed.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Match</th><th>Kickoff</th><th>${esc(marketName(hf.type) || "Picks")}</th></tr></thead><tbody>${cards.map((c) => {
        const picks = homeHighlights(c);
        const side = c.displaySide;
        const title = side ? (picks[0]?.player ? `${picks[0].player} · ${c[side].name}` : c[side].name) : `${c.home.name} vs ${c.away.name}`;
        return `<tr><td><button class="chip" data-open="${esc(c.key)}">${esc(title)}</button><br>${esc(c.league)}</td><td>${esc(c.kickoffLabel)}${isUpcoming(c, now) ? "" : " · Started"}</td><td>${statsHighlightsHtml(c, picks)}</td></tr>`;
      }).join("")}</tbody></table></div>`;
    } else if (hf.sort !== "kickoff") {
      feed.innerHTML = cards.map(matchCard).join("");
    } else {
      const byDay = new Map();
      for (const c of cards) {
        if (!byDay.has(c.date)) byDay.set(c.date, []);
        byDay.get(c.date).push(c);
      }
      let html = "";
      for (const [date, list] of byDay) {
        const [label, isToday] = dayLabel(date);
        html += `<div class="day-label${isToday ? " today" : ""}">${esc(label)} <span>${date} · ${list.length} ${resultLabel}${list.length === 1 ? "" : resultLabel === "match" ? "es" : "s"}</span></div>`;
        html += list.map((c) => { try { return matchCard(c); } catch { return ""; } }).join("");
      }
      feed.innerHTML = html;
    }
    const withPicks = cards.filter((c) => homeHighlights(c).length > 0).length;
    const gen = footballFeed.generatedAt ? new Date(footballFeed.generatedAt) : null;
    const genTxt = gen && !isNaN(gen)
      ? `updated ${gen.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Africa/Lagos" })} ${gen.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" })}`
      : "kickoffs WAT";
    $("homeSub").textContent = cards.length
      ? `${cards.length} ${resultLabel}${cards.length === 1 ? "" : resultLabel === "match" ? "es" : "s"} · ${withPicks} with stats highlights · ${genTxt}`
      : `Match stats · kickoffs WAT`;
    tickCountdowns();

    const next = (hf.status === "started" ? scope : cards).reduce((earliest, c) =>
      isUpcoming(c, now) ? Math.min(earliest, c.ts) : earliest, Infinity);
    const refresh = hf.when === "custom" && hf.status !== "started" ? Math.min(next, now + 30) : next;
    if (Number.isFinite(refresh)) {
      homeKickoffTimer = setTimeout(renderHome, Math.max(0, Math.ceil(refresh * 1000 - Date.now())));
    }
  }

  /* ----------------------------------------------------------- outlook -- */
  let activeView = "home";
  let outlookReturn;
  const viewNames = { home: "Home", track: "Track", streaks: "Streaks", margin: "Winning Margin", marginMatch: "Winning Margin" };
  const navSession = Date.now();
  const navState = () => history.state?.hsNav === navSession ? history.state : null;

  function navigate(name, { restore, key } = {}) {
    if (name === activeView) return;
    const from = activeView;
    history.replaceState({ ...navState(), hsNav: navSession, view: from,
      restore: restore || { y: window.scrollY } }, "");
    history.pushState({ hsNav: navSession, view: name, from, key }, "");
    showView(name);
  }

  function openOutlook(key, trigger) {
    const m = allCards.find((c) => c.key === key);
    if (!m) return;
    const from = activeView;
    const attr = from === "track" ? "data-open-track" : "data-open";
    const anchors = matchAnchors(from, attr, key);
    outlookReturn = { from, key, index: anchors.indexOf(trigger), y: window.scrollY,
      top: trigger?.getBoundingClientRect().top };
    current = m;
    renderOutlook();
    navigate("outlook", { restore: outlookReturn, key });
  }

  function renderOutlook() {
    const m = current;
    if (!m) return;
    $("outlookKicker").textContent = m.kickoffLabel || "";
    $("outlookHead").innerHTML = `
      <div class="oh-league">${m.sport !== "football" ? (SPORT_ICON[m.sport] || "") + " " : ""}${esc(m.league)}</div>
      <h2>${esc(m.home.name)} <span style="color:var(--dim);font-weight:500">vs</span> ${esc(m.away.name)}</h2>
      <div class="oh-meta">
        <span>⏱ ${esc(m.kickoffLabel)} WAT</span>
        ${m.venue ? `<span>📍 ${esc(m.venue)}</span>` : ""}
        <span>${cdText(m.ts)} to kickoff</span>
        ${m.sport === "football" && !m.hasHistory ? `<span style="color:var(--today)">no stored history yet</span>` : ""}
      </div>`;
    $("outlookAI").open = false;
    for (const id of ["ot-ai", "ot-aisug"]) { $(id).classList.remove("on"); $(id).replaceChildren(); }
    for (const button of $("outlookTabs").children) button.classList.remove("active");
    renderData();
  }

  function heroPick(m, p, i, role) {
    const why = p.hits != null
      ? `hit ${p.hits} of the last ${p.games} games`
      : (p.record ? `record ${p.record}` : "");
    const tag = role === "opt" ? `<span class="role-tag opt">OPTIMISTIC</span>`
      : role === "safe" ? `<span class="role-tag safe">SAFE</span>` : "";
    return `<div class="hero-pick${i === 0 ? " first" : ""}" data-pick="${esc(lbl(p, m))}">
      <div class="hp-rank">${i + 1}</div>
      <div>
        <div class="hp-label">${tag}${esc(lbl(p, m))}</div>
        <div class="hp-why" data-outlook-pair="${role}">${pairReviewText(m, role)}</div><div class="hp-why">${esc(why)}${p.team ? ` · ${esc(p.team)}` : ""}${p.starred ? " · ★ live streak" : ""}</div>
      </div>
      <div class="hp-right" style="display:flex;align-items:center;gap:10px">
        <div>
          <div class="hp-conf">${p.confidence}%</div>
          <div class="hp-odds">${role === "opt" ? appx(rawOptOdds(p)) : appx(p.safeOdds)}</div>
        </div>
        ${starBtn(m, p, "hp-star")}
      </div>
      <div class="hp-bar"><i style="width:${Math.min(100, p.confidence)}%"></i></div>
    </div>`;
  }

  function outlookPair(m) {
    const { opt, safe } = pairFor(m);
    const lane = (pick, i, role, label, reason) => pick
      ? heroPick(m, pick, i, role)
      : `<div class="pair-lane ${role}"><span class="role-tag ${role}">${label}</span>
          <div class="hp-why">${reason}</div></div>`;
    return `<div class="top3-hero">
      ${lane(opt, 0, "opt", "OPTIMISTIC", "No checked candidate meets the unfloored 1.80 minimum.")}
      ${lane(safe, 1, "safe", "SAFE", "No separate candidate meets the 1.20 minimum.")}
    </div>`;
  }

  function renderAI() {
    aiAutoRetried = false;
    const m = current;
    const box = $("ot-ai");
    if (!m) { box.innerHTML = ""; return; }
    const streakContext = lossNotes(m).map((note) => `<div class="ot-note"><b>Streak signal:</b> ${esc(note)} · No estimated odds</div>`).join("");
    const heroes = outlookPair(m);
    const ctxSection = m.sport === "football" ? `
      <div class="ot-section">
        <h4>Match context — what the AI weighs beyond the stats</h4>
        <div id="ctxBody"><div class="ai-thinking"><span class="spin"></span>
          Loading injuries, lineups, officials, H2H, weather…</div></div>
      </div>` : "";
    box.innerHTML = `
      <div class="ot-section">
        <h4>Optimistic and Safe picks</h4>
        ${heroes}${streakContext}
      </div>
      ${ctxSection}
      <div class="ai-box">
        <div class="ai-box-head">
          <h4>🤖 Multi-model outlook</h4>
          <button class="icon-btn" id="aiGear" title="AI settings">⚙</button>
        </div>
        <div class="ai-providers" id="aiProv"></div>
        <div id="aiBody"><div class="ai-thinking"><span class="spin"></span> Asking the free AI models…</div></div>
      </div>
      <div class="ot-section">
        <h4>Top 3 suggested options</h4>
        <div id="outlookTop3"></div>
        ${contextNotice(m)}
      </div>
      <div class="ot-section">
        <h4>Why the model likes these</h4>
        <div class="ot-note">${aiWhy(m)}</div>
      </div>
      ${valueFinderHtml(m)}
      ${timingSectionHtml(m)}`;
    $("aiGear").onclick = openAiSheet;
    renderProvChips([]);
    $("outlookTop3").innerHTML = rankedSuggestions(localSuggestions(m), true);
    const review = loadAiSuggestions(m).then((items) => {
      if (current?.key === m.key && $("outlookTop3")) $("outlookTop3").innerHTML = rankedSuggestions(items);
      if (current?.key === m.key) document.querySelectorAll("[data-outlook-pair]").forEach((el) => {
        el.innerHTML = pairReviewText(m, el.dataset.outlookPair);
      });
    });
    // cached analysis for today shows instantly; otherwise generate now.
    // Build the prompt only after the shared context request has settled.
    const cached = aiCache().get(aiCacheKey(m));
    const ctxP = loadContext(m).catch(() => null);
    ctxP.then((c) => { if (current && current.key === m.key) renderContext(c); });
    ctxP
      .then(() => {
        if (!current || current.key !== m.key) return;
        if (cached) renderAIResult(cached, true);
        else review.then(() => { if (current?.key === m.key) generateAI(false); });
      });
  }

  function aiWhy(m) {
    const p = eligibleAnalysisPicks(m)[0];
    if (!p) return "No priced recommendation meets the 1.20 minimum.";
    const bits = [];
    bits.push(`<b>${esc(lbl(p, m))}</b> is the strongest line at <b>${p.confidence}%</b>`);
    if (p.hits != null) bits.push(`— it landed in ${p.hits} of ${p.games} recent games`);
    bits.push(`(estimated odds ${appx(p.safeOdds)}).`);
    if (m.form?.home?.gfPer != null) {
      bits.push(`Last-10 scoring: ${esc(m.home.name)} ${m.form.home.gfPer} goals/game vs ${esc(m.away.name)} ${m.form.away.gfPer}.`);
    }
    if (m.form?.home?.form) {
      bits.push(`Form: ${esc(m.home.name)} ${m.form.home.form}, ${esc(m.away.name)} ${m.form.away.form}.`);
    }
    return bits.join(" ");
  }

  function finderPool(m) {
    if (m.pool) return m.pool;
    if (m.metrics) {
      const out = [];
      for (const side of ["home", "away"]) {
        for (const c of (m.metrics[side] || [])) {
          out.push({ ...c, side: pickSide(c, side), sampleSide: side });
        }
      }
      out.sort((a, b) => b.confidence - a.confidence);
      return out;
    }
    return [];
  }

  function valueFinderHtml(m) {
    const top = new Set(m.top3.map((t) => t.type));
    const others = finderPool(m).filter((p) => !top.has(p.type) && pricedSafe(p)).slice(0, 6);
    if (!others.length) return "";
    return `<div class="ot-section">
      <h4>More value — every market the model prices</h4>
      ${others.map((p) => `<div class="vrow" data-metric="${esc(p.type)}" data-side="${esc(p.sampleSide || p.side || "")}">
        <span class="vr-label">${esc(lbl(p, m))}</span>
        <span class="vr-conf">${p.confidence}%</span>
        <span class="vr-odds">${appx(p.safeOdds)}</span>
      </div>`).join("")}
      <div class="ot-note" style="margin-top:6px">Tap any row for the full stat + recommendation.</div>
    </div>`;
  }

  function timingSectionHtml(m) {
    if (m.sport !== "football" || !m.timing?.home?.games) return "";
    const side = (t, name) => {
      const tot = (t.firstHalf || 0) + (t.secondHalf || 0) || 1;
      const h1 = Math.round((t.firstHalf / tot) * 100);
      return `<div class="timing-side">
        <h5>${esc(name)}</h5>
        <div class="halves">
          <span class="h1" style="width:${h1}%">1H ${t.firstHalf}</span>
          <span class="h2" style="width:${100 - h1}%">2H ${t.secondHalf}</span>
        </div>
        <div class="t-stats">
          <span>HT over 0.5 goals in <b>${t.htOver05Pct ?? "—"}%</b> of games</span>
          <span>HT over 1.5 goals in <b>${t.htOver15Pct ?? "—"}%</b></span>
          <span>from <b>${t.games}</b> games with a half-time score</span>
        </div>
      </div>`;
    };
    return `<div class="ot-section">
      <h4>Goal timing — first half vs second half</h4>
      <div class="timing-grid">
        ${side(m.timing.home, m.home.name)}
        ${side(m.timing.away, m.away.name)}
      </div>
    </div>`;
  }

  /* --------------------------------------------------------- match data -- */
  function metricChips(m, side) {
    const list = m.metrics ? (m.metrics[side] || []) : (m.pool || []).filter((p) => p.side === side);
    if (!list.length) return `<div class="ot-note">No last-10 data for this side yet.</div>`;
    const topType = m.top3[0]?.type;
    return `<div class="metric-grid">${list.map((c, i) => {
      const starred = i === 0 || m.top3.some((t) => t.type === c.type);
      const rec = c.hits != null ? `${c.hits}/${c.games}` : (c.record || "");
      return `<button class="metric-chip${starred ? " starred" : ""}" data-metric="${esc(c.type)}" data-side="${esc(side)}">
        <span class="mc-market">${esc(c.marketLabel || c.market || "")}</span>
        <span class="mc-label">${esc(lbl(c, m, side))}</span>
        <span class="mc-foot"><span>${rec}</span><span class="cf">${c.confidence}%</span></span>
      </button>`;
    }).join("")}</div>`;
  }

  function cmpRow(label, hv, av, suffix, isPct) {
    const max = isPct ? 100 : Math.max(hv || 0, av || 0, 0.001);
    const hw = Math.max(2, Math.round(((hv || 0) / max) * 100));
    const aw = Math.max(2, Math.round(((av || 0) / max) * 100));
    const fmt = (v) => (v == null ? "—" : (isPct ? `${v}%` : `${v}${suffix || ""}`));
    return `<div class="cmp-row">
      <div class="cr-top"><span class="lbl">${esc(label)}</span>
        <span class="vals"><span class="hv">${fmt(hv)}</span> · <span class="av">${fmt(av)}</span></span></div>
      <div class="cr-bars">
        <span class="bar h"><i style="width:${hw}%"></i></span>
        <span class="bar a"><i style="width:${aw}%"></i></span>
      </div>
    </div>`;
  }

  function renderData() {
    const m = current;
    const box = $("ot-data");
    if (!m) { box.innerHTML = ""; return; }

    if (m.sport !== "football") {
      // other sports: last-10 options per team + form, from the streak engine
      box.innerHTML = `
        ${m.sport === "basketball" ? `<div id="marginOutlookSlot"><div class="ot-note">Loading winning-margin analysis…</div></div>` : ""}
        ${m.home.form || m.away.form ? `<div class="ot-section"><h4>Form — last 5</h4>
          <div class="cmp-card" style="margin:0">
            <div class="cmp-legend"><span class="h"><i></i>${esc(m.home.name)}</span><span class="a"><i></i>${esc(m.away.name)}</span></div>
            <div style="display:flex;justify-content:space-between;font-family:var(--mono);font-size:15px;letter-spacing:.12em">
              <span>${formDots(m.home.form)}</span><span>${formDots(m.away.form, true)}</span></div>
          </div></div>` : ""}
        <div class="ot-section">
          <h4>Best options · last 10 games — tap for detail</h4>
          <div class="side-label">${esc(m.home.name)}</div>
          ${metricChips(m, "home")}
          <div class="side-label">${esc(m.away.name)}</div>
          ${metricChips(m, "away")}
        </div>
        <div class="ot-note">Half-time splits and the per-10 goal comparison bars are
          football-only (they come from stored half-time scores).</div>`;
      if (m.sport === "basketball") renderOutlookMargin(m);
      return;
    }

    const f = m.form;
    const timing = m.timing;
    box.innerHTML = `
      <div class="cmp-card">
        <div class="cmp-head"><h4>Last 10 games</h4>
          <span class="sub">${f?.home?.games ?? 0} / ${f?.away?.games ?? 0} games on file</span></div>
        <div class="cmp-legend"><span class="h"><i></i>${esc(m.home.name)}</span>
          <span class="a"><i></i>${esc(m.away.name)}</span></div>
        ${f ? (() => {
          const rows = [
            cmpRow("Total goals", f.home.gf, f.away.gf),
            cmpRow("Conceded", f.home.ga, f.away.ga),
            cmpRow("Goals / match", f.home.gfPer, f.away.gfPer),
            cmpRow("xG / match", f.home.xgPer, f.away.xgPer),
            cmpRow("Total shots / match", f.home.shotsPer, f.away.shotsPer),
            cmpRow("Shots on target / match", f.home.sotPer, f.away.sotPer),
            cmpRow("Possession", f.home.possPer, f.away.possPer, "%", true),
          ];
          const extra = [
            ["Corners", "cornersPer"], ["Fouls", "foulsPer"], ["Cards", "cardsPer"],
            ["Tackles", "tacklesPer"], ["Throw-ins", "throwsPer"], ["Saves", "savesPer"],
          ];
          for (const [label, k] of extra) {
            if (f.home[k] != null || f.away[k] != null) rows.push(cmpRow(label, f.home[k], f.away[k]));
          }
          return rows.join("");
        })() : '<div class="ot-note">No stored games for this fixture yet.</div>'}
      </div>
      ${timing?.home?.games ? `<div class="ot-section">
        <h4>Goal timing —1H vs 2H (honest halves, not 15-min slices)</h4>
        <div class="timing-grid">
          ${timingBlock(timing.home, m.home.name)}
          ${timingBlock(timing.away, m.away.name)}
        </div></div>` : ""}
      <div class="ot-section">
        <h4>Best options of the last 10 — top suggestions starred, tap any metric</h4>
        <div class="side-label">${esc(m.home.name)} · home</div>
        ${metricChips(m, "home")}
        <div class="side-label">${esc(m.away.name)} · away</div>
        ${metricChips(m, "away")}
      </div>`;
  }

  function timingBlock(t, name) {
    const tot = (t.firstHalf || 0) + (t.secondHalf || 0) || 1;
    const h1 = Math.round((t.firstHalf / tot) * 100);
    return `<div class="timing-side">
      <h5>${esc(name)}</h5>
      <div class="halves">
        <span class="h1" style="width:${h1}%">1H ${t.firstHalf}</span>
        <span class="h2" style="width:${100 - h1}%">2H ${t.secondHalf}</span>
      </div>
      <div class="t-stats">
        <span>HT over 0.5 in <b>${t.htOver05Pct ?? "—"}%</b> · HT over 1.5 in <b>${t.htOver15Pct ?? "—"}%</b></span>
        <span>from <b>${t.games}</b> games with a half-time score</span>
      </div>
    </div>`;
  }

  /* ------------------------------------------------------ metric sheet --- */
  function openMetricSheet(typeId, side) {
    const m = current;
    if (!m) return;
    const list = m.metrics ? (m.metrics[side] || []) : (m.pool || []).filter((p) => p.side === side);
    const e = list.find((x) => x.type === typeId)
      || m.top3.find((x) => x.type === typeId)
      || (m.pool || []).find((x) => x.type === typeId);
    if (!e) return;
    const team = side === "home" ? m.home.name : side === "away" ? m.away.name : (e.team || "");
    const conf = e.confidence;
    const rec = e.hits != null ? `${e.hits}/${e.games}` : (e.record || "—");
    const pct = e.pct ?? (e.hits != null && e.games ? Math.round((e.hits / e.games) * 1000) / 10 : null);
    let cls, text;
    if (!pricedSafe(e)) { cls = "pass"; text = "Not recommended — below the 1.20 estimated odds minimum or unpriced."; }
    else if (conf >= 75) { cls = ""; text = `Strong model value — back it at ≥ ${e.safeOdds} odds`; }
    else if (conf >= 60) { cls = "watch"; text = `Playable at ≥ ${e.safeOdds} — only if your book matches it`; }
    else { cls = "pass"; text = "Pass for now — the model is not convinced"; }
    const ticks = (e.recent || []).length
      ? `<div class="md-kv"><div style="grid-column:1/-1"><b style="font-family:var(--mono);letter-spacing:.14em">${
          (e.recent || []).map((r) => `<span class="${r.hit ? "h" : "m"}" style="color:${r.hit ? "var(--good)" : "#ff8f7a"}">${r.hit ? "✓" : "✗"}</span>`).join("")
        }</b><span>last ${(e.recent || []).length} games, most recent first</span></div></div>`
      : "";
    openSheet(`
      <div class="sheet-head"><h3>${esc(lbl(e, m, side))}</h3>
        <button class="icon-btn" type="button" data-sheet-close>Close</button></div>
      <div class="ot-note">${esc(team)} · ${esc(e.marketLabel || e.market || "")} · ${esc(m.league)}</div>
      <div class="md-rec ${cls}">${esc(text)}</div>
      <div class="md-kv">
        <div><b>${conf}%</b><span>model confidence</span></div>
        <div><b>${rec}</b><span>hits${pct != null ? ` · ${pct}%` : ""}</span></div>
        <div><b>${optimisticEligible(e) ? appx(rawOptOdds(e)) : "—"}</b><span>optimistic odds (1.80 minimum)</span></div>
        <div><b>${pricedSafe(e) ? appx(e.safeOdds) : "—"}</b><span>safe odds (approx — take at/above)</span></div>
      </div>
      ${ticks}
      <p class="md-why">The price is measured from this selection's own hit rate,
        shrunk towards the competition mean and capped at 90%. Break-even is
        1 ÷ probability; <b>only take the leg if your book offers at or above
        the safe odds</b> — that is what keeps the play value-positive.</p>`);
  }

  /* ------------------------------------------------------- sheet / nav --- */
  let sheetTrigger;
  function activateSheet(s, trigger = document.activeElement) {
    sheetTrigger = trigger;
    s.classList.remove("hidden");
    s.setAttribute("aria-label", s.querySelector("h3").textContent);
    const close = s.querySelector("[data-sheet-close]");
    close.onclick = () => closeSheet();
    close.focus({ preventScroll: true });
  }

  function openSheet(html) {
    const s = $("aiSheet");
    s.querySelector(".sheet-card").innerHTML = html;
    activateSheet(s);
  }

  function closeSheet(restoreFocus = true) {
    $("aiSheet").classList.add("hidden");
    if (restoreFocus) sheetTrigger?.focus({ preventScroll: true });
    sheetTrigger = null;
  }

  function openAiSheet(event) {
    const k = AI.keys();
    const s = $("aiSheet");
    s.querySelector(".sheet-card").innerHTML = `
      <div class="sheet-head"><h3>AI outlook settings</h3>
        <button class="icon-btn" type="button" data-sheet-close>Close</button></div>
      <p class="sheet-note">The outlook fans out across <b>every free AI available in
        your browser</b> and automatically fails over to the next one when a quota runs
        out or a provider is down. Keyless providers work out of the box; paste optional
        keys to add more. If every provider fails, a local analysis from the stored model
        data is shown — the panel never comes up empty.</p>
      <label>Google AI Studio (Gemini) key — <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">get a free key ↗</a><input id="keyGemini" type="password" placeholder="AIza…" autocomplete="off" value="${esc(k.gemini || "")}"></label>
      <label>Groq key<input id="keyGroq" type="password" placeholder="gsk_…" autocomplete="off" value="${esc(k.groq || "")}"></label>
      <label>OpenRouter key<input id="keyOpenRouter" type="password" placeholder="sk-or-…" autocomplete="off" value="${esc(k.openrouter || "")}"></label>
      <div class="sheet-actions">
        <button class="btn-ghost" id="aiKeysClear">Clear keys</button>
        <button class="btn-solid" id="aiKeysSave">Save</button>
      </div>
      <div class="sheet-providers" id="aiProviderList"></div>`;
    activateSheet(s, event?.currentTarget || document.activeElement);
    $("aiKeysSave").onclick = () => {
      AI.saveKeys({
        gemini: $("keyGemini").value.trim(),
        groq: $("keyGroq").value.trim(),
        openrouter: $("keyOpenRouter").value.trim(),
      });
      renderProviderList();
    };
    $("aiKeysClear").onclick = () => {
      AI.saveKeys({});
      ["keyGemini", "keyGroq", "keyOpenRouter"].forEach((id) => { $(id).value = ""; });
      renderProviderList();
    };
    renderProviderList();
  }

  function renderProviderList() {
    const el = $("aiProviderList");
    if (!el) return;
    const rows = AI.providers().map((p) => {
      const cooled = AI.isCooled(p.id);
      const st = cooled
        ? ["cd", `cooldown ${Math.ceil((AI.cd[p.id] - Date.now()) / 60000)}m`]
        : ["on", "active"];
      return `<div class="prov-row"><b>${esc(p.name)}</b><span class="st ${st[0]}">${st[1]}</span></div>`;
    });
    // keyed providers the user hasn't connected yet stay VISIBLE with their
    // free-key link — nothing (Gemini!) should be silently absent from here
    const k = AI.keys();
    const optional = [
      { has: k.gemini, name: "Google Gemini", url: "https://aistudio.google.com/apikey" },
      { has: k.groq, name: "Groq", url: "https://console.groq.com/keys" },
      { has: k.openrouter, name: "OpenRouter", url: "https://openrouter.ai/keys" },
    ];
    for (const o of optional) {
      if (o.has) continue;
      rows.push(`<div class="prov-row"><b>${esc(o.name)}</b>`
        + `<a class="st off" href="${o.url}" target="_blank" rel="noopener">add free key ↗</a></div>`);
    }
    rows.push(`<div class="prov-row"><b>Local fallback</b><span class="st on">always available</span></div>`);
    el.innerHTML = rows.join("");
  }

  const VIEW_EL = { home: "view-home", outlook: "view-outlook", track: "view-track",
    margin: "view-margin", marginMatch: "view-margin-match" };

  function matchAnchors(view, attr, key) {
    const root = $(VIEW_EL[view] || `view-${view}`);
    return root ? [...root.querySelectorAll(`[${attr}]`)].filter((el) => el.getAttribute(attr) === key) : [];
  }

  function showView(name, restore) {
    const oldView = activeView;
    activeView = name;
    if (oldView === "streaks" && name !== oldView) window.HS_DASH?.closeFilters();
    if (oldView !== name && !$("aiSheet").classList.contains("hidden")) closeSheet(false);
    ["home", "outlook", "track", "margin", "marginMatch"].forEach((v) => $(VIEW_EL[v]).classList.toggle("on", v === name));
    const st = name === "streaks";
    $("view-streaks").classList.toggle("hidden", !st);
    const navKey = name === "outlook" ? (outlookReturn?.from || "home")
      : name === "marginMatch" ? (marginReturnFrom === "outlook" ? "outlook" : "margin")
      : name;
    for (const b of $("botnav").children) {
      b.classList.toggle("active", b.dataset.view === navKey);
      if (b.dataset.view === navKey) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    if (st && window.HS_DASH) window.HS_DASH.ensureStreaks().catch(() => {});
    if (name === "track") renderTrack();
    if (name === "home") renderHome();
    if (name === "margin") loadMargin().then(() => renderMarginList()).catch(() => renderMarginList());
    if (name === "marginMatch") renderMarginMatch();
    if (name === "outlook") {
      const back = $("outlookBack");
      back.textContent = `← Back to ${viewNames[outlookReturn?.from] || "Home"}`;
      back.focus({ preventScroll: true });
    }
    const attr = name === "track" ? "data-open-track"
      : (name === "margin" || name === "marginMatch") ? "data-margin-open" : "data-open";
    const anchor = restore?.key && matchAnchors(name, attr, restore.key)[Math.max(0, restore.index ?? 0)];
    const y = anchor && Number.isFinite(restore.top)
      ? window.scrollY + anchor.getBoundingClientRect().top - restore.top : restore?.y || 0;
    window.scrollTo({ top: y, behavior: "instant" });
    if (anchor) (anchor.matches("button") ? anchor : anchor.querySelector(".open-outlook"))?.focus({ preventScroll: true });
  }

  /* ------------------------------------------------------------- track --- */
  function renderTrack() {
    const entries = Object.entries(Track.all()).sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0));
    const box = $("trackList");
    if (!entries.length) {
      box.innerHTML = `<div class="feed-empty"><b>Nothing tracked yet.</b><br>
        Tap the ★ on any pick — in the feed or inside a match outlook — and it
        lands here with its model odds.</div>`;
      return;
    }
    box.innerHTML = entries.map(([k, t]) => {
      const match = allCards.find((c) => c.key === t.matchKey);
      const openMatch = match ? `<button class="open-outlook" type="button">View match outlook →</button>` : "";
      if (/^(?:(?:home|away)_)?losses$/.test(t.pick.type)) {
        const notes = match ? lossNotes(match) : [];
        return `<div class="track-card" data-open-track="${esc(t.matchKey)}"><div><b>${esc(t.matchLabel)}</b><div>${notes.map(esc).join("<br>") || "Tracked streak signal"}</div><small>No estimated odds</small>${openMatch}</div><button class="tc-un" data-unstar="${esc(k)}" title="Remove">✕</button></div>`;
      }
      const pr = match ? pairFor(match) : { opt: null, safe: null, optOdds: null };
      const opt = pr.opt || (optimisticEligible(t.pick) ? t.pick : null);
      const safe = pr.safe || (pricedSafe(t.pick) && t.pick.type !== opt?.type ? t.pick : null);
      const optOdds = opt ? rawOptOdds(opt) : null;
      const safeLine = safe ? `<div class="tc-line"><span class="role-tag safe">SAFE</span>
        ${esc(lbl(safe, match || t))} <b>${appx(safe.safeOdds)}</b></div>`
        : `<div class="tc-line">No separate safe pick at 1.20 or higher.</div>`;
      return `
      <div class="track-card" data-open-track="${esc(t.matchKey)}">
        <div>
          <div class="tc-match">${esc(t.matchLabel)}</div>
          <div class="tc-meta">${SPORT_ICON[t.sport] || ""} ${esc(t.league)} · ${esc(t.kickoffLabel || t.date)}</div>
          <div class="tc-pair">
            <div class="tc-line"><span class="role-tag opt">OPTIMISTIC</span>
              ${opt ? `${esc(lbl(opt, match || t))} <b>${appx(optOdds)}</b>` : "No checked pick at 1.80 or higher."}</div>
            ${safeLine}
          </div>
          ${openMatch}
        </div>
        <div class="tc-right">
          <button class="tc-un" data-unstar="${esc(k)}" title="Remove">✕</button>
        </div>
      </div>`;
    }).join("");
  }

  /* ================================================ AI suggestions ===== */
  // Per-market recommendations for THIS match with the context aspect the
  // stats tab lacks: injuries, projected XIs, referee, weather and H2H feed
  // one structured AI answer (goals, corners, fouls, cards, tackles, …).
  const sugCache = new Map(); // match key -> { at, items }
  const SUG_MARKETS = Object.keys(ANALYSIS_MARKETS);
  const pendingSuggestions = new Map();
  const homeAnalysis = new Set();

  const homeRankingBusy = new Set();
  const homeRankingTried = new Set();
  const homeExpanded = new Set();
  const homeDesktop = window.matchMedia("(min-width: 1000px)");
  const homeContextChecks = new Set();
  const autoReviewed = new Set();
  let contextQueue = [];
  let rankingQueue = [];
  let contextWorkers = 0;
  let rankingWorker = false;
  let rankingObserver;

  function reviewFailure(result) {
    const reasons = { quota: "a provider rate limit", timeout: "a timeout", invalid: "an incomplete or unreadable provider reply", unavailable: "a provider connection error", cooldown: "all providers on cooldown" };
    const details = [...new Set(result?.issues || [])].map((code) => reasons[code]).filter(Boolean);
    return details.length ? `AI review incomplete: ${details.join(", ")}. Try again shortly.` : "AI review unavailable. Try again shortly.";
  }

  function reviewStatus(m, key = m.key) {
    return homeRankingBusy.has(m.key) || pendingSuggestions.has(key) ? "Reviewing with AI…"
      : sugCache.has(key) || homeRankingTried.has(key) ? (sugCache.get(key)?.message || "AI review unavailable") + " · model estimate only" : "AI review pending · model estimate only";
  }

  function pairReviewText(m, role, key = m.key) {
    const item = sugCache.get(key)?.items.find((p) => p.role === role && !p.local);
    return item ? `AI ${esc(item.verdict)} · ${esc(item.reason)}` : reviewStatus(m, key);
  }

  function refreshHomeReview(m) {
    const card = [...$("homeFeed").querySelectorAll(".mcard, tr[data-match-review]")].find((el) => (el.dataset.open || el.dataset.matchReview) === m.key);
    const panel = card?.querySelector("[data-home-top3]");
    if (!card) return;
    const marketPanel = card.querySelector(".home-card-market");
    if (marketPanel && hf.type) marketPanel.innerHTML = homeMarketPanel(m);
    if (!panel) return;
    panel.innerHTML = (homeDesktop.matches ? `<div class="picks-head">Top 3 suggestions</div>` : "") + homeTopThree(m);
    card.querySelectorAll("[data-pair-review]").forEach((el) => { el.innerHTML = pairReviewText(m, el.dataset.pairReview, homeReviewKey(m)); });
  }

  function scheduleHomeChecks(cards) {
    contextQueue = cards.filter((m) => m.sport === "football" && !getContext(m) && !homeContextChecks.has(m.key));
    while (contextWorkers < 3 && contextQueue.length) runContextWorker();
    rankingObserver?.disconnect();
    rankingQueue = [];
    if (!("IntersectionObserver" in window)) return;
    const matches = new Map(cards.map((m) => [m.key, m]));
    const observer = new IntersectionObserver((entries) => {
      if (observer !== rankingObserver) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const m = matches.get(entry.target.dataset.open || entry.target.dataset.matchReview);
        observer.unobserve(entry.target);
        if (m && !autoReviewed.has(homeReviewKey(m))) rankingQueue.push(m);
      }
      runRankingWorker();
    });
    rankingObserver = observer;
    $("homeFeed").querySelectorAll(".mcard, tr[data-match-review]").forEach((el) => observer.observe(el));
  }

  async function runContextWorker() {
    contextWorkers++;
    try {
      while (contextQueue.length) {
        const m = contextQueue.shift();
        if (getContext(m) || homeContextChecks.has(m.key)) continue;
        homeContextChecks.add(m.key);
        document.querySelectorAll("[data-context-receipt]").forEach((el) => {
          if (el.dataset.contextReceipt === m.key) el.textContent = "Checking match context…";
        });
        try { await loadContext(m); } finally { homeContextChecks.delete(m.key); }
      }
    } finally { contextWorkers--; }
  }

  async function runRankingWorker() {
    if (rankingWorker) return;
    rankingWorker = true;
    try {
      while (rankingQueue.length && $("view-home").classList.contains("on")) {
        const m = rankingQueue.shift();
        if (autoReviewed.has(homeReviewKey(m)) || homeRankingBusy.has(m.key)) continue;
        if (!homeReviewCandidates(m, hf.type).length && !pairFor(m, hf.type).safe && !pairFor(m, hf.type).opt) continue;
        const key = homeReviewKey(m);
        autoReviewed.add(key);
        homeRankingBusy.add(m.key);
        refreshHomeReview(m);
        try { await loadAiSuggestions(m, false, null, homeReviewOptions(m)); } finally {
          homeRankingBusy.delete(m.key); homeRankingTried.add(key); refreshHomeReview(m);
        }
      }
    } finally { rankingWorker = false; }
  }

  function homeTopThree(m) {
    const key = homeReviewKey(m);
    const reviewed = sugCache.get(key);
    const busy = homeRankingBusy.has(m.key);
    const items = (reviewed?.items || []).filter((p) => !p.role && !p.local && p.verdict === "BACK");
    const best = items.slice().sort((a,b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || b.pct - a.pct).slice(0, 3);
    return `${best.length ? `<ol class="home-top3-list">${best.map((p) => `<li><span>${esc(p.pick)}</span><small>${p.local ? "MODEL ONLY" : "AI reviewed"}${p.odds ? ` · ${appx(p.odds)}` : " · no odds estimate"}</small></li>`).join("")}</ol>` : `<div class="no-picks">${esc(reviewed?.complete ? "No picks backed by AI." : reviewStatus(m, key))}</div>`}
      ${contextNotice(m)}
      ${busy ? `<small role="status">AI review in progress…</small>` : reviewed?.message && best.length ? `<small role="status">${esc(reviewed.message)}</small>` : ""}
      ${(!reviewed?.complete && (homeReviewCandidates(m, hf.type).length || pairFor(m, hf.type).opt || pairFor(m, hf.type).safe)) ? `<button type="button" class="chip home-rank-button" data-home-rank="${esc(m.key)}" ${busy ? "disabled" : ""}>${busy ? "Reviewing…" : homeRankingTried.has(key) ? "Retry AI review" : "Review with AI"}</button>` : ""}`;
  }

  function homeCandidate(m) {
    if (m.sport !== "football") return sportSuggestion(m, hf.type, lineFilter);
    return lineOptions[hf.type] ? detailedSuggestion(m, hf.type, lineFilter)
      : localSuggestions(m).find((s) => s.market === hf.type);
  }

  function homeMarketPanel(m) {
    const market = hf.type;
    const model = homeCandidate(m);
    const exact = model && sugCache.get(JSON.stringify([m.key, market, model.pick]));
    const family = sugCache.get(homeReviewKey(m));
    const fresh = (entry) => entry && Date.now() - entry.at < 10 * 60e3;
    const item = [exact, family].filter(fresh).flatMap((entry) => entry.items)
      .find((s) => !s.local && s.market === market && s.pick === model?.pick) || model;
    const message = fresh(exact) ? exact.message : fresh(family) ? family.message : "";
    const busy = homeAnalysis.has(m.key);
    const noData = market === "first_half_corners" && m.sport === "football"
      ? "No first-half corner counts in the feed. Full-match corners do not support a first-half pick."
      : "No qualifying pick for this market. Priced lines below 1.20 are excluded.";
    return `<div class="pair-lane"><small>${esc(marketName(market))}${item ? (item.local ? " · MODEL ONLY" : ` · AI REVIEW · ${esc(item.verdict)}`) : ""}</small>
      ${item ? `<div><b>${esc(item.pick)}</b>${item.odds ? ` ${appx(item.odds)}` : ""}</div><div class="sug-reason">${esc(item.reason)}</div>` : `<div class="sug-reason">${esc(noData)}</div>`}
      ${item ? contextNotice(m) : ""}
      <div class="sug-reason" role="status">${busy ? "Reviewing this line. Another provider will be tried if needed." : item?.local ? esc(message || "") : ""}</div>
      ${model && item?.local ? `<button class="chip" data-home-analyze="${esc(m.key)}" ${busy ? "disabled" : ""}>${busy ? "Reviewing with AI…" : message ? "Retry AI review" : "Review with AI"}</button>` : ""}</div>`;
  }

  function buildSugPrompt(m, lines) {
    const ctx = getContext(m);
    const bits = [`Match: ${m.home.name} vs ${m.away.name} — ${m.league}, ${m.kickoffLabel} WAT.`];
    bits.push(...contextEvidence(ctx).map((fact, i) => `Context #${i + 1}: ${fact}`));
    if (m.home.form || m.away.form) bits.push(`Recent form: ${m.home.name} ${m.home.form || "unavailable"}; ${m.away.name} ${m.away.form || "unavailable"}.`);
    bits.push("Candidate lines (only assess these): " + lines.map((s, i) => `${s.id ?? i + 1}. ${s.market}: ${s.pick} — ${s.reason}`).join("; "));
    return `Assess these match picks using the evidence below. Do not invent data, odds, or new lines. `
      + `Treat hit rate as a baseline, not a verdict. Independently assess what the exact line measures. Wins and losses alone do not predict corners, fouls, or shots. A strong sample can be downgraded by contradictory matchup evidence; a weaker sample can be backed if relevant evidence outweighs it. Do not force a change or invent one.\n${bits.join(" ")}\n`
      + `Rank BACK options first; do not treat DOWNGRADE or AVOID as recommended; then review any remaining candidates. Return one entry per candidate, including both Optimistic and Safe lanes when provided. For each verdict, explain how a supplied fact affects this exact line, not just its hit rate. Set contextId to that fact number only if it materially supports or weakens the pick, otherwise use null. `
      + `Reply only JSON: {"suggestions":[{"id":1,"verdict":"BACK|DOWNGRADE|AVOID","contextId":null,"reason":"<max 28 words, explain the link to this line>"}]}`;
  }

  function localSuggestions(m) {
    if (m.sport !== "football") return Object.keys(SPORT_MARKETS[m.sport] || {}).map((market) => sportSuggestion(m, market, {})).filter(Boolean);
    const items = [];
    for (const market of SUG_MARKETS) {
      if (market === "btts") { const btts = detailedSuggestion(m, market); if (btts) items.push(btts); continue; }
      const candidates = [];
      if (market === "first_half_goals") {
        for (const t of [m.timing?.home, m.timing?.away]) {
          if (t?.games >= 5 && t.htOver05Pct > 0) candidates.push({
            market, label: "Match first-half goals — over 0.5", confidence: t.htOver05Pct,
            hits: Math.round(t.htOver05Pct * t.games / 100), games: t.games,
          });
        }
      } else if (market !== "first_half_corners") {
        const add = (e, side) => {
          if (pickMarket(e) !== market) return;
          if (market === "goals" && !/goals?|score|btts|clean sheet/i.test(e.label)) return;
          candidates.push({ ...e, label: lbl(e, m, side) });
        };
        for (const side of ["home", "away"]) {
          for (const e of m.metrics?.[side] || []) add(e, side);
        }
        for (const e of m.top3 || []) add(e);
      }
      const best = candidates.filter((p) => p.safeOdds == null || pricedSafe(p)).sort((a,b) => b.confidence - a.confidence)[0];
      if (!best) continue;
      items.push({ market, pick: best.label, local: true,
        verdict: best.confidence >= 75 ? "BACK" : best.confidence >= 60 ? "DOWNGRADE" : "AVOID",
        reason: `${best.hits}/${best.games} sampled matches · ${market === "first_half_goals" ? "hit rate" : "model"} ${best.confidence}%`,
        pct: best.confidence, odds: best.safeOdds });
    }
    return items;
  }

  function homeReviewOptions(m) {
    return hf.type ? { key: homeReviewKey(m), market: hf.type, candidates: homeReviewCandidates(m, hf.type) } : null;
  }
  async function loadAiSuggestions(m, force, selected, scope) {
    const requestKey = scope?.key || (selected ? JSON.stringify([m.key, selected.market, selected.pick]) : m.key);
    const hit = sugCache.get(requestKey);
    if (!force && hit?.complete && Date.now() - hit.at < 10 * 60e3) return hit.items;
    if (pendingSuggestions.has(requestKey)) return pendingSuggestions.get(requestKey);
    const promise = (async () => {
      const pair = selected ? null : pairFor(m, scope?.market);
      const candidates = selected ? [selected] : [...(scope?.candidates || localSuggestions(m)), ...[["opt", pair.opt], ["safe", pair.safe]].flatMap(([role, p]) => p ? [{
        role, market: role === "opt" ? "Optimistic lane" : "Safe lane", pick: lbl(p, m), local: true,
        pct: p.confidence, odds: role === "opt" ? pair.optOdds : p.safeOdds,
        reason: `${p.hits ?? "—"}/${p.games ?? "—"} sampled matches · ${p.confidence}% model estimate`,
      }] : [])];
      if (!candidates.length) return [];
      const reviews = new Map();
      if (hit && Date.now() - hit.at < 10 * 60e3) hit.items.forEach((item, i) => {
        if (!item.local && candidates[i]?.pick === item.pick) reviews.set(candidates.findIndex((p) => p.pick.trim().toLowerCase() === item.pick.trim().toLowerCase()) + 1, item);
      });
      const keyOf = (pick) => pick.pick.trim().toLowerCase();
      const ids = new Map();
      candidates.forEach((pick, i) => { if (!ids.has(keyOf(pick))) ids.set(keyOf(pick), i + 1); });
      const idFor = (pick) => ids.get(keyOf(pick));
      const remaining = () => candidates.flatMap((pick, i) => idFor(pick) === i + 1 && !reviews.has(i + 1) ? [{ ...pick, id: i + 1 }] : []);
      let result;
      try {
        await loadContext(m);
        if (remaining().length) result = await AI.fanout(() => buildSugPrompt(m, remaining()), 1, () => null, (parsed) => {
          for (const review of parsed?.suggestions || []) {
            if (candidates[review.id - 1] && idFor(candidates[review.id - 1]) === review.id && review.reason.trim() && !reviews.has(review.id)) {
              reviews.set(review.id, { ...review, rank: reviews.size });
            }
          }
          return reviews.size === ids.size;
        });
      } catch { /* explicit unavailable state for any remaining lines */ }
      const items = candidates.map((s) => {
        const review = reviews.get(idFor(s));
        return review ? { ...s, local: false, rank: review.rank, contextId: review.contextId, rawReason: review.rawReason || review.reason, reason: (review.rawReason || review.reason) + (contextEvidence(getContext(m))[review.contextId - 1] ? ` · Context cited: ${contextEvidence(getContext(m))[review.contextId - 1]}` : " · No decisive context cited"), verdict: review.verdict } : s;
      });
      sugCache.set(requestKey, { at: Date.now(), items, complete: reviews.size === ids.size,
        message: reviews.size === ids.size ? "" : reviewFailure(result) });
      return items;
    })();
    pendingSuggestions.set(requestKey, promise);
    try { return await promise; } finally { pendingSuggestions.delete(requestKey); }
  }

  function rankedSuggestions(items, loading = false) {
    const ranked = (items || []).filter((p) => !p.role && !p.local && p.verdict === "BACK").sort((a,b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || b.pct - a.pct).slice(0, 3);
    if (!ranked.length) return `<p class="ot-note">${loading ? "Reviewing with AI…" : "No picks backed by AI."}</p>`;
    return `${loading ? `<p class="ot-note">Checking AI providers…</p>` : ""}
      <ol class="ai-ranking">${ranked.map((s) => `<li class="sug-card"><strong>${esc(s.pick)}</strong>
      ${s.odds ? `<b>${appx(s.odds)}</b>` : ""}<div class="sug-reason">${s.local ? "Model only" : `AI reviewed · ${esc(s.verdict)}`} · ${esc(s.reason)}</div></li>`).join("")}</ol>`;
  }

  function renderAiSuggestions() {
    const m = current;
    const box = $("ot-aisug");
    if (!box || !m) return;
    const paint = (items, loading) => {
      if (!current || current.key !== m.key) return;
      const rows = (items || []).filter((p) => !p.role && !p.local)
        .sort((a, b) => SUG_MARKETS.indexOf(a.market) - SUG_MARKETS.indexOf(b.market))
        .map((s) => `
        <div class="sug-card">
          <div class="sug-top">
            <span class="sug-market">${esc(marketName(s.market) || s.market)}</span>
            <span class="verdict ${s.verdict}">${s.local ? "MODEL ONLY" : s.verdict}</span>
          </div>
          <div class="sug-pick">${esc(s.pick)}${s.odds ? ` <b>${appx(s.odds)}</b>` : ""}${s.pct != null ? ` <span class="sug-pct">${s.pct}%</span>` : ""}</div>
          <div class="sug-reason">${esc(s.reason)}</div>
        </div>`).join("");
      box.innerHTML = `
        <div class="ot-section">
          <h4>Optimistic and Safe picks</h4>
          ${outlookPair(m)}
          <h4>Top 3 suggested options</h4>
          ${rankedSuggestions(items || localSuggestions(m), loading)}
          <h4>AI suggestions by market</h4>
          <div class="ot-note">Only completed AI reviews appear here.</div>
          ${contextNotice(m)}
          ${loading
            ? `<div class="ai-thinking"><span class="spin"></span> Asking the models for per-market calls…</div>`
            : rows ? `<div class="sug-grid">${rows}</div>` : `<div class="ot-note">No market suggestions available yet.</div>`}
        </div>`;
    };
    const cached = sugCache.get(m.key);
    if (cached?.complete && Date.now() - cached.at < 10 * 60e3) { paint(cached.items, false); return; }
    paint(null, true);
    loadAiSuggestions(m).then((items) => {
      if (current && current.key === m.key) paint(items, false);
    });
  }

  /* ================================================== live context ===== */
  // Everything the stat model cannot see: injuries, likely lineups, referee,
  // weather, head-to-head. Fetched from ESPN's summary API (keyless, open
  // CORS) the moment a match is opened, with Open-Meteo as the weather
  // fallback — so a Thursday evening Europa League card is analysed with
  // tonight's reality, not last night's numbers.
  const ctxPending = new Map();
  const ctxMem = new Map();          // matchKey -> {at, ctx}

  async function fetchJSON(url, ms = 8000) {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), ms);
    try {
      const r = await fetch(url, { signal: c.signal });
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
    finally { clearTimeout(t); }
  }

  function summaryLineups(j) {
    const teams = new Map();
    for (const [groups, roster] of [[j?.boxscore?.startingLineups, false], [j?.rosters, true]]) {
      for (const t of Array.isArray(groups) ? groups : []) {
        const entries = roster ? (t.roster || []).filter((p) => p.starter === true)
          : t.starters || t.athletes || [];
        const players = entries.map((a) => a.athlete?.displayName || a.athlete?.fullName || a.displayName || a.fullName).filter(Boolean);
        const team = t.team?.displayName || t.team?.name || "";
        const id = t.team?.id == null ? null : String(t.team.id);
        if (players.length && (id || team)) teams.set(id || team, { id, team, players, formation: t.formation });
      }
    }
    return [...teams.values()];
  }

  function espnRecentResults(j, m) {
    const groups = Array.isArray(j?.lastFiveGames) ? j.lastFiveGames : [];
    return groups.flatMap((g) => {
      const id = String(g?.team?.id || "");
      const team = g?.team?.displayName;
      if (!id || !team || !Array.isArray(g.events)) return [];
      const events = g.events.flatMap((e) => {
        const time = Date.parse(e.gameDate);
        const home = String(e.homeTeamId) === id;
        if ((!home && String(e.awayTeamId) !== id) || !Number.isFinite(time) || time >= m.ts * 1000 || !/^[WDL]$/.test(e.gameResult)) return [];
        const gf = home ? e.homeTeamScore : e.awayTeamScore;
        const ga = home ? e.awayTeamScore : e.homeTeamScore;
        if (!/^\d+$/.test(String(gf)) || !/^\d+$/.test(String(ga)) || !e.opponent?.displayName) return [];
        return [{ id: e.id, time, opponent: e.opponent.displayName, home, gf: +gf, ga: +ga, league: e.leagueName || "" }];
      }).sort((a,b) => b.time - a.time).slice(0, 5);
      return events.length ? [{ id, team, events }] : [];
    });
  }

  function contextEvidence(ctx) {
    if (!ctx) return [];
    const evidence = [];
    for (const r of ctx.results || []) evidence.push(`ESPN recent results — ${r.team}: ${r.events.map((e) =>
      `${new Date(e.time).toISOString().slice(0, 10)} ${e.gf}-${e.ga} ${e.home ? "vs" : "at"} ${e.opponent}${e.league ? ` (${e.league})` : ""}`).join("; ")}.`);
    for (const i of ctx.injuries) evidence.push(`Reported absence: ${i.name} ${i.team || ""} ${i.status || ""}.`);
    for (const t of ctx.lineup || []) evidence.push(`Published lineup — ${t.team}: ${t.players.slice(0, 11).join(", ")}.`);
    for (const r of [ctx.recent?.home, ctx.recent?.away].filter(Boolean)) evidence.push(`Historical lineup projection (not confirmed) — ${r.team}: ${r.topFormation?.[0] || "formation unknown"}; ${r.all.slice(0, 11).map((p) => p.name).join(", ")}.`);
    for (const o of ctx.officials) evidence.push(`Official: ${o.name}${o.role ? ` (${o.role})` : ""}.`);
    if (ctx.weather) evidence.push(`Weather: ${ctx.weather.temp != null ? `${ctx.weather.temp}°C ` : ""}${ctx.weather.desc || ""}.`);
    for (const g of ctx.h2h) evidence.push(`Previous meeting: ${g.hn} ${g.hs}-${g.as} ${g.an}.`);
    return evidence;
  }

  function parseSummaryContext(j, m) {
    const ctx = { injuries: [], officials: [], lineup: null, weather: null, h2h: [], results: espnRecentResults(j, m) };
    // injuries: [{athlete:{displayName,position}, status, team:{displayName}}] —
    // ESPN has shipped a few shapes, take whatever looks like a person
    const injuryGroups = [j?.injuries, j?.header?.injuries].find((v) => Array.isArray(v) && v.length) || [];
    const injuryRows = injuryGroups.flatMap((g) => Array.isArray(g.injuries)
      ? g.injuries.map((it) => ({ ...it, team: it.team || g.team })) : [g]);
    for (const it of injuryRows) {
      const a = it.athlete || it.player || {};
      const name = a.displayName || a.fullName || it.displayName || it.name;
      if (!name) continue;
      ctx.injuries.push({
        name,
        status: String(it.status || it.type || it.condition || ""),
        team: (it.team && (it.team.displayName || it.team.name)) || "",
        pos: (a.position && (a.position.abbreviation || a.position)) || "",
      });
    }
    const officials = [j?.gameInfo?.officials, j?.header?.competitions?.[0]?.officials, j?.officials].find((v) => Array.isArray(v) && v.length) || [];
    for (const o of officials) {
      const name = o.displayName || o.fullName || o.name;
      if (!name) continue;
      ctx.officials.push({
        name,
        role: (o.position && (o.position.displayName || o.position)) || o.role || "",
      });
    }
    const w = j?.gameInfo?.weather || j?.header?.weather || null;
    if (w) {
      const temp = w.temp?.celsius ?? (typeof w.temp?.fahrenheit === "number"
        ? (w.temp.fahrenheit - 32) * 5 / 9 : w.temperature ?? w.temp);
      const desc = w.description || w.shortDescription || w.type || "";
      if (temp != null || desc) {
        ctx.weather = { temp: typeof temp === "number" ? Math.round(temp) : null, desc: String(desc) };
      }
    }
    const lineups = summaryLineups(j);
    ctx.lineup = lineups.length ? lineups : null;
    // head-to-head: ESPN summary carries the previous meetings
    for (const g of [j?.headtohead, j?.headToHead].find(Array.isArray) || []) {
      if (!Array.isArray(ctx.h2h) || ctx.h2h.length >= 5) break;
      const ht = g.homeTeam || g.home || {};
      const at = g.awayTeam || g.away || {};
      const hn = ht.displayName || ht.name;
      const an = at.displayName || at.name;
      const hs = ht.score ?? g.homeScore ?? g.hs;
      const as = at.score ?? g.awayScore ?? g.as;
      if (hn && an && hs != null && as != null) {
        ctx.h2h.push({ date: String(g.date || "").slice(0, 10), hn, an, hs: +hs, as: +as });
      }
    }
    ctx.teamIds = teamIdsFrom(j);
    return ctx;
  }

  async function weatherFor(venue, ts) {
    const g = await fetchJSON(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(venue)}&count=1&language=en`, 6000);
    const loc = g?.results?.[0];
    if (!loc) return null;
    const kick = new Date(ts * 1000);
    const date = kick.toISOString().slice(0, 10);
    const f = await fetchJSON(
      `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}`
      + `&hourly=temperature_2m,precipitation_probability&start_date=${date}&end_date=${date}&timezone=UTC`, 6000);
    const hours = f?.hourly?.time;
    if (!hours) return null;
    const idx = hours.indexOf(kick.toISOString().slice(0, 13) + ":00");
    if (idx < 0 || !Number.isFinite(f.hourly.temperature_2m?.[idx])) return null;
    return {
      temp: Math.round(f.hourly.temperature_2m[idx]),
      desc: `${f.hourly.precipitation_probability?.[idx] ?? 0}% precip`,
    };
  }

  // ---- projected lineups: official XIs publish ~30 min before kickoff, so
  // for anything earlier the honest projection is how the team actually
  // lined up in its last N matches (formation + habitual starters).
  const formCache = new Map(); // finished event id -> summary (immutable after FT)

  async function fetchSummaryEvent(key, id) {
    if (formCache.has(id)) return formCache.get(id);
    const d = await fetchJSON(
      `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${key}/summary?event=${id}`);
    if (d) formCache.set(id, d);
    return d;
  }

  function teamIdsFrom(sum) {
    const comp = (sum?.header?.competitions || [])[0];
    const out = { home: null, away: null };
    for (const c of comp?.competitors || []) {
      if (!c?.team?.id) continue;
      if (c.homeAway === "home") out.home = String(c.team.id);
      else if (c.homeAway === "away") out.away = String(c.team.id);
    }
    if (!out.home || !out.away) {
      const two = (comp?.competitors || []).filter((c) => c?.team?.id).slice(0, 2);
      if (two.length === 2) { out.home = String(two[0].team.id); out.away = String(two[1].team.id); }
    }
    return out;
  }

  async function recentGames(key, teamId, excludeId, n = 5, known = []) {
    let evs = known.filter((e) => e.id).map((e) => ({ id: e.id, date: new Date(e.time).toISOString() }));
    if (!evs.length) {
    const season = new Date().getFullYear();
    let s = await fetchJSON(
      `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${key}/teams/${teamId}/schedule?season=${season}`);
    if (!s?.events?.some((e) => e.status?.type?.completed || e.status?.type?.state === "post")) {
      const fallback = await fetchJSON(
        `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${key}/teams/${teamId}/schedule`);
      if (fallback?.events?.length) s = fallback;
    }
    if (!s) return [];
    evs = (s.events || []).filter((e) => {
      const st = e?.status?.type || e?.competitions?.[0]?.status?.type;
      const done = st?.state === "post" || st?.completed === true;
      return e?.id && String(e.id) !== String(excludeId) && done;
    });
    }
    evs.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    const games = await Promise.all(evs.slice(0, n).map(async (e) => {
      const sum = await fetchSummaryEvent(key, e.id);
      if (!sum) return null;
      const box = sum.boxscore || {};
      const lineup = summaryLineups(sum).find((l) => l.id === String(teamId));
      const starters = lineup?.players || [];
      let formation = typeof lineup?.formation === "string" ? lineup.formation : null;
      const bt = (box.teams || []).find((t) => String(t?.team?.id) === String(teamId));
      const f = bt?.formation;
      if (typeof f === "string" && f) formation = f;
      else if (f && typeof f === "object") formation = f.name || f.formation || null;
      const comp = (sum.header?.competitions || [])[0] || {};
      const me = (comp.competitors || []).find(
        (c) => String(c?.team?.id) === String(teamId));
      const opp = (comp.competitors || []).find(
        (c) => String(c?.team?.id) !== String(teamId));
      if (!formation) {
        const fm = comp.formations;
        const rec = Array.isArray(fm)
          ? fm.find((x) => String(x?.team?.id) === String(teamId)
              || x?.homeAway === me?.homeAway)
          : fm && (fm[me?.homeAway] || (me?.homeAway === "home" ? fm.home : fm.away));
        formation = typeof rec === "string" ? rec
          : rec?.formation?.name || rec?.formation || rec?.name || null;
      }
      return {
        id: e.id, date: e.date, starters, formation,
        opp: opp?.team?.displayName || null,
        gf: me?.score ?? null, ga: opp?.score ?? null,
      };
    }));
    return games.filter(Boolean);
  }

  function aggregateXI(games) {
    games = games.filter((g) => g.starters.length || g.formation);
    if (!games.length) return null;
    const n = games.length;
    const starts = new Map();
    for (const g of games) {
      for (const p of g.starters) starts.set(p, (starts.get(p) || 0) + 1);
    }
    const all = [...starts.entries()].map(([name, c]) => ({ name, c }))
      .sort((a, b) => b.c - a.c);
    const freq = Math.max(2, Math.ceil(n * 0.6));
    const formations = {};
    for (const g of games) {
      if (g.formation) formations[g.formation] = (formations[g.formation] || 0) + 1;
    }
    const topFormation = Object.entries(formations).sort((a, b) => b[1] - a[1])[0] || null;
    return {
      n, all, usual: all.filter((p) => p.c >= freq), freq,
      formations, topFormation,
    };
  }

  async function loadContext(m, force = false) {
    if (!m || m.sport !== "football") return null;
    const hit = ctxMem.get(m.key);
    if (!force && hit && Date.now() - hit.at < 10 * 60e3) return hit.ctx;
    if (ctxPending.has(m.key)) return ctxPending.get(m.key);
    const promise = fetchMatchContext(m).catch(() => parseSummaryContext(null, m));
    ctxPending.set(m.key, promise);
    try {
      const ctx = await promise;
      ctxMem.set(m.key, { at: Date.now(), ctx });
      return ctx;
    } finally {
      ctxPending.delete(m.key);
      document.querySelectorAll("[data-context-receipt]").forEach((el) => {
        if (el.dataset.contextReceipt === m.key) el.textContent = contextCoverage(m);
      });
    }
  }

  async function fetchMatchContext(m) {
    const evId = String(m.key).replace(/^espn-/, "");
    const keys = [...new Set([m.raw?.espnKey, ...(LEAGUE_KEYS[m.league] || []), "all"].filter(Boolean))];
    const lookup = (k) => fetchJSON(`https://site.web.api.espn.com/apis/site/v2/sports/soccer/${k}/summary?event=${evId}`, 4500);
    let sum = await lookup(keys[0]);
    const usable = (j) => j?.header?.competitions?.length || j?.boxscore?.teams?.length || j?.rosters?.length || j?.lastFiveGames?.length;
    let usedKey = keys[0];
    if (!usable(sum) && keys.length > 1) {
      const options = await Promise.all(keys.slice(1).map(async (key) => [key, await lookup(key)]));
      [usedKey, sum] = options.find(([, j]) => usable(j)) || [];
    }
    if (!usable(sum)) sum = await fetchJSON(`https://site.api.espn.com/apis/site/v2/sports/soccer/${keys[0]}/summary?event=${evId}`, 4500);
    const ctx = parseSummaryContext(usable(sum) ? sum : null, m);
    ctx.summaryAvailable = Boolean(usable(sum));
    if (!ctx.officials.length && Array.isArray(m.raw?.officials)) ctx.officials = m.raw.officials;
    const city = sum?.gameInfo?.venue?.address?.city || m.raw?.venueCity;
    const weather = !ctx.weather && city ? weatherFor(city, m.ts) : Promise.resolve(ctx.weather);
    const ids = { home: ctx.teamIds.home || m.raw?.home?.espnId, away: ctx.teamIds.away || m.raw?.away?.espnId };
    const scheduleKey = usedKey || keys[0];
    const projection = async (side) => {
      const id = ids[side];
      if (!id || ctx.lineup?.some((t) => t.id === String(id))) return null;
      const known = ctx.results.find((r) => r.id === String(id))?.events || [];
      const result = aggregateXI(await recentGames(scheduleKey, id, evId, 3, known));
      return result ? { ...result, team: m[side].name } : null;
    };
    const [home, away, conditions] = await Promise.all([
      projection("home").catch(() => null), projection("away").catch(() => null), weather.catch(() => null),
    ]);
    if (home || away) ctx.recent = { home, away };
    ctx.weather = conditions;
    return ctx;
  }

  function getContext(m) {
    return (ctxMem.get(m.key) || {}).ctx || null;
  }

  function contextCoverage(m) {
    const ctx = getContext(m);
    const inputs = [ctx?.results?.length && "ESPN recent results", ctx?.lineup?.length && "lineups", ctx?.recent && "projected lineups",
      ctx?.officials?.length && "officials", ctx?.injuries?.length && "injury reports", ctx?.h2h?.length && "head-to-head", ctx?.weather && "weather"].filter(Boolean);
    if (inputs.length) return `Context received: ${inputs.join(", ")}.`;
    if (m.sport === "football" && ctxPending.has(m.key)) return "Checking match context…";
    if (m.sport === "football" && !ctxMem.has(m.key)) return "Context not checked yet.";
    return "NO CONTEXT DATA RECEIVED";
  }

  function contextNotice(m) {
    return `<div class="context-receipt" data-context-receipt="${esc(m.key)}" aria-live="polite">${esc(contextCoverage(m))}</div>`;
  }

  function h2hSummary(ctx, m) {
    if (!ctx?.h2h?.length) return "";
    let w = 0, d = 0, l = 0;
    for (const g of ctx.h2h) {
      const mine = g.hn === m.home.name ? g.hs : g.as;
      const opp = g.hn === m.home.name ? g.as : g.hs;
      if (mine > opp) w++; else if (mine === opp) d++; else l++;
    }
    return `${m.home.name}: ${w}W ${d}D ${l}L in the last ${ctx.h2h.length} meetings`;
  }

  function renderContext(ctx) {
    const el = $("ctxBody");
    if (!el) return;
    if (!ctx) {
      el.innerHTML = `<div class="ot-note">Live context unavailable for this fixture
        (source blocked or nothing published yet). The AI still analyses the stats.</div>`;
      return;
    }
    const cards = [];
    if (ctx.results?.length) cards.push(`<div class="ctx-card"><h5>ESPN recent results</h5>${ctx.results.map((r) => `<div class="line"><b>${esc(r.team)}</b> · ${r.events.map((e) => esc(`${e.gf}-${e.ga} ${e.home ? "vs" : "at"} ${e.opponent}`)).join("; ")}</div>`).join("")}</div>`);
    if (!ctx.summaryAvailable) cards.push(`<div class="ot-note">The ESPN match summary could not be loaded. Any weather shown comes from a separate source.</div>`);
    if (ctx.injuries.length) {
      const byTeam = new Map();
      for (const i of ctx.injuries) {
        const t = i.team || "?";
        if (!byTeam.has(t)) byTeam.set(t, []);
        byTeam.get(t).push(`<b>${esc(i.name)}</b>${i.pos ? ` <span style="color:var(--dim)">${esc(i.pos)}</span>` : ""} <span class="inj-st">${esc(i.status || "flagged")}</span>`);
      }
      cards.push(`<div class="ctx-card"><h5>🏥 Injuries &amp; absences</h5>
        ${[...byTeam].map(([t, list]) => `<div class="line"><b>${esc(t)}</b><br>${list.join("<br>")}</div>`).join("")}</div>`);
    } else {
      cards.push(`<div class="ctx-card"><h5>🏥 Injuries &amp; absences</h5>
        <div class="line">No injury reports in the source; player availability is unconfirmed.</div></div>`);
    }
    if (ctx.lineup?.length) {
      cards.push(`<div class="ctx-card"><h5>📋 Lineups</h5>
        ${ctx.lineup.map((t) => `<div class="line"><b>${esc(t.team)}</b> — ${t.players.length} listed<br>
          <span style="color:var(--dim)">${esc(t.players.slice(0, 11).join(", "))}</span></div>`).join("")}</div>`);
    } else if (ctx.recent) {
      const n = Math.max(ctx.recent.home?.n || 0, ctx.recent.away?.n || 0);
      const side = (r, teamName) => {
        if (!r) return `<div class="line"><b>${esc(teamName)}</b> — no recent lineup data</div>`;
        const fm = r.topFormation
          ? `${esc(r.topFormation[0])} in ${r.topFormation[1]}/${r.n}` : "formation varies";
        const pick = (r.usual.length ? r.usual : r.all.slice(0, 11)).slice(0, 9);
        return `<div class="line"><b>${esc(teamName)}</b> · ${fm}<br>
          <span style="color:var(--dim)">Started ${r.freq}+ of last ${r.n}: ${pick.map((p) => `${esc(p.name)} (${p.c}/${r.n})`).join(", ")}</span></div>`;
      };
      cards.push(`<div class="ctx-card"><h5>🧩 Projected lineups — last ${n} matches</h5>
        ${side(ctx.recent.home, current?.home?.name || "Home")}
        ${side(ctx.recent.away, current?.away?.name || "Away")}
        <div class="line" style="color:var(--dim)">Official XIs publish ~30 min before kickoff — this is how they actually lined up recently.</div></div>`);
    }
    if (ctx.officials.length) {
      cards.push(`<div class="ctx-card"><h5>⚖️ Officials</h5>
        ${ctx.officials.map((o) => `<div class="line"><b>${esc(o.name)}</b>${o.role ? ` · ${esc(o.role)}` : ""}</div>`).join("")}</div>`);
    }
    if (ctx.weather) {
      cards.push(`<div class="ctx-card"><h5>🌤 Weather</h5>
        <div class="line"><b>${ctx.weather.temp != null ? `${ctx.weather.temp}°C` : "—"}</b>
        ${ctx.weather.desc ? ` · ${esc(ctx.weather.desc)}` : ""}<br>
        <span style="color:var(--dim)">${esc(current?.venue || "")}</span></div></div>`);
    }
    if (ctx.h2h?.length) {
      cards.push(`<div class="ctx-card"><h5>📜 Head-to-head</h5>
        <div class="line"><b>${esc(h2hSummary(ctx, current))}</b></div>
        ${ctx.h2h.map((g) => `<div class="line h2h-row">${esc(g.date)} · ${esc(g.hn)} <b>${g.hs}–${g.as}</b> ${esc(g.an)}</div>`).join("")}</div>`);
    }
    el.innerHTML = `<div class="ctx-grid">${cards.join("")}</div>`;
  }


  function withTimeout(ms) {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), ms);
    return { signal: c.signal, done: () => clearTimeout(t) };
  }

  function quotaErr() { const e = new Error("quota"); e.quota = true; return e; }

  async function pollinations(prompt, model, timeout = 8500) {
    const t = withTimeout(timeout);
    const looksHtml = (s) => /^<!doctype|^<html/i.test(String(s || "").slice(0, 64));
    // pollinations grades anonymous traffic by referrer — the full site URL
    // gets treated as a real origin (a bare token gets the harshest bucket)
    const REF = "https://hotstreaks.ymlux.shop";
    try {
      // preferred: POST (prompt in the body — no URL length limits)
      let r = null;
      try {
        r = await fetch("https://text.pollinations.ai/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: prompt }],
            private: true,
            referrer: REF,
          }),
          signal: t.signal,
        });
      } catch { r = null; }
      if (r && r.ok) {
        let text = "";
        try {
          const ct = r.headers.get("content-type") || "";
          text = ct.includes("json")
            ? ((await r.json())?.choices?.[0]?.message?.content || "").trim()
            : (await r.text()).trim();
        } catch { text = ""; }
        if (text && !looksHtml(text)) return text;
      } else if (r && r.status === 429) {
        throw quotaErr();
      }
      // fallback: classic keyless GET with the prompt in the URL
      const url = `https://text.pollinations.ai/${encodeURIComponent(prompt)}`
        + `?model=${encodeURIComponent(model)}&referrer=${encodeURIComponent(REF)}`;
      const r2 = await fetch(url, { signal: t.signal });
      if (r2.status === 429) throw quotaErr();
      if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
      const text2 = (await r2.text()).trim();
      if (!text2 || looksHtml(text2)) throw new Error("bad payload");
      return text2;
    } finally { t.done(); }
  }

  async function gemini(prompt, key, timeout = 8500) {
    const t = withTimeout(timeout);
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 400, temperature: 0.4 },
          }),
          signal: t.signal,
        });
      if (r.status === 429) throw quotaErr();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const text = (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
      if (!text) throw new Error("empty response");
      return text;
    } finally { t.done(); }
  }

  async function openaiCompat(prompt, url, key, model, timeout = 8500) {
    const t = withTimeout(timeout);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
          temperature: 0.4,
          max_tokens: 400,
        }),
        signal: t.signal,
      });
      if (r.status === 429) throw quotaErr();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const text = (j?.choices?.[0]?.message?.content || "").trim();
      if (!text) throw new Error("empty response");
      return text;
    } finally { t.done(); }
  }

  const AI = {
    cd: (() => { try { return JSON.parse(localStorage.getItem("hs_ai_cd") || "{}"); } catch { return {}; } })(),

    keys() {
      try { return JSON.parse(localStorage.getItem("hs_ai_keys") || "{}"); } catch { return {}; }
    },
    saveKeys(k) { localStorage.setItem("hs_ai_keys", JSON.stringify(k)); },

    isCooled(id) { return (this.cd[id] || 0) > Date.now(); },
    cool(id, ms) {
      this.cd[id] = Date.now() + ms;
      try { localStorage.setItem("hs_ai_cd", JSON.stringify(this.cd)); } catch { /* full */ }
    },

    // every AI the browser can reach: keyless first, keyed extras when the
    // user adds them. Order is the failover order.
    providers() {
      const k = this.keys();
      // Keyless pool = the models pollinations ACTUALLY serves to anonymous
      // traffic today (live /models: openai-fast + its aliases — mistral/
      // llama/qwen were retired and 400 instantly, which is why every visit
      // used to land on the local fallback).
      const list = [
        { id: "poll:openai-fast", name: "GPT Luna · free", call: (p, ms) => pollinations(p, "openai-fast", ms) },
        { id: "poll:openai", name: "OpenAI · free", call: (p, ms) => pollinations(p, "openai", ms) },
        { id: "poll:gptoss", name: "GPT-OSS · free", call: (p, ms) => pollinations(p, "gpt-oss-20b", ms) },
        { id: "poll:ovh", name: "OVH reasoning · free", call: (p, ms) => pollinations(p, "ovh-reasoning", ms) },
      ];
      if (k.gemini) list.push({ id: "gemini", name: "Google Gemini", call: (p, ms) => gemini(p, k.gemini, ms) });
      if (k.groq) list.push({ id: "groq", name: "Groq", call: (p, ms) => openaiCompat(p, "https://api.groq.com/openai/v1/chat/completions", k.groq, "llama-3.3-70b-versatile", ms) });
      if (k.openrouter) list.push({ id: "openrouter", name: "OpenRouter", call: (p, ms) => openaiCompat(p, "https://openrouter.ai/api/v1/chat/completions", k.openrouter, "meta-llama/llama-3.3-70b-instruct:free", ms) });
      return list;
    },

    // Fan out to up to `want` distinct providers. A provider that errors or
    // hits its quota is cooled down (skipped for 15 min) and the wave refills
    // from the rest of the chain — the caller always gets an answer.
    async analyze(m, want = 3) {
      return this.fanout(buildPrompt(m), want, () => localAnalysis(m));
    },

    // generic sequential fan-out over the provider chain — shared by the
    // match analysis and the per-market AI suggestions panel
    async fanout(prompt, want = 3, localFallback, accept = () => true) {
      const pool = this.providers().filter((p) => !this.isCooled(p.id))
        .sort((a,b) => Number(a.id.startsWith("poll:")) - Number(b.id.startsWith("poll:")));
      const results = [];
      const used = [];
      const failed = [];
      const issues = pool.length ? [] : ["cooldown"];
      const deadline = Date.now() + 45000;
      for (const p of pool) {
        const remaining = deadline - Date.now();
        if (results.length >= want) break;
        if (remaining <= 0) { issues.push("timeout"); break; }
        try {
          const text = await p.call(typeof prompt === "function" ? prompt() : prompt, Math.min(8500, remaining));
          const parsed = text ? parseAIJson(text) : null;
          if (parsed && accept(parsed)) {
            results.push({ provider: p.name, parsed });
            used.push(p.name);
          } else { failed.push(p.name); issues.push("invalid"); }
        } catch (e) {
          if (e?.quota) this.cool(p.id, 2 * 60e3);
          issues.push(e?.quota ? "quota" : ["AbortError", "TimeoutError"].includes(e?.name) ? "timeout" : "unavailable");
          failed.push(p.name);
        }
      }
      if (!results.length) {
        return { local: true,
                 results: [{ provider: "Local fallback", parsed: localFallback ? localFallback() : null }],
                 used: [], failed, issues };
      }
      return { local: false, results, used, failed, issues };
    },
  };

  function buildPrompt(m) {
    const picks = eligibleAnalysisPicks(m);
    const lines = picks.map((p, i) =>
      `${i + 1}. ${lbl(p, m)} — ${p.confidence}%`
      + `${p.hits != null ? ` (${p.hits}/${p.games} last games)` : ""}, estimated odds ${appx(p.safeOdds)}`);
    const bits = [
      `Match: ${m.home.name} vs ${m.away.name} — ${m.league}, ${m.kickoffLabel} WAT.`,
    ];
    if (m.form?.home?.gfPer != null) {
      bits.push(`Last-10 goals per game: ${m.home.name} ${m.form.home.gfPer}, ${m.away.name} ${m.form.away.gfPer}; `
        + `conceded ${m.form.home.gaPer} vs ${m.form.away.gaPer}.`);
    }
    if (m.home.form || m.away.form) {
      bits.push(`Form (last 5): ${m.home.name} ${m.home.form || "n/a"}, ${m.away.name} ${m.away.form || "n/a"}.`);
    }
    if (m.timing?.home?.games) {
      bits.push(`First-half goal rate: ${m.home.name} ${m.timing.home.htOver05Pct}%, `
        + `${m.away.name} ${m.timing.away.htOver05Pct}%.`);
    }
    const evidence = contextEvidence(getContext(m));
    const ctxBlock = evidence.length ? `\nExternal match context (ESPN / weather):\n${evidence.join("\n")}\n` : "\nNO CONTEXT DATA RECEIVED.\n";
    return `You are a careful sports betting analyst. Copy exact pick labels, including named teams or Match scope, and keep total shots distinct from shots on target. Do not invent or quote odds beyond the supplied candidates, and do not suggest lines below 1.20. Use the supplied context; if an item is unpublished, do not invent it or repeat missing fields as reasons. Use matchup evidence where it applies to the exact line. Treat hit rate and form as baselines, not verdict rules. Explain why relevant context strengthens or weakens a pick, or say no decisive context was found. `
      + `${bits.join(" ")}\n`
      + `Model top picks from historical hit rates:\n${lines.join("\n")}\n`
      + ctxBlock
      + `Judge each pick against the context: injuries that break a run, a stubborn opponent `
      + `defence, referee cards, weather, lineups. Verdicts: BACK (context supports it), `
      + `DOWNGRADE (weaker than the stats suggest), AVOID (context likely breaks it).\n`
      + `Reply with ONLY minified JSON, no prose or code fences: `
      + `{"verdicts":[{"pick":"<exact label from the list>","verdict":"BACK|DOWNGRADE|AVOID","reason":"<max 18 words>"}],`
      + `"score":"<home>-<away>","summary":"<max 45 words: how the context changes the overall picture>"}`;
  }

  function parseAIJson(text) {
    const s = String(text || "");
    const i = s.indexOf("{");
    const j = s.lastIndexOf("}");
    if (i >= 0 && j > i) {
      try {
        const o = JSON.parse(s.slice(i, j + 1));
        if (o && typeof o === "object") {
          const verdicts = Array.isArray(o.verdicts)
            ? o.verdicts.filter((v) => v && typeof v.pick === "string").map((v) => ({
                pick: v.pick,
                verdict: /^(downgrade|avoid|back)$/i.test(String(v.verdict || ""))
                  ? String(v.verdict).toUpperCase() : "BACK",
                reason: typeof v.reason === "string" ? v.reason : "",
              }))
            : null;
          const suggestions = Array.isArray(o.suggestions)
            ? o.suggestions
                .filter((x) => x && Number.isInteger(Number(x.id)) && /^(back|downgrade|avoid)$/i.test(x.verdict || ""))
                .map((x) => ({
                  id: Number(x.id),
                  contextId: Number.isInteger(x.contextId) && x.contextId > 0 ? x.contextId : null,
                  verdict: /^(downgrade|avoid|back)$/i.test(String(x.verdict || ""))
                    ? String(x.verdict).toUpperCase() : "BACK",
                  reason: typeof x.reason === "string" ? x.reason : "",
                }))
            : null;
          return {
            pick: typeof o.pick === "string" ? o.pick : null,
            score: typeof o.score === "string" ? o.score : null,
            summary: typeof o.summary === "string" ? o.summary : s.slice(0, 400),
            verdicts,
            suggestions,
          };
        }
      } catch { /* fall through to raw text */ }
    }
    return { pick: null, score: null, summary: s.slice(0, 400), verdicts: null, suggestions: null };
  }

  function localAnalysis(m) {
    const picks = eligibleAnalysisPicks(m);
    const p = picks[0];
    if (!p) {
      return { pick: "none", score: null, verdicts: null,
        summary: "No priced recommendation meets the 1.20 minimum." };
    }
    const ctx = getContext(m);
    const ctxBits = [];
    if (ctx?.injuries?.length) {
      ctxBits.push(`${ctx.injuries.length} player flagged (${ctx.injuries.slice(0, 3).map((i) => i.name).join(", ")})`);
    }
    if (ctx?.weather) ctxBits.push(`${ctx.weather.temp != null ? `${ctx.weather.temp}°C ` : ""}${ctx.weather.desc || ""}`.trim());
    if (ctx?.h2h?.length) ctxBits.push(h2hSummary(ctx, m));
    const ctxBit = ctxBits.length ? ` Context: ${ctxBits.join("; ")}.` : "";
    const formBit = (m.home.form || m.away.form)
      ? ` Form: ${m.home.name} ${m.home.form || "—"}, ${m.away.name} ${m.away.form || "—"}.` : "";
    return {
      pick: lbl(p, m), score: null,
      verdicts: picks.map((pp) => ({
        pick: lbl(pp, m),
        verdict: pp.confidence >= 75 ? "BACK" : pp.confidence >= 60 ? "DOWNGRADE" : "AVOID",
        reason: `${pp.hits ?? "–"}/${pp.games ?? "–"} last games · model ${pp.confidence}% (local)`,
      })),
      summary: `Local analysis (AI providers unavailable): ${lbl(p, m)} leads at ${p.confidence}%`
        + `${p.hits != null ? ` — hit ${p.hits} of ${p.games} games` : ""}.`
        + ` Estimated odds ${appx(p.safeOdds)}.${formBit}${ctxBit}`,
    };
  }

  /* ----------------------------------------------------- AI panel glue --- */
  function aiCache() {
    if (!aiCache._m) {
      try { aiCache._m = new Map(Object.entries(JSON.parse(localStorage.getItem("hs_ai_cache") || "{}"))); }
      catch { aiCache._m = new Map(); }
    }
    return aiCache._m;
  }

  function aiCacheKey(m) { return `context-v6|${m.key}|${watDate()}`; }

  function aiCacheSave(key, val) {
    const c = aiCache();
    c.set(key, val);
    // keep the cache small: newest 40 entries win
    if (c.size > 40) {
      const first = c.keys().next().value;
      c.delete(first);
    }
    try { localStorage.setItem("hs_ai_cache", JSON.stringify(Object.fromEntries(c))); } catch { /* full */ }
  }

  function renderProvChips(names, local) {
    const el = $("aiProv");
    if (!el) return;
    const chips = names.map((n) => `<span class="ai-prov ok">${esc(n)}</span>`);
    if (local) chips.push('<span class="ai-prov local">local fallback</span>');
    el.innerHTML = chips.join("");
  }

  function agreementOf(results) {
    const counts = new Map();
    for (const r of results) {
      const p = r.parsed?.pick;
      if (p && p.toLowerCase() !== "none") counts.set(p, (counts.get(p) || 0) + 1);
    }
    let best = null;
    let n = 0;
    for (const [k, v] of counts) if (v > n) { best = k; n = v; }
    return { pick: best, n, total: results.length };
  }

  // majority verdict per pick label across every model response
  function verdictMap(res) {
    const map = new Map();
    for (const r of (res.results || [])) {
      for (const v of (r.parsed?.verdicts || [])) {
        const k = v.pick.trim().toLowerCase();
        if (!map.has(k)) {
          map.set(k, { counts: { BACK: 0, DOWNGRADE: 0, AVOID: 0 }, reasons: [], pick: v.pick });
        }
        const e = map.get(k);
        e.counts[v.verdict] = (e.counts[v.verdict] || 0) + 1;
        if (v.reason && e.reasons.length < 2) e.reasons.push(v.reason);
      }
    }
    const out = new Map();
    for (const [k, e] of map) {
      let best = "BACK";
      let n = -1;
      for (const v of ["BACK", "DOWNGRADE", "AVOID"]) {
        if ((e.counts[v] || 0) > n) { best = v; n = e.counts[v]; }
      }
      out.set(k, { verdict: best, reason: e.reasons.join(" · "), pick: e.pick });
    }
    return out;
  }

  function applyVerdicts(res) {
    const vmap = verdictMap(res);
    if (!vmap.size) return;
    document.querySelectorAll("#ot-ai .hero-pick").forEach((el) => {
      const v = vmap.get(String(el.dataset.pick || "").trim().toLowerCase());
      if (!v) return;
      const labelEl = el.querySelector(".hp-label");
      if (labelEl && !labelEl.querySelector(".verdict")) {
        const b = document.createElement("span");
        b.className = `verdict ${v.verdict}`;
        b.textContent = v.verdict;
        b.title = v.reason || "";
        labelEl.appendChild(b);
      }
      if (v.reason && !el.querySelector(".hp-vreason")) {
        const rr = document.createElement("div");
        rr.className = "hp-vreason";
        rr.textContent = `AI: ${v.reason}`;
        (el.children[1] || el).appendChild(rr);
      }
    });
  }

  function disagreeHtml(res) {
    const first = document.querySelector("#ot-ai .hero-pick.first");
    if (!first) return "";
    const v = verdictMap(res).get(String(first.dataset.pick || "").trim().toLowerCase());
    if (!v || v.verdict === "BACK") return "";
    return `<div class="disagree">⚠️ The AI <b>${v.verdict === "AVOID" ? "AVOIDS" : "DOWNGRADES"}</b>
      the model's top pick <b>${esc(first.dataset.pick)}</b>${v.reason ? ` — ${esc(v.reason)}` : ""}</div>`;
  }

  function renderAIResult(res, cached) {
    const body = $("aiBody");
    if (!body) return;
    renderProvChips(res.used || [], res.local);
    const dis = disagreeHtml(res);
    const ag = agreementOf(res.results);
    let head;
    if (res.local) {
      head = `<div class="agreement">The free AI providers are rate-limiting this device — retrying shortly. Showing the <b>local model analysis</b> meanwhile</div>`;
    } else if (ag.total > 1 && ag.n >= 2 && ag.pick) {
      head = `<div class="agreement"><b>${ag.n} of ${ag.total}</b> models agree on <b>${esc(ag.pick)}</b></div>`;
    } else if (ag.pick) {
      head = `<div class="agreement">Models lean toward <b>${esc(ag.pick)}</b> (${ag.n} of ${ag.total} responded)</div>`;
    } else {
      head = `<div class="agreement">${ag.total} model response${ag.total > 1 ? "s" : ""} — picks split, read the summaries</div>`;
    }
    const summaries = res.results.slice(0, 3).map((r) => `
      <p class="ai-summary">${esc(r.parsed.summary)}</p>
      <div class="ai-meta">${esc(r.provider)}${r.parsed.score ? ` · predicted ${esc(r.parsed.score)}` : ""}</div>`).join("");
    const failed = (res.failed || []).length
      ? `<div class="ai-meta" style="margin-top:6px">failed over: ${esc(res.failed.join(", "))}</div>` : "";
    body.innerHTML = `${dis}${head}${summaries}${failed}
      <div class="ai-actions">
        <button class="btn-solid" id="aiRegen">${cached ? "Regenerate" : "Ask again"}</button>
        <button class="btn-ghost" id="aiSettings2">Providers</button>
      </div>`;
    $("aiRegen").onclick = () => {
      // regenerate = fresh verdicts AND fresh context (lineups/injuries move
      // close to kickoff, so never serve a stale one with a new analysis)
      if (current && current.sport === "football") {
        const el = $("ctxBody");
        if (el) el.innerHTML = `<div class="ai-thinking"><span class="spin"></span>
          Reloading injuries, lineups, officials, H2H, weather…</div>`;
        const match = current;
        loadContext(match, true).then((c) => { if (current?.key === match?.key) renderContext(c); }).catch(() => {});
      }
      generateAI(true);
    };
    $("aiSettings2").onclick = openAiSheet;
    applyVerdicts(res);
  }

  async function generateAI(force) {
    if (!current) return;
    const m = current;
    const key = aiCacheKey(m);
    if (!force) {
      const c = aiCache().get(key);
      if (c) { renderAIResult(c, true); return; }
    }
    if (aiBusy === key) return;          // same match already asking
    aiBusy = key;
    const body = $("aiBody");
    if (body) {
      body.innerHTML = `<div class="ai-thinking"><span class="spin"></span>
        Asking ${AI.providers().filter((p) => !AI.isCooled(p.id)).length} free AI models…</div>`;
    }
    try {
      await loadContext(m).catch(() => null);
      const res = await AI.analyze(m, 3);
      aiCacheSave(key, res);
      if (current && current.key === m.key) renderAIResult(res, false);
      // providers rate-limiting (fresh keyless quota, busy pool): one silent
      // re-ask after a short pause so a first-ever visit doesn't sit on the
      // fallback — the local analysis stays on screen until it lands.
      if (res.local && !aiAutoRetried && current && current.key === m.key) {
        aiAutoRetried = true;
        setTimeout(() => { if (current && aiBusy !== key) generateAI(true); }, 6000);
      }
    } finally {
      if (aiBusy === key) aiBusy = null;
    }
  }

  /* ============================================ winning margin ======= */
  /* Basketball winning-margin analysis: data/margin.json (built nightly by
     scripts/margin.py). Probabilities are fractions 0..1 in that file;
     league/team percentage fields are already in percent (0..100). */
  let marginData = null;
  let marginLoadP = null;
  let marginLoadError = false;
  let marginCurrentKey = null;
  let marginReturnFrom = "margin";
  let marginReturn = null;
  let marginMode = "any";              // "any" | "home" | "away"
  let marginBandsCustom = null;        // [{lo, hi|null, label}] or null = default
  let marginPanelsBuilt = false;
  let marginLeaguesBuilt = false;

  function loadMargin() {
    if (marginData) return Promise.resolve(marginData);
    if (marginLoadP) return marginLoadP;
    marginLoadP = fetch("./data/margin.json", { cache: "no-cache" })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((d) => { marginData = d; marginLoadError = false; return d; })
      .catch((e) => { marginLoadP = null; marginLoadError = true; throw e; });
    return marginLoadP;
  }

  const mgPct = (p, digits = 1) => (p == null || !Number.isFinite(p) ? "—" : `${(p * 100).toFixed(digits)}%`);
  const mgNum = (x, digits = 1) => (x == null || !Number.isFinite(x) ? "—" : Number(x).toFixed(digits));
  const mgSigned = (x, digits = 1) => (x == null || !Number.isFinite(x) ? "—" : `${x > 0 ? "+" : ""}${Number(x).toFixed(digits)}`);

  /* normal CDF (Abramowitz-Stegun erf approximation) for custom bands */
  function normCdf(x) {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
    const p = 1 - d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    return x >= 0 ? p : 1 - p;
  }

  function marginProbs(fx) {
    const pred = fx.prediction;
    if (!marginBandsCustom) {
      return {
        labels: (marginData.bands || []).map((b) => b.label),
        home: pred.probabilities.home, away: pred.probabilities.away,
        any: pred.probabilities.any, custom: false,
      };
    }
    const mu = pred.expectedDifferential, sigma = Math.max(1, pred.sigma);
    const home = [], away = [];
    for (const b of marginBandsCustom) {
      const hiE = b.hi == null ? 1000000 : b.hi;
      home.push(normCdf((hiE + 0.5 - mu) / sigma) - normCdf((b.lo - 0.5 - mu) / sigma));
      away.push(normCdf((-b.lo + 0.5 - mu) / sigma) - normCdf((-hiE - 0.5 - mu) / sigma));
    }
    const tie = normCdf((0.5 - mu) / sigma) - normCdf((-0.5 - mu) / sigma);
    const live = Math.max(1e-12, 1 - tie);
    const h = home.map((x) => Math.max(0, x) / live);
    const a = away.map((x) => Math.max(0, x) / live);
    const s = h.reduce((x, y) => x + y, 0) + a.reduce((x, y) => x + y, 0);
    const hh = h.map((x) => x / s), aa = a.map((x) => x / s);
    return {
      labels: marginBandsCustom.map((b) => b.label), home: hh, away: aa,
      any: hh.map((x, i) => x + aa[i]), custom: true,
    };
  }

  function parseMarginBands(text) {
    const parts = String(text || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) throw new Error("Enter at least one band, e.g. 1-5,6-10,31+.");
    const bands = [];
    let expectLo = 1;
    parts.forEach((part, i) => {
      const open = /^(\d+)\s*\+$/.exec(part);
      const rng = /^(\d+)\s*-\s*(\d+)$/.exec(part);
      if (open) {
        const lo = +open[1];
        if (i !== parts.length - 1) throw new Error("Only the last band may be open-ended (31+).");
        if (lo !== expectLo) throw new Error(`Bands must be contiguous from 1: expected ${expectLo}+ here.`);
        bands.push({ lo, hi: null, label: `${lo}+` });
      } else if (rng) {
        const lo = +rng[1], hi = +rng[2];
        if (lo !== expectLo) throw new Error(`Bands must start at 1 and be contiguous: expected ${expectLo}-${hi}, got ${lo}-${hi}.`);
        if (hi < lo) throw new Error(`Band ${part} ends before it starts.`);
        bands.push({ lo, hi, label: `${lo}–${hi}` });
        expectLo = hi + 1;
      } else {
        throw new Error(`Could not read band "${part}". Use forms like 1-5 or 31+.`);
      }
    });
    if (bands[bands.length - 1].hi != null) {
      throw new Error("The last band must be open-ended (e.g. 31+) so the probabilities cover every possible margin.");
    }
    return bands;
  }

  function marginOddsAll() {
    try { return JSON.parse(localStorage.getItem("hs_margin_odds") || "{}"); }
    catch { return {}; }
  }
  function marginOddsSet(k, v) {
    const o = marginOddsAll();
    if (v) o[k] = v; else delete o[k];
    try { localStorage.setItem("hs_margin_odds", JSON.stringify(o)); } catch { /* private browsing */ }
  }
  const marginOddsKey = (fx, mode, label) => `${fx.key}|${mode}|${label}`;


  function marginFixture(key) {
    return marginData ? (marginData.fixtures || []).find((f) => f.key === key) : null;
  }

  function marginExpectedLine(fx) {
    const p = fx.prediction;
    if (!p) return "";
    const mu = p.expectedDifferential;
    const who = mu >= 0 ? fx.home : fx.away;
    const totalPts = Number(p.expectedTotal ?? (Number(p.expectedPointsHome) + Number(p.expectedPointsAway)));
    const totalBit = totalPts > 0 ? ` · expected total <b>${mgNum(totalPts, 0)} pts</b>` : "";
    return `<div class="mg-line">Expected margin <b>${esc(who)} by ${mgNum(Math.abs(mu))} pts</b> ·
      most likely (either team) <b>${esc(p.mostLikely.any.bandLabel)} pts</b> (${mgPct(p.mostLikely.any.p)}) ·
      home win ${mgPct(p.winProb.home, 0)} / away ${mgPct(p.winProb.away, 0)}${totalBit}</div>`;
  }

  let marginWinH = 0, marginStatusFilter = "all", marginSort = "likely";
  let marginProbFirst = true;  // dedicated secondary: rank by probability within the chosen sort

  function syncMarginSegs() {
    document.querySelectorAll("[data-mstatus]").forEach((b) => {
      const on = b.dataset.mstatus === marginStatusFilter;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    document.querySelectorAll("[data-msort]").forEach((b) => {
      const on = b.dataset.msort === marginSort;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
  }

  function syncMarginProbFirst() {
    const b = $("marginProbFirst");
    if (b) { b.setAttribute("aria-pressed", String(marginProbFirst)); b.classList.toggle("active", marginProbFirst); }
  }

  function marginFilterLoad() {
    try {
      const p = JSON.parse(localStorage.getItem("hs_margin_filters") || "{}");
      if ([0, 24, 72, 168].includes(+p.winH)) marginWinH = +p.winH;
      if (["all", "upcoming", "started"].includes(p.status)) marginStatusFilter = p.status;
      if (["kickoff", "likely", "closest", "confidence"].includes(p.sort)) marginSort = p.sort;
      if (typeof p.probFirst === "boolean") marginProbFirst = p.probFirst;
    } catch { /* first visit / private browsing */ }
    const w = $("marginWindow");
    if (w) w.value = String(marginWinH);
    syncMarginSegs();
    syncMarginProbFirst();
  }

  function marginFilterSave() {
    try {
      localStorage.setItem("hs_margin_filters", JSON.stringify({
        winH: marginWinH, status: marginStatusFilter, sort: marginSort, probFirst: marginProbFirst,
      }));
    } catch { /* private browsing */ }
  }

  function marginListTopProb(f) {
    const pr = f.prediction?.probabilities?.any;
    return Array.isArray(pr) && pr.length ? Math.max(...pr) : -1;
  }

  function renderMarginList() {
    const list = $("marginList"), meta = $("marginMeta");
    if (!list) return;
    if (!marginData) {
      // Loading/error: keep the list (and its Retry button) visible
      // even in single-section mode; a successful load re-syncs.
      list.hidden = false;
      if (meta) meta.hidden = false;
      meta.textContent = "";
      list.innerHTML = marginLoadError
        ? `<div class="empty">Winning-margin data could not be loaded (data/margin.json is rebuilt nightly).<br>
           <button class="chip" id="marginRetry" type="button">Retry</button></div>`
        : `<div class="empty">Loading winning-margin analysis…</div>`;
      $("marginRetry")?.addEventListener("click", () => {
        marginLoadP = null; marginLoadError = false;
        loadMargin().then(() => renderMarginList()).catch(() => renderMarginList());
      });
      return;
    }
    const leagues = [...new Set((marginData.fixtures || []).map((f) => f.league))].sort();
    const sel = $("marginLeague");
    if (sel && !marginLeaguesBuilt) {
      const cur = sel.value;
      sel.innerHTML = `<option value="">All competitions</option>` +
        leagues.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join("");
      sel.value = leagues.includes(cur) ? cur : "";
      marginLeaguesBuilt = true;
    }
    const leagueF = sel?.value || "";
    const q = ($("marginSearch")?.value || "").trim().toLowerCase();
    const dateF = $("marginDate")?.value || "";
    const nowSec = Date.now() / 1000;
    const shown = (marginData.fixtures || []).filter((f) => {
      const t = f.ts || 0;
      if (marginStatusFilter === "upcoming" && !(t > nowSec)) return false;
      if (marginStatusFilter === "started" && !(t <= nowSec)) return false;
      if (marginWinH > 0 && !(t > nowSec && t - nowSec <= marginWinH * 3600)) return false;
      return (!leagueF || f.league === leagueF) &&
        (!dateF || f.date === dateF) &&
        (!q || `${f.home} ${f.away}`.toLowerCase().includes(q));
    });
    const byProbList = (a, b) => marginListTopProb(b) - marginListTopProb(a);
    const byTsList = (a, b) => (a.ts || 0) - (b.ts || 0);
    let listCmp;
    if (marginSort === "closest") {
      listCmp = (a, b) => Math.abs(a.prediction?.expectedDifferential ?? Infinity) - Math.abs(b.prediction?.expectedDifferential ?? Infinity);
    } else if (marginSort === "confidence") {
      listCmp = (a, b) => (b.prediction?.confidence?.score ?? -1) - (a.prediction?.confidence?.score ?? -1);
    } else if (marginSort === "kickoff") {
      listCmp = byTsList;
    } else {
      listCmp = byProbList;
    }
    shown.sort((a, b) => listCmp(a, b) || (marginProbFirst && marginSort !== "likely" ? byProbList(a, b) : 0) || byTsList(a, b));
    const dq = marginData.dataQuality || {};
    const filterBits = [];
    if (marginWinH) filterBits.push(marginWinH === 24 ? "next 24h" : marginWinH === 72 ? "next 3 days" : "next 7 days");
    if (marginStatusFilter !== "all") filterBits.push(marginStatusFilter);
    if (marginSort === "likely") filterBits.push("sorted by probability");
    if (marginSort === "closest") filterBits.push("sorted by closest expected margin");
    if (marginSort === "confidence") filterBits.push("sorted by highest data confidence");
    if (marginProbFirst && marginSort !== "likely") filterBits.push("then by probability");
    meta.textContent = `${shown.length} fixture(s) · built ${marginData.generatedAt || ""} · ` +
      `${dq.historyGames ?? "—"} stored games (as of ${dq.historyAsOf || "—"})` +
      (filterBits.length ? ` · ${filterBits.join(" · ")}` : "");
    if (!shown.length) {
      list.innerHTML = `<div class="empty">No fixtures match those filters. Try widening the kickoff window or status, or clear the competition, team or date filter.</div>`;
    } else {
      list.innerHTML = shown.map((f) => {
        const p = f.prediction;
        return `<div class="mcard margin-card" data-margin-open="${esc(f.key)}" role="button" tabindex="0">
          <div class="mcard-top"><span class="lg-tag">🏀 ${esc(f.league)}</span>
            <span>${esc(f.kickoffLabel || f.date || "")}</span>
            ${p ? `<span class="mg-conf ${esc(p.confidence.label)}" style="margin-left:auto">data confidence ${esc(p.confidence.label)} (${p.confidence.score}/100)</span>` : ""}
          </div>
          <div class="mcard-teams"><span>${esc(f.home)}</span><span class="vs">vs</span><span>${esc(f.away)}</span></div>
          ${p ? marginExpectedLine(f)
              : `<div class="mg-line">No margin estimate yet — ${esc(f.unavailableReason || "insufficient history")}.</div>`}
          ${p?.warnings?.[0] ? `<div class="mg-line">⚠ ${esc(p.warnings[0])}</div>` : ""}
          <div class="mg-line"><b>Winning-margin analysis →</b></div>
        </div>`;
      }).join("");
    }
    if (!marginPanelsBuilt) { renderMarginPanels(); marginPanelsBuilt = true; }
    renderMarginFinder();
    renderMarginTotals();
  }

  /* ------------------------------------------------ margin finder --- */
  const FINDER_MODES = {
    any: "Either team wins by", home: "Home team wins by", away: "Away team wins by",
  };
  let finderMode = "any", finderBandIdx = 0, finderMinPct = 25, finderBandsKey = "";
  let totalsBandIdx = -2, totalsMinPct = 15;  // total-points finder (panel above the margin finder)
  const TOTAL_BANDS = (() => {
    const out = [{ label: "≤130", lo: null, hi: 130 }];
    for (let lo = 131; lo <= 241; lo += 10) out.push({ label: `${lo}–${lo + 9}`, lo, hi: lo + 9 });
    out.push({ label: "251+", lo: 251, hi: null });
    return out;
  })();

  function finderLoadPrefs() {
    try {
      const p = JSON.parse(localStorage.getItem("hs_margin_finder") || "{}");
      if (FINDER_MODES[p.mode]) finderMode = p.mode;
      if (Number.isInteger(p.bandIdx) && p.bandIdx >= -3) finderBandIdx = p.bandIdx;
      if (Number.isFinite(p.minPct)) finderMinPct = Math.min(80, Math.max(0, p.minPct));
      const lo = $("finderLo"), hi = $("finderHi"), team = $("finderTeam"), min = $("finderMin");
      if (lo && p.lo != null && p.lo !== "") lo.value = p.lo;
      if (hi && p.hi !== undefined) hi.value = p.hi ?? "";
      if (team && p.team) team.value = p.team;
      if (min) min.value = finderMinPct;
    } catch { /* private browsing / first visit */ }
  }

  function finderSavePrefs() {
    try {
      localStorage.setItem("hs_margin_finder", JSON.stringify({
        mode: finderMode, bandIdx: finderBandIdx, minPct: finderMinPct,
        lo: $("finderLo")?.value ?? "", hi: $("finderHi")?.value ?? "",
        team: $("finderTeam")?.value ?? "",
      }));
    } catch { /* private browsing */ }
  }

  function finderRange() {
    if (finderBandIdx === -2) return { label: "all margins", any: true, lo: 1, hi: null };
    if (finderBandIdx === -3) return { label: "any margin", anyMargin: true, lo: 1, hi: null };
    if (finderBandIdx >= 0) {
      const b = (marginData?.bands || [])[finderBandIdx];
      return b ? { label: `${b.label} pts`, lo: b.lo, hi: b.hi }
               : { error: "That margin band is not available in the current data." };
    }
    const lo = Number($("finderLo")?.value);
    const hiRaw = ($("finderHi")?.value || "").trim();
    const hi = hiRaw === "" ? null : Number(hiRaw);
    if (!Number.isInteger(lo) || lo < 1 || lo > 200) {
      return { error: "Custom range: enter a minimum winning margin of at least 1 point." };
    }
    if (hi != null && (!Number.isInteger(hi) || hi < lo || hi > 200)) {
      return { error: "Custom range: the maximum must be a whole number of points, at least the minimum — or leave it blank for no upper limit." };
    }
    return { label: hi == null ? `${lo}+ pts` : `${lo}–${hi} pts`, lo, hi };
  }

  function finderProb(fx, range) {
    const pred = fx.prediction;
    if (!pred) return null;
    if (range.anyMargin) {
      // "Any margin": win by any size — Either team is the chance
      // the game produces a winner at all (1 minus the draw chance);
      // Home/Away are that team's win probability.
      if (finderMode === "home") return pred.winProb?.home ?? null;
      if (finderMode === "away") return pred.winProb?.away ?? null;
      const sigma = Math.max(1, pred.sigma), mu = pred.expectedDifferential;
      const tie = normCdf((0.5 - mu) / sigma) - normCdf((-0.5 - mu) / sigma);
      return Math.max(0, 1 - tie);
    }
    if (range.any) {
      // "All margins": the user specifies no winning-margin band, so
      // matches are filtered/ranked by winning by ANY margin (the
      // sum over all ranges) — this naturally lets far more matches
      // through than any single band. Each card still shows that
      // match's OWN most likely range; its probability is the big %
      // (displayP in renderMarginFinder).
      if (finderMode === "home") return pred.winProb?.home ?? null;
      if (finderMode === "away") return pred.winProb?.away ?? null;
      const sigma = Math.max(1, pred.sigma), mu = pred.expectedDifferential;
      const tie = normCdf((0.5 - mu) / sigma) - normCdf((-0.5 - mu) / sigma);
      return Math.max(0, 1 - tie);
    }
    if (finderBandIdx >= 0) return pred.probabilities[finderMode][finderBandIdx] ?? null;
    const mu = pred.expectedDifferential, sigma = Math.max(1, pred.sigma);
    const hiE = range.hi == null ? 1000000 : range.hi;
    const homeP = normCdf((hiE + 0.5 - mu) / sigma) - normCdf((range.lo - 0.5 - mu) / sigma);
    const awayP = normCdf((-range.lo + 0.5 - mu) / sigma) - normCdf((-hiE - 0.5 - mu) / sigma);
    const tie = normCdf((0.5 - mu) / sigma) - normCdf((-0.5 - mu) / sigma);
    const live = Math.max(1e-12, 1 - tie);
    const raw = finderMode === "home" ? homeP : finderMode === "away" ? awayP : homeP + awayP;
    return Math.max(0, raw / live);
  }

  function renderMarginFinder() {
    const results = $("finderResults"), meta = $("finderMeta");
    if (!results) return;
    // All/Any margins specify no band, so the Finder results already
    // cover the section-filtered matches: show that single list only
    // instead of duplicating it in the fixture list below. A preset
    // or custom band narrows to a subset, so both sections show then.
    const singleSection = finderBandIdx === -2 || finderBandIdx === -3;
    const mList = $("marginList"), mMeta = $("marginMeta");
    if (mList) mList.hidden = singleSection;
    if (mMeta) mMeta.hidden = singleSection;
    const bands = marginData?.bands || [];
    if (marginData && bands.length && finderBandIdx >= bands.length) finderBandIdx = 0;  // not while loading: bands is empty then and this would clobber the chosen band back to 1-5
    document.querySelectorAll("[data-finder-mode]").forEach((b) =>
      b.classList.toggle("on", b.dataset.finderMode === finderMode));
    const bandsKey = bands.map((b) => b.label).join("|");
    if (bandsKey !== finderBandsKey) {
      finderBandsKey = bandsKey;
      const holder = $("finderBands");
      if (holder) {
        holder.innerHTML = bands.map((b, i) =>
          `<button type="button" data-finder-band="${i}">${esc(b.label)} pts</button>`).join("") +
          `<button type="button" data-finder-band="-2" title="No margin band specified: matches are filtered and ranked by winning by any margin; each card shows its own most likely range.">All margins</button>` +
          `<button type="button" data-finder-band="-3" title="Win by any margin, whatever the size: Either team = chance the game is not a draw; Home/Away = win probability.">Any margin</button>`;
      }
    }
    document.querySelectorAll("[data-finder-band]").forEach((b) =>
      b.classList.toggle("on", +b.dataset.finderBand === finderBandIdx));
    const minVal = $("finderMinVal");
    if (minVal) minVal.textContent = `${finderMinPct}%`;
    if (!marginData) {
      meta.textContent = "";
      results.innerHTML = marginLoadError
        ? `<div class="empty">Winning-margin data could not be loaded (data/margin.json is rebuilt nightly). Use Retry under the fixture list.</div>`
        : `<div class="empty">Loading winning-margin analysis…</div>`;
      return;
    }
    const range = finderRange();
    if (range.error) {
      meta.textContent = "";
      results.innerHTML = `<div class="empty">${esc(range.error)}</div>`;
      return;
    }
    const teamRaw = ($("finderTeam")?.value || "").trim();
    const team = teamRaw.toLowerCase();
    // The section filter bar governs the finder too, like every
    // other list on the site: competition, team, date, kickoff
    // window and status all apply first; ranking by probability
    // for the chosen range happens within what remains.
    const lgF = $("marginLeague")?.value || "";
    const qF = ($("marginSearch")?.value || "").trim().toLowerCase();
    const dtF = $("marginDate")?.value || "";
    const nowSec = Date.now() / 1000;
    const listFiltered = !!(lgF || qF || dtF || marginWinH > 0 || marginStatusFilter !== "all");
    const rows = [];
    for (const fx of marginData.fixtures || []) {
      if (!fx.prediction) continue;
      if (team && !`${fx.home} ${fx.away}`.toLowerCase().includes(team)) continue;
      if (lgF && fx.league !== lgF) continue;
      if (qF && !`${fx.home} ${fx.away}`.toLowerCase().includes(qF)) continue;
      if (dtF && fx.date !== dtF) continue;
      const t = fx.ts || 0;
      if (marginStatusFilter === "upcoming" && !(t > nowSec)) continue;
      if (marginStatusFilter === "started" && !(t <= nowSec)) continue;
      if (marginWinH > 0 && !(t > nowSec && t - nowSec <= marginWinH * 3600)) continue;
      const p = finderProb(fx, range);
      if (p == null || p * 100 < finderMinPct) continue;
      rows.push({ fx, p,
        displayP: range.any ? (fx.prediction.mostLikely?.[finderMode]?.p ?? p) : p,
        rowBandLabel: range.any ? (fx.prediction.mostLikely?.[finderMode]?.bandLabel || "") : "" });
    }
    const byPFx = (a, b) => (a.fx.ts || 0) - (b.fx.ts || 0);
    let finderCmp;
    if (marginSort === "confidence") {
      finderCmp = (a, b) => (b.fx.prediction?.confidence?.score ?? -1) - (a.fx.prediction?.confidence?.score ?? -1);
    } else if (marginSort === "closest") {
      finderCmp = (a, b) => Math.abs(a.fx.prediction?.expectedDifferential ?? Infinity) - Math.abs(b.fx.prediction?.expectedDifferential ?? Infinity);
    } else if (marginSort === "kickoff") {
      finderCmp = byPFx;
    } else {
      finderCmp = (a, b) => b.p - a.p;
    }
    rows.sort((a, b) => finderCmp(a, b) || (marginProbFirst && marginSort !== "likely" ? b.p - a.p : 0) || byPFx(a, b));
    const shown = rows.slice(0, 50);
    meta.textContent = `${rows.length} upcoming match${rows.length === 1 ? "" : "es"} · ` +
      `${range.any ? `${FINDER_MODES[finderMode]} any margin — each card shows its most likely range` : `${FINDER_MODES[finderMode]} ${range.label}`} · model probability ≥ ${finderMinPct}%${range.any ? " (any margin)" : ""}` +
      (team ? ` · involving “${teamRaw}”` : "") +
      (listFiltered ? ` · section filters applied` : "") +
      (singleSection ? " · single list — pick a specific band to bring back the full fixture list" : "") +
      (rows.length > shown.length ? ` · showing first ${shown.length}` : "") +
      ` · ordered by ${marginSort === "confidence" ? "data confidence" : marginSort === "closest" ? "closest expected margin" : marginSort === "kickoff" ? "kickoff time" : "probability for this range"}${marginProbFirst && marginSort !== "likely" ? ", then probability" : ""}`;
    if (!rows.length) {
      results.innerHTML = `<div class="empty">No upcoming matches reach ${finderMinPct}% for “${esc(range.any ? `${FINDER_MODES[finderMode]} any margin` : `${FINDER_MODES[finderMode]} ${range.label}`)}”. Lower the minimum probability, pick a wider range, or clear/widen the section filters above.</div>`;
      return;
    }
    results.innerHTML = shown.map(({ fx, p, displayP, rowBandLabel }) => {
      const pred = fx.prediction;
      const bandLabel = finderBandIdx >= 0 ? (marginData.bands[finderBandIdx]?.label || "") : "";
      const isTop = finderBandIdx >= 0 && pred.mostLikely[finderMode]?.bandLabel === bandLabel;
      return `<div class="mcard margin-card mg-finder-hit" data-margin-open="${esc(fx.key)}" role="button" tabindex="0">
        <div class="mcard-top"><span class="lg-tag">🏀 ${esc(fx.league)}</span>
          <span>${esc(fx.kickoffLabel || fx.date || "")}</span>
          ${isTop
            ? `<span class="mg-conf" style="margin-left:auto">★ most likely range</span> <span class="mg-conf ${esc(pred.confidence.label)}">data confidence ${esc(pred.confidence.label)} (${pred.confidence.score}/100)</span>`
            : `<span class="mg-conf ${esc(pred.confidence.label)}" style="margin-left:auto">data confidence ${esc(pred.confidence.label)} (${pred.confidence.score}/100)</span>`}
        </div>
        <div class="mcard-teams"><span>${esc(fx.home)}</span><span class="vs">vs</span><span>${esc(fx.away)}</span></div>
        <div class="mg-finder-line">
          <span class="mg-finder-pct">${mgPct(displayP, 0)}</span>
          <span class="mg-bar" style="flex:1"><i style="width:${Math.min(100, displayP * 100)}%"></i></span>
        </div>
        <div class="mg-line">${esc(FINDER_MODES[finderMode])} <b>${esc(range.any ? `${rowBandLabel} pts` : range.label)}</b> · expected margin <b>${esc(pred.expectedDifferential >= 0 ? fx.home : fx.away)} by ${mgNum(Math.abs(pred.expectedDifferential))} pts</b> · <b>Open analysis →</b></div>
      </div>`;
    }).join("");
  }

  function marginTotalsLoadPrefs() {
    try {
      const p = JSON.parse(localStorage.getItem("hs_margin_totals") || "{}");
      if (Number.isInteger(p.bandIdx) && p.bandIdx >= -2 && p.bandIdx < TOTAL_BANDS.length) totalsBandIdx = p.bandIdx;
      if (Number.isFinite(p.minPct)) totalsMinPct = Math.min(80, Math.max(0, p.minPct));
      const lo = $("totalsLo"), hi = $("totalsHi"), team = $("totalsTeam"), min = $("totalsMin");
      if (lo && p.lo != null && p.lo !== "") lo.value = p.lo;
      if (hi && p.hi !== undefined) hi.value = p.hi ?? "";
      if (team && p.team) team.value = p.team;
      if (min) min.value = totalsMinPct;
    } catch { /* private browsing / first visit */ }
  }

  function marginTotalsSavePrefs() {
    try {
      localStorage.setItem("hs_margin_totals", JSON.stringify({
        bandIdx: totalsBandIdx, minPct: totalsMinPct,
        lo: $("totalsLo")?.value ?? "", hi: $("totalsHi")?.value ?? "",
        team: $("totalsTeam")?.value ?? "",
      }));
    } catch { /* private browsing */ }
  }

  function totalsRange() {
    if (totalsBandIdx === -2) return { label: "all totals", any: true };
    if (totalsBandIdx >= 0) {
      const b = TOTAL_BANDS[totalsBandIdx];
      return b ? { label: `${b.label} pts`, lo: b.lo, hi: b.hi }
               : { error: "That total-points band is not available." };
    }
    const lo = Number($("totalsLo")?.value);
    const hiRaw = ($("totalsHi")?.value || "").trim();
    const hi = hiRaw === "" ? null : Number(hiRaw);
    if (!Number.isInteger(lo) || lo < 1 || lo > 400) {
      return { error: "Custom range: enter a minimum total of at least 1 point." };
    }
    if (hi != null && (!Number.isInteger(hi) || hi < lo || hi > 500)) {
      return { error: "Custom range: the maximum must be a whole number of points, at least the minimum — or leave it blank for no upper limit." };
    }
    return { label: hi == null ? `${lo}+ pts` : `${lo}–${hi} pts`, lo, hi };
  }

  function totalsBandProb(mu, sigma, lo, hi) {
    const pLo = lo == null ? 0 : normCdf((lo - 0.5 - mu) / sigma);
    const pHi = hi == null ? 1 : normCdf((hi + 0.5 - mu) / sigma);
    return Math.max(0, pHi - pLo);
  }

  function totalsFixtureMuSigma(fx) {
    const pred = fx.prediction;
    if (!pred) return null;
    const mu = Number(pred.expectedTotal ?? (Number(pred.expectedPointsHome) + Number(pred.expectedPointsAway)));
    const league = (marginData.leagues || {})[fx.league] || {};
    const sigma = Number(pred.sigmaTotal || league.sdTotal || 0);
    return (mu > 0 && sigma > 0) ? { mu, sigma } : null;
  }

  function totalsTopBand(mu, sigma) {
    let top = null;
    for (const b of TOTAL_BANDS) {
      if (b.lo == null || b.hi == null) continue;  // open-ended tails are not 10-point ranges
      const p = totalsBandProb(mu, sigma, b.lo, b.hi);
      if (!top || p > top.p) top = { ...b, p };
    }
    return top;
  }

  function renderMarginTotals() {
    const results = $("totalsResults"), meta = $("totalsMeta");
    if (!results) return;
    const holder = $("totalsBands");
    if (holder && !holder.dataset.built) {
      holder.dataset.built = "1";
      holder.innerHTML = TOTAL_BANDS.map((b, i) =>
        `<button type="button" data-totals-band="${i}">${esc(b.label)} pts</button>`).join("") +
        `<button type="button" data-totals-band="-2" title="No total band specified: matches rank by their most likely 10-point total range probability.">All totals</button>`;
    }
    document.querySelectorAll("[data-totals-band]").forEach((b) =>
      b.classList.toggle("on", +b.dataset.totalsBand === totalsBandIdx));
    const minVal = $("totalsMinVal");
    if (minVal) minVal.textContent = `${totalsMinPct}%`;
    if (!marginData) {
      meta.textContent = "";
      results.innerHTML = marginLoadError
        ? `<div class="empty">Winning-margin data could not be loaded (data/margin.json is rebuilt nightly).</div>`
        : `<div class="empty">Loading winning-margin analysis…</div>`;
      return;
    }
    const range = totalsRange();
    if (range.error) {
      meta.textContent = "";
      results.innerHTML = `<div class="empty">${esc(range.error)}</div>`;
      return;
    }
    const teamRaw = ($("totalsTeam")?.value || "").trim();
    const team = teamRaw.toLowerCase();
    // Same section filters and Sort as the winning-margin finder below.
    const lgF = $("marginLeague")?.value || "";
    const qF = ($("marginSearch")?.value || "").trim().toLowerCase();
    const dtF = $("marginDate")?.value || "";
    const nowSec = Date.now() / 1000;
    const listFiltered = !!(lgF || qF || dtF || marginWinH > 0 || marginStatusFilter !== "all");
    const rows = [];
    for (const fx of marginData.fixtures || []) {
      if (!fx.prediction) continue;
      if (team && !`${fx.home} ${fx.away}`.toLowerCase().includes(team)) continue;
      if (lgF && fx.league !== lgF) continue;
      if (qF && !`${fx.home} ${fx.away}`.toLowerCase().includes(qF)) continue;
      if (dtF && fx.date !== dtF) continue;
      const t = fx.ts || 0;
      if (marginStatusFilter === "upcoming" && !(t > nowSec)) continue;
      if (marginStatusFilter === "started" && !(t <= nowSec)) continue;
      if (marginWinH > 0 && !(t > nowSec && t - nowSec <= marginWinH * 3600)) continue;
      const ms = totalsFixtureMuSigma(fx);
      if (!ms) continue;
      const p = range.any ? totalsTopBand(ms.mu, ms.sigma).p
        : totalsBandProb(ms.mu, ms.sigma, range.lo, range.hi);
      if (p == null || p * 100 < totalsMinPct) continue;
      rows.push({ fx, p, mu: ms.mu, sigma: ms.sigma });
    }
    const byTsFx = (a, b) => (a.fx.ts || 0) - (b.fx.ts || 0);
    let totalsCmp;
    if (marginSort === "confidence") {
      totalsCmp = (a, b) => (b.fx.prediction?.confidence?.score ?? -1) - (a.fx.prediction?.confidence?.score ?? -1);
    } else if (marginSort === "closest") {
      totalsCmp = (a, b) => Math.abs(a.fx.prediction?.expectedDifferential ?? Infinity) - Math.abs(b.fx.prediction?.expectedDifferential ?? Infinity);
    } else if (marginSort === "kickoff") {
      totalsCmp = byTsFx;
    } else {
      totalsCmp = (a, b) => b.p - a.p;
    }
    rows.sort((a, b) => totalsCmp(a, b) || (marginProbFirst && marginSort !== "likely" ? b.p - a.p : 0) || byTsFx(a, b));
    const shown = rows.slice(0, 50);
    meta.textContent = `${rows.length} upcoming match${rows.length === 1 ? "" : "es"} · ` +
      (range.any ? "All totals — ranked by each match's most likely total range" : `Total points ${range.label}`) +
      ` · model probability ≥ ${totalsMinPct}%` +
      (team ? ` · involving “${teamRaw}”` : "") +
      (listFiltered ? ` · section filters applied` : "") +
      (rows.length > shown.length ? ` · showing first ${shown.length}` : "") +
      ` · ordered by ${marginSort === "confidence" ? "data confidence" : marginSort === "closest" ? "closest expected margin" : marginSort === "kickoff" ? "kickoff time" : "probability for this range"}${marginProbFirst && marginSort !== "likely" ? ", then probability" : ""}`;
    if (!rows.length) {
      results.innerHTML = `<div class="empty">No upcoming matches reach ${totalsMinPct}% for “${esc(range.any ? "all totals" : range.label)}”. Lower the minimum probability, pick a wider total range, or clear/widen the section filters below.</div>`;
      return;
    }
    results.innerHTML = shown.map(({ fx, p, mu, sigma }) => {
      const pred = fx.prediction;
      const top = totalsTopBand(mu, sigma);
      const isTop = totalsBandIdx >= 0 && top.label === TOTAL_BANDS[totalsBandIdx]?.label;
      return `<div class="mcard margin-card mg-finder-hit" data-margin-open="${esc(fx.key)}" role="button" tabindex="0">
        <div class="mcard-top"><span class="lg-tag">🏀 ${esc(fx.league)}</span>
          <span>${esc(fx.kickoffLabel || fx.date || "")}</span>
          ${isTop
            ? `<span class="mg-conf" style="margin-left:auto">★ most likely total range</span> <span class="mg-conf ${esc(pred.confidence.label)}">data confidence ${esc(pred.confidence.label)} (${pred.confidence.score}/100)</span>`
            : `<span class="mg-conf ${esc(pred.confidence.label)}" style="margin-left:auto">data confidence ${esc(pred.confidence.label)} (${pred.confidence.score}/100)</span>`}
        </div>
        <div class="mcard-teams"><span>${esc(fx.home)}</span><span class="vs">vs</span><span>${esc(fx.away)}</span></div>
        <div class="mg-finder-line">
          <span class="mg-finder-pct">${mgPct(p, 0)}</span>
          <span class="mg-bar" style="flex:1"><i style="width:${Math.min(100, p * 100)}%"></i></span>
        </div>
        <div class="mg-line">Total points <b>${range.any ? esc(`${top.label} pts`) : esc(range.label)}</b> · expected total <b>${mgNum(mu, 0)} pts</b>${range.any ? "" : ` · most likely range <b>${esc(top.label)} pts</b> (${mgPct(top.p)})`} · <b>Open analysis →</b></div>
      </div>`;
    }).join("");
  }

  const MARGIN_STATUS = {
    supported_active: ["Supported — data flowing", "ok"],
    supported_dormant: ["Supported — dormant / off-season", "warn"],
    supported_limited: ["Supported — limited history", "warn"],
    enabled_no_data_yet: ["Enabled in pipeline — first backfill pending", "warn"],
    catalogue_stub: ["Provider catalogue only — no events, not supported", "off"],
    excluded_exhibition: ["Available but excluded (exhibition squads)", "off"],
    not_in_provider_catalogue: ["Not in provider catalogue — not supported", "off"],
  };

  function renderMarginPanels() {
    const reg = $("marginRegistry");
    if (reg && marginData) {
      const rows = (marginData.competitions || []).filter((c) => c.providerSlug);
      const requested = (marginData.competitions || []).filter((c) => !c.providerSlug);
      reg.innerHTML = `<p class="margin-small">The pipeline (ESPN scoreboard) is probed competition by
        competition. A league is only listed as supported once its scoreboard actually returns
        fixtures/results — catalogue entries with no events are shown as such, not claimed.</p>` +
        rows.map((c) => {
          const [label, cls] = MARGIN_STATUS[c.status] || [c.status, "off"];
          return `<div class="stat-highlight">
            <b>${esc(c.label)}</b> <span class="mg-status ${cls}">${esc(label)}</span>
            <div class="mg-line">${c.games ? `${c.games} games stored${c.lastGame ? ` · last ${esc(c.lastGame)}` : ""}` : "no games stored yet"}${c.nextGame ? ` · next fixture ${esc(c.nextGame)}` : ""}</div>
            <div class="margin-small">${esc(c.note || "")}</div></div>`;
        }).join("") +
        (requested.length
          ? `<div class="stat-highlight"><b>Requested but not available from ESPN</b>
             <div class="margin-small">Checked against ESPN's core basketball catalogue (21 leagues, 22 Dec 2026):<br>
             ${requested.map((c) => esc(c.label)).join(" · ")}.<br>
             These need a different data provider (none currently connected) — they are not claimed as covered.</div></div>`
          : "");
    }
    const btBox = $("marginBacktest");
    if (btBox && marginData) {
      const bt = marginData.backtest || {};
      const t = bt.totals || {};
      if (!t.n) {
        btBox.innerHTML = `<p class="margin-small">Not enough stored history yet for a walk-forward backtest (needs games with sufficient prior data in the same competition).</p>`;
        return;
      }
      const stat = (v, label) => `<div class="mg-stat"><b>${v}</b><span>${label}</span></div>`;
      const tbl = (heads, rows) => `<div class="mg-table-wrap"><table class="mg-comp-table"><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`;
      btBox.innerHTML = `
        <p class="margin-small">${esc(bt.method || "")} ${esc(bt.oddsNote || "")}
        Accuracy here is how often the single most likely band was right — with 7 bands (14 directed),
        chance sits far below these figures, and a band that is simply common (1–5 for any team)
        explains part of the score. Treat it as a calibration check, not a promise.</p>
        <div class="mg-cards">
          ${stat(t.n, "matches tested")}
          ${stat(`${t.accuracyAnyPct ?? "—"}%`, "most-likely any-team band correct")}
          ${stat(`${t.accuracyDirectedPct ?? "—"}%`, "most-likely directed band correct")}
          ${stat(t.brierAny ?? "—", "Brier score (any-team, lower is better)")}
          ${stat(t.brierDirected ?? "—", "Brier score (directed, lower is better)")}
          ${stat(t.logLossAny ?? "—", "log loss (any-team)")}
          ${stat(`${t.meanAbsErrorPts ?? "—"} pts`, "mean |expected − actual margin|")}
        </div>
        <h4>By competition</h4>
        ${tbl(["Competition", "Tested", "Any-team acc.", "Directed acc.", "Brier (any)", "Mean error"],
          Object.entries(bt.byLeague || {}).map(([lg, v]) =>
            `<tr><td>${esc(lg)}</td><td>${v.n}</td><td>${v.accuracyAnyPct ?? "—"}%</td><td>${v.accuracyDirectedPct ?? "—"}%</td><td>${v.brierAny ?? "—"}</td><td>${v.meanAbsErrorPts ?? "—"} pts</td></tr>`).join(""))}
        <h4>By data-quality confidence</h4>
        <p class="margin-small">Confidence describes how much relevant history stands behind the estimate
        (sample size, freshness, league depth) — not the chance of the pick landing.</p>
        ${tbl(["Confidence", "Tested", "Directed acc.", "Mean predicted top-band prob."],
          (bt.byConfidence || []).map((v) =>
            `<tr><td>${esc(v.label)}</td><td>${v.n}</td><td>${v.accuracyDirectedPct ?? "—"}%</td><td>${v.meanPredictedTopProbPct ?? "—"}%</td></tr>`).join(""))}
        <h4>By margin band (any team)</h4>
        ${tbl(["Band", "Actual", "Predicted", "Precision", "Recall"],
          (bt.byCategory || []).map((v) =>
            `<tr><td>${esc(v.band)} pts</td><td>${v.support}</td><td>${v.predicted}</td><td>${v.precisionPct ?? "—"}${v.precisionPct == null ? "" : "%"}</td><td>${v.recallPct ?? "—"}%</td></tr>`).join(""))}
        ${(bt.recent || []).length ? `<h4>Most recent tested matches</h4>
        ${tbl(["Date", "Match", "Actual margin", "Model expected", "Predicted band (any)", "Hit?"],
          bt.recent.slice(0, 20).map((r) =>
            `<tr><td>${esc(r.date)}</td><td>${esc(r.home)} v ${esc(r.away)} (${esc(r.league)})</td><td>${esc(r.actualBand)}</td><td>${mgSigned(r.expectedDifferential)}</td><td>${esc(r.predictedAnyBand)} pts</td><td>${r.hit ? "✓" : "✗"}</td></tr>`).join(""))}` : ""}`;
    }
  }

  function marginProfileHtml(team, prof, roleLabel) {
    if (!prof) {
      return `<div class="margin-panel"><h3>${esc(team)} <span class="margin-small">(${esc(roleLabel)})</span></h3>
        <p class="margin-small">No stored ${esc(roleLabel)} history in this competition.</p></div>`;
    }
    const row = (k, v) => `<div><span>${k}</span><b>${v}</b></div>`;
    const bands = (arr) => (arr || []).map((v, i) => {
      const lbl = (marginData.bands || [])[i]?.label || "";
      return `<div class="mg-bandrow"><span>${esc(lbl)}</span><span class="mg-bar"><i style="width:${Math.min(100, v || 0)}%"></i></span><span>${v == null ? "—" : `${v}%`}</span></div>`;
    }).join("");
    return `<div class="margin-panel">
      <h3>${esc(team)} <span class="margin-small">(${esc(roleLabel)})</span></h3>
      <div class="mg-kv">
        ${row("Games in this competition", prof.games)}
        ${row("Win %", prof.winPct == null ? "—" : `${prof.winPct}%`)}
        ${row("Avg winning margin", prof.avgWinMargin == null ? "—" : `${prof.avgWinMargin} pts`)}
        ${row("Avg losing margin", prof.avgLoseMargin == null ? "—" : `${prof.avgLoseMargin} pts`)}
        ${row("Median winning margin", prof.medianWinMargin == null ? "—" : `${prof.medianWinMargin} pts`)}
        ${row("Median losing margin", prof.medianLoseMargin == null ? "—" : `${prof.medianLoseMargin} pts`)}
        ${row("Avg absolute differential", prof.avgAbsDiff == null ? "—" : `${prof.avgAbsDiff} pts`)}
        ${row("Points scored / conceded (avg)", `${prof.scoredAvg ?? "—"} / ${prof.concededAvg ?? "—"}`)}
        ${row("Last 5 (W-L · avg diff)", `${prof.last5?.wins ?? 0}-${(prof.last5?.games ?? 0) - (prof.last5?.wins ?? 0)} · ${mgSigned(prof.last5?.avgDiff)}`)}
        ${row("Last 10 / Last 15 avg diff", `${mgSigned(prof.last10?.avgDiff)} / ${mgSigned(prof.last15?.avgDiff)}`)}
        ${row("Home split (win %, avg win margin)", `${prof.home?.winPct ?? "—"}${prof.home?.winPct == null ? "" : "%"} · ${prof.home?.avgWinMargin ?? "—"}`)}
        ${row("Away split (win %, avg win margin)", `${prof.away?.winPct ?? "—"}${prof.away?.winPct == null ? "" : "%"} · ${prof.away?.avgWinMargin ?? "—"}`)}
      </div>
      <div class="margin-small">Wins by margin band (% of this team's wins${prof.home ? "" : ""}):</div>
      ${bands(prof.wonBandPctOfWins)}
      ${prof.boxscore?.gamesWithStats
        ? `<div class="margin-small">Box-score lines on file for ${prof.boxscore.gamesWithStats} game(s): avg rebounds ${prof.boxscore.avgRebounds ?? "—"}, assists ${prof.boxscore.avgAssists ?? "—"}, turnovers forced ${prof.boxscore.avgTurnoversForced ?? "—"}.</div>`
        : `<div class="margin-small">No rebound/assist/turnover lines stored for this team yet — not estimated.</div>`}
      ${(prof.recent || []).length ? `<details><summary class="margin-small">Last ${prof.recent.length} games</summary>
        ${prof.recent.map((r) => `<div class="mg-line">${esc(r.date)} · ${r.home ? "vs" : "@"} ${esc(r.opp)} · ${r.gf}–${r.ga} (${mgSigned(r.diff)})</div>`).join("")}</details>` : ""}
    </div>`;
  }

  function marginTableHtml(fx) {
    const pred = fx.prediction;
    const probs = marginProbs(fx);
    const key = marginMode;
    const arr = probs[key];
    const modeLabel = key === "any" ? "Either team wins by"
      : key === "home" ? `${fx.home} (home) wins by` : `${fx.away} (away) wins by`;
    const oddsAll = marginOddsAll();
    const rows = arr.map((p, i) => {
      const label = probs.labels[i];
      const stored = oddsAll[marginOddsKey(fx, key, label)] || "";
      return `<tr data-band-row="${i}">
        <td><b>${esc(label)} pts</b></td>
        <td class="prob">${mgPct(p)}</td>
        <td><span class="mg-bar"><i style="width:${Math.min(100, p * 100)}%"></i></span></td>
        <td><input class="mg-odds-input" type="number" min="1.01" step="any" inputmode="decimal"
             data-margin-odds="${i}" data-band-label="${esc(label)}" value="${esc(stored)}" placeholder="odds" aria-label="Bookmaker odds for ${esc(modeLabel)} ${esc(label)} points" /></td>
        <td class="num mg-implied">—</td>
        <td class="num mg-fair">—</td>
        <td class="num mg-ev">—</td>
        <td class="mg-assess none">no price entered</td>
      </tr>`;
    }).join("");
    return `<p class="margin-small">${esc(modeLabel)} each margin band. Model probabilities are
      estimates from stored results — a high probability alone is not value; value needs the
      bookmaker's price. Type the book's decimal odds to compare (implied = 1 ÷ odds; fair =
      implied after removing the overround across this set; EV per unit stake = probability × odds − 1).</p>
      <div class="mg-table-wrap"><table class="mg-table">
        <thead><tr><th>Winning margin</th><th>Model probability</th><th></th><th>Bookmaker odds (you enter)</th><th>Implied</th><th>Fair (no-vig)</th><th>EV / unit stake</th><th>Assessment</th></tr></thead>
        <tbody id="mgTableBody">${rows}</tbody></table></div>
      <div id="mgOverround" class="margin-small" aria-live="polite"></div>
      ${probs.custom ? `<p class="mg-warn">Custom bands (expected differential ${mgSigned(pred.expectedDifferential)} pts, spread σ ${mgNum(pred.sigma)} pts) — not the stored default bands.</p>` : ""}`;
  }

  function refreshMarginValueCells() {
    const fx = marginFixture(marginCurrentKey);
    const body = $("mgTableBody");
    if (!fx || !fx.prediction || !body) return;
    const probs = marginProbs(fx)[marginMode];
    const inputs = [...body.querySelectorAll("[data-margin-odds]")];
    const odds = inputs.map((el) => {
      const v = parseFloat(el.value);
      return Number.isFinite(v) && v > 1 ? v : null;
    });
    const implied = odds.map((o) => (o ? 1 / o : null));
    const entered = implied.filter((x) => x != null);
    const allEntered = entered.length === probs.length && probs.length > 0;
    const sumImplied = entered.reduce((a, b) => a + b, 0);
    inputs.forEach((el, i) => {
      const tr = el.closest("tr");
      const p = probs[i];
      const cellImp = tr.querySelector(".mg-implied");
      const cellFair = tr.querySelector(".mg-fair");
      const cellEv = tr.querySelector(".mg-ev");
      const cellAs = tr.querySelector(".mg-assess");
      if (!odds[i]) {
        cellImp.textContent = "—"; cellFair.textContent = "—"; cellEv.textContent = "—";
        cellAs.textContent = el.value ? "enter odds > 1" : "no price entered";
        cellAs.className = "mg-assess none";
        return;
      }
      cellImp.textContent = mgPct(implied[i]);
      cellFair.textContent = allEntered ? mgPct(implied[i] / sumImplied) : "enter all rows";
      const ev = p * odds[i] - 1;
      cellEv.textContent = mgSigned(ev, 2);
      if (ev > 0) { cellAs.textContent = "positive EV at entered price"; cellAs.className = "mg-assess good"; }
      else if (ev < 0) { cellAs.textContent = "below break-even"; cellAs.className = "mg-assess bad"; }
      else { cellAs.textContent = "exactly break-even"; cellAs.className = "mg-assess none"; }
    });
    const over = $("mgOverround");
    if (over) {
      over.textContent = allEntered
        ? `Entered set sums to ${mgPct(sumImplied)} implied (overround ${mgSigned(sumImplied - 1, 3)} as a fraction, i.e. ${(sumImplied * 100 - 100).toFixed(1)}%). Fair probabilities above divide out that overround. EV uses the raw entered odds.`
        : entered.length
          ? `Overround can only be calculated once every band in this ${marginMode} set has odds (${entered.length}/${probs.length} entered).`
          : "";
    }
  }

  function marginChartHtml(fx) {
    const base = marginData.leagues && marginData.leagues[fx.league];
    if (!base || !base.anyBandPct || !fx.prediction) return "";
    const rows = fx.prediction.probabilities.any.map((p, i) => {
      const hist = base.anyBandPct[i];
      const lbl = (marginData.bands || [])[i]?.label || "";
      return `<div class="margin-small" style="margin-top:6px"><b>${esc(lbl)} pts</b></div>
        <div class="mg-bandrow"><span>model</span><span class="mg-bar"><i style="width:${Math.min(100, p * 100)}%"></i></span><span>${mgPct(p)}</span></div>
        <div class="mg-bandrow"><span>league</span><span class="mg-bar hist"><i style="width:${Math.min(100, hist || 0)}%"></i></span><span>${hist == null ? "—" : `${hist}%`}</span></div>`;
    }).join("");
    return `<div class="margin-panel"><h3>Margin distribution — this fixture vs ${esc(fx.league)} history</h3>
      <div class="margin-small">Green = model for this fixture (either team). Orange = share of all ${base.games} stored
      ${esc(fx.league)} games (${esc(base.dateFrom)} → ${esc(base.dateTo)}) that ended in that band,
      regardless of which team won. The model is fixture-specific; the league line is the raw baseline.</div>
      ${rows}</div>`;
  }

  function renderMarginMatch() {
    const box = $("marginMatchBody");
    if (!box) return;
    const fx = marginData ? marginFixture(marginCurrentKey) : null;
    $("marginMatchKicker").textContent = fx ? (fx.kickoffLabel || "") : "";
    const back = $("marginMatchBack");
    if (back) back.textContent = marginReturnFrom === "outlook" ? "← Back to match outlook" : "← Back to Winning Margin";
    if (!marginData) {
      if (marginLoadError) {
        box.innerHTML = `<div class="empty">Winning-margin data could not be loaded (data/margin.json is rebuilt nightly).<br>
          <button class="chip" id="marginMatchRetry" type="button">Retry</button></div>`;
        $("marginMatchRetry")?.addEventListener("click", () => {
          marginLoadP = null; marginLoadError = false;
          loadMargin().then(() => renderMarginMatch()).catch(() => renderMarginMatch());
        });
      } else {
        box.innerHTML = `<div class="empty">Loading winning-margin analysis…</div>`;
        loadMargin().then(() => { if (activeView === "marginMatch") renderMarginMatch(); })
          .catch(() => renderMarginMatch());
      }
      return;
    }
    if (!fx) {
      box.innerHTML = `<div class="empty">This fixture is not in the latest winning-margin build.
        It may have been added after the nightly build — open it from the Margin list after the next update.</div>`;
      return;
    }
    const pred = fx.prediction;
    const teamsForLeague = (marginData.teams || {})[fx.league] || {};
    const header = `<header class="outlook-head" style="margin:0 -14px">
      <div class="oh-league">🏀 ${esc(fx.league)}</div>
      <h2>${esc(fx.home)} <span style="color:var(--dim);font-weight:500">vs</span> ${esc(fx.away)}</h2>
      <div class="oh-meta"><span>⏱ ${esc(fx.kickoffLabel || fx.date || "")} WAT</span>
      ${fx.venue ? `<span>📍 ${esc(fx.venue)}</span>` : ""}</div></header>`;
    const profiles = marginProfileHtml(fx.home, teamsForLeague[fx.home], "home team") +
      marginProfileHtml(fx.away, teamsForLeague[fx.away], "away team");
    if (!pred) {
      box.innerHTML = header + `<div class="margin-panel">
        <h3>No margin estimate for this fixture yet</h3>
        <p class="margin-small">${esc(fx.unavailableReason || "Insufficient stored history in this competition.")}</p>
        <p class="margin-small">Stored ${esc(fx.league)} games so far: ${fx.sample?.leagueGames ?? 0}.
        Estimates appear automatically once enough results are on file — nothing is filled in with invented numbers.</p></div>` +
        profiles;
      return;
    }
    const c = pred.components;
    const mu = pred.expectedDifferential;
    const favoured = mu >= 0 ? fx.home : fx.away;
    const stat = (v, label) => `<div class="mg-stat"><b>${v}</b><span>${label}</span></div>`;
    const modeBtn = (mode, label) =>
      `<button type="button" data-margin-mode="${mode}" class="${marginMode === mode ? "active" : ""}">${label}</button>`;
    const bandsText = marginBandsCustom
      ? marginBandsCustom.map((b) => (b.hi == null ? `${b.lo}+` : `${b.lo}-${b.hi}`)).join(",")
      : "1-5,6-10,11-15,16-20,21-25,26-30,31+";
    const h2hHtml = (fx.h2h && fx.h2h.length)
      ? fx.h2h.map((g) => `<div class="mg-line">${esc(g.date)} · ${esc(g.home)} ${g.hs}–${g.as} ${esc(g.away)} (home margin ${mgSigned(g.marginHome, 0)})</div>`).join("")
      : `<div class="margin-small">No previous meetings between these teams in this competition on file.</div>`;
    box.innerHTML = header + `
      <div class="mg-cards">
        ${stat(`${esc(favoured)} by ${mgNum(Math.abs(mu))}`, "expected margin (points)")}
        ${stat(mgPct(pred.winProb.home, 0), `${esc(fx.home)} win probability`)}
        ${stat(mgPct(pred.winProb.away, 0), `${esc(fx.away)} win probability`)}
        ${stat(`${esc(pred.mostLikely.any.bandLabel)} pts (${mgPct(pred.mostLikely.any.p)})`, "most likely margin, either team")}
        ${stat(`${esc(pred.confidence.label)} (${pred.confidence.score}/100)`, "data-quality confidence (same for all bands)")}
        ${stat(`${pred.sample.homeGames} / ${pred.sample.awayGames}`, "stored games: home team / away team")}
      </div>
      <p class="margin-small">The confidence score (x/100) measures the stored data behind this match's model — it is identical for every band and every view (Any/Home/Away), and is <b>not</b> the chance of any band. Choose a band by the Model probability column; even the most likely single band is usually only ~25–40%.</p>
      ${(pred.warnings || []).map((w) => `<div class="mg-warn">⚠ ${esc(w)}</div>`).join("")}
      <div class="margin-panel">
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <div class="seg" role="group" aria-label="Margin perspective">
            ${modeBtn("any", "Any team")}${modeBtn("home", "Home team")}${modeBtn("away", "Away team")}
          </div>
          <span class="margin-small">Home = ${esc(fx.home)} wins by the band · Away = ${esc(fx.away)} wins by the band · Any = either team</span>
        </div>
        <div id="mgTableBox">${marginTableHtml(fx)}</div>
      </div>
      <details class="margin-panel">
        <summary>Custom margin bands</summary>
        <p class="margin-small">Bookmaker markets vary. Bands must start at 1, run contiguously, and end open-ended.
        Probabilities are recomputed from this fixture's expected differential (${mgSigned(mu)} pts) and spread (σ ${mgNum(pred.sigma)} pts).</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <input class="search" id="mgBandsInput" type="text" value="${esc(bandsText)}" style="flex:1;min-width:220px" aria-label="Custom margin bands" />
          <button class="chip" id="mgBandsApply" type="button">Apply bands</button>
          <button class="chip" id="mgBandsReset" type="button">Default bands</button>
        </div>
        <div id="mgBandsError" class="mg-warn" aria-live="polite"></div>
      </details>
      ${marginChartHtml(fx)}
      <div class="margin-panel">
        <h3>How the estimate is built</h3>
        <div class="mg-kv">
          <div><span>Opponent-adjusted rating — home</span><b>${mgSigned(c.ratingHome)}</b></div>
          <div><span>Opponent-adjusted rating — away</span><b>${mgSigned(c.ratingAway)}</b></div>
          <div><span>${esc(fx.league)} home advantage (fitted, not raw mean)</span><b>${mgSigned(c.homeAdvantage)} pts</b></div>
          <div><span>Rating-model margin</span><b>${mgSigned(c.muRating)} pts</b></div>
          <div><span>Scoring-model margin (offence/defence)</span><b>${mgSigned(c.muPoints)} pts</b></div>
          <div><span>Recent-trend adjustment (last 5, shrunk)</span><b>${mgSigned(c.trendAdjustment)} pts</b></div>
          <div><span>Head-to-head adjustment (shrunk, capped ±3)</span><b>${mgSigned(c.h2hAdjustment)} pts</b></div>
          <div><span>Expected points — home / away (scoring model)</span><b>${mgNum(pred.expectedPointsHome, 0)} / ${mgNum(pred.expectedPointsAway, 0)}</b></div>
          <div><span>Margin spread σ (${esc(fx.league)} residuals)</span><b>${mgNum(pred.sigma)} pts</b></div>
          <div><span>League games behind this estimate</span><b>${pred.sample.leagueGames}</b></div>
        </div>
        <p class="margin-small">Ratings use recency-weighted, opponent-adjusted point differentials for this
        competition only. Head-to-head is kept separate from recent form and shrunk hard because squads change.
        Player injuries are not used — the current data pipeline stores no reliable injury feed, so nothing is invented there.</p>
      </div>
      <div class="margin-panel">
        <h3>Head-to-head (${pred.sample.h2hGames} meeting(s) in ${esc(fx.league)})</h3>
        ${h2hHtml}
        <p class="margin-small">Shown for context; the model applies only a small shrunk residual adjustment
        (${mgSigned(c.h2hAdjustment)} pts), never the raw meetings average on its own.</p>
      </div>
      ${profiles}
      <p class="note small">Built ${esc(marginData.generatedAt || "")} from stored ESPN results
      (this competition as of ${esc((marginData.leagues || {})[fx.league]?.dateTo || "—")}). Probabilities are
      estimates with real uncertainty — see the Backtest panel in Winning Margin for how this model has
      actually performed on past games. Odds shown are only the ones you typed; check they are still current.</p>`;
    $("mgBandsApply")?.addEventListener("click", () => {
      try {
        marginBandsCustom = parseMarginBands($("mgBandsInput").value);
        renderMarginMatch();
      } catch (e) {
        const err = $("mgBandsError");
        if (err) err.textContent = e.message;
      }
    });
    $("mgBandsReset")?.addEventListener("click", () => {
      marginBandsCustom = null;
      renderMarginMatch();
    });
    refreshMarginValueCells();
  }

  function openMarginMatch(key, fromView, trigger) {
    marginCurrentKey = key;
    marginReturnFrom = fromView || "margin";
    marginMode = "any";
    marginBandsCustom = null;
    const root = $(fromView === "outlook" ? "view-outlook" : "view-margin");
    const anchors = root ? [...root.querySelectorAll("[data-margin-open]")]
      .filter((el) => el.getAttribute("data-margin-open") === key) : [];
    marginReturn = { from: marginReturnFrom, key, index: anchors.indexOf(trigger),
      y: window.scrollY, top: trigger?.getBoundingClientRect?.().top };
    const go = () => { renderMarginMatch(); navigate("marginMatch", { restore: marginReturn, key }); };
    if (marginData) go();
    else loadMargin().then(go).catch(go);
  }

  async function renderOutlookMargin(m) {
    const slot = $("marginOutlookSlot");
    if (!slot) return;
    try {
      const d = await loadMargin();
      if (!current || current.key !== m.key) return;
      const fx = (d.fixtures || []).find((f) => f.key === m.key);
      if (!fx) {
        slot.innerHTML = `<div class="ot-note">Winning-margin analysis builds nightly — this fixture should appear in the Margin tab once included.</div>`;
        return;
      }
      const p = fx.prediction;
      slot.innerHTML = `<div class="ot-section"><h4>📏 Winning margin</h4>
        ${p ? `<div class="margin-small" style="color:var(--text)">Expected margin: <b>${esc(p.expectedDifferential >= 0 ? fx.home : fx.away)} by ${mgNum(Math.abs(p.expectedDifferential))} pts</b> ·
          most likely (either team) <b>${esc(p.mostLikely.any.bandLabel)} pts</b> (${mgPct(p.mostLikely.any.p)}) ·
          home win ${mgPct(p.winProb.home, 0)} / away ${mgPct(p.winProb.away, 0)} ·
          confidence ${esc(p.confidence.label)} (${p.confidence.score}/100, data quality)</div>`
          : `<div class="margin-small" style="color:var(--text)">No estimate yet — ${esc(fx.unavailableReason || "insufficient history in this competition")}.</div>`}
        <button class="chip" type="button" data-margin-open="${esc(fx.key)}" style="margin-top:8px">Open winning-margin analysis →</button>
      </div>`;
    } catch {
      if (current && current.key === m.key) {
        slot.innerHTML = `<div class="ot-note">Winning-margin data could not be loaded right now — the Margin tab retries nightly builds.</div>`;
      }
    }
  }
  /* ------------------------------------------------ flex calculator -- */
  /* Maths lives in flex.js (window.HSFlex, unit-tested). The calculator asks
     for the bookmaker's OWN fixed Flex odds; it never derives them. */
  let flexLegState = [
    { label: "Example leg 1", odds: "1.80", p: "58" },
    { label: "Example leg 2", odds: "1.75", p: "55" },
    { label: "Example leg 3", odds: "1.90", p: "52" },
    { label: "Example leg 4", odds: "1.70", p: "60" },
  ];

  function renderFlexLegs() {
    const box = $("flexLegs");
    if (!box) return;
    box.innerHTML = flexLegState.map((l, i) => `<div class="flex-leg" data-flex-row="${i}">
      <input type="text" class="flex-label" value="${esc(l.label)}" placeholder="Selection (optional)" aria-label="Selection label ${i + 1}" />
      <input type="number" class="flex-odds" min="1.01" step="any" inputmode="decimal" value="${esc(l.odds)}" placeholder="1.80" aria-label="Decimal odds ${i + 1}" />
      <input type="number" class="flex-prob" min="0" max="100" step="any" inputmode="decimal" value="${esc(l.p)}" placeholder="55" aria-label="Estimated probability percent ${i + 1}" />
      <button class="icon-btn" type="button" data-flex-remove="${i}" title="Remove leg" aria-label="Remove leg ${i + 1}">×</button>
    </div>`).join("");
  }

  function readFlexLegs() {
    const rows = [...document.querySelectorAll("#flexLegs .flex-leg")];
    const legs = [];
    const problems = [];
    rows.forEach((row, i) => {
      const odds = parseFloat(row.querySelector(".flex-odds")?.value);
      const probPct = parseFloat(row.querySelector(".flex-prob")?.value);
      if (!Number.isFinite(odds) || odds <= 1) problems.push(`leg ${i + 1}: enter decimal odds above 1.00`);
      else if (!Number.isFinite(probPct) || probPct < 0 || probPct > 100) problems.push(`leg ${i + 1}: enter an estimated probability between 0 and 100%`);
      else legs.push({ odds, p: probPct / 100 });
    });
    return { legs, problems };
  }

  function renderFlexResults() {
    const box = $("flexResults");
    if (!box) return;
    const F = window.HSFlex;
    if (!F) {
      box.innerHTML = `<p class="mg-warn">The Flex maths module (flex.js) failed to load — probabilities are unavailable right now.</p>`;
      return;
    }
    const stake = parseFloat($("flexStake")?.value);
    let threshold = parseInt($("flexThreshold")?.value, 10);
    const flexOddsRaw = parseFloat($("flexOdds")?.value);
    const flexOdds = Number.isFinite(flexOddsRaw) && flexOddsRaw >= 1 ? flexOddsRaw : null;
    const { legs, problems } = readFlexLegs();
    if (problems.length || !legs.length || !Number.isFinite(stake) || stake < 0) {
      box.innerHTML = `<p class="mg-warn">${esc(problems[0] || "Enter a stake of 0 or more and complete every leg.")}</p>`;
      return;
    }
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > legs.length) {
      box.innerHTML = `<p class="mg-warn">Threshold must be between 1 and ${legs.length} (the number of selections).</p>`;
      return;
    }
    const maxLosses = legs.length - threshold;
    const s = F.summarise(legs, stake, threshold, flexOdds, maxLosses);
    const money = (x) => (x == null ? "—" : Number(x).toLocaleString(undefined, { maximumFractionDigits: 2, minimumFractionDigits: 2 }));
    const pct = (p) => mgPct(p);
    const stat = (v, label) => `<div class="mg-stat"><b>${v}</b><span>${label}</span></div>`;
    const fx = s.fixedFlex, ord = s.ordinary;
    const lossRows = s.distributionWins.map((pWin, wins) => {
      const losses = legs.length - wins;
      return `<tr><td>${losses}</td><td>${pct(pWin)}</td></tr>`;
    }).join("");
    box.innerHTML = `
      <div class="mg-cards">
        ${stat(pct(fx.pMeet), `chance of meeting the Flex threshold (≥ ${threshold} of ${legs.length} correct)`)}
        ${stat(pct(fx.pExceed), `chance of exceeding it (≥ ${threshold + 1} correct)`)}
        ${stat(pct(ord.pAll), "chance every leg lands (ordinary accumulator)")}
        ${stat(mgNum(ord.totalOdds, 2), "ordinary accumulator total odds (product of legs)")}
        ${stat(`${money(ord.expectedPayout)} (net ${money(ord.expectedNet)})`, "ordinary accumulator expected payout on this stake")}
        ${stat(pct(ord.breakEvenUniformP), "uniform per-leg break-even probability (ordinary)")}
      </div>
      <div class="margin-panel" style="margin:10px 0">
        <h3 style="font-size:13px">Fixed-odds Flex at your threshold (${threshold} of ${legs.length})</h3>
        ${flexOdds
          ? `<div class="mg-kv">
               <div><span>Book's fixed Flex odds entered</span><b>${mgNum(flexOdds, 2)}</b></div>
               <div><span>Expected payout</span><b>${money(fx.expectedPayout)}</b></div>
               <div><span>Expected net profit / loss</span><b>${money(fx.expectedNet)}</b></div>
               <div><span>Break-even probability of meeting threshold</span><b>${pct(fx.breakEvenProb)}</b></div>
               <div><span>Break-even uniform per-leg probability</span><b>${fx.breakEvenUniformP == null ? "—" : pct(fx.breakEvenUniformP)}</b></div>
             </div>
             <p class="margin-small">Under the documented SportyBet Flexible shape this payout is fixed once the
             threshold is met — landing extra legs beyond ${threshold} does not increase it (their worked example:
             need 5+ of 7 at fixed odds 15). Your book's slip price governs; this uses only the odds you typed.</p>`
          : `<p class="margin-small">Enter your bookmaker's fixed Flex odds for “${threshold} of ${legs.length} correct” above to price this properly.
             The probabilities above need no odds. Do not estimate the fixed odds by multiplying the leg odds — that describes an ordinary accumulator, not a Flex.</p>`}
        <div class="mg-kv">
          <div><span>Surviving-legs approximation (site tickets model, not a book rule)</span><b>expected payout ${money(s.surviving?.expectedPayout)}</b></div>
          <div><span>…expected net under that approximation</span><b>${money(s.surviving?.expectedNet)}</b></div>
        </div>
        <p class="margin-small">“Surviving legs” pays stake × product of the winning legs' odds when at most
        ${maxLosses} leg(s) lose (the arithmetic behind this site's daily tickets). It is labelled an approximation
        because bookmakers price Flex differently — check your slip's own figures before staking.</p>
      </div>
      <h4 style="margin:12px 0 4px">Threshold comparison (same legs &amp; stakes)</h4>
      <div class="mg-table-wrap"><table class="mg-comp-table">
        <thead><tr><th>Requirement</th><th>P(meet threshold)</th><th>P(exceed threshold)</th></tr></thead>
        <tbody>
          <tr><td>Ordinary accumulator (all ${legs.length} correct)</td><td>${pct(ord.pAll)}</td><td>—</td></tr>
          ${s.thresholdTable.map((r) => `<tr><td>Flex ${r.threshold} of ${legs.length}${r.threshold === 3 ? " (Flex 3)" : ""}${r.threshold === 4 ? " (Flex 4)" : ""}</td><td>${pct(r.pMeet)}</td><td>${pct(r.pExceed)}</td></tr>`).join("")}
        </tbody></table></div>
      <p class="margin-small">Each threshold carries its own fixed odds at a real bookmaker — the table compares
      probabilities only. Lowering the threshold raises the chance of a return but the book cuts the fixed odds accordingly.</p>
      <details><summary class="margin-small">Losing-legs distribution</summary>
        <div class="mg-table-wrap"><table class="mg-comp-table"><thead><tr><th>Losing legs</th><th>Probability</th></tr></thead>
        <tbody>${[...s.distributionWins].map((pWin, wins) => `<tr><td>${legs.length - wins}</td><td>${pct(pWin)}</td></tr>`).join("")}</tbody></table></div>
      </details>`;
  }

  function bindMargin() {
    // filters
    marginFilterLoad();
    for (const id of ["marginLeague", "marginDate", "marginWindow"]) {
      $(id)?.addEventListener("change", (e) => {
        if (e.target.id === "marginWindow") {
          marginWinH = +e.target.value || 0;
          marginFilterSave();
        }
        renderMarginList();
      });
    }
    document.addEventListener("click", (e) => {
      const st = e.target.closest("[data-mstatus]");
      if (st) {
        marginStatusFilter = st.dataset.mstatus;
        syncMarginSegs(); marginFilterSave(); renderMarginList();
        return;
      }
      const so = e.target.closest("[data-msort]");
      if (so) {
        marginSort = so.dataset.msort;
        syncMarginSegs(); marginFilterSave(); renderMarginList();
      }
    });
    $("marginSearch")?.addEventListener("input", () => renderMarginList());
    $("marginProbFirst")?.addEventListener("click", () => {
      marginProbFirst = !marginProbFirst;
      syncMarginProbFirst(); marginFilterSave(); renderMarginList();
    });
    $("marginReset")?.addEventListener("click", () => {
      if ($("marginLeague")) $("marginLeague").value = "";
      if ($("marginSearch")) $("marginSearch").value = "";
      if ($("marginDate")) $("marginDate").value = "";
      if ($("marginWindow")) $("marginWindow").value = "0";
      marginWinH = 0; marginStatusFilter = "all"; marginSort = "likely"; marginProbFirst = true;
      syncMarginSegs(); syncMarginProbFirst(); marginFilterSave();
      renderMarginList();
    });
    // margin finder controls
    finderLoadPrefs();
    marginTotalsLoadPrefs();
    document.addEventListener("click", (e) => {
      const seg = e.target.closest("[data-finder-mode]");
      if (seg) {
        finderMode = seg.dataset.finderMode;
        finderSavePrefs(); renderMarginFinder();
        return;
      }
      const pill = e.target.closest("[data-finder-band]");
      if (pill) {
        finderBandIdx = +pill.dataset.finderBand;
        finderSavePrefs(); renderMarginFinder();
      }
    });
    $("finderMin")?.addEventListener("input", (e) => {
      finderMinPct = +e.target.value;
      finderSavePrefs(); renderMarginFinder();
    });
    $("finderTeam")?.addEventListener("input", () => {
      finderSavePrefs(); renderMarginFinder();
    });
    for (const id of ["finderLo", "finderHi"]) {
      $(id)?.addEventListener("input", () => {
        finderBandIdx = -1;
        finderSavePrefs(); renderMarginFinder();
      });
    }
    renderMarginFinder();
    // total-points finder controls (panel above the margin finder)
    document.addEventListener("click", (e) => {
      const pill = e.target.closest("[data-totals-band]");
      if (pill) {
        totalsBandIdx = +pill.dataset.totalsBand;
        marginTotalsSavePrefs(); renderMarginTotals();
      }
    });
    $("totalsMin")?.addEventListener("input", (e) => {
      totalsMinPct = +e.target.value;
      marginTotalsSavePrefs(); renderMarginTotals();
    });
    $("totalsTeam")?.addEventListener("input", () => {
      marginTotalsSavePrefs(); renderMarginTotals();
    });
    for (const id of ["totalsLo", "totalsHi"]) {
      $(id)?.addEventListener("input", () => {
        totalsBandIdx = -1;
        marginTotalsSavePrefs(); renderMarginTotals();
      });
    }
    renderMarginTotals();
    // keyboard: Enter/Space opens a margin card like a click
    document.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target?.matches?.("[data-margin-open]") &&
          e.target.tagName !== "BUTTON" && e.target.tagName !== "INPUT") {
        e.preventDefault();
        openMarginMatch(e.target.getAttribute("data-margin-open"), activeView, e.target);
      }
    });
    // detail: mode switch + odds inputs
    document.addEventListener("click", (e) => {
      const modeBtn = e.target.closest("[data-margin-mode]");
      if (modeBtn) {
        marginMode = modeBtn.dataset.marginMode;
        renderMarginMatch();
        return;
      }
      const rm = e.target.closest("[data-flex-remove]");
      if (rm) {
        const i = +rm.dataset.flexRemove;
        flexLegState.splice(i, 1);
        if (!flexLegState.length) flexLegState.push({ label: "", odds: "", p: "" });
        renderFlexLegs(); renderFlexResults();
      }
    });
    document.addEventListener("input", (e) => {
      if (e.target.matches?.("[data-margin-odds]")) {
        const fx = marginFixture(marginCurrentKey);
        if (!fx) return;
        marginOddsSet(marginOddsKey(fx, marginMode, e.target.dataset.bandLabel), e.target.value.trim() || null);
        refreshMarginValueCells();
        return;
      }
      if (e.target.closest?.("#marginFlexPanel")) renderFlexResults();
    });
    $("marginMatchBack")?.addEventListener("click", () => {
      if (navState()?.view === "marginMatch") history.back();
      else showView(marginReturnFrom || "margin", marginReturn);
    });
    // flex calculator controls
    renderFlexLegs();
    renderFlexResults();
    $("flexAddLeg")?.addEventListener("click", () => {
      if (flexLegState.length >= 20) return;
      flexLegState.push({ label: "", odds: "", p: "" });
      renderFlexLegs();
      const thr = $("flexThreshold");
      if (thr && (+thr.value > flexLegState.length)) thr.value = flexLegState.length;
      renderFlexResults();
    });
    $("flexExample")?.addEventListener("click", () => {
      flexLegState = [
        { label: "Example leg 1", odds: "1.80", p: "58" },
        { label: "Example leg 2", odds: "1.75", p: "55" },
        { label: "Example leg 3", odds: "1.90", p: "52" },
        { label: "Example leg 4", odds: "1.70", p: "60" },
      ];
      if ($("flexStake")) $("flexStake").value = "100";
      if ($("flexThreshold")) $("flexThreshold").value = "3";
      if ($("flexOdds")) $("flexOdds").value = "";
      renderFlexLegs(); renderFlexResults();
    });
  }

  /* -------------------------------------------------------------- boot --- */
  function bindNav() {
    history.replaceState({ hsNav: navSession, view: "home" }, "");
    history.scrollRestoration = "manual";
    window.addEventListener("popstate", () => {
      const route = navState();
      if (route?.view === "marginMatch") {
        marginCurrentKey = route.key;
        marginReturnFrom = route.from || "margin";
        marginMode = "any"; marginBandsCustom = null;
        loadMargin().then(() => { renderMarginMatch(); showView("marginMatch", route.restore); })
          .catch(() => { renderMarginMatch(); showView("marginMatch", route.restore); });
        return;
      }
      if (route?.view === "margin") {
        marginReturnFrom = "margin";
        loadMargin().then(() => renderMarginList()).catch(() => renderMarginList());
      }
      if (route?.view === "outlook") {
        const match = allCards.find((c) => c.key === route.key);
        if (match) {
          outlookReturn = { from: route.from };
          current = match;
          renderOutlook();
          showView("outlook", route.restore);
          return;
        }
      }
      showView(viewNames[route?.view] ? route.view : "home", route?.restore);
    });
    $("botnav").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-view]");
      if (!b) return;
      if ((activeView === "outlook" || activeView === "marginMatch") && b.dataset.view === navState()?.from) history.back();
      else navigate(b.dataset.view);
    });
    $("outlookBack").addEventListener("click", () => {
      if (navState()?.view === "outlook") history.back();
      else showView(outlookReturn?.from || "home", outlookReturn);
    });
    for (const button of document.querySelectorAll("[data-return-home]")) {
      button.addEventListener("click", () => {
        if (navState()?.from === "home") history.back();
        else navigate("home");
      });
    }
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("aiSheet").classList.contains("hidden")) closeSheet();
    });
    $("outlookTabs").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-ot]");
      if (!b) return;
      [...$( "outlookTabs").children].forEach((x) => x.classList.toggle("active", x === b));
      $("ot-ai").classList.toggle("on", b.dataset.ot === "ai");
      $("ot-aisug").classList.toggle("on", b.dataset.ot === "sug");
      if (b.dataset.ot === "ai" && !$("ot-ai").hasChildNodes()) renderAI();
      if (b.dataset.ot === "sug" && !$("ot-aisug").hasChildNodes()) renderAiSuggestions();
    });
    $("homeSports").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-hs]");
      if (!b) return;
      if (homeSport === b.dataset.hs) return;
      homeSport = b.dataset.hs;
      Object.assign(hf, { type: "", market: "", league: "", polarity: "", min: "", q: "", when: "all", picks: false });
      for (const id of ["homeSearch", "home-polarity", "home-min"]) $(id).value = "";
      renderHomeFilters();
      resetLineFilter();
      saveHomeSelection();
      renderSportChips();
      renderHome();
    });
    $("aiSettingsBtn").addEventListener("click", openAiSheet);
    $("aiSheet").addEventListener("click", (e) => { if (e.target === $("aiSheet")) closeSheet(); });

    $("homeFeed").addEventListener("toggle", (e) => {
      const details = e.target;
      if (!details.matches("details[data-home-suggestions]")) return;
      const key = details.closest(".mcard")?.dataset.open;
      if (!key) return;
      if (!details.open) { homeExpanded.delete(key); return; }
      homeExpanded.add(key);
      const m = allCards.find((card) => card.key === key);
      if (!m || m.sport !== "football" || homeContextChecks.has(key) || getContext(m)) return;
      homeContextChecks.add(key);
      const pending = loadContext(m);
      details.querySelector("[data-context-receipt]").textContent = contextCoverage(m);
      pending.finally(() => homeContextChecks.delete(key));
    }, true);

    // delegated clicks: open outlook, star picks, metric sheets, track actions
    document.addEventListener("click", (e) => {
      if (e.target.closest("details[data-home-suggestions] summary")) return;
      const marginOpen = e.target.closest("[data-margin-open]");
      if (marginOpen) { openMarginMatch(marginOpen.dataset.marginOpen, activeView, marginOpen); return; }
      const rank = e.target.closest("[data-home-rank]");
      if (rank) {
        const m = allCards.find((c) => c.key === rank.dataset.homeRank);
        if (!m || homeRankingBusy.has(m.key)) return;
        const refresh = () => refreshHomeReview(m);
        homeRankingBusy.add(m.key);
        refresh();
        const key = homeReviewKey(m);
        loadAiSuggestions(m, true, null, homeReviewOptions(m)).finally(() => { homeRankingBusy.delete(m.key); homeRankingTried.add(key); refresh(); });
        return;
      }
      const review = e.target.closest("[data-home-analyze]");
      if (review) {
        const m = allCards.find((c) => c.key === review.dataset.homeAnalyze);
        if (!m || homeAnalysis.has(m.key)) return;
        const selected = homeCandidate(m);
        if (!selected) return;
        homeAnalysis.add(m.key);
        renderHome();
        loadAiSuggestions(m, true, selected).finally(() => { homeAnalysis.delete(m.key); renderHome(); });
        return;
      }
      const star = e.target.closest("[data-star]");
      if (star) {
        e.stopPropagation();
        const m = current && star.closest("#view-outlook") ? current
          : allCards.find((c) => c.key === star.closest("[data-open]")?.dataset.open);
        if (!m) return;
        const pair = pairFor(m, star.closest("#view-outlook") ? null : hf.type);
        const p = [pair.opt, pair.safe].find((x) => x?.type === star.dataset.star)
          || (m.top3 || []).find((x) => x.type === star.dataset.star)
          || (m.pool || []).find((x) => x.type === star.dataset.star);
        if (p) {
          Track.toggle(m, p);
          document.querySelectorAll(`[data-star="${CSS.escape(p.type)}"]`).forEach((btn) => {
            btn.classList.toggle("on", Track.has(m, p));
          });
        }
        return;
      }
      const metric = e.target.closest("[data-metric]");
      if (metric && current) {
        openMetricSheet(metric.dataset.metric, metric.dataset.side || "home");
        return;
      }
      const un = e.target.closest("[data-unstar]");
      if (un) {
        Track.unstar(un.dataset.unstar);
        renderTrack();
        return;
      }
      const openT = e.target.closest("[data-open-track]");
      if (openT) {
        if (allCards.some((c) => c.key === openT.dataset.openTrack)) openOutlook(openT.dataset.openTrack, openT);
        return;
      }
      const card = e.target.closest("[data-open]");
      if (card) openOutlook(card.dataset.open, card);
    });
  }

  let feedTries = 0;

  // The feed must NEVER leave the static "Loading matches…" placeholder on
  // screen: 12s timeout, two automatic retries, then a visible error card
  // with a Retry button — and rebuild() itself is guarded so one bad card
  // can't kill the whole page.
  async function loadFeed() {
    try {
      const r = await fetch("./data/matches.json", {
        cache: "no-cache",
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout
          ? AbortSignal.timeout(12000) : undefined,
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      footballFeed = await r.json();
      feedTries = 0;
    } catch {
      feedTries += 1;
      if (feedTries <= 2) {
        const feed = $("homeFeed");
        if (feed && feed.querySelector(".empty")) {
          feed.innerHTML = `<div class="empty">Loading matches… (retry ${feedTries}/2)</div>`;
        }
        setTimeout(loadFeed, 1200 * feedTries);
        return; // keep the placeholder while the automatic retry runs
      }
      footballFeed = { matches: [], failed: true };
    }
    safeRebuild();
  }

  function safeRebuild() {
    try {
      rebuild();
    } catch {
      const feed = $("homeFeed");
      if (feed) {
        feed.innerHTML = `<div class="feed-empty"><b>Something broke while drawing the feed.</b><br>
          Press Retry — and if it persists, the console will show why.</div>
          <div style="text-align:center;margin-top:10px">
            <button class="btn-solid" id="feedRetry">Retry</button></div>`;
        const b = $("feedRetry");
        if (b) b.onclick = retryFeed;
      }
    }
  }

  function retryFeed() {
    const feed = $("homeFeed");
    if (feed) feed.innerHTML = `<div class="empty">Loading matches…</div>`;
    feedTries = 0;
    loadFeed();
  }

  async function loadSportsFeed() {
    sportsLoad = "loading";
    if (!["all", "football"].includes(homeSport)) renderHome();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch("./data/sports.json", { cache: "no-cache", signal: AbortSignal.timeout?.(15000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        sportsPayload = await r.json();
        otherCards = normalizeOther(sportsPayload);
        sportsLoad = "ready";
        safeRebuild();
        return;
      } catch { /* retry once */ }
    }
    sportsLoad = "failed";
    if (!["all", "football"].includes(homeSport)) renderHome();
  }

  async function boot() {
    restoreHomeSelection();
    refreshHomeOptions();
    renderLineFilters();
    renderSportChips();
    renderHomeFilters();
    bindHomeFilters();
    homeDesktop.addEventListener("change", () => { if (allCards.length) renderHome(); });
    bindNav();
    bindMargin();
    badge();
    loadFeed();
    setTimeout(loadSportsFeed, 250);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && allCards.length && $("view-home").classList.contains("on")) renderHome();
    });
    setInterval(tickCountdowns, 30000);
  }

  window.HS_pickLineLabel = (row) => {
    const p = { type: row.type, label: row.typeLabel, market: row.market, team: row.team };
    return pickMarket(p) && /\b(over|under)\s+\d/i.test(p.label || "") ? lbl(p) : row.typeLabel;
  };
  boot();
})();
