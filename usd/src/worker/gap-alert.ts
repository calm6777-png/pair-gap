// 종목 쌍(삼성·하이닉스, 하이닉스·마이크론, 삼성·마이크론 등) 갭 신호 알림. 1분마다(wrangler.jsonc의 crons)
// 하이퍼리퀴드 캔들로 갭 점수를 계산해, 기기·쌍마다 그 기기에서 정한 조건을 만족하면 푸시를 보냅니다.
// 조건: 고른 간격(5분·15분·1시간·4시간·일봉 중 하나 이상)의 갭 점수가 모두 같은 쪽으로 알림 기준 ±E를 넘을 때.
import { agreeZ, latestGapZ, nextAlert, type Bar, type GapPoint, type Side } from "../lib/gap.ts";
import { ensureTables, sendPush, validEndpoint, type PushMessage } from "./push.ts";

export type Interval = "5m" | "15m" | "1h" | "4h" | "1d";
const IV_MS: Record<Interval, number> = { "5m": 300e3, "15m": 900e3, "1h": 3600e3, "4h": 14400e3, "1d": 86400e3 };
const IV_NAME: Record<Interval, string> = { "5m": "5분", "15m": "15분", "1h": "1시간", "4h": "4시간", "1d": "일" };
const isInterval = (v: unknown): v is Interval => typeof v === "string" && Object.hasOwn(IV_MS, v);

/** 알림 단위: 'z' 갭 점수, 'pct' 평소 대비 가격 차이(%) */
export type Unit = "z" | "pct";

export interface AlertCfg {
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

/** 이 구독의 단위에 맞춘 기준(E·X·S), 판단에 쓸 값, 표시 방법 */
export function ruleOf(cfg: AlertCfg) {
  return cfg.unit === "pct"
    ? { E: cfg.Ep!, X: cfg.Xp!, S: cfg.Sp!, gap: cfg.Ep! / 4, val: (p: GapPoint) => p.p, what: "평소 대비", fmt: (v: number) => sign(v) + "%", th: (v: number) => `±${v}%` }
    : { E: cfg.E, X: cfg.X, S: cfg.S, gap: 0.5, val: (p: GapPoint) => p.z, what: "갭 점수", fmt: sign, th: (v: number) => `±${v}` };
}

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

/** 화면에서 보낸 조건을 화면 입력 칸과 같은 범위로 확인합니다. */
export function parseCfg(v: unknown): AlertCfg | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const W = num(o.W, 20, 1000), E = num(o.E, 0.5, 4), X = num(o.X, 0, 3), S = num(o.S, 1, 99), coinS = coin(o.coinS), coinH = coin(o.coinH);
  const ivs = parseIvs(o);
  if (W == null || E == null || X == null || S == null || !coinS || !coinH || !ivs) return null;
  const cfg: AlertCfg = { ivs, W: Math.round(W), unit: "z", E, X, S, coinS, coinH };
  if (o.unit !== "pct") return cfg;
  // 가격 차이 % 기준. 갭 점수 기준(E·X·S)도 함께 받아 두어, 이 값을 모르는 예전 Worker도 갭 점수로는 알릴 수 있게 합니다.
  const Ep = num(o.Ep, 0.1, 20), Xp = num(o.Xp, 0, 10), Sp = num(o.Sp, 0.2, 50);
  if (Ep == null || Xp == null || Sp == null) return null;
  return { ...cfg, unit: "pct", Ep, Xp, Sp };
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

export async function reading(cfg: AlertCfg, point: (cfg: AlertCfg, iv: Interval) => Promise<GapPoint | null> = gapNow): Promise<Reading | null> {
  const ps = await Promise.all(cfg.ivs.map((iv) => point(cfg, iv)));
  const pts: Reading["pts"] = [];
  for (let i = 0; i < cfg.ivs.length; i++) {
    const p = ps[i];
    if (!fresh(p, cfg.ivs[i])) return null;
    pts.push({ iv: cfg.ivs[i], p });
  }
  const R = ruleOf(cfg);
  return { z: agreeZ(pts.map((x) => R.val(x.p))), pts };
}

const sign = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2);
const usd = (v: number) => "$" + (v >= 100 ? v.toFixed(2) : v.toFixed(3));

/** "15분봉" 또는 "15분·1시간 동시" */
export const ruleName = (ivs: Interval[]) => (ivs.length === 1 ? `${IV_NAME[ivs[0]]}봉` : `${ivs.map((v) => IV_NAME[v]).join("·")} 동시`);
// 알림을 누르면 고른 간격 중 가장 짧은 간격으로 차트를 엽니다.
const openUrl = (cfg: AlertCfg) => `./?iv=${cfg.ivs[0]}${PAIR_IDS[pairKey(cfg)] ? `&pair=${PAIR_IDS[pairKey(cfg)]}` : ""}`;
const scoreText = (r: Reading, cfg: AlertCfg) => {
  const R = ruleOf(cfg);
  return r.pts.length === 1 ? `${R.what} ${R.fmt(R.val(r.pts[0].p))}` : `${R.what} ${r.pts.map(({ iv, p }) => `${IV_NAME[iv]} ${R.fmt(R.val(p))}`).join(" · ")}`;
};

