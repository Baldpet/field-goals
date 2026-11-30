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

// Expected FG made for `team` against `opp`, using all games (home, away and neutral):
// λ = (team's FG made avg + opponent's FG conceded avg) / 2.
function lambda(team, opp) {
  const made = perGame(state.averages[team]?.all, "made");
  const conc = perGame(state.averages[opp]?.all, "conc");
  return { made, conc, lambda: made === null || conc === null ? null : (made + conc) / 2 };
}

function averagesPanel(g) {
  const neutral = g.location === "Neutral";

  // Highlight the split each team plays in this game (home/away, or "All" at a
  // neutral site) for reference. λ itself always uses the "All" column.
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
  const sides = [
    { team: g.away_team, opp: g.home_team, l: lambda(g.away_team, g.home_team) },
    { team: g.home_team, opp: g.away_team, l: lambda(g.home_team, g.away_team) },
  ];
  const lambdaRows = sides
    .map(
      ({ team, opp, l }) => `<tr>
        <th scope="row">${esc(team)} <small>vs ${esc(opp)}</small></th>
        <td>${fmt(l.made)}</td>
        <td>${fmt(l.conc)}</td>
        <td class="hl">${fmt(l.lambda)}</td>
      </tr>`
    )
    .join("");
  const totalLambda = sides.every(({ l }) => l.lambda !== null) ? sides[0].l.lambda + sides[1].l.lambda : null;
  const totalRow = `<tr class="total">
      <th scope="row">Total <small>match</small></th>
      <td></td><td></td>
      <td class="hl" title="λ ${esc(g.away_team)} + λ ${esc(g.home_team)}">${fmt(totalLambda)}</td>
    </tr>`;

  return `<div class="averages">
    ${statTable("made", `FG made per game, this season${neutral ? " · neutral site" : ""}`)}
    ${statTable("conc", "FG conceded per game")}
    <p class="averages-title">Expected FG made (λ) = (FG made + opp. FG conceded) / 2, all games</p>
    <table>
      <thead><tr><th></th><th>Made</th><th>Opp. conc.</th><th>λ</th></tr></thead>
      <tbody>${lambdaRows}${totalRow}</tbody>
    </table>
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

// Fair (no-margin) decimal odds = 1 / P, from the unrounded probability.
function fairOdds(p) {
  if (p <= 0) return "–";
  const odds = 1 / p;
  return odds >= 1000 ? "999+" : odds.toFixed(2);
}

const TEAM_LINES = [0.5, 1.5, 2.5, 3.5, 4.5];
const TOTAL_LINES = [3.5, 4.5, 5.5];

// Over table: one row per line, one column per λ. Each cell shows fair odds and
// the over %. Near-certain prices (≥ 99.5%, i.e. odds that round to 1.00) are left out,
// and rows with nothing left are dropped. The line nearest each λ is highlighted.
function overTable(title, columns, lines) {
  const rows = lines
    .map((line) => {
      const cells = columns.map(({ lam }) => {
        if (lam === null) return null;
        const p = poissonOver(lam, line);
        if (p >= 0.995) return null;
        const cls = line === nearestLine(lam) ? "hl" : "";
        return `<td class="${cls}" title="${(p * 100).toFixed(1)}% chance of ${Math.ceil(line)}+">${fairOdds(p)} <small>${(p * 100).toFixed(1)}%</small></td>`;
      });
      if (cells.every((c) => c === null)) return "";
      return `<tr><th scope="row">Over ${line}</th>${cells.map((c) => c ?? "<td></td>").join("")}</tr>`;
    })
    .join("");
  if (!rows) return "";
  return `<p class="averages-title">${title}</p>
    <table class="model-odds">
      <thead><tr><th></th>${columns.map(({ label }) => `<th>${label}</th>`).join("")}</tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

// Per team: over 0.5 → 4.5. Match total: λ total = λ away + λ home, over 3.5 / 4.5 / 5.5.
function modelOddsTable(sides) {
  if (sides.every(({ l }) => l.lambda === null)) return "";
  const teamCols = sides.map(({ team, l }) => ({ label: esc(team), lam: l.lambda }));
  const parts = [overTable("Model odds · FG made per team", teamCols, TEAM_LINES)];
  if (sides.every(({ l }) => l.lambda !== null)) {
    const total = sides[0].l.lambda + sides[1].l.lambda;
    parts.push(
      overTable(`Model odds · total match FG (λ ${total.toFixed(2)})`, [{ label: "Total", lam: total }], TOTAL_LINES)
    );
  }
  return `${parts.join("")}
    <p class="averages-note">Poisson(λ), fair decimal odds with no margin (1 ÷ P). Highlighted: line nearest λ.</p>`;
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

/* ---------- Teams view: FG made per team per week ---------- */

function renderTeams() {
  const { games } = state.data;
  const weeks = [...new Set(games.map(weekKey))];
  const teams = state.team
    ? [state.team]
    : [...new Set(games.flatMap((g) => [g.home_team, g.away_team]))].sort();

  // cells[team][week] = { opp, at, made, att } for games with play-by-play.
  const cells = {};
  for (const g of games) {
    for (const [team, opp, at] of [[g.home_team, g.away_team, "vs"], [g.away_team, g.home_team, "@"]]) {
      const kicks = g.field_goals.filter((k) => k.team === team);
      (cells[team] ??= {})[weekKey(g)] = {
        opp,
        at,
        played: g.has_pbp,
        made: kicks.filter((k) => k.result === "made").length,
        att: kicks.length,
      };
    }
  }

  const shortWeek = (w) => (w.startsWith("W") ? w.slice(1) : w);
  const head = `<th>Team</th>${weeks.map((w) => `<th title="${weekLabel(w)}">${shortWeek(w)}</th>`).join("")}<th>Total</th><th>Avg</th>`;

  const body = teams
    .map((team) => {
      let total = 0, played = 0;
      const tds = weeks
        .map((w) => {
          const c = cells[team]?.[w];
          if (!c) {
            // No game this week: a bye during the regular season, otherwise not in that round.
            return w.startsWith("W") ? `<td class="bye" title="Bye">BYE</td>` : `<td class="bye"></td>`;
          }
          if (!c.played) return `<td class="upcoming" title="${c.at} ${esc(c.opp)} (not played yet)"></td>`;
          total += c.made;
          played++;
          const heat = Math.min(c.made, 5) * 9; // background intensity by FG made
          return `<td class="fg" style="--heat:${heat}%" title="${c.at} ${esc(c.opp)}: ${c.made}/${c.att} FG">${c.made}</td>`;
        })
        .join("");
      return `<tr><th scope="row">${esc(team)}</th>${tds}<td class="sum">${total}</td><td class="sum">${played ? (total / played).toFixed(2) : "–"}</td></tr>`;
    })
    .join("");

  $("#teams-view").innerHTML = `<div class="table-scroll"><table class="team-weeks">
    <thead><tr>${head}</tr></thead><tbody>${body}</tbody>
  </table></div>`;
}

/* ---------- Wiring ---------- */

const VIEWS = { schedule: renderSchedule, kickers: renderKickers, teams: renderTeams };

function render() {
  for (const v of Object.keys(VIEWS)) $(`#${v}-view`).hidden = v !== state.view;
  $("#week-filter").hidden = state.view !== "schedule";
  $("#min-att-filter").hidden = state.view !== "kickers";
  document.querySelectorAll(".tabs button").forEach((b) =>
    b.setAttribute("aria-selected", String(b.dataset.view === state.view))
  );
  VIEWS[state.view]();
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
