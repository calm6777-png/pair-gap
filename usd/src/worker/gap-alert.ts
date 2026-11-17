// 삼성·하이닉스 갭 신호 알림. 1분마다(wrangler.jsonc의 crons) 하이퍼리퀴드 캔들로 갭 점수를 계산해,
// 구독한 기기마다 그 기기에서 정한 조건을 만족하면 푸시를 보냅니다.
// 조건: 고른 간격(5분·15분·1시간·4시간·일봉 중 하나 이상)의 갭 점수가 모두 같은 쪽으로 알림 기준 ±E를 넘을 때.
import { agreeZ, latestGapZ, nextAlert, type Bar, type GapPoint, type Side } from "../lib/gap.ts";
import { ensureTables, sendPush, validEndpoint, type PushMessage } from "./push.ts";

export type Interval = "5m" | "15m" | "1h" | "4h" | "1d";
const IV_MS: Record<Interval, number> = { "5m": 300e3, "15m": 900e3, "1h": 3600e3, "4h": 14400e3, "1d": 86400e3 };
const IV_NAME: Record<Interval, string> = { "5m": "5분", "15m": "15분", "1h": "1시간", "4h": "4시간", "1d": "일" };
const isInterval = (v: unknown): v is Interval => typeof v === "string" && Object.hasOwn(IV_MS, v);

export interface AlertCfg {
  ivs: Interval[]; // 알릴 간격. 짧은 것부터 정렬. 여러 개면 모두 넘을 때만 알림
  W: number; // 평소 기준 길이(캔들 수)
  E: number; // 알림 기준 ±
  X: number; // 다시 알림 기준 ± (여기 안으로 돌아오면 같은 쪽을 다시 알릴 수 있음)
  S: number; // 손절 기준 ±
  coinS: string;
  coinH: string;
}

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
  return { ivs, W: Math.round(W), E, X, S, coinS, coinH };
}

async function candles(name: string, iv: Interval, count: number): Promise<Bar[]> {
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

/** 알림 판단에 쓰는 값. z는 고른 간격들이 함께 벗어난 정도(agreeZ)이고, pts는 간격별 갭 점수입니다(짧은 간격부터). */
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
  return { z: agreeZ(pts.map((x) => x.p.z)), pts };
}

const sign = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2);
const usd = (v: number) => "$" + (v >= 100 ? v.toFixed(2) : v.toFixed(3));

/** "15분봉" 또는 "15분·1시간 동시" */
export const ruleName = (ivs: Interval[]) => (ivs.length === 1 ? `${IV_NAME[ivs[0]]}봉` : `${ivs.map((v) => IV_NAME[v]).join("·")} 동시`);
// 알림을 누르면 고른 간격 중 가장 짧은 간격으로 차트를 엽니다.
const openUrl = (cfg: AlertCfg) => `./?iv=${cfg.ivs[0]}`;
const scoreText = (r: Reading) =>
  r.pts.length === 1 ? `갭 점수 ${sign(r.pts[0].p.z)}` : `갭 점수 ${r.pts.map(({ iv, p }) => `${IV_NAME[iv]} ${sign(p.z)}`).join(" · ")}`;

export function signalMessage(side: "h" | "s", r: Reading, cfg: AlertCfg): PushMessage {
  const who = side === "h" ? "하이닉스가" : "삼성이";
  const extreme = Math.max(...r.pts.map((x) => Math.abs(x.p.z))) >= cfg.S;
  const trade = side === "h" ? "SKHX 숏 · SMSN 롱" : "SMSN 숏 · SKHX 롱";
  const p = r.pts[0].p;
  return {
    title: `${who} ${extreme ? "비정상적으로" : "평소보다"} 비쌈 · ${ruleName(cfg.ivs)}`,
    body: `${scoreText(r)} (기준 ±${cfg.E}) · ${extreme ? `손절 기준 ±${cfg.S}도 넘음` : trade}\n삼성 ${usd(p.s)} · 하이닉스 ${usd(p.h)}`,
    tag: "gap-signal",
    url: openUrl(cfg),
  };
}

export function testMessage(r: Reading | null, cfg: AlertCfg): PushMessage {
  const rule = cfg.ivs.length === 1 ? `${ruleName(cfg.ivs)} 갭 점수가 ±${cfg.E}를 넘으면` : `${cfg.ivs.map((v) => IV_NAME[v]).join("·")}봉이 모두 같은 쪽으로 ±${cfg.E}를 넘으면`;
  return {
    title: "갭 알림이 켜져 있어요",
    body: r ? `지금 ${scoreText(r)}. ${rule} 이렇게 알려 드려요.` : `지금 시세를 받지 못했지만 알림 경로는 정상입니다. ${rule} 알려 드려요.`,
    tag: "gap-test",
    url: openUrl(cfg),
  };
}

