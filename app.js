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

  let footballFeed = { matches: [] };
  let sportsPayload = null;
  let otherCards = [];
  let allCards = [];
  let homeSport = "all";
  let current = null;          // match open in the outlook
  let aiBusy = false;

  /* ------------------------------------------------------------- utils -- */
  // WAT (UTC+1) calendar date for a ms timestamp or now
  function watDate(ms) {
    return new Date((ms ?? Date.now()) + 3600e3).toISOString().slice(0, 10);
  }

  function cdText(ts) {
    const hrs = (ts * 1000 - Date.now()) / 3600e3;
    if (hrs < -1) return "started";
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
          type: p.type, label: p.label, team: p.team || "",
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
      for (const { e, live } of entries) {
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
            hasHistory: true,
            pool: [], top3: [], form: null, timing: null, metrics: null,
          };
          groups.set(key, g);
        }
        if (e.team === n.homeTeam) g.home.form = e.form || g.home.form;
        else if (e.team === n.awayTeam) g.away.form = e.form || g.away.form;
        g.pool.push({ e, live });
      }
      for (const g of groups.values()) {
        const seen = new Map();
        for (const { e, live } of g.pool) {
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
        g.pool = [...seen.values()].sort((a, b) => b.confidence - a.confidence);
        g.top3 = g.pool.slice(0, 3);
        out.push(g);
      }
    }
    return out;
  }

  function rebuild() {
    allCards = [...normalizeFootball(footballFeed), ...otherCards];
    renderHome();
  }

  /* -------------------------------------------------------------- home -- */
  function renderSportChips() {
    $("homeSports").innerHTML = HOME_SPORTS
      .map(([id, label]) => `<button class="chip ${id === homeSport ? "active" : ""}" data-hs="${id}">${label}</button>`)
      .join("");
  }

  function pickRow(m, p, first) {
    return `<div class="pick${first ? " first" : ""}">
      <span class="rk">${first ? "1" : ""}</span>
      <span class="plabel">${esc(p.label)}${p.side && p.side !== "match" ? `<span class="side-tag">${p.side}</span>` : ""}</span>
      <span class="conf"><span class="num">${p.confidence}%</span>
        <span class="bar"><i style="width:${Math.min(100, p.confidence)}%"></i></span></span>
      <span class="odds"><b>${p.safeOdds}</b> / ${p.optimisticOdds}${starBtn(m, p, "star-btn")}</span>
    </div>`;
  }

  function matchCard(m) {
    const other = m.sport !== "football";
    const lgTag = other
      ? `<span class="lg-tag other">${SPORT_ICON[m.sport] || ""} ${esc(m.league)}</span>`
      : `<span class="lg-tag">${esc(m.league)}</span>`;
    const picks = m.top3.length
      ? m.top3.map((p, i) => pickRow(m, p, i === 0)).join("")
      : `<div class="no-picks">No stored history for both teams yet — picks appear once the model has games on file.</div>`;
    return `<article class="mcard" data-open="${esc(m.key)}">
      <div class="mcard-top">${lgTag}<span>${esc(m.kickoffLabel)}</span>
        <span class="cd" data-ts="${m.ts}">${cdText(m.ts)}</span></div>
      <div class="mcard-teams">
        <div class="tm"><b>${esc(m.home.name)}</b><div class="form-dots">${formDots(m.home.form)}</div></div>
        <span class="vs">VS</span>
        <div class="tm away"><b>${esc(m.away.name)}</b><div class="form-dots">${formDots(m.away.form, true)}</div></div>
      </div>
      <div class="picks">
        <div class="picks-head"><span>AI top picks</span>
          <span class="legend">safe / optimistic odds</span></div>
        ${picks}
      </div>
      <button class="open-outlook">View match outlook →</button>
    </article>`;
  }

  function renderHome() {
    const cards = allCards
      .filter((c) => homeSport === "all" || c.sport === homeSport)
      .sort((a, b) => a.ts - b.ts);
    const feed = $("homeFeed");
    if (!cards.length) {
      feed.innerHTML = `<div class="feed-empty"><b>No fixtures in the feed yet.</b><br>
        The nightly pipeline rebuilds it from ESPN + the stored model — if this
        persists, check the Actions tab. Other sports may still be loading…</div>`;
    } else {
      const byDay = new Map();
      for (const c of cards) {
        if (!byDay.has(c.date)) byDay.set(c.date, []);
        byDay.get(c.date).push(c);
      }
      let html = "";
      for (const [date, list] of byDay) {
        const [label, isToday] = dayLabel(date);
        html += `<div class="day-label${isToday ? " today" : ""}">${esc(label)} <span>${date} · ${list.length} match${list.length > 1 ? "es" : ""}</span></div>`;
        html += list.map(matchCard).join("");
      }
      feed.innerHTML = html;
    }
    const withPicks = cards.filter((c) => c.top3.length).length;
    const gen = footballFeed.generatedAt ? new Date(footballFeed.generatedAt) : null;
    const genTxt = gen && !isNaN(gen)
      ? `updated ${gen.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Africa/Lagos" })} ${gen.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" })}`
      : "kickoffs WAT";
    $("homeSub").textContent = cards.length
      ? `${cards.length} matches · ${withPicks} with AI picks · ${genTxt}`
      : `AI match picks · kickoffs WAT`;
    tickCountdowns();
  }

  /* ----------------------------------------------------------- outlook -- */
  function openOutlook(key) {
    const m = allCards.find((c) => c.key === key);
    if (!m) return;
    current = m;
    renderOutlook();
    showView("outlook");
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
    // reset to the AI tab every time a match is opened
    [...$("outlookTabs").children].forEach((b) => b.classList.toggle("active", b.dataset.ot === "ai"));
    $("ot-ai").classList.add("on");
    $("ot-data").classList.remove("on");
    renderAI();
    renderData();
  }

  function heroPick(m, p, i) {
    const why = p.hits != null
      ? `hit ${p.hits} of the last ${p.games} games`
      : (p.record ? `record ${p.record}` : "");
    return `<div class="hero-pick${i === 0 ? " first" : ""}">
      <div class="hp-rank">${i + 1}</div>
      <div>
        <div class="hp-label">${esc(p.label)}${p.side && p.side !== "match" ? ` <span style="color:var(--muted);font-weight:500;font-size:12px">${esc(p.side)}</span>` : ""}</div>
        <div class="hp-why">${esc(why)}${p.team ? ` · ${esc(p.team)}` : ""}${p.starred ? " · ★ live streak" : ""}</div>
      </div>
      <div class="hp-right" style="display:flex;align-items:center;gap:10px">
        <div>
          <div class="hp-conf">${p.confidence}%</div>
          <div class="hp-odds">safe <b>${p.safeOdds}</b> · opt ${p.optimisticOdds}</div>
        </div>
        ${starBtn(m, p, "hp-star")}
      </div>
      <div class="hp-bar"><i style="width:${Math.min(100, p.confidence)}%"></i></div>
    </div>`;
  }

  function renderAI() {
    const m = current;
    const box = $("ot-ai");
    if (!m) { box.innerHTML = ""; return; }
    const heroes = m.top3.length
      ? `<div class="top3-hero">${m.top3.map((p, i) => heroPick(m, p, i)).join("")}</div>`
      : `<div class="ot-note" style="margin-bottom:14px">No model picks for this fixture yet — both teams need games on file.</div>`;
    // the 3 highest-possibility options come FIRST — everything else follows
    box.innerHTML = `
      <div class="ot-section">
        <h4>Top 3 model picks</h4>
        ${heroes}
      </div>
      <div class="ai-box">
        <div class="ai-box-head">
          <h4>🤖 Multi-model outlook</h4>
          <button class="icon-btn" id="aiGear" title="AI settings">⚙</button>
        </div>
        <div class="ai-providers" id="aiProv"></div>
        <div id="aiBody"><div class="ai-thinking"><span class="spin"></span> Asking the free AI models…</div></div>
      </div>
      <div class="ot-section">
        <h4>Why the model likes these</h4>
        <div class="ot-note">${aiWhy(m)}</div>
      </div>
      ${valueFinderHtml(m)}
      ${timingSectionHtml(m)}`;
    $("aiGear").onclick = openAiSheet;
    renderProvChips([]);
    // cached analysis for today shows instantly; otherwise generate now
    const cached = aiCache().get(aiCacheKey(m));
    if (cached) renderAIResult(cached, true);
    else generateAI(false);
  }

  function aiWhy(m) {
    if (!m.top3.length) return "The feed has no stored games for this fixture yet.";
    const p = m.top3[0];
    const bits = [];
    bits.push(`<b>${esc(p.label)}</b> is the strongest line at <b>${p.confidence}%</b>`);
    if (p.hits != null) bits.push(`— it landed in ${p.hits} of ${p.games} recent games`);
    bits.push(`(safe price ≥ ${p.safeOdds}, break-even ${p.optimisticOdds} at the optimistic end).`);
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
          out.push({ ...c, side, team: side === "home" ? m.home.name : m.away.name });
        }
      }
      out.sort((a, b) => b.confidence - a.confidence);
      return out;
    }
    return [];
  }

  function valueFinderHtml(m) {
    const top = new Set(m.top3.map((t) => t.type));
    const others = finderPool(m).filter((p) => !top.has(p.type)).slice(0, 6);
    if (!others.length) return "";
    return `<div class="ot-section">
      <h4>More value — every market the model prices</h4>
      ${others.map((p) => `<div class="vrow" data-metric="${esc(p.type)}" data-side="${esc(p.side || "")}">
        <span class="vr-label">${esc(p.label)}<span>${esc(p.team || p.side || "")}</span></span>
        <span class="vr-conf">${p.confidence}%</span>
        <span class="vr-odds">${p.safeOdds} / ${p.optimisticOdds}</span>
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
        <span class="mc-label">${esc(c.label)}</span>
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
        ${f ? [
          cmpRow("Total goals", f.home.gf, f.away.gf),
          cmpRow("Conceded", f.home.ga, f.away.ga),
          cmpRow("Goals / match", f.home.gfPer, f.away.gfPer),
          cmpRow("xG / match", f.home.xgPer, f.away.xgPer),
          cmpRow("Shots / match", f.home.shotsPer, f.away.shotsPer),
          cmpRow("Possession", f.home.possPer, f.away.possPer, "%", true),
        ].join("") : '<div class="ot-note">No stored games for this fixture yet.</div>'}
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
    if (conf >= 75) { cls = ""; text = `Strong model value — back it at ≥ ${e.safeOdds} odds`; }
    else if (conf >= 60) { cls = "watch"; text = `Playable at ≥ ${e.safeOdds} — only if your book matches it`; }
    else { cls = "pass"; text = "Pass for now — the model is not convinced"; }
    const ticks = (e.recent || []).length
      ? `<div class="md-kv"><div style="grid-column:1/-1"><b style="font-family:var(--mono);letter-spacing:.14em">${
          (e.recent || []).map((r) => `<span class="${r.hit ? "h" : "m"}" style="color:${r.hit ? "var(--good)" : "#ff8f7a"}">${r.hit ? "✓" : "✗"}</span>`).join("")
        }</b><span>last ${(e.recent || []).length} games, most recent first</span></div></div>`
      : "";
    openSheet(`
      <div class="sheet-head"><h3>${esc(e.label)}</h3>
        <button class="icon-btn" data-sheet-close>✕</button></div>
      <div class="ot-note">${esc(team)} · ${esc(e.marketLabel || e.market || "")} · ${esc(m.league)}</div>
      <div class="md-rec ${cls}">${esc(text)}</div>
      <div class="md-kv">
        <div><b>${conf}%</b><span>model confidence</span></div>
        <div><b>${rec}</b><span>hits${pct != null ? ` · ${pct}%` : ""}</span></div>
        <div><b>${e.safeOdds}</b><span>safe odds (break-even −5.5%)</span></div>
        <div><b>${e.optimisticOdds}</b><span>optimistic odds (floor 1.80)</span></div>
      </div>
      ${ticks}
      <p class="md-why">The price is measured from this selection's own hit rate,
        shrunk towards the competition mean and capped at 90%. Break-even is
        1 ÷ probability; <b>only take the leg if your book offers at or above
        the safe odds</b> — that is what keeps the play value-positive.</p>`);
  }

  /* ------------------------------------------------------- sheet / nav --- */
  function openSheet(html) {
    const s = $("aiSheet");
    s.querySelector(".sheet-card").innerHTML = html;
    s.classList.remove("hidden");
    s.querySelectorAll("[data-sheet-close]").forEach((b) => (b.onclick = closeSheet));
  }

  function closeSheet() { $("aiSheet").classList.add("hidden"); }

  function openAiSheet() {
    const k = AI.keys();
    const s = $("aiSheet");
    s.querySelector(".sheet-card").innerHTML = `
      <div class="sheet-head"><h3>AI outlook settings</h3>
        <button class="icon-btn" data-sheet-close>✕</button></div>
      <p class="sheet-note">The outlook fans out across <b>every free AI available in
        your browser</b> and automatically fails over to the next one when a quota runs
        out or a provider is down. Keyless providers work out of the box; paste optional
        keys to add more. If every provider fails, a local analysis from the stored model
        data is shown — the panel never comes up empty.</p>
      <label>Google AI Studio (Gemini) key<input id="keyGemini" type="password" placeholder="AIza…" autocomplete="off" value="${esc(k.gemini || "")}"></label>
      <label>Groq key<input id="keyGroq" type="password" placeholder="gsk_…" autocomplete="off" value="${esc(k.groq || "")}"></label>
      <label>OpenRouter key<input id="keyOpenRouter" type="password" placeholder="sk-or-…" autocomplete="off" value="${esc(k.openrouter || "")}"></label>
      <div class="sheet-actions">
        <button class="btn-ghost" id="aiKeysClear">Clear keys</button>
        <button class="btn-solid" id="aiKeysSave">Save</button>
      </div>
      <div class="sheet-providers" id="aiProviderList"></div>`;
    s.classList.remove("hidden");
    s.querySelectorAll("[data-sheet-close]").forEach((b) => (b.onclick = closeSheet));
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
    rows.push(`<div class="prov-row"><b>Local fallback</b><span class="st on">always available</span></div>`);
    el.innerHTML = rows.join("");
  }

  function showView(name) {
    ["home", "outlook", "track"].forEach((v) => $(`view-${v}`).classList.toggle("on", v === name));
    const st = name === "streaks";
    $("view-streaks").classList.toggle("hidden", !st);
    const navKey = name === "outlook" ? "home" : name;
    [...$("botnav").children].forEach((b) => b.classList.toggle("active", b.dataset.view === navKey));
    if (st && window.HS_DASH) window.HS_DASH.ensureStreaks().catch(() => {});
    if (name === "track") renderTrack();
    if (name === "home") renderHome();
    window.scrollTo(0, 0);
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
    box.innerHTML = entries.map(([k, t]) => `
      <div class="track-card" data-open-track="${esc(t.matchKey)}">
        <div>
          <div class="tc-match">${esc(t.matchLabel)}</div>
          <div class="tc-meta">${SPORT_ICON[t.sport] || ""} ${esc(t.league)} · ${esc(t.kickoffLabel || t.date)} ·
            <b>${esc(t.pick.label)}</b> ${t.pick.confidence}%</div>
        </div>
        <div class="tc-right">
          <div class="big">${t.pick.safeOdds}</div>
          <div>safe · opt ${t.pick.optimisticOdds}</div>
          <button class="tc-un" data-unstar="${esc(k)}" title="Remove">✕</button>
        </div>
      </div>`).join("");
  }

  /* ======================================================== AI chain ===== */
  function withTimeout(ms) {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), ms);
    return { signal: c.signal, done: () => clearTimeout(t) };
  }

  function quotaErr() { const e = new Error("quota"); e.quota = true; return e; }

  async function pollinations(prompt, model) {
    const t = withTimeout(25000);
    const looksHtml = (s) => /^<!doctype|^<html/i.test(String(s || "").slice(0, 64));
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
            referrer: "hotstreaks",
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
        + `?model=${encodeURIComponent(model)}&referrer=hotstreaks`;
      const r2 = await fetch(url, { signal: t.signal });
      if (r2.status === 429) throw quotaErr();
      if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
      const text2 = (await r2.text()).trim();
      if (!text2 || looksHtml(text2)) throw new Error("bad payload");
      return text2;
    } finally { t.done(); }
  }

  async function gemini(prompt, key) {
    const t = withTimeout(25000);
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

  async function openaiCompat(prompt, url, key, model) {
    const t = withTimeout(25000);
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
      const list = [
        { id: "poll:openai", name: "OpenAI · free", call: (p) => pollinations(p, "openai") },
        { id: "poll:mistral", name: "Mistral · free", call: (p) => pollinations(p, "mistral") },
        { id: "poll:llama", name: "Llama · free", call: (p) => pollinations(p, "llama") },
        { id: "poll:qwen", name: "Qwen · free", call: (p) => pollinations(p, "qwen") },
      ];
      if (k.gemini) list.push({ id: "gemini", name: "Google Gemini", call: (p) => gemini(p, k.gemini) });
      if (k.groq) list.push({ id: "groq", name: "Groq", call: (p) => openaiCompat(p, "https://api.groq.com/openai/v1/chat/completions", k.groq, "llama-3.3-70b-versatile") });
      if (k.openrouter) list.push({ id: "openrouter", name: "OpenRouter", call: (p) => openaiCompat(p, "https://openrouter.ai/api/v1/chat/completions", k.openrouter, "meta-llama/llama-3.3-70b-instruct:free") });
      return list;
    },

    // Fan out to up to `want` distinct providers. A provider that errors or
    // hits its quota is cooled down (skipped for 15 min) and the wave refills
    // from the rest of the chain — the caller always gets an answer.
    async analyze(m, want = 3) {
      const prompt = buildPrompt(m);
      const pool = this.providers().filter((p) => !this.isCooled(p.id));
      const results = [];
      const used = [];
      const failed = [];
      let idx = 0;
      while (results.length < want && idx < pool.length) {
        const wave = pool.slice(idx, idx + Math.max(want - results.length, 1));
        idx += wave.length;
        const settled = await Promise.all(wave.map(async (p) => {
          try {
            const text = await p.call(prompt);
            return { p, text };
          } catch (e) {
            if (e && e.quota) this.cool(p.id, 15 * 60e3);
            failed.push(p.name);
            return null;
          }
        }));
        for (const s of settled) {
          if (!s) continue;
          results.push({ provider: s.p.name, parsed: parseAIJson(s.text) });
          used.push(s.p.name);
        }
      }
      if (!results.length) {
        return { local: true, results: [{ provider: "Local fallback", parsed: localAnalysis(m) }],
                 used: [], failed };
      }
      return { local: false, results, used, failed };
    },
  };

  function buildPrompt(m) {
    const picks = (m.top3 && m.top3.length ? m.top3 : (m.pool || []).slice(0, 3));
    const lines = picks.map((p, i) =>
      `${i + 1}. ${p.label}${p.side && p.side !== "match" ? ` (${p.side})` : ""} — ${p.confidence}%`
      + `${p.hits != null ? ` (${p.hits}/${p.games} last games)` : ""}, safe ${p.safeOdds}, optimistic ${p.optimisticOdds}`);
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
    return `You are a careful sports betting analyst. ${bits.join(" ")}\n`
      + `Model top picks from historical hit rates:\n${lines.join("\n")}\n`
      + `Reply with ONLY minified JSON, no prose or code fences: `
      + `{"pick":"<one of the listed labels, or none>","score":"<home>-<away>","summary":"<max 40 words: which pick the data supports and the main risk>"}`;
  }

  function parseAIJson(text) {
    const s = String(text || "");
    const i = s.indexOf("{");
    const j = s.lastIndexOf("}");
    if (i >= 0 && j > i) {
      try {
        const o = JSON.parse(s.slice(i, j + 1));
        if (o && typeof o === "object") {
          return {
            pick: typeof o.pick === "string" ? o.pick : null,
            score: typeof o.score === "string" ? o.score : null,
            summary: typeof o.summary === "string" ? o.summary : s.slice(0, 400),
          };
        }
      } catch { /* fall through to raw text */ }
    }
    return { pick: null, score: null, summary: s.slice(0, 400) };
  }

  function localAnalysis(m) {
    const p = (m.top3 || [])[0] || (m.pool || [])[0];
    if (!p) {
      return { pick: "none", score: null,
        summary: "No stored history for this fixture yet — the model has nothing to price. Picks appear once a few games are on file." };
    }
    const formBit = (m.home.form || m.away.form)
      ? ` Form: ${m.home.name} ${m.home.form || "—"}, ${m.away.name} ${m.away.form || "—"}.` : "";
    return {
      pick: p.label, score: null,
      summary: `Local analysis (AI providers unavailable): ${p.label} leads at ${p.confidence}%`
        + `${p.hits != null ? ` — hit ${p.hits} of ${p.games} games` : ""}.`
        + ` Safe odds ${p.safeOdds}; only take it if your book is at or above that.${formBit}`,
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

  function aiCacheKey(m) { return `${m.key}|${watDate()}`; }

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

  function renderAIResult(res, cached) {
    const body = $("aiBody");
    if (!body) return;
    renderProvChips(res.used || [], res.local);
    const ag = agreementOf(res.results);
    let head;
    if (res.local) {
      head = `<div class="agreement">All AI providers were busy — showing the <b>local model analysis</b></div>`;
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
    body.innerHTML = `${head}${summaries}${failed}
      <div class="ai-actions">
        <button class="btn-solid" id="aiRegen">${cached ? "Regenerate" : "Ask again"}</button>
        <button class="btn-ghost" id="aiSettings2">Providers</button>
      </div>`;
    $("aiRegen").onclick = () => generateAI(true);
    $("aiSettings2").onclick = openAiSheet;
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
      const res = await AI.analyze(m, 3);
      aiCacheSave(key, res);
      if (current && current.key === m.key) renderAIResult(res, false);
    } finally {
      if (aiBusy === key) aiBusy = null;
    }
  }

  /* -------------------------------------------------------------- boot --- */
  function bindNav() {
    $("botnav").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-view]");
      if (b) showView(b.dataset.view);
    });
    $("outlookBack").addEventListener("click", () => showView("home"));
    $("outlookTabs").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-ot]");
      if (!b) return;
      [...$("outlookTabs").children].forEach((x) => x.classList.toggle("active", x === b));
      $("ot-ai").classList.toggle("on", b.dataset.ot === "ai");
      $("ot-data").classList.toggle("on", b.dataset.ot === "data");
    });
    $("homeSports").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-hs]");
      if (!b) return;
      homeSport = b.dataset.hs;
      renderSportChips();
      renderHome();
    });
    $("aiSettingsBtn").addEventListener("click", openAiSheet);
    $("aiSheet").addEventListener("click", (e) => { if (e.target === $("aiSheet")) closeSheet(); });

    // delegated clicks: open outlook, star picks, metric sheets, track actions
    document.addEventListener("click", (e) => {
      const star = e.target.closest("[data-star]");
      if (star) {
        e.stopPropagation();
        const m = current && star.closest("#view-outlook") ? current
          : allCards.find((c) => c.key === star.closest("[data-open]")?.dataset.open);
        if (!m) return;
        const p = (m.top3 || []).find((x) => x.type === star.dataset.star)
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
        if (allCards.some((c) => c.key === openT.dataset.openTrack)) openOutlook(openT.dataset.openTrack);
        return;
      }
      const card = e.target.closest("[data-open]");
      if (card) openOutlook(card.dataset.open);
    });
  }

  async function boot() {
    renderSportChips();
    bindNav();
    badge();
    try {
      const r = await fetch(`./data/matches.json?t=${Date.now()}`, { cache: "no-store" });
      footballFeed = r.ok ? await r.json() : { matches: [] };
    } catch { footballFeed = { matches: [] }; }
    rebuild();
    // football paints first; the 2.8 MB sports payload loads right after
    setTimeout(async () => {
      try {
        const r = await fetch(`./data/sports.json?t=${Date.now()}`, { cache: "no-store" });
        if (r.ok) {
          sportsPayload = await r.json();
          otherCards = normalizeOther(sportsPayload);
          rebuild();
        }
      } catch { /* other sports stay hidden; football feed already works */ }
    }, 250);
    setInterval(tickCountdowns, 30000);
  }

  boot();
})();
