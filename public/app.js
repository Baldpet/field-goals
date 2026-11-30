const $ = (sel) => document.querySelector(sel);

const state = {
  data: null,
  view: "schedule",
  week: null,
  team: "",
  minAtt: 5,
  sort: { key: "made", dir: -1 },
};

const ROUND_NAMES = { WC: "Wild Card", DIV: "Divisional", CON: "Conference", SB: "Super Bowl" };

// Weeks list: regular-season week numbers, then playoff rounds.
function weekKey(g) {
  return g.game_type === "REG" ? `W${g.week}` : g.game_type;
}
function weekLabel(key) {
  return key.startsWith("W") ? `Week ${key.slice(1)}` : ROUND_NAMES[key] ?? key;
}

// Default to the most recent week that has results, so there are kicks to show.
function currentWeekKey(games) {
  const played = games.filter((g) => g.home_score !== null);
  return weekKey(played.length ? played[played.length - 1] : games[0]);
}

function formatDate(gameday, gametime) {
  const d = new Date(`${gameday}T12:00:00Z`);
  const date = d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  return gametime ? `${date} · ${gametime} ET` : date;
}

/* ---------- Team field goal averages (from completed games) ---------- */

// Per team: FG made/attempted, FG conceded (made by the opponent) and games played,
// split by home, away and all. Neutral-site games count toward "all" only.
function buildTeamAverages(games) {
  const blank = () => ({ games: 0, made: 0, att: 0, conc: 0, concAtt: 0 });
  const teams = {};
  const get = (t) => (teams[t] ??= { home: blank(), away: blank(), all: blank() });

  for (const g of games) {
    if (!g.has_pbp) continue;
    for (const [team, opp, side] of [[g.home_team, g.away_team, "home"], [g.away_team, g.home_team, "away"]]) {
      const kicks = g.field_goals.filter((k) => k.team === team);
      const oppKicks = g.field_goals.filter((k) => k.team === opp);
      const madeCount = (list) => list.filter((k) => k.result === "made").length;
      const splits = g.location === "Neutral" ? ["all"] : [side, "all"];
      for (const s of splits) {
        const bucket = get(team)[s];
        bucket.games++;
        bucket.made += madeCount(kicks);
        bucket.att += kicks.length;
        bucket.conc += madeCount(oppKicks);
        bucket.concAtt += oppKicks.length;
      }
    }
  }
  return teams;
}

const plural = (n) => `${n} game${n === 1 ? "" : "s"}`;

// Per-game averages for a bucket: made (scored) and conc (conceded).
function perGame(bucket, field) {
  return bucket && bucket.games ? bucket[field] / bucket.games : null;
}

function avgCell(bucket, field, highlight) {
  const cls = highlight ? "hl" : "";
  const avg = perGame(bucket, field);
  if (avg === null) return `<td class="${cls}">–</td>`;
  const title =
    field === "made"
      ? `${bucket.made} made, ${bucket.att} attempted in ${plural(bucket.games)}`
      : `${bucket.conc} conceded, ${bucket.concAtt} attempted by opponents in ${plural(bucket.games)}`;
  return `<td class="${cls}" title="${title}">${avg.toFixed(2)}</td>`;
}

// Expected FG made for `team` against `opp`:
// λ = (team's FG made avg + opponent's FG conceded avg) / 2,
// using the home/away split each side plays in this game ("all" at neutral sites),
// falling back to the "all" split when a team has no games in that split yet.
function splitAvg(team, split, field) {
  const t = state.averages[team];
  const avg = perGame(t?.[split], field);
  if (avg !== null || split === "all") return { avg, fallback: false };
  const all = perGame(t?.all, field);
  return { avg: all, fallback: all !== null };
}

function lambda(team, teamSplit, opp, oppSplit) {
  const made = splitAvg(team, teamSplit, "made");
  const conc = splitAvg(opp, oppSplit, "conc");
  return {
    made,
    conc,
    lambda: made.avg === null || conc.avg === null ? null : (made.avg + conc.avg) / 2,
  };
}

