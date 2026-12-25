// 화면: 시세를 받아 브라우저에서 전망을 계산하고 그립니다.
import * as ind from "../lib/indicators.ts";
import { marketState } from "../lib/holidays.ts";
import { KST, type Bar } from "../lib/market.ts";
import { ALL_SYMBOLS, buildOutlook, fmt, signed, type MarketData, type Outlook } from "../lib/outlook.ts";

// public/vendor/lightweight-charts.standalone.production.js 가 전역으로 올려 둡니다.
declare const LightweightCharts: any;

type TF = "D" | "60" | "15";
type Raw = Record<string, { chart?: { result?: unknown[] } } | null>;

interface CalendarEvent {
  time: number;
  country: string;
  countryKo: string;
  title: string;
  titleKo: string | null;
  impact: "High" | "Medium";
  forecast: string;
  previous: string;
  actual?: string;
  surprise?: -1 | 0 | 1 | null;
}

interface NewsItem {
  title: string;
  source: string;
  link: string;
  time: number;
}

const LIVE_EVERY = 60_000;
const SIDE_EVERY = 5 * 60_000; // 발표 결과가 나오면 곧 보이도록
const HIST_TTL = 30 * 60_000;

// 시세·일정·뉴스 중계(/api/*)는 Cloudflare Worker에 있습니다. GitHub Pages에서 열었을 때만 그 주소로 보내고,
// Worker 주소(또는 로컬 wrangler dev)에서 열었을 때는 같은 곳에 요청합니다.
const API_BASE = location.hostname.endsWith("github.io") ? "https://dollar.calm6777.workers.dev" : "";

const state = {
  hist: null as Raw | null,
  histAt: 0,
  outlook: null as Outlook | null,
  tf: "15" as TF,
  loading: false,
  lastLoad: 0,
  lastSide: 0,
  calendar: null as CalendarEvent[] | null,
};

const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const tone = (x: number) => (x > 0 ? "up" : x < 0 ? "down" : "flat");
const arrow = (x: number) => (x > 0 ? "▲" : x < 0 ? "▼" : "");
const finite = Number.isFinite;

const timeFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dayFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short" });
const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });

