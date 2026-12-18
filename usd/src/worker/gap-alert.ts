// 종목 쌍(삼성·하이닉스, 하이닉스·마이크론, 삼성·마이크론 등) 갭 신호 알림. 1분마다(wrangler.jsonc의 crons)
// 하이퍼리퀴드 캔들로 갭 점수를 계산해, 기기·쌍마다 그 기기에서 정한 조건을 만족하면 푸시를 보냅니다.
// 쌍마다 알림 줄(rules)을 여러 개 둘 수 있습니다(예: 15분봉 줄, 1시간봉 줄). 줄마다 기준을 여러 단계(예: 1.5·2·2.5·3%) 두고,
// 고른 간격의 값이 모두 같은 쪽으로 새 단계를 넘을 때마다 알립니다(nextLadder).
import { agreeZ, latestGapZ, nextLadder, type Bar, type GapPoint, type Ladder } from "../lib/gap.ts";
import { ensureTables, sendPush, validEndpoint, type PushMessage } from "./push.ts";

export type Interval = "5m" | "15m" | "1h" | "4h" | "1d";
const IV_MS: Record<Interval, number> = { "5m": 300e3, "15m": 900e3, "1h": 3600e3, "4h": 14400e3, "1d": 86400e3 };
const IV_NAME: Record<Interval, string> = { "5m": "5분", "15m": "15분", "1h": "1시간", "4h": "4시간", "1d": "일" };
const isInterval = (v: unknown): v is Interval => typeof v === "string" && Object.hasOwn(IV_MS, v);

/** 알림 단위: 'z' 갭 점수, 'pct' 평소 대비 가격 차이(%) */
export type Unit = "z" | "pct";

/** 알림 줄: 간격(여러 개면 모두 같은 쪽으로 넘을 때만)과 단계별 기준(구독 단위로, 작은 것부터) */
export interface Rule {
  ivs: Interval[];
  lv: number[];
}
export const MAX_RULES = 6, MAX_LEVELS = 8;

export interface AlertCfg {
  rules: Rule[]; // 알림 줄. 이 값이 없던 예전 구독은 ivs와 알림 기준(E 또는 Ep) 한 단계짜리 한 줄
  ivs: Interval[]; // 알릴 간격. 짧은 것부터 정렬. 여러 개면 모두 넘을 때만 알림
  W: number; // 평소 기준 길이(캔들 수)
  unit: Unit; // 아래 기준을 어느 단위로 볼지. 이 값이 없던 예전 구독은 'z'
  E: number; // 알림 기준 ± (갭 점수)
  X: number; // 다시 알림 기준 ± (갭 점수. 여기 안으로 돌아오면 같은 쪽을 다시 알릴 수 있음)
  S: number; // 손절 기준 ± (갭 점수)
  Ep?: number; // unit이 'pct'일 때 알림 기준 ±%
  Xp?: number; // unit이 'pct'일 때 다시 알림 기준 ±%
  Sp?: number; // unit이 'pct'일 때 손절 기준 ±%
  coinS: string; // 비율의 분모(낮은 쪽). 갭 점수가 -면 이 종목이 비쌈
  coinH: string; // 비율의 분자(높은 쪽). 갭 점수가 +면 이 종목이 비쌈
}

/** 이 구독의 단위에 맞춘 재알림·손절 기준(X·S), 판단에 쓸 값, 표시 방법. gap(첫 단계와 재알림 기준 사이 최소 간격)은 줄의 첫 단계로 정합니다. */
export function ruleOf(cfg: AlertCfg) {
  return cfg.unit === "pct"
    ? { X: cfg.Xp!, S: cfg.Sp!, gap: (rule: Rule) => rule.lv[0] / 4, val: (p: GapPoint) => p.p, what: "평소 대비", u: "%", fmt: (v: number) => sign(v) + "%", th: (v: number) => `±${v}%` }
    : { X: cfg.X, S: cfg.S, gap: () => 0.5, val: (p: GapPoint) => p.z, what: "갭 점수", u: "", fmt: sign, th: (v: number) => `±${v}` };
}
/** 단계들을 "1.5·2·2.5·3%"처럼 */
const lvText = (lv: number[], u: string) => lv.join("·") + u;