export function signalMessage(side: "h" | "s", r: Reading, cfg: AlertCfg): PushMessage {
  const [rich, cheap] = side === "h" ? [cfg.coinH, cfg.coinS] : [cfg.coinS, cfg.coinH];
  const who = nameOf(rich) + iGa(nameOf(rich));
  const R = ruleOf(cfg);
  const extreme = Math.max(...r.pts.map((x) => Math.abs(R.val(x.p)))) >= R.S;
  const p = r.pts[0].p;
  return {
    title: `${who} ${nameOf(cheap)} 대비 ${extreme ? "비정상적으로" : "평소보다"} 비쌈 · ${ruleName(cfg.ivs)}`,
    body: `${scoreText(r, cfg)} (기준 ${R.th(R.E)}) · ${extreme ? `손절 기준 ${R.th(R.S)}도 넘음` : `${tk(rich)} 숏 · ${tk(cheap)} 롱`}\n${nameOf(cfg.coinS)} ${usd(p.s)} · ${nameOf(cfg.coinH)} ${usd(p.h)}`,
    tag: `gap-signal-${pairKey(cfg)}`, // 쌍마다 따로 쌓이게
    url: openUrl(cfg),
  };
}

export function testMessage(r: Reading | null, cfg: AlertCfg): PushMessage {
  const R = ruleOf(cfg);
  const what = cfg.unit === "pct" ? "가격 차이(평소 대비)가" : "갭 점수가";
  const rule = cfg.ivs.length === 1 ? `${ruleName(cfg.ivs)} ${what} ${R.th(R.E)}를 넘으면` : `${cfg.ivs.map((v) => IV_NAME[v]).join("·")}봉 ${what} 모두 같은 쪽으로 ${R.th(R.E)}를 넘으면`;
  return {
    title: `${nameOf(cfg.coinS)}·${nameOf(cfg.coinH)} 갭 알림이 켜져 있어요`,
    body: r ? `지금 ${scoreText(r, cfg)}. ${rule} 이렇게 알려 드려요.` : `지금 시세를 받지 못했지만 알림 경로는 정상입니다. ${rule} 알려 드려요.`,
    tag: `gap-test-${pairKey(cfg)}`,
    url: openUrl(cfg),
  };
}

interface Row {
  endpoint: string;
  pair: string;
  p256dh: string;
  auth: string;
  cfg: string;
  side: Side;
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
  const mine = (await db.prepare("SELECT pair,cfg FROM gap_alerts WHERE endpoint=?").bind(s.endpoint).all<{ pair: string; cfg: string }>()).results;
  const known = mine.find((m) => m.pair === pair);
  if (!mine.length) {
    const count = await db.prepare("SELECT COUNT(DISTINCT endpoint) AS n FROM gap_alerts").first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_DEVICES) return "알림을 켠 기기가 너무 많습니다.";
  } else if (!known && mine.length >= MAX_PAIRS) return `한 기기에서 알림은 ${MAX_PAIRS}쌍까지 켤 수 있습니다.`;
  // 알릴 간격이나 알림 기준을 바꾸면 '이미 알린 쪽' 기록을 지워, 지금 새 조건에 맞으면 다음 확인 때 바로 알립니다.
  const old = known && parseCfg(JSON.parse(known.cfg));
  const keepSide = old && old.ivs.join() === cfg.ivs.join() && old.unit === cfg.unit && ruleOf(old).E === ruleOf(cfg).E ? 1 : 0;
  await db.batch([
    db
      .prepare(
        "INSERT INTO gap_alerts (endpoint,pair,p256dh,auth,cfg,side,created) VALUES (?,?,?,?,?,NULL,?) ON CONFLICT(endpoint,pair) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, cfg=excluded.cfg, side=CASE WHEN ?=1 THEN gap_alerts.side ELSE NULL END",
      )
      .bind(s.endpoint, pair, p256dh, auth, JSON.stringify(cfg), new Date().toISOString(), keepSide),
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
  const r = await reading(cfg).catch(() => null);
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
    const r = await reading(cfg, point);
    if (!r) continue;
    const R = ruleOf(cfg);
    const next = nextAlert(row.side, r.z, R.E, R.X, R.gap);
    if (next.alert) {
      const result = await sendPush(db, row, signalMessage(next.alert, r, cfg));
      if (result === "gone") {
        gone.add(row.endpoint);
        continue;
      }
      if (result === "fail") continue; // 다음 확인 때 다시 보냄
      sent++;
    }
    if (next.side !== row.side) await db.prepare("UPDATE gap_alerts SET side=? WHERE endpoint=? AND pair=?").bind(next.side, row.endpoint, row.pair).run();
  }
  return { alerts: results.length, sent };
}