function averagesPanel(g) {
  const neutral = g.location === "Neutral";
  const splitFor = (side) => (neutral ? "all" : side);

  const statTable = (field, title) => {
    const row = (team, side) => {
      const t = state.averages[team] ?? {};
      return `<tr>
        <th scope="row">${esc(team)} <small>${neutral ? "" : side}</small></th>
        ${avgCell(t.home, field, !neutral && side === "home")}
        ${avgCell(t.away, field, !neutral && side === "away")}
        ${avgCell(t.all, field, neutral)}
      </tr>`;
    };
    return `<p class="averages-title">${title}</p>
      <table>
        <thead><tr><th></th><th>Home</th><th>Away</th><th>All</th></tr></thead>
        <tbody>${row(g.away_team, "away")}${row(g.home_team, "home")}</tbody>
      </table>`;
  };

  const fmt = (v) => (v === null ? "–" : v.toFixed(2));
  // Values that fell back to the "all" split get an asterisk and a tooltip.
  const cell = ({ avg, fallback }, split) =>
    fallback
      ? `<td title="No ${split} games yet; using all games">${fmt(avg)}*</td>`
      : `<td>${fmt(avg)}</td>`;
  const sides = [
    { team: g.away_team, opp: g.home_team, l: lambda(g.away_team, splitFor("away"), g.home_team, splitFor("home")) },
    { team: g.home_team, opp: g.away_team, l: lambda(g.home_team, splitFor("home"), g.away_team, splitFor("away")) },
  ];
  const anyFallback = sides.some(({ l }) => l.made.fallback || l.conc.fallback);
  const lambdaRows = sides
    .map(({ team, opp, l }, i) => {
      const [side, oppSide] = i === 0 ? ["away", "home"] : ["home", "away"];
      return `<tr>
        <th scope="row">${esc(team)} <small>vs ${esc(opp)}</small></th>
        ${cell(l.made, splitFor(side))}
        ${cell(l.conc, splitFor(oppSide))}
        <td class="hl">${fmt(l.lambda)}</td>
      </tr>`;
    })
    .join("");

  return `<div class="averages">
    ${statTable("made", `FG made per game, this season${neutral ? " · neutral site" : ""}`)}
    ${statTable("conc", "FG conceded per game")}
    <p class="averages-title">Expected FG made (λ) = (FG made + opp. FG conceded) / 2</p>
    <table>
      <thead><tr><th></th><th>Made</th><th>Opp. conc.</th><th>λ</th></tr></thead>
      <tbody>${lambdaRows}</tbody>
    </table>
    ${anyFallback ? `<p class="averages-note">* No home/away games yet in that split; using all games.</p>` : ""}
    ${modelOddsTable(sides)}
  </div>`;
}

/* ---------- Model odds from λ (Poisson) ---------- */

const MAX_LINE = 4.5;

// P(X > line) for X ~ Poisson(λ), where line = k + 0.5, i.e. P(X ≥ k + 1).
function poissonOver(lam, line) {
  const k = Math.floor(line);
  let term = Math.exp(-lam); // P(X = 0)
  let cdf = term;
  for (let i = 1; i <= k; i++) {
    term *= lam / i;
    cdf += term;
  }
  return Math.max(0, 1 - cdf);
}

// The x.5 line closest to λ (ties go to the lower line), never below 0.5.
function nearestLine(lam) {
  return Math.max(0, Math.ceil(lam - 1)) + 0.5;
}

function fairOdds(p) {
  if (p <= 0) return "–";
  const odds = 1 / p;
  return odds >= 100 ? "100+" : odds >= 10 ? odds.toFixed(1) : odds.toFixed(2);
}