// 알림 문구에 쓰는 이름. 모르는 종목은 표기에서 ':' 뒤를 씁니다.
const NAMES: Record<string, string> = { "xyz:SMSN": "삼성", "xyz:SKHX": "하이닉스", "xyz:MU": "마이크론" };
const tk = (coin: string) => coin.split(":").pop()!;
const nameOf = (coin: string) => NAMES[coin] ?? tk(coin);
/** 받침이 있으면 '이', 없으면 '가'. 한글이 아니면 '이(가)' */
function iGa(word: string) {
  const c = word.charCodeAt(word.length - 1);
  if (c < 0xac00 || c > 0xd7a3) return "이(가)";
  return (c - 0xac00) % 28 ? "이" : "가";
}
// 화면의 ?pair= 값. 이 셋이 아니면 알림을 눌렀을 때 화면에 저장된 쌍으로 엽니다.
const PAIR_IDS: Record<string, string> = { "xyz:SMSN|xyz:SKHX": "sh", "xyz:MU|xyz:SKHX": "hm", "xyz:MU|xyz:SMSN": "sm" };
export const pairKey = (cfg: { coinS: string; coinH: string }) => `${cfg.coinS}|${cfg.coinH}`;

const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const coin = (v: unknown) => (typeof v === "string" && /^[\w:.-]{1,40}$/.test(v) ? v : null);

// 간격을 고르는 기능이 생기기 전 구독에는 ivs 대신 mode('1h' | 'both')가 저장돼 있습니다.
function parseIvs(o: Record<string, unknown>): Interval[] | null {
  if (o.ivs == null) return o.mode === "both" ? ["15m", "1h"] : o.mode == null || o.mode === "1h" ? ["1h"] : null;
  if (!Array.isArray(o.ivs) || !o.ivs.length || !o.ivs.every(isInterval)) return null;
  return [...new Set(o.ivs)].sort((a, b) => IV_MS[a] - IV_MS[b]);
}

/** 알림 줄들. 단계는 단위의 알림 기준 범위(갭 점수 0.5~4, % 0.1~20) 안이어야 하고, 같은 줄(같은 간격 묶음)은 하나만 둡니다. */
function parseRules(v: unknown, lo: number, hi: number): Rule[] | null {
  if (!Array.isArray(v) || !v.length || v.length > MAX_RULES) return null;
  const out: Rule[] = [];
  for (const r of v) {
    if (!r || typeof r !== "object") return null;
    const o = r as Record<string, unknown>;
    const ivs = Array.isArray(o.ivs) && o.ivs.length ? parseIvs({ ivs: o.ivs }) : null;
    if (!ivs || !Array.isArray(o.lv) || !o.lv.length || o.lv.length > MAX_LEVELS) return null;
    const lv = o.lv.map((x) => num(x, lo, hi));
    if (lv.some((x) => x == null)) return null;
    if (out.some((q) => q.ivs.join() === ivs.join())) return null;
    out.push({ ivs, lv: [...new Set(lv as number[])].sort((a, b) => a - b) });
  }
  return out;
}

