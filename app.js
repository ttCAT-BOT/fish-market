/* Fish market page: reads the public snapshot (window.MARKET_DATA_URL) and draws it. View only.
   The data is untrusted: every value is checked on the way in (clean) and written only as text.
   Rows, buttons and the chart are kept and updated in place, so a refresh never moves focus or scroll. */
"use strict";
(() => {
  const REFRESH_MS = 5 * 60e3, STALE_MS = 90 * 60e3, HOUR = 3600e3, DAY = 24 * HOUR;
  const RANGES = [["24h", "24 h", DAY], ["7d", "7 days", 7 * DAY], ["30d", "30 days", 30 * DAY], ["all", "All", Infinity]];
  const COLUMNS = [ // key, header, small print, first click sorts downward
    ["name", "Fish", "", false], ["price", "Price", "cans", true], ["buy", "Buy for", "cans", true],
    ["sell", "Sell for", "cans", true], ["day", "24 h", "", true], ["week", "7 d", "", true],
    ["days", "Stalls", "days, 3 is normal", true], ["spark", "Last 7 days", "", false],
  ];
  const $ = (id) => document.getElementById(id);
  const state = { data: null, fish: "", range: "7d", sort: null, down: false, lastTry: 0, busy: false };
  const rows = new Map(); // fish id -> { tr, cells }
  let chart = null;       // what is drawn now, for the crosshair
  let hover = null;       // time under the crosshair

  /* ---------- checking the data ---------- */
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const str = (v) => (typeof v === "string" ? v : "");
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
  const list = (v) => (Array.isArray(v) ? v : []);
  const time = (v) => { const t = Date.parse(str(v)); return Number.isFinite(t) ? t : null; };

  function cleanFish(f) {
    const flows = obj(f.flows), deal = obj(f.deal);
    const history = list(f.history)
      .filter((p) => Array.isArray(p) && num(p[0]) !== null && num(p[1]) !== null && p[0] > 0 && p[0] < 1e11 && p[1] >= 0)
      .map((p) => [p[0] * 1000, p[1]])
      .sort((a, b) => a[0] - b[0]);
    return {
      id: str(f.id), name: str(f.name) || str(f.id), emoji: str(f.emoji),
      price: num(f.price), buy: num(f.buy), sell: num(f.sell), base: num(f.base),
      day: num(f.day_pct), week: num(f.week_pct), days: num(f.days),
      flows: flows && { clan: num(flows.clan), fleet: num(flows.fleet), ate: num(flows.ate) },
      deal: deal && { pct: num(deal.pct), note: str(deal.note) },
      history,
    };
  }

  function clean(raw) {
    if (!obj(raw) || !Array.isArray(raw.fish)) throw new Error("not a market snapshot");
    const seen = new Set();
    const news = obj(raw.news);
    return {
      updated: time(raw.updated), next: time(raw.next_change),
      period: (num(raw.every_hours) > 0 ? raw.every_hours : 2) * HOUR,
      headline: news ? str(news.headline) : "", outlook: news ? str(news.outlook) : "",
      events: list(raw.events).filter(obj).map((e) => ({ name: str(e.name), effect: str(e.effect), ends: time(e.ends) })).filter((e) => e.name),
      fish: raw.fish.filter(obj).map(cleanFish).filter((f) => f.id && !seen.has(f.id) && seen.add(f.id)),
    };
  }

  /* ---------- words and numbers ---------- */
  const cans = (v) => (v === null ? "–" : v.toFixed(2));
  function span(ms) {
    const min = Math.max(1, Math.round(ms / 60e3)), h = Math.floor(min / 60);
    if (h >= 48) return `${Math.floor(h / 24)} d ${h % 24} h`;
    return h ? `${h} h ${min % 60} min` : `${min} min`;
  }
  const stamp = (t) => new Date(t).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function svgEl(tag, attrs, text) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function move(pct) {
    if (pct === null) return [el("span", "flat", "–")];
    const size = Math.abs(pct).toFixed(1);
    if (Number(size) === 0) return [el("span", "flat", "0.0%")];
    const out = el("span", pct > 0 ? "up" : "down");
    const arrow = el("span", "arrow", pct > 0 ? "▲" : "▼");
    arrow.setAttribute("aria-hidden", "true");
    out.append(arrow, el("span", "sr", pct > 0 ? "up " : "down "), `${size}%`);
    return [out];
  }

  /* ---------- price series ---------- */
  // Steps [start, end, price] inside the range. A price holds until the next one; the last one is the live price.
  function steps(fish, length) {
    const h = fish.history, data = state.data;
    if (!h.length) return [];
    const last = h[h.length - 1][0];
    const end = data.next > last ? data.next : last + data.period;
    const from = (data.updated || end) - length;
    const out = [];
    for (let i = 0; i < h.length; i++) {
      const stop = i + 1 < h.length ? h[i + 1][0] : end;
      if (stop <= from) continue;
      const price = i + 1 === h.length && fish.price !== null ? fish.price : h[i][1];
      out.push([Math.max(h[i][0], from), stop, price]);
    }
    return out;
  }
  const path = (s, x, y) => s.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[2]).toFixed(1)}H${x(p[1]).toFixed(1)}`).join("");

  function spark(fish) {
    const s = steps(fish, 7 * DAY);
    if (!s.length) return el("span", "flat", "–");
    const W = 96, H = 26, prices = s.map((p) => p[2]);
    const lo = Math.min(...prices), hi = Math.max(...prices), t0 = s[0][0], t1 = s[s.length - 1][1];
    const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * W;
    const y = (v) => (hi === lo ? H / 2 : 2 + (1 - (v - lo) / (hi - lo)) * (H - 4));
    const svg = svgEl("svg", { class: "spark", width: W, height: H, viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true" });
    svg.append(svgEl("path", { d: path(s, x, y) }));
    return svg;
  }

  /* ---------- table ---------- */
  function buildHeads() {
    for (const [key, label, small, down] of COLUMNS) {
      const th = el("th", key === "spark" ? "nosort" : "");
      th.dataset.key = key;
      th.setAttribute("role", "columnheader");
      th.scope = "col";
      if (key === "spark") th.textContent = label;
      else {
        const button = el("button", "", label);
        button.type = "button";
        if (small) button.append(el("small", "", small));
        button.addEventListener("click", () => {
          state.down = state.sort === key ? !state.down : down;
          state.sort = key;
          renderTable();
        });
        th.append(button);
      }
      $("heads").append(th);
    }
  }

  function makeRow(id) {
    const tr = el("tr"), cells = {};
    tr.setAttribute("role", "row");
    for (const [key] of COLUMNS) {
      const td = el("td", key === "spark" ? "spark-cell" : key);
      td.setAttribute("role", "cell");
      cells[key] = td;
      tr.append(td);
    }
    const pick = el("button", "pick");
    pick.type = "button";
    cells.name.append(pick);
    tr.addEventListener("click", () => choose(id, state.range, true));
    return { tr, cells, pick };
  }

  function fillRow(row, f, showDays) {
    const { cells, pick } = row;
    const on = f.id === state.fish;
    row.tr.classList.toggle("on", on);
    pick.setAttribute("aria-pressed", String(on));
    const icon = el("span", "", f.emoji);
    icon.setAttribute("aria-hidden", "true");
    pick.replaceChildren(icon, el("span", "", f.name));
    cells.name.replaceChildren(pick);
    if (f.deal) {
      const change = f.deal.pct === null ? "" : ` ${f.deal.pct >= 100 ? "+" : "−"}${Math.round(Math.abs(f.deal.pct - 100))}%`;
      cells.name.append(el("span", "tag", (f.deal.note || "Price event") + change));
    }
    cells.price.replaceChildren(cans(f.price), el("span", "unit", "cans"));
    cells.buy.replaceChildren(el("span", "lbl", "Buy"), cans(f.buy));
    cells.sell.replaceChildren(el("span", "lbl", "Sell"), cans(f.sell));
    cells.day.replaceChildren(el("span", "lbl", "24 h"), ...move(f.day));
    cells.week.replaceChildren(el("span", "lbl", "7 d"), ...move(f.week));
    cells.days.replaceChildren(el("span", "lbl", "Stalls"), f.days === null ? "–" : `${f.days.toFixed(1)} d`);
    cells.days.hidden = !showDays;
    cells.spark.replaceChildren(spark(f));
  }

  function sorted(fish) {
    const key = state.sort;
    if (!key) return fish;
    const sign = state.down ? -1 : 1;
    return [...fish].sort((a, b) => {
      if (key === "name") return sign * a.name.localeCompare(b.name);
      if (a[key] === null || b[key] === null) return (a[key] === null) - (b[key] === null); // unknown goes last
      return sign * (a[key] - b[key]);
    });
  }

  function renderTable() {
    const fish = state.data.fish, showDays = fish.some((f) => f.days !== null);
    if (state.sort === "days" && !showDays) state.sort = null;
    for (const th of $("heads").children) {
      if (th.dataset.key === "days") th.hidden = !showDays;
      if (th.dataset.key === state.sort) th.setAttribute("aria-sort", state.down ? "descending" : "ascending");
      else th.removeAttribute("aria-sort");
    }
    const body = $("rows"), focused = document.activeElement;
    const ids = new Set(fish.map((f) => f.id));
    for (const [id, row] of rows) if (!ids.has(id)) { row.tr.remove(); rows.delete(id); }
    sorted(fish).forEach((f, i) => {
      if (!rows.has(f.id)) rows.set(f.id, makeRow(f.id));
      const row = rows.get(f.id);
      fillRow(row, f, showDays);
      if (body.children[i] !== row.tr) body.insertBefore(row.tr, body.children[i] || null);
    });
    if (focused && body.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
    $("table").hidden = !fish.length;
    $("nofish").hidden = !!fish.length;
  }

  /* ---------- chosen fish ---------- */
  const current = () => state.data.fish.find((f) => f.id === state.fish);

  function renderDetail() {
    const f = current();
    $("detail").hidden = !f;
    if (!f) return;
    $("detail-name").textContent = `${f.emoji} ${f.name}`.trim();
    for (const b of $("ranges").children) b.setAttribute("aria-pressed", String(b.dataset.range === state.range));
    $("now").textContent = f.price === null ? "–" : `${cans(f.price)} cans`;
    const items = [];
    if (f.flows) {
      const { clan, fleet, ate } = f.flows;
      if (clan) items.push(clan < 0 ? `Clan bought ${-clan}` : `Clan landed ${clan}`); // a zero says nothing, as in /market
      if (fleet) items.push(`Fleet ${fleet}`);
      if (ate) items.push(`Town ate ${ate}`);
    }
    const stalls = f.days === null ? "" : `Stalls ${f.days.toFixed(1)} days, 3 is normal`;
    $("stalls").textContent = stalls;
    $("stalls").hidden = !stalls;
    $("flow-list").replaceChildren(...items.map((t) => el("li", "", t)));
    $("flows").hidden = !items.length;
    drawChart();
  }

  function ticks(lo, hi) {
    const raw = (hi - lo) / 4, mag = 10 ** Math.floor(Math.log10(raw));
    const step = mag * [1, 2, 2.5, 5, 10].find((m) => m * mag >= raw);
    const out = [];
    for (let i = Math.ceil(lo / step); i * step <= hi && out.length < 12; i++) out.push(i * step);
    return { out, digits: step >= 1 && Number.isInteger(step) ? 0 : step >= 0.1 && Number.isInteger(Math.round(step * 1000) / 100) ? 1 : 2 };
  }

  function drawChart() {
    const f = current();
    if (!f) return;
    const range = RANGES.find((r) => r[0] === state.range);
    const s = steps(f, range[2]);
    const svg = $("svg");
    $("chart").hidden = !s.length;
    $("nohistory").hidden = !!s.length;
    const prices = s.map((p) => p[2]);
    const low = s.length ? Math.min(...prices) : null, high = s.length ? Math.max(...prices) : null;
    $("low").textContent = cans(low);
    $("high").textContent = cans(high);
    svg.replaceChildren();
    chart = null;
    $("tip").hidden = true;
    if (!s.length) return;

    const W = $("chart").clientWidth || 600, H = W < 500 ? 220 : 300;
    const all = f.base === null ? prices : [...prices, f.base];
    let lo = Math.min(...all), hi = Math.max(...all);
    const pad = (hi - lo) * 0.1 || Math.max(1, hi * 0.05);
    lo = Math.max(0, lo - pad);
    hi += pad;
    const axis = ticks(lo, hi);
    const L = 14 + 7 * Math.max(...axis.out.map((v) => v.toFixed(axis.digits).length), 1), R = 10, T = 10, B = 26;
    const t0 = s[0][0], t1 = s[s.length - 1][1];
    const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
    const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("height", H);
    svg.setAttribute("aria-label", `${f.name} price, ${range[1]}: now ${cans(f.price)} cans, low ${cans(low)}, high ${cans(high)}` +
      (f.base === null ? "" : `, usual ${cans(f.base)}`) + ". Arrow keys read each price.");

    for (const v of axis.out) {
      svg.append(svgEl("line", { class: "grid", x1: L, x2: W - R, y1: y(v), y2: y(v) }),
        svgEl("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" }, v.toFixed(axis.digits)));
    }
    const count = W < 500 ? 3 : 5, length = t1 - t0;
    const format = length <= 2 * DAY ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short" };
    let marks = Array.from({ length: count }, (_, i) => t0 + (length * i) / (count - 1));
    if (length <= 2 * DAY) { // short ranges: label whole local hours
      const every = W < 500 ? 8 : 4, at = new Date(t0);
      marks = [];
      at.setMinutes(0, 0, 0);
      for (let t = at.getTime(); t <= t1; t += HOUR) if (t >= t0 && new Date(t).getHours() % every === 0) marks.push(t);
    }
    for (const t of marks) {
      const anchor = x(t) < L + 30 ? "start" : x(t) > W - R - 30 ? "end" : "middle";
      svg.append(svgEl("text", { x: x(t), y: H - 8, "text-anchor": anchor }, new Date(t).toLocaleString([], format)));
    }
    if (f.base !== null) svg.append(svgEl("line", { class: "usual", x1: L, x2: W - R, y1: y(f.base), y2: y(f.base) }));
    svg.append(svgEl("path", { class: "line", d: path(s, x, y) }));
    if (f.base !== null) { // over the line, at whichever end the price stays furthest from it
      const clear = (from, to) => Math.min(...s.filter((p) => x(p[1]) >= from && x(p[0]) <= to).map((p) => Math.abs(y(p[2]) - y(f.base) + 8)), 999);
      const left = clear(L, L + 90) > clear(W - R - 90, W);
      svg.append(svgEl("text", { class: "usual-label", x: left ? L + 4 : W - R, y: y(f.base) - 5, "text-anchor": left ? "start" : "end" }, `usual ${cans(f.base)}`));
    }
    const cross = svgEl("line", { class: "cross", y1: T, y2: H - B, visibility: "hidden" });
    const dot = svgEl("circle", { class: "dot", r: 5, visibility: "hidden" });
    svg.append(cross, dot);
    chart = { s, x, y, W, L, R, t0, t1, cross, dot };
    if (hover !== null) point(hover);
  }

  function point(t) {
    if (!chart) return "";
    const { s, x, y, W, cross, dot } = chart;
    if (t < chart.t0 || t > chart.t1) return unpoint() || "";
    hover = t;
    const step = s.findLast((p) => p[0] <= t) || s[0];
    const at = x(t);
    cross.setAttribute("x1", at); cross.setAttribute("x2", at);
    dot.setAttribute("cx", at); dot.setAttribute("cy", y(step[2]));
    cross.setAttribute("visibility", "visible"); dot.setAttribute("visibility", "visible");
    const tip = $("tip"), price = `${cans(step[2])} cans`;
    tip.replaceChildren(el("b", "", price), el("span", "", stamp(step[0])));
    tip.hidden = false;
    const left = at + 10 + tip.offsetWidth > W ? at - 10 - tip.offsetWidth : at + 10;
    tip.style.left = `${Math.max(0, left)}px`;
    return `${stamp(step[0])}: ${price}`;
  }
  function unpoint() {
    hover = null;
    $("tip").hidden = true;
    if (chart) { chart.cross.setAttribute("visibility", "hidden"); chart.dot.setAttribute("visibility", "hidden"); }
  }

  function chartEvents() {
    const svg = $("svg");
    const at = (e) => {
      if (!chart) return;
      const px = e.clientX - svg.getBoundingClientRect().left;
      const share = Math.min(1, Math.max(0, (px - chart.L) / (chart.W - chart.L - chart.R)));
      point(chart.t0 + share * (chart.t1 - chart.t0));
    };
    svg.addEventListener("pointerdown", at);
    svg.addEventListener("pointermove", at);
    svg.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") unpoint(); }); // a touch keeps its reading
    document.addEventListener("pointerdown", (e) => { if (!svg.contains(e.target)) unpoint(); });
    svg.addEventListener("blur", unpoint);
    svg.addEventListener("keydown", (e) => {
      if (e.key === "Escape") return unpoint();
      if (!chart || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const s = chart.s;
      let i = hover === null ? s.length : s.findLastIndex((p) => p[0] <= hover);
      i += e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
      if (e.key === "Home") i = 0;
      if (e.key === "End") i = s.length - 1;
      $("live").textContent = point(s[Math.min(s.length - 1, Math.max(0, i))][0]);
    });
  }

  /* ---------- counting visits ---------- */
  // One image request to the visit counter, when the bot set one: no cookie and no third party's script. Opening the
  // page with #nocount leaves this browser out until #count. A browser that stores nothing is always counted.
  let counted = false;
  function visit() {
    let out = false;
    try {
      if (location.hash === "#nocount") localStorage.setItem("market-nocount", "1");
      if (location.hash === "#count") localStorage.removeItem("market-nocount");
      out = localStorage.getItem("market-nocount") !== null;
    } catch { /* no storage */ }
    $("nocount").hidden = !(out && window.MARKET_COUNTER_URL);
    if (out || counted || !window.MARKET_COUNTER_URL) return;
    counted = true;
    new Image().src = `${window.MARKET_COUNTER_URL}?p=%2Ffish-market&rnd=${Date.now()}`;
  }

  /* ---------- selection and the URL ---------- */
  function readHash() {
    const q = new URLSearchParams(location.hash.slice(1));
    const fish = q.get("fish"), range = q.get("range");
    state.fish = state.data.fish.some((f) => f.id === fish) ? fish : (state.data.fish[0] || {}).id || "";
    state.range = RANGES.some((r) => r[0] === range) ? range : "7d";
  }
  function choose(fish, range, reveal) {
    state.fish = fish;
    state.range = range;
    unpoint();
    history.replaceState(null, "", `#${new URLSearchParams({ fish, range })}`);
    renderTable();
    renderDetail();
    // bring the chart into view when the choice was made far above it
    if (reveal && $("detail").getBoundingClientRect().top > window.innerHeight - 200) {
      const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      $("detail").scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" });
    }
  }

  /* ---------- header, events, loading ---------- */
  const set = (node, text) => { node.hidden = !text; if (node.textContent !== text) node.textContent = text; };

  function tick() {
    const data = state.data, now = Date.now();
    if (!data) return;
    const age = data.updated === null ? null : now - data.updated;
    set($("updated"), age === null ? "" : age < 60e3 ? "Updated just now" : `Updated ${span(age)} ago`);
    set($("next"), data.next === null ? "" : data.next > now ? `New prices in ${span(data.next - now)}` : "New prices any minute");
    $("times").hidden = age === null && data.next === null;
    set($("stale"), age !== null && age > STALE_MS ? `These prices are old. Last updated ${span(age)} ago.` : "");
    const running = data.events.filter((e) => e.ends === null || e.ends > now);
    $("events").hidden = !running.length;
    $("events").replaceChildren(...running.map((e) => {
      const card = el("div", "event");
      card.append(el("b", "", e.name), el("span", "", e.effect));
      if (e.ends !== null) card.append(el("time", "", `${span(e.ends - now)} left`));
      return card;
    }));
  }

  function render() {
    const first = $("content").hidden;
    if (first || !current()) readHash();
    set($("headline"), state.data.headline);
    set($("outlook"), state.data.outlook);
    $("status").hidden = true;
    $("content").hidden = false;
    tick();
    renderTable();
    renderDetail();
  }

  async function load() {
    if (state.busy) return;
    state.busy = true;
    state.lastTry = Date.now();
    try {
      const reply = await fetch(window.MARKET_DATA_URL, { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined });
      if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
      state.data = clean(await reply.json());
      $("offline").hidden = true;
      render();
    } catch (error) {
      console.warn("Could not load the prices:", error.message);
      if (state.data) $("offline").hidden = false;
      else {
        $("status-text").textContent = "Could not load the prices.";
        $("retry").hidden = false;
      }
    } finally {
      state.busy = false;
    }
  }

  buildHeads();
  for (const [key, label] of RANGES) {
    const button = el("button", "", label);
    button.type = "button";
    button.dataset.range = key;
    button.addEventListener("click", () => choose(state.fish, key, false));
    $("ranges").append(button);
  }
  chartEvents();
  $("retry").addEventListener("click", () => {
    $("retry").hidden = true;
    $("status-text").textContent = "Loading prices…";
    load();
  });
  visit();
  window.addEventListener("hashchange", visit);
  window.addEventListener("hashchange", () => { if (state.data) { readHash(); unpoint(); renderTable(); renderDetail(); } });
  let width = 0;
  new ResizeObserver(() => {
    const now = $("chart").clientWidth;
    if (now && now !== width) { width = now; if (state.data) drawChart(); }
  }).observe($("chart"));
  setInterval(() => {
    if (document.hidden) return;
    tick();
    if (Date.now() - state.lastTry >= REFRESH_MS) load();
  }, 15e3);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { tick(); load(); } });
  load();
})();
