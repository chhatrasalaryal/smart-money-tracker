/* Smart Money Tracker – front end (no build step, plain JS). */
"use strict";
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const D = { fpi: null, scan: null, stocks: null, meta: null };
const charts = {};

/* ---------- helpers ---------- */
const fmt = (v, d = 0) => v == null || isNaN(v) ? "–" :
  Number(v).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });
const sgn = (v, d = 0) => v == null ? "–" : `<span class="${v >= 0 ? "pos" : "neg"}">${v > 0 ? "+" : ""}${fmt(v, d)}</span>`;
const norm = s => (s || "").toLowerCase().replace(/[^a-z]/g, "");
const fdate = iso => { if (!iso) return "–"; const d = new Date(iso + "T00:00:00"); return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" }); };
const mean = a => { a = a.filter(x => x != null && !isNaN(x)); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; };
async function load(name) { try { const r = await fetch(`data/${name}?v=${Date.now()}`); return r.ok ? r.json() : null; } catch { return null; } }

/* red -> amber -> green scale (t in 0..1) */
function heat(t) {
  if (t == null || isNaN(t)) return "#2a3140";
  t = Math.max(0, Math.min(1, t));
  const stops = [[217, 83, 79], [240, 200, 90], [46, 163, 106]];
  const [a, b, u] = t < .5 ? [stops[0], stops[1], t / .5] : [stops[1], stops[2], (t - .5) / .5];
  return `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * u)).join(",")})`;
}
/* diverging scale for flows: negative red, positive green, 0 neutral */
function flowColor(v, maxAbs) {
  if (v == null) return "#2a3140";
  if (!maxAbs) return heat(.5);
  return heat(.5 + .5 * Math.max(-1, Math.min(1, v / maxAbs)));
}

/* ---------- classification (the video's rules table) ---------- */
function classify(r, kd = +$("#f-kd")?.value || 1, ka = +$("#f-ka")?.value || 1) {
  const hd = r.dp != null && r.dpa != null && r.dp >= r.dpa * kd;
  const ha = r.act != null && r.acta != null && r.act >= r.acta * ka;
  return hd && ha ? "Jackpot" : hd ? "Accumulation" : ha ? "Breakout / Speculative" : "Not interested";
}
const zone = rng => rng == null ? "–" : rng <= 33.3 ? "Lower" : rng >= 66.7 ? "Upper" : "Middle";
const clsTag = c => `<span class="tag ${{ "Jackpot": "t-jack", "Accumulation": "t-acc", "Breakout / Speculative": "t-brk" }[c] || "t-none"}">${c}</span>`;
const oilTag = o => o ? `<span class="tag ${{ "Long Buildup": "t-lb", "Short Buildup": "t-sb", "Long Unwinding": "t-lu", "Short Covering": "t-sc" }[o]}">${o}</span>` : "–";

/* sector inflow lookup (NSDL names vs NSE industry names) */
let sectorFlow = {};
function buildSectorFlow() {
  sectorFlow = {};
  if (!D.fpi) return;
  for (const s of D.fpi.sectors) {
    const n = D.fpi.net[s]; const L = n.length;
    sectorFlow[norm(s)] = { name: s, last: n[L - 1], sum3: (n[L - 1] || 0) + (n[L - 2] || 0) + (n[L - 3] || 0) };
  }
}
const flowOf = sec => sectorFlow[norm(sec)] || null;

/* Smart Money Score: how far above "normal" delivery and trade size are, plus confirmations */
function score(r, cls) {
  const dr = r.dpa ? r.dp / r.dpa : 0, ar = r.acta ? r.act / r.acta : 0;
  let s = Math.min(dr, 3) + Math.min(ar, 3);
  if (r.oil === "Long Buildup") s += .5;
  const f = flowOf(r.sec); if (f && f.last > 0) s += .5;
  if (cls === "Jackpot" && zone(r.rng) === "Lower") s += .5;
  if (r.stk >= 3) s += .25;
  return Math.round(s * 100) / 100;
}
function enrich(rows) {
  return rows.map(r => { const c = classify(r); return { ...r, cls: c, zone: zone(r.rng), score: score(r, c) }; });
}

/* ---------- tabs ---------- */
function show(tab) {
  $$("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
  $$(".tab").forEach(s => s.classList.toggle("on", s.id === tab));
  history.replaceState(null, "", "#" + tab);
  if (tab === "stock" && !$("#st-sym").value) pickDefaultStock();
}
$$("#tabs button").forEach(b => b.onclick = () => show(b.dataset.tab));
window.addEventListener("hashchange", () => { const t = location.hash.slice(1); if (["overview", "sectors", "scanner", "stock"].includes(t)) show(t); });

/* ---------- freshness bar ---------- */
function renderFresh() {
  const m = D.meta || {}; const el = $("#fresh");
  if (!D.fpi && !D.scan) { el.innerHTML = `<span class="warn">No data yet.</span> The GitHub Action fills <code>data/</code> on its first run (Actions → "Update market data" → Run workflow).`; return; }
  const parts = [];
  if (D.fpi) parts.push(`FPI sector data up to <b>${fdate(D.fpi.dates.at(-1))}</b>`);
  if (D.scan) parts.push(`stock data for session <b>${fdate(D.scan.date)}</b>`);
  if (m.last_run) parts.push(`last refresh ${m.last_run}`);
  el.innerHTML = parts.join(" · ");
}

/* ---------- OVERVIEW ---------- */
function stockLink(s) { return `<td class="l click" onclick="openStock('${s}')">${s}</td>`; }
function miniTable(el, rows, cols) {
  if (!rows.length) { el.innerHTML = `<tr><td class="empty">Nothing matches today</td></tr>`; return; }
  el.innerHTML = `<tr>${cols.map(c => `<th class="${c[2] || ""}">${c[0]}</th>`).join("")}</tr>` +
    rows.map(r => `<tr>${cols.map(c => c[1](r)).join("")}</tr>`).join("");
}
function renderOverview() {
  if (D.fpi) {
    const L = D.fpi.dates.length, secs = D.fpi.sectors.filter(s => s !== "Grand Total");
    const last = secs.map(s => [s, D.fpi.net[s][L - 1]]).filter(x => x[1] != null);
    const li = (s, v) => `<li><div class="row"><a onclick="openSector('${s.replace(/'/g, "\\'")}')">${s}</a><span>${sgn(v)}</span></div></li>`;
    $("#ov-in").innerHTML = [...last].sort((a, b) => b[1] - a[1]).slice(0, 6).filter(x => x[1] > 0).map(x => li(...x)).join("") || "<li>No sector had net buying</li>";
    $("#ov-out").innerHTML = [...last].sort((a, b) => a[1] - b[1]).slice(0, 6).filter(x => x[1] < 0).map(x => li(...x)).join("") || "<li>No sector had net selling</li>";
    const turn = secs.filter(s => { const n = D.fpi.net[s]; return n[L - 1] > 0 && n[L - 2] < 0 && n[L - 3] < 0; })
      .map(s => [s, D.fpi.net[s][L - 1]]).sort((a, b) => b[1] - a[1]);
    $("#ov-turn").innerHTML = turn.map(x => li(...x)).join("") || "<li class='muted'>None this fortnight</li>";
  }
  if (D.scan) {
    const rows = enrich(D.scan.rows).filter(r => r.to >= 25); // liquid names only on the overview
    const base = [["Stock", r => stockLink(r.s), "l"], ["Sector", r => `<td class="l muted">${r.sec || "–"}</td>`, "l"],
      ["Close", r => `<td>${fmt(r.c, 2)}</td>`], ["% chg", r => `<td>${sgn(r.pct, 2)}</td>`],
      ["Deliv %", r => `<td>${fmt(r.dp, 1)} <span class="muted">/ ${fmt(r.dpa, 1)}</span></td>`],
      ["Action", r => `<td>${fmt(r.act, 0)} <span class="muted">/ ${fmt(r.acta, 0)}</span></td>`]];
    const jack = rows.filter(r => r.cls === "Jackpot").sort((a, b) => (a.zone === "Lower" ? -1 : 0) - (b.zone === "Lower" ? -1 : 0) || b.score - a.score).slice(0, 15);
    miniTable($("#ov-jack"), jack, [...base, ["Zone", r => `<td class="z-${r.zone}">${r.zone}</td>`],
      ["OI logic", r => `<td>${oilTag(r.oil)}</td>`], ["Turnover ₹cr", r => `<td>${fmt(r.to, 1)}</td>`], ["Score", r => `<td><b>${r.score}</b></td>`]]);
    const acc = rows.filter(r => r.cls === "Accumulation" && r.zone === "Lower").sort((a, b) => b.dp / b.dpa - a.dp / a.dpa).slice(0, 10);
    miniTable($("#ov-acc"), acc, base);
    const lb = rows.filter(r => r.oil === "Long Buildup" && r.dp >= r.dpa).sort((a, b) => (b.oip || 0) - (a.oip || 0)).slice(0, 10);
    miniTable($("#ov-lb"), lb, [...base.slice(0, 4), ["Deliv %", r => `<td>${fmt(r.dp, 1)}</td>`], ["OI chg %", r => `<td>${sgn(r.oip, 2)}</td>`]]);
  }
}
$$("[data-go]").forEach(b => b.onclick = () => {
  if (b.dataset.preset === "jackpot") { $("#f-cls").value = "Jackpot"; renderScanner(); }
  show(b.dataset.go);
});

/* ---------- SECTORS ---------- */
let curSector = null;
function sectorRows() {
  const n = +$("#sec-n").value, sort = $("#sec-sort").value, L = D.fpi.dates.length;
  const idx = [...Array(Math.min(n, L)).keys()].map(i => L - 1 - i); // newest first, like the Excel
  const secs = D.fpi.sectors.filter(s => s !== "Grand Total" && D.fpi.auc[s].some(v => v));
  const sum = (s, k) => D.fpi.net[s].slice(-k).reduce((a, b) => a + (b || 0), 0);
  const streak = s => { let k = 0; for (let i = L - 1; i >= 0 && D.fpi.net[s][i] > 0; i--) k++; return k; };
  const key = { last: s => D.fpi.net[s][L - 1] || 0, sum3: s => sum(s, 3), sum6: s => sum(s, 6), streak: s => streak(s) * 1e9 + sum(s, 3) }[sort];
  return { idx, secs: secs.sort((a, b) => key(b) - key(a)), sum, streak };
}
function renderSectors() {
  if (!D.fpi) { $("#sec-net").innerHTML = `<tr><td class="empty">FPI data not loaded yet</td></tr>`; return; }
  const { idx, secs, sum, streak } = sectorRows();
  // net table: colour per column (as in the Excel)
  const colMax = idx.map(i => Math.max(...secs.map(s => Math.abs(D.fpi.net[s][i] || 0))));
  let h = `<tr><th class="l">Sector</th>${idx.map(i => `<th>${fdate(D.fpi.dates[i])}</th>`).join("")}<th>Last 3</th><th>Streak</th></tr>`;
  for (const s of secs) {
    h += `<tr><td class="l click" onclick="openSector('${s.replace(/'/g, "\\'")}')">${s}</td>` +
      idx.map((i, k) => { const v = D.fpi.net[s][i]; return `<td style="background:${flowColor(v, colMax[k] * .6)}">${fmt(v)}</td>`; }).join("") +
      `<td class="l" style="background:var(--panel);color:var(--text);text-align:right">${sgn(sum(s, 3))}</td><td class="l" style="background:var(--panel);color:var(--text);text-align:right">${streak(s) ? streak(s) + "▲" : "–"}</td></tr>`;
  }
  const gt = D.fpi.net["Grand Total"];
  if (gt) h += `<tr><td class="l"><b>All sectors</b></td>${idx.map(i => `<td style="background:${flowColor(gt[i], Math.max(...idx.map(j => Math.abs(gt[j] || 0))) * .6)}">${fmt(gt[i])}</td>`).join("")}<td class="l" style="background:var(--panel);color:var(--text);text-align:right">${sgn(sum("Grand Total", 3))}</td><td class="l" style="background:var(--panel)"></td></tr>`;
  $("#sec-net").innerHTML = h;
  // AUC table: colour per row
  const secsA = [...secs].sort((a, b) => (D.fpi.auc[b].at(-1) || 0) - (D.fpi.auc[a].at(-1) || 0));
  let a = `<tr><th class="l">Sector</th>${idx.map(i => `<th>${fdate(D.fpi.dates[i])}</th>`).join("")}<th>Chg % (window)</th></tr>`;
  for (const s of secsA) {
    const vals = idx.map(i => D.fpi.auc[s][i]); const mn = Math.min(...vals.filter(v => v != null)), mx = Math.max(...vals.filter(v => v != null));
    const first = vals.at(-1), lastv = vals[0];
    a += `<tr><td class="l click" onclick="openSector('${s.replace(/'/g, "\\'")}')">${s}</td>` +
      vals.map(v => `<td style="background:${heat(mx > mn ? (v - mn) / (mx - mn) : .5)}">${fmt(v)}</td>`).join("") +
      `<td class="l" style="background:var(--panel);text-align:right">${first ? sgn((lastv / first - 1) * 100, 1) : "–"}</td></tr>`;
  }
  $("#sec-auc").innerHTML = a;
  if (!curSector) curSector = secs[0];
  renderSectorDetail();
}
function renderSectorDetail() {
  if (!D.fpi || !curSector) return;
  const s = curSector, n = Math.min(24, D.fpi.dates.length), dates = D.fpi.dates.slice(-n), net = D.fpi.net[s].slice(-n);
  let c = 0; const cum = net.map(v => (c += v || 0));
  $("#sec-chart-title").textContent = `${s}: FPI net flow (last ${n} fortnights)`;
  charts.sec?.destroy();
  if (window.Chart) charts.sec = new Chart($("#sec-chart"), {
    data: { labels: dates.map(fdate), datasets: [
      { type: "bar", label: "Net investment ₹cr", data: net, backgroundColor: net.map(v => v >= 0 ? "#2ea36a" : "#d9534f"), yAxisID: "y" },
      { type: "line", label: "Cumulative ₹cr", data: cum, borderColor: "#f5b83d", pointRadius: 0, tension: .25, yAxisID: "y1" }] },
    options: chartOpts({ y1: { position: "right", grid: { display: false }, ticks: { color: "#8b98a9" } } })
  });
  $("#sec-stocks-title").textContent = `Stocks in ${s} with smart money today`;
  if (D.scan) {
    const rows = enrich(D.scan.rows).filter(r => norm(r.sec) === norm(s) && r.cls !== "Not interested").sort((a, b) => b.score - a.score).slice(0, 15);
    miniTable($("#sec-stocks"), rows, [["Stock", r => stockLink(r.s), "l"], ["Result", r => `<td>${clsTag(r.cls)}</td>`],
      ["Zone", r => `<td class="z-${r.zone}">${r.zone}</td>`], ["% chg", r => `<td>${sgn(r.pct, 2)}</td>`], ["Score", r => `<td>${r.score}</td>`]]);
  }
}
window.openSector = s => { curSector = s; show("sectors"); renderSectorDetail(); $("#sec-chart").scrollIntoView({ behavior: "smooth", block: "center" }); };
$("#sec-n").onchange = $("#sec-sort").onchange = renderSectors;

/* ---------- SCANNER ---------- */
let scanSort = { k: "score", dir: -1 }, scanView = [];
const SCOLS = [
  ["s", "Stock", "l"], ["sec", "Sector", "l"], ["cls", "Result", "l"], ["zone", "Zone", "l"], ["c", "Close"], ["pct", "% chg"],
  ["dp", "Deliv %"], ["dpa", "Avg deliv %"], ["act", "Action"], ["acta", "Avg action"], ["stk", "Deliv streak"],
  ["rng", "Range pos %"], ["to", "Turnover ₹cr"], ["dv", "Deliv value ₹cr"], ["oip", "OI chg %"], ["oil", "OI logic", "l"], ["flow", "Sector FPI ₹cr"], ["score", "Score"]];
function renderScanner() {
  if (!D.scan) { $("#sc-tbl").innerHTML = `<tr><td class="empty">Stock data not loaded yet</td></tr>`; return; }
  const f = { cls: $("#f-cls").value, zone: $("#f-zone").value, sec: $("#f-sec").value, oil: $("#f-oil").value, fno: $("#f-fno").checked,
    inflow: $("#f-inflow").checked, to: +$("#f-to").value || 0, q: $("#f-q").value.trim().toUpperCase() };
  let rows = enrich(D.scan.rows).map(r => ({ ...r, flow: flowOf(r.sec)?.last ?? null }));
  rows = rows.filter(r => (!f.cls || r.cls === f.cls) && (!f.zone || r.zone === f.zone) && (!f.sec || r.sec === f.sec) &&
    (!f.oil || r.oil === f.oil) && (!f.fno || r.fno) && (!f.inflow || (r.flow != null && r.flow > 0)) && r.to >= f.to && (!f.q || r.s.includes(f.q)));
  const { k, dir } = scanSort;
  rows.sort((a, b) => { const x = a[k], y = b[k]; if (x == null) return 1; if (y == null) return -1; return (typeof x === "string" ? x.localeCompare(y) : x - y) * dir; });
  scanView = rows;
  $("#sc-count").textContent = `${rows.length} stocks · click a column to sort · click a symbol for its analysis`;
  const cell = (r, c) => {
    const v = r[c]; switch (c) {
      case "s": return stockLink(v);
      case "sec": return `<td class="l muted">${v || "–"}</td>`;
      case "cls": return `<td class="l">${clsTag(v)}</td>`;
      case "zone": return `<td class="l z-${v}">${v}</td>`;
      case "pct": case "oip": return `<td>${sgn(v, 2)}</td>`;
      case "flow": return `<td>${v == null ? "–" : sgn(v)}</td>`;
      case "oil": return `<td class="l">${oilTag(v)}</td>`;
      case "dp": return `<td class="${r.dp >= r.dpa ? "pos" : ""}">${fmt(v, 1)}</td>`;
      case "act": return `<td class="${r.act >= r.acta ? "pos" : ""}">${fmt(v, 0)}</td>`;
      case "score": return `<td><b>${v}</b></td>`;
      case "c": return `<td>${fmt(v, 2)}</td>`;
      case "stk": return `<td>${v || "–"}</td>`;
      default: return `<td>${fmt(v, 1)}</td>`;
    }
  };
  $("#sc-tbl").innerHTML = `<tr>${SCOLS.map(([c, t, cl]) => `<th class="${cl || ""}" data-k="${c}">${t}${scanSort.k === c ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr>` +
    rows.slice(0, 600).map(r => `<tr>${SCOLS.map(([c]) => cell(r, c)).join("")}</tr>`).join("");
  $$("#sc-tbl th").forEach(th => th.onclick = () => { const k2 = th.dataset.k; scanSort = { k: k2, dir: scanSort.k === k2 ? -scanSort.dir : -1 }; renderScanner(); });
}
$$(".filters input, .filters select").forEach(el => el.addEventListener("input", () => {
  renderScanner();
  if (el.id === "f-kd" || el.id === "f-ka") { renderOverview(); renderSectorDetail(); if ($("#st-sym").value) renderStock(); }
}));
$("#sc-csv").onclick = () => {
  const cols = SCOLS.map(c => c[0]);
  const csv = [SCOLS.map(c => c[1]).join(",")].concat(scanView.map(r => cols.map(c => JSON.stringify(r[c] ?? "")).join(","))).join("\n");
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = `smart-money-scan-${D.scan.date}.csv`; a.click();
};

/* ---------- STOCK ANALYSIS (the Excel "Analysis" sheet) ---------- */
function pickDefaultStock() {
  if (!D.stocks) return;
  const j = D.scan && enrich(D.scan.rows).filter(r => r.fno && r.cls === "Jackpot").sort((a, b) => b.score - a.score)[0];
  openStock(j ? j.s : Object.keys(D.stocks.stocks)[0], false);
}
window.openStock = (sym, go = true) => {
  if (go) show("stock");
  $("#st-sym").value = sym; renderStock();
};
function stockRows(sym) {
  const st = D.stocks?.stocks[sym]; if (!st) return null;
  const C = D.stocks.columns, ix = Object.fromEntries(C.map((c, i) => [c, i]));
  return { sector: st.sector, rows: D.stocks.dates.map((d, i) => { const r = st.rows[i]; if (!r) return null; const o = { date: d }; C.forEach(c => o[c] = r[ix[c]]); return o; }).filter(Boolean) };
}
function oiLogic(p, oc) { if (p == null || oc == null) return null; return p >= 0 ? (oc >= 0 ? "Long Buildup" : "Short Covering") : (oc >= 0 ? "Short Buildup" : "Long Unwinding"); }
function renderStock() {
  const sym = $("#st-sym").value.trim().toUpperCase(); const data = stockRows(sym);
  $("#st-tv").href = `https://in.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(sym.replace(/&/g, "_"))}`;
  if (!data || !data.rows.length) {
    $("#st-sum").innerHTML = `<tr><td class="empty">${sym ? `${sym} is not in the F&O history. Pick an F&O stock from the list (the scanner covers all stocks for the latest day).` : "Pick a stock"}</td></tr>`;
    $("#st-days").innerHTML = ""; $("#st-verdict").innerHTML = ""; return;
  }
  const rows = data.rows, N = rows.length, win = Math.min(+$("#st-win").value, N);
  $("#st-sec").textContent = `· ${sym}${data.sector ? " · " + data.sector : ""}`;
  const last = rows.slice(-win);
  const avgD = mean(last.map(r => r.deliv_pct)), avgA = mean(last.map(r => r.action));
  const kd = +$("#f-kd").value || 1, ka = +$("#f-ka").value || 1;
  // summary block: 1/3/5/7/10 day averages, exactly as the Excel
  const per = [["One day", 1], ["Three days", 3], ["Five days", 5], ["Seven days", 7], ["Ten days", 10]];
  let h = `<tr><th class="l">Average</th><th>CMP</th><th>Avg price (VWAP)</th><th>% ch</th><th>% Delivery</th><th>Action</th><th class="l">CMP vs avg price</th><th>OI</th><th>OI change</th><th>% ch OI</th><th class="l">Logic</th></tr>`;
  for (const [lab, k] of per) {
    const s = rows.slice(-k); if (s.length < k) continue;
    const cmp = mean(s.map(r => r.close)), ap = mean(s.map(r => r.vwap)), pc = mean(s.map(r => r.pct));
    const dlv = mean(s.map(r => r.deliv_pct)), act = mean(s.map(r => r.action)), oi = mean(s.map(r => r.oi)), oic = mean(s.map(r => r.oi_chg));
    const oip = mean(s.map(r => r.oi && r.oi_chg != null ? r.oi_chg / (r.oi - r.oi_chg) * 100 : null));
    const above = cmp >= ap;
    h += `<tr><td class="l">${lab}</td><td>${fmt(cmp, 2)}</td><td>${fmt(ap, 2)}</td><td>${sgn(pc, 2)}</td>
      <td class="${dlv >= avgD * kd ? "pos" : ""}">${fmt(dlv, 2)}</td><td class="${act >= avgA * ka ? "pos" : ""}">${fmt(act, 2)}</td>
      <td class="l"><span class="tag ${above ? "t-lb" : "t-sb"}">${above ? "Above" : "Below"}</span></td>
      <td>${fmt(oi)}</td><td>${sgn(oic)}</td><td>${sgn(oip, 2)}</td><td class="l">${oilTag(oiLogic(pc, oic))}</td></tr>`;
  }
  h += `<tr><td class="l muted">${win}-session average</td><td></td><td></td><td></td><td><b>${fmt(avgD, 2)}</b></td><td><b>${fmt(avgA, 2)}</b></td><td colspan="5"></td></tr>`;
  $("#st-sum").innerHTML = h;

  // day table with Opportunity flags
  const flag = r => { const hd = r.deliv_pct >= avgD * kd, ha = r.action >= avgA * ka; return hd && ha ? "JACKPOT" : hd ? "--" : ha ? "^" : ""; };
  let t = `<tr><th class="l">Date</th><th>Close</th><th>Prev close</th><th>VWAP</th><th>% change</th><th>% Delivery</th><th>Action</th><th class="l">Opportunity</th><th>OI</th><th>OI change</th><th>% OI ch</th><th class="l">Logic</th></tr>`;
  for (const r of [...rows].reverse()) {
    const f = flag(r), oip = r.oi && r.oi_chg != null ? r.oi_chg / (r.oi - r.oi_chg) * 100 : null;
    t += `<tr><td class="l">${fdate(r.date)}</td><td>${fmt(r.close, 2)}</td><td>${fmt(r.prev_close, 2)}</td><td>${fmt(r.vwap, 2)}</td><td>${sgn(r.pct, 2)}</td>
      <td class="${r.deliv_pct >= avgD * kd ? "pos" : ""}">${fmt(r.deliv_pct, 2)}</td><td class="${r.action >= avgA * ka ? "pos" : ""}">${fmt(r.action, 1)}</td>
      <td class="l">${f === "JACKPOT" ? '<span class="tag t-jack">JACKPOT</span>' : f}</td>
      <td>${fmt(r.oi)}</td><td>${sgn(r.oi_chg)}</td><td>${sgn(oip, 2)}</td><td class="l">${oilTag(oiLogic(r.pct, r.oi_chg))}</td></tr>`;
  }
  $("#st-days").innerHTML = t;

  // verdict
  const lr = rows.at(-1), f = flag(lr);
  const hi = Math.max(...rows.map(r => r.high || r.close)), lo = Math.min(...rows.map(r => r.low || r.close));
  const pos = hi > lo ? (lr.close - lo) / (hi - lo) * 100 : 50, z = zone(pos);
  const recentJ = rows.slice(-10).filter(r => flag(r) === "JACKPOT").length;
  const fl = flowOf(data.sector);
  const msg = {
    "JACKPOT": z === "Lower" ? "Jackpot in the lower zone: the video's best case. Big players are taking delivery in large tickets near support; risk-to-reward is usually most favourable here." :
      z === "Upper" ? "Jackpot near the top of the range: possible breakout with real money behind it. Confirm the breakout on the chart before entering." : "Jackpot in the middle of the range: strong interest, wait for price to confirm direction.",
    "--": z === "Upper" ? "High delivery but no big tickets near the top of the range: could be big players exiting (profit booking). Be careful." : "High delivery with normal ticket size: accumulation. Good when near the lower end of the zone.",
    "^": z === "Upper" ? "Big tickets but low delivery near the highs: a breakout attempt that is mostly intraday money. Good only if the breakout holds." : "Big tickets but low delivery: speculative move inside the zone.",
    "": "Neither delivery nor trade size is above normal: big players are not active in this stock today."
  }[f];
  $("#st-verdict").innerHTML = `<b>${sym} on ${fdate(lr.date)}:</b> ${msg}<br><span class="muted small">Price is at ${fmt(pos, 0)}% of its ${N}-session range (${z.toLowerCase()} zone) · ${recentJ} Jackpot day(s) in the last 10 sessions · OI: ${oiLogic(lr.pct, lr.oi_chg) || "n/a"}${fl ? ` · ${fl.name} sector FPI flow last fortnight ₹${fmt(fl.last)} cr` : ""}.</span>`;

  // charts
  const labels = rows.map(r => fdate(r.date));
  charts.c1?.destroy(); charts.c2?.destroy();
  if (!window.Chart) return;
  charts.c1 = new Chart($("#st-c1"), { type: "line", data: { labels, datasets: [
    { label: "Close", data: rows.map(r => r.close), borderColor: "#f5b83d", pointRadius: 0, tension: .2 },
    { label: "VWAP", data: rows.map(r => r.vwap), borderColor: "#4c8dff", pointRadius: 0, borderDash: [4, 3], tension: .2 }] }, options: chartOpts() });
  charts.c2 = new Chart($("#st-c2"), { data: { labels, datasets: [
    { type: "bar", label: "% Delivery", data: rows.map(r => r.deliv_pct), backgroundColor: rows.map(r => flag(r) === "JACKPOT" ? "#f5b83d" : r.deliv_pct >= avgD * kd ? "#2ea36a" : "#3a4558"), yAxisID: "y" },
    { type: "line", label: "Action (qty/trade)", data: rows.map(r => r.action), borderColor: "#4c8dff", pointRadius: 0, yAxisID: "y1" }] },
    options: chartOpts({ y1: { position: "right", grid: { display: false }, ticks: { color: "#8b98a9" } } }) });
}
$("#st-sym").addEventListener("change", renderStock);
$("#st-win").onchange = renderStock;

function chartOpts(extraScales = {}) {
  return { responsive: true, interaction: { mode: "index", intersect: false },
    plugins: { legend: { labels: { color: "#c9d1d9", boxWidth: 12 } } },
    scales: { x: { ticks: { color: "#8b98a9", maxTicksLimit: 10 }, grid: { color: "#1f2836" } },
      y: { ticks: { color: "#8b98a9" }, grid: { color: "#1f2836" } }, ...extraScales } };
}

/* ---------- boot ---------- */
(async function boot() {
  [D.fpi, D.scan, D.stocks, D.meta] = await Promise.all(["fpi_sectors.json", "scan.json", "stocks.json", "meta.json"].map(load));
  buildSectorFlow(); renderFresh();
  if (D.scan) {
    $("#sc-date").textContent = fdate(D.scan.date); $("#sc-win").textContent = D.scan.avg_window;
    const secs = [...new Set(D.scan.rows.map(r => r.sec).filter(Boolean))].sort();
    $("#f-sec").innerHTML += secs.map(s => `<option>${s}</option>`).join("");
  }
  if (D.stocks) $("#st-list").innerHTML = Object.keys(D.stocks.stocks).map(s => `<option value="${s}">`).join("");
  renderOverview(); renderSectors(); renderScanner();
  const tab = location.hash.slice(1);
  if (["overview", "sectors", "scanner", "stock"].includes(tab)) show(tab);
})();