/** 화면에서 보낸 조건을 화면 입력 칸과 같은 범위로 확인합니다. */
export function parseCfg(v: unknown): AlertCfg | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const W = num(o.W, 20, 1000), E = num(o.E, 0.5, 4), X = num(o.X, 0, 3), S = num(o.S, 1, 99), coinS = coin(o.coinS), coinH = coin(o.coinH);
  const ivs = parseIvs(o);
  if (W == null || E == null || X == null || S == null || !coinS || !coinH || !ivs) return null;
  const base = { ivs, W: Math.round(W), E, X, S, coinS, coinH };
  // 알림 줄이 없는 예전 구독은 ivs와 알림 기준 한 단계짜리 한 줄로 봅니다.
  const rulesOf = (lo: number, hi: number, first: number) => (o.rules == null ? [{ ivs, lv: [first] }] : parseRules(o.rules, lo, hi));
  if (o.unit !== "pct") {
    const rules = rulesOf(0.5, 4, E);
    return rules && { ...base, rules, unit: "z" };
  }
  // 가격 차이 % 기준. 갭 점수 기준(E·X·S)도 함께 받아 두어, 이 값을 모르는 예전 Worker도 갭 점수로는 알릴 수 있게 합니다.
  const Ep = num(o.Ep, 0.1, 20), Xp = num(o.Xp, 0, 10), Sp = num(o.Sp, 0.2, 50);
  if (Ep == null || Xp == null || Sp == null) return null;
  const rules = rulesOf(0.1, 20, Ep);
  return rules && { ...base, rules, unit: "pct", Ep, Xp, Sp };
}

export async function candles(name: string, iv: Interval, count: number): Promise<Bar[]> {
  const end = Date.now();
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin: name, interval: iv, startTime: end - count * IV_MS[iv], endTime: end } }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`${name} HTTP ${res.status}`);
  const data = (await res.json()) as { t: number; c: string }[];
  if (!Array.isArray(data) || !data.length) throw new Error(`${name} 캔들 없음`);
  return data.map((k) => ({ t: k.t, c: +k.c }));
}

/** 지금(만들어지는 중인 캔들 포함) 갭 점수. 화면에서 그 간격을 골랐을 때 보이는 값과 같습니다. */
export async function gapNow(cfg: AlertCfg, iv: Interval): Promise<GapPoint | null> {
  const count = cfg.W + Math.max(10, 86400e3 / IV_MS[iv]); // 빠진 캔들이 있어도 W개를 채우도록 여유
  const [s, h] = await Promise.all([candles(cfg.coinS, iv, count), candles(cfg.coinH, iv, count)]);
  return latestGapZ(s, h, cfg.W);
}

/** 알림 판단에 쓰는 값. z는 고른 간격들이 함께 벗어난 정도(agreeZ, 구독 단위로: 갭 점수 또는 %)이고, pts는 간격별 값입니다(짧은 간격부터). */
export interface Reading {
  z: number;
  pts: { iv: Interval; p: GapPoint }[];
}

// 거래가 멈춰 캔들이 오래됐으면 판단하지 않습니다(마지막 캔들이 그 간격 + 3시간보다 오래됐을 때).
const fresh = (p: GapPoint | null, iv: Interval): p is GapPoint => !!p && Date.now() - p.t <= IV_MS[iv] + 3 * 3600e3;

export async function reading(cfg: AlertCfg, ivs: Interval[], point: (cfg: AlertCfg, iv: Interval) => Promise<GapPoint | null> = gapNow): Promise<Reading | null> {
  const ps = await Promise.all(ivs.map((iv) => point(cfg, iv)));
  const pts: Reading["pts"] = [];
  for (let i = 0; i < ivs.length; i++) {
    const p = ps[i];
    if (!fresh(p, ivs[i])) return null;
    pts.push({ iv: ivs[i], p });
  }
  const R = ruleOf(cfg);
  return { z: agreeZ(pts.map((x) => R.val(x.p))), pts };
}

const sign = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2);
const usd = (v: number) => "$" + (v >= 100 ? v.toFixed(2) : v.toFixed(3));

/** "15분봉" 또는 "15분·1시간 동시" */
export const ruleName = (ivs: Interval[]) => (ivs.length === 1 ? `${IV_NAME[ivs[0]]}봉` : `${ivs.map((v) => IV_NAME[v]).join("·")} 동시`);
// 알림을 누르면 그 줄의 간격 중 가장 짧은 간격으로 차트를 엽니다.
const openUrl = (cfg: AlertCfg, ivs: Interval[]) => `./?iv=${ivs[0]}${PAIR_IDS[pairKey(cfg)] ? `&pair=${PAIR_IDS[pairKey(cfg)]}` : ""}`;
const scoreText = (r: Reading, cfg: AlertCfg) => {
  const R = ruleOf(cfg);
  return r.pts.length === 1 ? `${R.what} ${R.fmt(R.val(r.pts[0].p))}` : `${R.what} ${r.pts.map(({ iv, p }) => `${IV_NAME[iv]} ${R.fmt(R.val(p))}`).join(" · ")}`;
};