interface Row {
  endpoint: string;
  p256dh: string;
  auth: string;
  cfg: string;
  side: Side;
}

const MAX_SUBS = 20;

export async function subscribe(db: D1Database, sub: unknown, cfgIn: unknown): Promise<string | null> {
  const s = sub as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const cfg = parseCfg(cfgIn);
  const p256dh = s?.keys?.p256dh, auth = s?.keys?.auth;
  if (!s || !validEndpoint(s.endpoint) || typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100)
    return "알림 구독 정보가 올바르지 않습니다.";
  if (!cfg) return "알림 조건 값이 올바르지 않습니다.";
  await ensureTables(db);
  const known = await db.prepare("SELECT cfg FROM gap_subs WHERE endpoint=?").bind(s.endpoint).first<{ cfg: string }>();
  if (!known) {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM gap_subs").first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_SUBS) return "알림을 켠 기기가 너무 많습니다.";
  }
  // 알릴 간격이나 알림 기준을 바꾸면 '이미 알린 쪽' 기록을 지워, 지금 새 조건에 맞으면 다음 확인 때 바로 알립니다.
  const old = known && parseCfg(JSON.parse(known.cfg));
  const keepSide = old && old.ivs.join() === cfg.ivs.join() && old.E === cfg.E ? 1 : 0;
  await db
    .prepare(
      "INSERT INTO gap_subs (endpoint,p256dh,auth,cfg,side,created) VALUES (?,?,?,?,NULL,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, cfg=excluded.cfg, side=CASE WHEN ?=1 THEN gap_subs.side ELSE NULL END",
    )
    .bind(s.endpoint, p256dh, auth, JSON.stringify(cfg), new Date().toISOString(), keepSide)
    .run();
  return null;
}

export async function unsubscribe(db: D1Database, endpoint: unknown) {
  if (!validEndpoint(endpoint)) return;
  await ensureTables(db);
  await db.prepare("DELETE FROM gap_subs WHERE endpoint=?").bind(endpoint).run();
}

export async function sendTest(db: D1Database, endpoint: unknown): Promise<string | null> {
  if (!validEndpoint(endpoint)) return "알림 구독 정보가 올바르지 않습니다.";
  await ensureTables(db);
  const row = await db.prepare("SELECT endpoint,p256dh,auth,cfg,side FROM gap_subs WHERE endpoint=?").bind(endpoint).first<Row>();
  const cfg = row && parseCfg(JSON.parse(row.cfg));
  if (!row || !cfg) return "이 기기의 알림 구독을 찾지 못했습니다. 알림을 껐다가 다시 켜 주세요.";
  const r = await reading(cfg).catch(() => null);
  const result = await sendPush(db, row, testMessage(r, cfg));
  return result === "ok" ? null : result === "gone" ? "브라우저가 알림 구독을 해지했습니다. 다시 켜 주세요." : "푸시 서버가 받지 않았습니다. 잠시 뒤 다시 해 보세요.";
}

/** 크론마다 실행. 같은 종목·기준 길이·간격을 쓰는 기기끼리는 캔들을 한 번만 받습니다. */
export async function checkGapAlerts(db: D1Database) {
  await ensureTables(db);
  const { results } = await db.prepare("SELECT endpoint,p256dh,auth,cfg,side FROM gap_subs").all<Row>();
  const points = new Map<string, Promise<GapPoint | null>>();
  const point = (cfg: AlertCfg, iv: Interval) => {
    const key = `${cfg.coinS}|${cfg.coinH}|${cfg.W}|${iv}`;
    if (!points.has(key)) points.set(key, gapNow(cfg, iv).catch((e) => (console.error("gap", key, e), null)));
    return points.get(key)!;
  };
  let sent = 0;
  for (const row of results) {
    const cfg = parseCfg(JSON.parse(row.cfg));
    if (!cfg) continue;
    const r = await reading(cfg, point);
    if (!r) continue;
    const next = nextAlert(row.side, r.z, cfg.E, cfg.X);
    if (next.alert) {
      const result = await sendPush(db, row, signalMessage(next.alert, r, cfg));
      if (result === "gone") continue;
      if (result === "fail") continue; // 다음 확인 때 다시 보냄
      sent++;
    }
    if (next.side !== row.side) await db.prepare("UPDATE gap_subs SET side=? WHERE endpoint=?").bind(next.side, row.endpoint).run();
  }
  return { devices: results.length, sent };
}