async function getJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(API_BASE + url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

function showError(text: string | null) {
  const el = $("error");
  el.hidden = !text;
  el.textContent = text ?? "";
}

// ---------- 불러오기 ----------

async function load(forceHist = false) {
  if (state.loading) return;
  state.loading = true;
  $("updated").textContent = "업데이트 중…";
  try {
    const needHist = forceHist || !state.hist || Date.now() - state.histAt > HIST_TTL;
    const [hist, live] = await Promise.all([
      needHist ? getJSON<Raw>("/api/market?p=hist") : Promise.resolve(state.hist!),
      getJSON<Raw>("/api/market?p=live", { cache: "no-cache" }),
    ]);
    if (needHist) {
      state.hist = hist;
      state.histAt = Date.now();
    }
    const data: MarketData = {};
    const pick = (r: Raw, s: string) => (r[s]?.chart?.result?.[0] ?? null) as MarketData[string]["hist"];
    for (const s of ALL_SYMBOLS) data[s] = { hist: pick(hist, s), live: pick(live, s) };
    const o = buildOutlook(data);
    state.outlook = o;
    state.lastLoad = Date.now();
    render(o);
    showError(o.missing.length ? `일부 종목(${o.missing.join(", ")}) 시세를 받지 못해 빼고 계산했습니다.` : null);
    $("updated").textContent = `${timeFmt.format(o.krw.time * 1000)} 기준`;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    showError(`시세를 불러오지 못했습니다(${msg}). 잠시 뒤 자동으로 다시 시도합니다.${state.outlook ? " 아래는 마지막으로 받은 값입니다." : ""}`);
    $("updated").textContent = "불러오기 실패";
  } finally {
    state.loading = false;
  }
}

async function loadSide() {
  state.lastSide = Date.now();
  const [calendar, news] = await Promise.allSettled([
    getJSON<CalendarEvent[]>("/api/calendar"),
    getJSON<NewsItem[]>("/api/news"),
  ]);
  state.calendar = calendar.status === "fulfilled" ? calendar.value : null;
  renderCalendar(calendar.status === "fulfilled" ? calendar.value : null);
  renderNews(news.status === "fulfilled" ? news.value : null);
}

// ---------- 그리기 ----------

function render(o: Outlook) {
  renderNow(o);
  renderChart(o, false);
  if (state.calendar) renderCalendar(state.calendar);
}

function renderNow(o: Outlook) {
  const ref = o.krw.ref!;
  const sc = o.score;
  const bt = sc.backtest;
  const hit = finite(bt.hitRate) && bt.signals >= 15 ? `<div class="k2">과거 적중률 ${(bt.hitRate * 100).toFixed(0)}%</div>` : "";
  $("now").innerHTML = `
    <div>
      <div class="k">달러/원 <span class="chip">${esc(marketState(Date.now()))}</span></div>
      <div class="price num">${fmt(o.krw.price, 2)}</div>
      <div class="chg ${tone(Number(ref.diff.toFixed(1)))}" title="${esc(ref.label)} 대비">${arrow(ref.diff)} ${fmt(Math.abs(ref.diff), 1)}원 (${signed(ref.pct, 2)}%)</div>
    </div>
    <div class="now-r">
      <div class="k">오늘의 방향</div>
      <div class="signal-label ${sc.tone}">${esc(sc.label.replace(" · 방향성 약함", ""))}</div>
      ${hit}
    </div>`;
}

const weekday = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", weekday: "short" });

function whenText(ms: number) {
  const days = Math.round((Date.parse(dayKey.format(ms)) - Date.parse(dayKey.format(Date.now()))) / 86400000);
  const day = days === 0 ? "오늘" : days === 1 ? "내일" : weekday.format(ms);
  return `${day} ${timeFmt.format(ms)}`;
}

const DOT = '<i class="dot" role="img" aria-label="중요"></i>';

function pastText(ms: number) {
  const today = dayKey.format(ms) === dayKey.format(Date.now());
  return `${today ? "오늘" : dayKey.format(ms).slice(5).replace("-", "/")} ${timeFmt.format(ms)}`;
}

function resultRow(e: CalendarEvent, first: boolean) {
  const base = e.forecast ? "예상" : "이전";
  const cmp = !e.actual ? (Date.now() - e.time < 2 * 3600_000 ? "발표값 대기" : "발표값 없음") : e.surprise == null ? "" : base + (e.surprise > 0 ? "보다 높음" : e.surprise < 0 ? "보다 낮음" : "과 같음");
  const refs = [e.forecast && `예상 ${e.forecast}`, e.previous && `이전 ${e.previous}`].filter(Boolean).map(esc).join("<br>");
  return `<div class="row ev res">
      <span class="when">${first ? esc(pastText(e.time)) : ""}</span>
      <span class="what">${e.impact === "High" ? DOT : ""}${esc(e.titleKo ?? e.title)}<small>${esc([e.countryKo, cmp].filter(Boolean).join(" · "))}</small></span>
      <span class="fc"><b>${esc(e.actual || "–")}</b><small>${refs}</small></span>
    </div>`;
}

// 같은 시각에 나온 지표는 값이 나온 것·중요한 것·예상치가 있는 것 순으로 하나만 보이고 나머지는 접어 둡니다.
function resultsHTML(events: CalendarEvent[], open: Set<string>) {
  const groups = new Map<number, CalendarEvent[]>();
  for (const e of events) groups.set(e.time, [...(groups.get(e.time) ?? []), e]);
  const rank = (e: CalendarEvent) => (e.actual ? 4 : 0) + (e.impact === "High" ? 2 : 0) + (e.forecast ? 1 : 0);
  return [...groups.entries()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, 3)
    .map(([time, list]) => {
      const [top, ...rest] = [...list].sort((a, b) => rank(b) - rank(a));
      const more = rest.length
        ? `<details class="more" data-time="${time}"${open.has(String(time)) ? " open" : ""}><summary>같은 시각 ${rest.length}개 더</summary>${rest.map((e) => resultRow(e, false)).join("")}</details>`
        : "";
      return resultRow(top, true) + more;
    })
    .join("");
}

function renderCalendar(events: CalendarEvent[] | null) {
  const el = $("calendar");
  const head = (title: string, cls = "") => `<div class="panel-head${cls}"><h2>${title}</h2><span class="sub">한국 시간</span></div>`;
  if (!events) {
    el.innerHTML = `${head("발표 결과와 일정")}<p class="empty">일정을 불러오지 못했습니다.</p>`;
    return;
  }
  // 1분마다 다시 그려도 펼쳐 둔 묶음은 그대로 둡니다.
  const open = new Set([...el.querySelectorAll<HTMLDetailsElement>("details[open]")].map((d) => d.dataset.time ?? ""));
  const now = Date.now();
  const doneTimes = new Set(events.filter((e) => e.actual && e.time <= now).map((e) => e.time));
  const done = events.filter((e) => doneTimes.has(e.time) && (e.actual || e.forecast || e.previous));
  const upcoming = events.filter((e) => !done.includes(e)).slice(0, 8);
  const rows = upcoming
    .map((e) => {
      const fc = e.forecast ? `예상 ${e.forecast}` : e.previous ? `이전 ${e.previous}` : "";
      const waiting = e.time <= now && fc ? " · 발표값 대기" : "";
      return `<div class="row ev">
          <span class="when">${esc(whenText(e.time))}</span>
          <span class="what">${e.impact === "High" ? DOT : ""}${esc(e.titleKo ?? e.title)}<small>${esc(e.countryKo + waiting)}</small></span>
          <span class="fc">${esc(fc)}</span>
        </div>`;
    })
    .join("");
  el.innerHTML =
    head("최근 발표 결과") +
    (resultsHTML(done, open) || '<p class="empty">발표 결과를 받지 못했습니다.</p>') +
    head("다가오는 일정", " next") +
    (rows || '<p class="empty">앞으로 일주일 안에 큰 일정이 없습니다.</p>');
}

function ago(ms: number) {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (min < 60) return `${min}분 전`;
  if (min < 60 * 24) return `${Math.round(min / 60)}시간 전`;
  return `${Math.round(min / 1440)}일 전`;
}

function renderNews(items: NewsItem[] | null) {
  const el = $("news");
  const head = `<div class="panel-head"><h2>환율 뉴스</h2></div>`;
  if (!items) {
    el.innerHTML = `${head}<p class="empty">뉴스를 불러오지 못했습니다.</p>`;
    return;
  }
  el.innerHTML =
    head +
    items
      .filter((n) => /^https?:\/\//.test(n.link))
      .slice(0, 5)
      .map(
        (n) => `<div class="row nw"><a href="${esc(n.link)}" target="_blank" rel="noopener noreferrer">${esc(n.title)}</a>
        <div class="meta">${esc(n.source)}${n.time ? ` · ${ago(n.time)}` : ""}</div></div>`,
      )
      .join("");
}

// ---------- 차트 ----------

let chart: any = null;
let series: Record<"candle" | "ma20" | "ma60" | "bbU" | "bbL" | "range", any> | null = null;
let pivotLines: any[] = [];
let shownTf: TF | null = null;
let band: { low: number; high: number } | null = null; // 차트에 그린 오늘 예상 범위(없으면 null)
const RANGE_FILL = "rgba(137, 135, 129, 0.22)";

function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function chartOptions() {
  return {
    layout: { background: { type: "solid", color: cssVar("--surface") }, textColor: cssVar("--muted"), fontFamily: cssVar("--font"), fontSize: 12 },
    grid: { vertLines: { color: cssVar("--grid") }, horzLines: { color: cssVar("--grid") } },
    rightPriceScale: { borderColor: cssVar("--axis") },
    timeScale: { borderColor: cssVar("--axis"), timeVisible: true, secondsVisible: false },
    crosshair: { mode: 0 },
    handleScroll: { vertTouchDrag: false }, // 휴대폰에서 차트 위를 위아래로 밀면 화면이 스크롤되게
    localization: { locale: "ko-KR", dateFormat: "yy.MM.dd", priceFormatter: (p: number) => fmt(p, 1) },
  };
}

function applySeriesColors() {
  if (!series) return;
  const up = cssVar("--up");
  const down = cssVar("--down");
  series.candle.applyOptions({ upColor: up, downColor: down, borderUpColor: up, borderDownColor: down, wickUpColor: up, wickDownColor: down });
  series.ma20.applyOptions({ color: cssVar("--ma20") });
  series.ma60.applyOptions({ color: cssVar("--ma60") });
  series.bbU.applyOptions({ color: cssVar("--band") });
  series.bbL.applyOptions({ color: cssVar("--band") });
  series.range.applyOptions({
    topFillColor1: RANGE_FILL,
    topFillColor2: RANGE_FILL,
    topLineColor: cssVar("--muted"),
    bottomLineColor: cssVar("--muted"),
    bottomFillColor1: "transparent",
    bottomFillColor2: "transparent",
  });
  for (const l of pivotLines) l.applyOptions({ color: cssVar("--pivot"), axisLabelColor: cssVar("--pivot"), axisLabelTextColor: cssVar("--surface") });
}

function ensureChart(): boolean {
  if (chart) return true;
  if (typeof LightweightCharts === "undefined") return false;
  chart = LightweightCharts.createChart($("chart"), { autoSize: true, ...chartOptions() });
  const line = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
  series = {
    range: chart.addBaselineSeries({
      ...line,
      lineWidth: 1,
      autoscaleInfoProvider: () => (band ? { priceRange: { minValue: band.low, maxValue: band.high } } : null),
    }),
    bbU: chart.addLineSeries({ ...line, lineWidth: 1 }),
    bbL: chart.addLineSeries({ ...line, lineWidth: 1 }),
    ma60: chart.addLineSeries({ ...line, lineWidth: 2 }),
    ma20: chart.addLineSeries({ ...line, lineWidth: 2 }),
    candle: chart.addCandlestickSeries({ priceLineVisible: true, lastValueVisible: true }),
  };
  applySeriesColors();
  chart.subscribeCrosshairMove((p: any) => showOHLC(p?.seriesData?.get(series!.candle) ?? null, p?.time));
  return true;
}

let lastBars: { time: string | number; open: number; high: number; low: number; close: number }[] = [];

function showOHLC(bar: { open: number; high: number; low: number; close: number } | null, time?: string | number) {
  const i = bar ? lastBars.findIndex((b) => b.time === time) : lastBars.length - 1;
  const b = bar ?? lastBars[i];
  if (!b) return;
  const prev = lastBars[i - 1];
  const chg = prev ? (b.close / prev.close - 1) * 100 : NaN;
  const t = time ?? lastBars[i].time;
  const when = typeof t === "string" ? t.replace(/-/g, ".") : new Date(t * 1000).toISOString().slice(5, 16).replace("T", " ").replace(/-/g, ".");
  $("ohlc").innerHTML = `${esc(when)} · 시 ${fmt(b.open, 1)} 고 ${fmt(b.high, 1)} 저 ${fmt(b.low, 1)} 종 <b>${fmt(b.close, 1)}</b>${
    finite(chg) ? ` <span class="${tone(chg)}">(${signed(chg, 2)}%)</span>` : ""
  }`;
}

function renderChart(o: Outlook, tfChanged: boolean) {
  if (!ensureChart()) return;
  const tf = state.tf;
  let bars: typeof lastBars;
  if (tf === "D") {
    bars = o.charts.daily.map((c) => ({ time: c.d, open: c.o, high: c.h, low: c.l, close: c.c }));
  } else {
    const src: Bar[] = tf === "60" ? o.charts.hourly.slice(-24 * 45) : o.charts.min15;
    bars = src.map((b) => ({ time: b.t + KST, open: b.o, high: b.h, low: b.l, close: b.c }));
    // 진행 중인 마지막 봉은 현재가로 맞춥니다(시세 응답의 마지막 봉 종가가 조금 늦을 수 있음).
    const last = bars[bars.length - 1];
    const step = tf === "60" ? 3600 : 900;
    if (last && o.krw.time + KST < (last.time as number) + step) {
      last.close = o.krw.price;
      last.high = Math.max(last.high, o.krw.price);
      last.low = Math.min(last.low, o.krw.price);
    }
  }
  lastBars = bars;
  const closes = bars.map((b) => b.close);
  const lineData = (v: number[]) => v.map((value, i) => ({ time: bars[i].time, value })).filter((p) => finite(p.value));
  const bb = ind.bollinger(closes, 20, 2);
  series!.candle.setData(bars);
  series!.ma20.setData(lineData(ind.sma(closes, 20)));
  series!.ma60.setData(lineData(ind.sma(closes, 60)));
  series!.bbU.setData(lineData(bb.upper));
  series!.bbL.setData(lineData(bb.lower));

  // 오늘 예상 범위: 마지막 봉부터 오늘 16시까지. 일봉, 주말, 16시 이후에는 그리지 않습니다.
  const now = new Date(Date.now() + KST * 1000);
  const end = Date.parse(`${now.toISOString().slice(0, 10)}T16:00:00Z`) / 1000;
  const lastTime = bars[bars.length - 1]?.time;
  const rangeData: { time: number; value: number }[] = [];
  if (typeof lastTime === "number" && lastTime < end && now.getUTCDay() % 6 !== 0) {
    const step = tf === "60" ? 3600 : 900;
    rangeData.push({ time: lastTime, value: o.range.high });
    for (let t = (Math.floor(lastTime / step) + 1) * step; t <= end; t += step) rangeData.push({ time: t, value: o.range.high });
  }
  band = rangeData.length ? { low: o.range.low, high: o.range.high } : null;
  series!.range.applyOptions({ baseValue: { type: "price", price: o.range.low } });
  series!.range.setData(rangeData);

  // 오늘 피벗은 시간봉에서만 그립니다(일봉 6개월 화면에서는 한데 뭉쳐 읽기 어렵습니다).
  for (const l of pivotLines) series!.candle.removePriceLine(l);
  const pv = o.range.pivots;
  const levels = [
    ["2차 저항", pv.r2],
    ["1차 저항", pv.r1],
    ["피벗", pv.p],
    ["1차 지지", pv.s1],
    ["2차 지지", pv.s2],
  ] as const;
  const named = innerWidth > 520; // 휴대폰에서는 이름표가 봉을 가려 가격만 적습니다
  pivotLines =
    tf === "D" ? [] : levels.map(([title, price]) => series!.candle.createPriceLine({ price, title: named ? title : "", lineWidth: 1, lineStyle: 0, axisLabelVisible: true }));
  applySeriesColors();

  if (tfChanged || shownTf !== tf) {
    const show = innerWidth > 700 ? 110 : tf === "D" ? 62 : 54;
    chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, bars.length - show), to: bars.length + Math.max(0, rangeData.length - 1) + 1 });
    shownTf = tf;
  }
  showOHLC(null);

  const unit = tf === "D" ? "일선" : "봉 평균";
  const sw = (color: string, text: string, cls = "") => `<span><i class="${cls}" style="background:${color}"></i>${text}</span>`;
  $("chart-legend").innerHTML = [
    band ? sw("rgba(137, 135, 129, 0.4)", "오늘 예상 범위", "box") : "",
    sw("var(--ma20)", `20${unit}`),
    sw("var(--ma60)", `60${unit}`),
    sw("var(--band)", "볼린저밴드"),
    tf === "D" ? "" : sw("var(--pivot)", "지지·저항"),
  ].join("");
}

// ---------- 시작 ----------

// 밝은/어두운 화면 전환은 맨 위 탭의 ◐ 버튼(../tabs.js)이 맡고, 여기서는 차트 색만 다시 칠합니다.
function restyleChart() {
  if (!chart) return;
  chart.applyOptions(chartOptions());
  applySeriesColors();
}

function init() {
  $("refresh").addEventListener("click", () => {
    load(true);
    loadSide();
  });
  window.addEventListener("themechange", restyleChart);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", restyleChart);
  for (const b of document.querySelectorAll<HTMLButtonElement>(".seg button")) {
    b.addEventListener("click", () => {
      state.tf = b.dataset.tf as TF;
      for (const x of document.querySelectorAll<HTMLButtonElement>(".seg button")) x.setAttribute("aria-selected", String(x === b));
      if (state.outlook) renderChart(state.outlook, true);
    });
  }
  const tick = () => {
    if (document.visibilityState !== "visible") return;
    if (Date.now() - state.lastLoad >= LIVE_EVERY - 1000) load();
    if (Date.now() - state.lastSide >= SIDE_EVERY) loadSide();
  };
  setInterval(tick, 15_000);
  document.addEventListener("visibilitychange", tick);
  load();
  loadSide();
}

init();