/** 알림 줄 rule이 side 쪽으로 단계 k(1부터, 기준 level)를 넘었을 때의 알림 */
export function signalMessage(a: { side: "h" | "s"; level: number; k: number }, r: Reading, cfg: AlertCfg, rule: Rule): PushMessage {
  const [rich, cheap] = a.side === "h" ? [cfg.coinH, cfg.coinS] : [cfg.coinS, cfg.coinH];
  const who = nameOf(rich) + iGa(nameOf(rich));
  const R = ruleOf(cfg);
  const extreme = Math.max(...r.pts.map((x) => Math.abs(R.val(x.p)))) >= R.S;
  const p = r.pts[0].p;
  const step = rule.lv.length > 1 ? ` · ${a.k}/${rule.lv.length}단계` : "";
  return {
    title: `${who} ${nameOf(cheap)} 대비 ${extreme ? "비정상적으로" : "평소보다"} 비쌈 · ${ruleName(rule.ivs)} ${cfg.unit === "pct" ? `${a.level}%` : `점수 ${a.level}`} 넘음`,
    body: `${scoreText(r, cfg)} (기준 ${R.th(a.level)}${step}) · ${extreme ? `손절 기준 ${R.th(R.S)}도 넘음` : `${tk(rich)} 숏 · ${tk(cheap)} 롱`}\n${nameOf(cfg.coinS)} ${usd(p.s)} · ${nameOf(cfg.coinH)} ${usd(p.h)}`,
    tag: `gap-signal-${pairKey(cfg)}-${rule.ivs.join("+")}-${a.side}${a.level}`, // 쌍·줄·단계마다 따로 쌓이게
    url: openUrl(cfg, rule.ivs),
  };
}

/** "15분봉 ±1.5·2·2.5·3%, 1시간봉 ±2%" */
export function rulesText(cfg: AlertCfg) {
  const R = ruleOf(cfg);
  return cfg.rules.map((q) => `${ruleName(q.ivs)} ±${lvText(q.lv, R.u)}`).join(", ");
}

export function testMessage(r: Reading | null, cfg: AlertCfg): PushMessage {
  const what = cfg.unit === "pct" ? "가격 차이(평소 대비)가" : "갭 점수가";
  const rule = `${rulesText(cfg)} — ${what} 단계마다 넘을 때`;
  return {
    title: `${nameOf(cfg.coinS)}·${nameOf(cfg.coinH)} 갭 알림이 켜져 있어요`,
    body: r ? `지금 ${scoreText(r, cfg)}. ${rule} 알려 드려요.` : `지금 시세를 받지 못했지만 알림 경로는 정상입니다. ${rule} 알려 드려요.`,
    tag: `gap-test-${pairKey(cfg)}`,
    url: openUrl(cfg, cfg.rules[0].ivs),
  };
}