// Over lines from the lower of the two teams' nearest-to-λ lines up to MAX_LINE.
// Each team's nearest line is highlighted; lines below a team's nearest are left blank.
function modelOddsTable(sides) {
  const usable = sides.filter(({ l }) => l.lambda !== null);
  if (!usable.length) return "";
  const nearest = sides.map(({ l }) => (l.lambda === null ? null : Math.min(nearestLine(l.lambda), MAX_LINE)));
  const start = Math.min(...nearest.filter((n) => n !== null));

  const rows = [];
  for (let line = start; line <= MAX_LINE; line++) {
    const cells = sides
      .map(({ l }, i) => {
        if (l.lambda === null || line < nearest[i]) return `<td></td>`;
        const p = poissonOver(l.lambda, line);
        return `<td class="${line === nearest[i] ? "hl" : ""}" title="${(p * 100).toFixed(1)}% chance of ${Math.ceil(line)}+ FG made">${fairOdds(p)} <small>${Math.round(p * 100)}%</small></td>`;
      })
      .join("");
    rows.push(`<tr><th scope="row">Over ${line}</th>${cells}</tr>`);
  }

  return `<p class="averages-title">Model odds: over FG made, Poisson(λ), fair price with no margin</p>
    <table class="model-odds">
      <thead><tr><th></th>${sides.map(({ team }) => `<th>${esc(team)}</th>`).join("")}</tr></thead>
      <tbody>${rows.join("")}</tbody>
    </table>`;
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/* ---------- Schedule view ---------- */

function renderSchedule() {
  const { games } = state.data;
  const list = games.filter(
    (g) =>
      weekKey(g) === state.week &&
      (!state.team || g.home_team === state.team || g.away_team === state.team)
  );

  if (!list.length) {
    $("#schedule-view").innerHTML = `<p class="empty">No games for this selection.</p>`;
    return;
  }

  $("#schedule-view").innerHTML = `<div class="games">${list.map(gameCard).join("")}</div>`;
}

function gameCard(g) {
  const played = g.home_score !== null;
  const cls = (mine, theirs) => (!played ? "" : mine > theirs ? "winner" : mine < theirs ? "loser" : "");
  const weather =
    g.roof === "dome" || g.roof === "closed"
      ? "Indoors"
      : [g.temp != null && `${g.temp}°F`, g.wind != null && `wind ${g.wind} mph`].filter(Boolean).join(", ");
  const venue = [g.stadium, g.surface, weather].filter(Boolean).join(" · ");

  const kicks = g.field_goals.length
    ? `<ul class="kicks">${g.field_goals
        .map(
          (k) => `<li>
            <span class="when">${k.qtr > 4 ? "OT" : `Q${k.qtr}`} ${esc(k.time ?? "")}</span>
            <span>${esc(k.kicker)} <small style="color:var(--muted)">${esc(k.team)}</small></span>
            <span class="dist">${k.distance} yd</span>
            <span class="pill ${esc(k.result)}">${esc(k.result)}</span>
          </li>`
        )
        .join("")}</ul>`
    : played
      ? `<p class="none">No field goal attempts.</p>`
      : averagesPanel(g);

  const made = g.field_goals.filter((k) => k.result === "made").length;
  const fgSummary = g.field_goals.length ? `FG ${made}/${g.field_goals.length}` : "";

  return `<article class="game">
    <div class="game-meta"><span>${formatDate(g.gameday, g.gametime)}</span><span>${fgSummary}</span></div>
    <div class="matchup">
      <span class="team ${cls(g.away_score, g.home_score)}">${esc(g.away_team)}</span>
      <span class="score ${cls(g.away_score, g.home_score)}">${played ? g.away_score : ""}</span>
      <span class="team ${cls(g.home_score, g.away_score)}">@ ${esc(g.home_team)}</span>
      <span class="score ${cls(g.home_score, g.away_score)}">${played ? g.home_score : ""}</span>
    </div>
    <div class="venue">${esc(venue)}</div>
    ${kicks}
  </article>`;
}

/* ---------- Kickers view ---------- */

const BUCKETS = [
  ["0-39", (d) => d < 40],
  ["40-49", (d) => d >= 40 && d < 50],
  ["50+", (d) => d >= 50],
];

function kickerStats() {
  const byKicker = new Map();
  for (const g of state.data.games) {
    for (const k of g.field_goals) {
      if (state.team && k.team !== state.team) continue;
      const id = k.kicker_id ?? k.kicker;
      if (!byKicker.has(id)) {
        byKicker.set(id, { kicker: k.kicker, teams: new Set(), att: 0, made: 0, blocked: 0, long: 0, b: BUCKETS.map(() => [0, 0]) });
      }
      const s = byKicker.get(id);
      s.teams.add(k.team);
      s.att++;
      if (k.result === "blocked") s.blocked++;
      if (k.result === "made") {
        s.made++;
        s.long = Math.max(s.long, k.distance);
      }
      BUCKETS.forEach(([, test], i) => {
        if (test(k.distance)) {
          s.b[i][1]++;
          if (k.result === "made") s.b[i][0]++;
        }
      });
    }
  }
  return [...byKicker.values()].map((s) => ({
    ...s,
    team: [...s.teams].join("/"),
    pct: s.att ? s.made / s.att : 0,
  }));
}

const COLUMNS = [
  ["kicker", "Kicker"],
  ["team", "Team"],
  ["made", "FGM"],
  ["att", "FGA"],
  ["pct", "FG%"],
  ["long", "Long"],
  ["b0", "0-39"],
  ["b1", "40-49"],
  ["b2", "50+"],
  ["blocked", "Blk"],
];

function renderKickers() {
  const { key, dir } = state.sort;
  const sortVal = (r) => (key.startsWith("b") ? r.b[+key[1]][0] : r[key]);
  const rows = kickerStats()
    .filter((r) => r.att >= state.minAtt)
    .sort((a, b) => {
      const va = sortVal(a), vb = sortVal(b);
      if (typeof va === "string") return dir * va.localeCompare(vb);
      return dir * (va - vb) || b.att - a.att;
    });

  if (!rows.length) {
    $("#kickers-view").innerHTML = `<p class="empty">No kickers match these filters.</p>`;
    return;
  }

  const head = COLUMNS.map(
    ([k, label]) =>
      `<th data-key="${k}" ${k === key ? `aria-sort="${dir < 0 ? "descending" : "ascending"}"` : ""}>${label}</th>`
  ).join("");
  const body = rows
    .map(
      (r) => `<tr>
        <td>${esc(r.kicker)}</td><td>${esc(r.team)}</td>
        <td>${r.made}</td><td>${r.att}</td><td>${(r.pct * 100).toFixed(1)}%</td><td>${r.long || "–"}</td>
        ${r.b.map(([m, a]) => `<td>${a ? `${m}/${a}` : "–"}</td>`).join("")}
        <td>${r.blocked}</td>
      </tr>`
    )
    .join("");

  $("#kickers-view").innerHTML = `<div class="table-scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  $("#kickers-view").querySelectorAll("th").forEach((th) =>
    th.addEventListener("click", () => {
      const k = th.dataset.key;
      state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : k === "kicker" || k === "team" ? 1 : -1 };
      renderKickers();
    })
  );
}

/* ---------- Wiring ---------- */

function render() {
  const isSchedule = state.view === "schedule";
  $("#schedule-view").hidden = !isSchedule;
  $("#kickers-view").hidden = isSchedule;
  $("#week-filter").hidden = !isSchedule;
  $("#min-att-filter").hidden = isSchedule;
  document.querySelectorAll(".tabs button").forEach((b) =>
    b.setAttribute("aria-selected", String(b.dataset.view === state.view))
  );
  isSchedule ? renderSchedule() : renderKickers();
}

async function init() {
  try {
    const res = await fetch("data/field_goals.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(res.statusText);
    state.data = await res.json();
  } catch (err) {
    $("#updated").textContent = "Couldn't load data. Run `npm run data` first.";
    console.error(err);
    return;
  }

  const { games, season, generated_at } = state.data;
  state.averages = buildTeamAverages(games);
  $("#season-label").textContent = season;
  $("#updated").textContent = `Updated ${new Date(generated_at).toLocaleString()}`;

  const weeks = [...new Set(games.map(weekKey))];
  $("#week").innerHTML = weeks.map((w) => `<option value="${w}">${weekLabel(w)}</option>`).join("");
  state.week = currentWeekKey(games);
  $("#week").value = state.week;

  const teams = [...new Set(games.flatMap((g) => [g.home_team, g.away_team]))].sort();
  $("#team").insertAdjacentHTML("beforeend", teams.map((t) => `<option>${t}</option>`).join(""));

  $("#week").addEventListener("change", (e) => { state.week = e.target.value; render(); });
  $("#team").addEventListener("change", (e) => { state.team = e.target.value; render(); });
  $("#min-att").addEventListener("input", (e) => { state.minAtt = Number(e.target.value) || 0; render(); });
  document.querySelectorAll(".tabs button").forEach((b) =>
    b.addEventListener("click", () => { state.view = b.dataset.view; render(); })
  );

  render();
}

init();