// 줄마다의 단계 알림 상태는 side 칸에 JSON({줄 서명: [쪽, 단계]})으로 둡니다. 서명에 단위·간격·단계가 들어가므로,
// 줄을 바꾸면 그 줄만 처음부터 다시 셉니다(지금 새 조건에 맞으면 다음 확인 때 바로 알림).
export const ruleSig = (cfg: AlertCfg, q: Rule) => `${cfg.unit}|${q.ivs.join(",")}|${q.lv.join(",")}`;
type States = Record<string, [Ladder["s"], number]>;
export function readStates(side: string | null, cfg: AlertCfg): States {
  if (side === "h" || side === "s") return { [ruleSig(cfg, cfg.rules[0])]: [side, 1] }; // 단계 알림 이전 구독: 첫 줄의 첫 단계를 알린 상태
  try {
    const o = JSON.parse(side ?? "{}");
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
}

interface Row {
  endpoint: string;
  pair: string;
  p256dh: string;
  auth: string;
  cfg: string;
  side: string | null; // 줄마다의 단계 알림 상태(readStates)
}

const MAX_DEVICES = 20;
const MAX_PAIRS = 6; // 기기 하나에서 켤 수 있는 쌍

export async function subscribe(db: D1Database, sub: unknown, cfgIn: unknown): Promise<string | null> {
  const s = sub as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const cfg = parseCfg(cfgIn);
  const p256dh = s?.keys?.p256dh, auth = s?.keys?.auth;
  if (!s || !validEndpoint(s.endpoint) || typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100)
    return "알림 구독 정보가 올바르지 않습니다.";
  if (!cfg) return "알림 조건 값이 올바르지 않습니다.";
  if (cfg.coinS === cfg.coinH) return "같은 종목끼리는 비교할 수 없습니다.";
  await ensureTables(db);
  const pair = pairKey(cfg);
  const mine = (await db.prepare("SELECT pair,cfg,side FROM gap_alerts WHERE endpoint=?").bind(s.endpoint).all<{ pair: string; cfg: string; side: string | null }>()).results;
  const known = mine.find((m) => m.pair === pair);
  if (!mine.length) {
    const count = await db.prepare("SELECT COUNT(DISTINCT endpoint) AS n FROM gap_alerts").first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_DEVICES) return "알림을 켠 기기가 너무 많습니다.";
  } else if (!known && mine.length >= MAX_PAIRS) return `한 기기에서 알림은 ${MAX_PAIRS}쌍까지 켤 수 있습니다.`;
  // 알림 상태는 줄 서명별로 두므로 그대로 둡니다. 바뀐 줄은 서명이 달라 처음부터 다시 셉니다.
  // 단계 알림 이전의 'h'·'s'는 예전 조건의 첫 줄 기준이라, 조건을 다시 보낼 때 그 줄 서명으로 옮겨 둡니다.
  const old = known && parseCfg(JSON.parse(known.cfg));
  const oldSide = known?.side ?? null;
  const side = old && (oldSide === "h" || oldSide === "s") ? JSON.stringify(readStates(oldSide, old)) : oldSide;
  await db.batch([
    db
      .prepare(
        "INSERT INTO gap_alerts (endpoint,pair,p256dh,auth,cfg,side,created) VALUES (?,?,?,?,?,?,?) ON CONFLICT(endpoint,pair) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, cfg=excluded.cfg, side=excluded.side",
      )
      .bind(s.endpoint, pair, p256dh, auth, JSON.stringify(cfg), side, new Date().toISOString()),
    // 브라우저가 키를 바꿨으면 같은 기기의 다른 쌍에도 반영
    db.prepare("UPDATE gap_alerts SET p256dh=?, auth=? WHERE endpoint=?").bind(p256dh, auth, s.endpoint),
  ]);
  return null;
}

/** pair를 주면 그 쌍만, 없으면 이 기기의 알림을 모두 끕니다. */
export async function unsubscribe(db: D1Database, endpoint: unknown, pair?: unknown) {
  if (!validEndpoint(endpoint)) return;
  await ensureTables(db);
  if (typeof pair === "string") await db.prepare("DELETE FROM gap_alerts WHERE endpoint=? AND pair=?").bind(endpoint, pair).run();
  else await db.prepare("DELETE FROM gap_alerts WHERE endpoint=?").bind(endpoint).run();
}

/** 이 기기에서 알림을 켠 쌍과 그 조건 */
export async function myAlerts(db: D1Database, endpoint: unknown): Promise<{ pair: string; cfg: AlertCfg }[]> {
  if (!validEndpoint(endpoint)) return [];
  await ensureTables(db);
  const { results } = await db.prepare("SELECT pair,cfg FROM gap_alerts WHERE endpoint=?").bind(endpoint).all<{ pair: string; cfg: string }>();
  return results.flatMap((r) => {
    const cfg = parseCfg(JSON.parse(r.cfg));
    return cfg ? [{ pair: r.pair, cfg }] : [];
  });
}

export async function sendTest(db: D1Database, endpoint: unknown, pair?: unknown): Promise<string | null> {
  if (!validEndpoint(endpoint)) return "알림 구독 정보가 올바르지 않습니다.";
  await ensureTables(db);
  const q = "SELECT endpoint,pair,p256dh,auth,cfg,side FROM gap_alerts WHERE endpoint=?";
  const row = await (typeof pair === "string" ? db.prepare(q + " AND pair=?").bind(endpoint, pair) : db.prepare(q).bind(endpoint)).first<Row>();
  const cfg = row && parseCfg(JSON.parse(row.cfg));
  if (!row || !cfg) return "이 기기의 알림 구독을 찾지 못했습니다. 알림을 껐다가 다시 켜 주세요.";
  const r = await reading(cfg, [...new Set(cfg.rules.flatMap((q) => q.ivs))].sort((a, b) => IV_MS[a] - IV_MS[b])).catch(() => null);
  const result = await sendPush(db, row, testMessage(r, cfg));
  return result === "ok" ? null : result === "gone" ? "브라우저가 알림 구독을 해지했습니다. 다시 켜 주세요." : "푸시 서버가 받지 않았습니다. 잠시 뒤 다시 해 보세요.";
}

/** 크론마다 실행. 같은 종목·기준 길이·간격을 쓰는 알림끼리는 캔들을 한 번만 받습니다. */
export async function checkGapAlerts(db: D1Database) {
  await ensureTables(db);
  const { results } = await db.prepare("SELECT endpoint,pair,p256dh,auth,cfg,side FROM gap_alerts").all<Row>();
  const points = new Map<string, Promise<GapPoint | null>>();
  const point = (cfg: AlertCfg, iv: Interval) => {
    const key = `${cfg.coinS}|${cfg.coinH}|${cfg.W}|${iv}`;
    if (!points.has(key)) points.set(key, gapNow(cfg, iv).catch((e) => (console.error("gap", key, e), null)));
    return points.get(key)!;
  };
  const gone = new Set<string>(); // 푸시 서버가 구독을 버린 기기(그 기기의 쌍은 sendPush가 모두 지움)
  let sent = 0;
  for (const row of results) {
    if (gone.has(row.endpoint)) continue;
    const cfg = parseCfg(JSON.parse(row.cfg));
    if (!cfg) continue;
    const R = ruleOf(cfg);
    const old = readStates(row.side, cfg), states: States = {};
    for (const q of cfg.rules) {
      const sig = ruleSig(cfg, q), [s0, k0] = old[sig] ?? [null, 0];
      states[sig] = [s0, k0];
      if (gone.has(row.endpoint)) continue;
      const r = await reading(cfg, q.ivs, point);
      if (!r) continue; // 시세가 없거나 오래됐으면 상태를 그대로 둠
      const next = nextLadder({ s: s0, k: k0 }, r.z, q.lv, R.X, R.gap(q));
      if (next.alert) {
        const result = await sendPush(db, row, signalMessage(next.alert, r, cfg, q));
        if (result === "gone") {
          gone.add(row.endpoint);
          continue;
        }
        if (result === "fail") continue; // 다음 확인 때 다시 보냄
        sent++;
      }
      states[sig] = [next.st.s, next.st.k];
    }
    if (gone.has(row.endpoint)) continue;
    const json = JSON.stringify(states); // 지금 줄들의 상태만 남김(지운 줄은 버림)
    if (json !== row.side) await db.prepare("UPDATE gap_alerts SET side=? WHERE endpoint=? AND pair=?").bind(json, row.endpoint, row.pair).run();
  }
  return { alerts: results.length, sent };
}
