// 삼성·하이닉스 갭 신호 알림. 5분마다(wrangler.jsonc의 crons) 하이퍼리퀴드 캔들로 갭 점수를 계산해,
// 구독한 기기마다 그 기기 화면의 진입 기준을 넘으면 푸시를 보냅니다.
// 기기마다 '1시간봉' 또는 '15분봉·1시간봉 동시' 가운데 하나를 고릅니다.
import { bothZ, latestGapZ, nextAlert, type Bar, type GapPoint, type Side } from "../lib/gap.ts";
import { ensureTables, sendPush, validEndpoint, type PushMessage } from "./push.ts";

export type Mode = "1h" | "both"; // both = 15분봉과 1시간봉이 같은 쪽으로 함께 진입 기준을 넘을 때만

export interface AlertCfg {
  mode: Mode;
  W: number; // 평소 기준 길이(캔들 수)
  E: number; // 진입 기준 ±
  X: number; // 청산 기준 ± (여기 안으로 돌아오면 다시 알릴 수 있음)
  S: number; // 손절 기준 ±
  coinS: string;
  coinH: string;
}

const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const coin = (v: unknown) => (typeof v === "string" && /^[\w:.-]{1,40}$/.test(v) ? v : null);

/** 화면에서 보낸 기준을 화면 입력 칸과 같은 범위로 확인합니다. */
export function parseCfg(v: unknown): AlertCfg | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const W = num(o.W, 20, 1000), E = num(o.E, 0.5, 4), X = num(o.X, 0, 3), S = num(o.S, 1, 99), coinS = coin(o.coinS), coinH = coin(o.coinH);
  const mode = o.mode == null ? "1h" : o.mode; // 방식 선택이 생기기 전에 저장된 구독에는 mode가 없습니다
  if (W == null || E == null || X == null || S == null || !coinS || !coinH || (mode !== "1h" && mode !== "both")) return null;
  return { mode, W: Math.round(W), E, X, S, coinS, coinH };
}

type Interval = "15m" | "1h";
const IV_MS: Record<Interval, number> = { "15m": 900e3, "1h": 3600e3 };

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
  const count = cfg.W + 86400e3 / IV_MS[iv]; // 빠진 캔들이 있어도 W개를 채우도록 하루치 여유
  const [s, h] = await Promise.all([candles(cfg.coinS, iv, count), candles(cfg.coinH, iv, count)]);
  return latestGapZ(s, h, cfg.W);
}

/** 알림 판단에 쓰는 값. z는 방식에 따라 1시간봉 갭 점수이거나, 두 간격이 함께 벗어난 정도(bothZ)입니다. */
export interface Reading {
  z: number;
  h1: GapPoint;
  m15: GapPoint | null; // '동시' 방식일 때만
}

// 거래가 멈춰 캔들이 오래됐으면 판단하지 않습니다.
const fresh = (p: GapPoint | null): p is GapPoint => !!p && Date.now() - p.t <= 3 * 3600e3;

export async function reading(cfg: AlertCfg, point: (cfg: AlertCfg, iv: Interval) => Promise<GapPoint | null> = gapNow): Promise<Reading | null> {
  const [h1, m15] = await Promise.all([point(cfg, "1h"), cfg.mode === "both" ? point(cfg, "15m") : null]);
  if (!fresh(h1)) return null;
  if (cfg.mode !== "both") return { z: h1.z, h1, m15: null };
  if (!fresh(m15)) return null;
  return { z: bothZ(m15.z, h1.z), h1, m15 };
}

const sign = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2);
const usd = (v: number) => "$" + (v >= 100 ? v.toFixed(2) : v.toFixed(3));

// 알림을 누르면 열리는 화면: 동시 알림은 더 촘촘한 15분봉으로 엽니다.
const openUrl = (cfg: AlertCfg) => (cfg.mode === "both" ? "./?iv=15m" : "./?iv=1h");

export function signalMessage(side: "h" | "s", r: Reading, cfg: AlertCfg): PushMessage {
  const who = side === "h" ? "하이닉스가" : "삼성이";
  const extreme = Math.max(Math.abs(r.h1.z), Math.abs(r.m15?.z ?? 0)) >= cfg.S;
  const trade = side === "h" ? "SKHX 숏 · SMSN 롱" : "SMSN 숏 · SKHX 롱";
  const scores = r.m15 ? `갭 점수 15분 ${sign(r.m15.z)} · 1시간 ${sign(r.h1.z)}` : `갭 점수 ${sign(r.h1.z)}`;
  const p = r.m15 ?? r.h1;
  return {
    title: `${who} ${extreme ? "비정상적으로" : "평소보다"} 비쌈 · ${r.m15 ? "15분·1시간 동시" : "1시간봉"}`,
    body: `${scores} (기준 ±${cfg.E}) · ${extreme ? `손절 기준 ±${cfg.S}도 넘음` : trade}\n삼성 ${usd(p.s)} · 하이닉스 ${usd(p.h)}`,
    tag: "gap-signal",
    url: openUrl(cfg),
  };
}

export function testMessage(r: Reading | null, cfg: AlertCfg): PushMessage {
  const rule = cfg.mode === "both" ? `15분봉과 1시간봉이 같은 쪽으로 함께 ±${cfg.E}를 넘으면` : `±${cfg.E}를 넘으면`;
  const now = r?.m15 ? `지금 갭 점수 15분봉 ${sign(r.m15.z)} · 1시간봉 ${sign(r.h1.z)}` : r ? `지금 1시간봉 갭 점수 ${sign(r.h1.z)}` : "";
  return {
    title: "갭 알림이 켜져 있어요",
    body: r ? `${now}. ${rule} 이렇게 알려 드려요.` : `지금 시세를 받지 못했지만 알림 경로는 정상입니다. ${rule} 알려 드려요.`,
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
  if (!cfg) return "신호 기준 값이 올바르지 않습니다.";
  await ensureTables(db);
  const known = await db.prepare("SELECT cfg FROM gap_subs WHERE endpoint=?").bind(s.endpoint).first<{ cfg: string }>();
  if (!known) {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM gap_subs").first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_SUBS) return "알림을 켠 기기가 너무 많습니다.";
  }
  // 알림 방식을 바꾸면 '이미 알린 쪽' 기록을 지워, 지금 새 조건에 맞으면 다음 확인 때 바로 알립니다.
  const keepSide = known && parseCfg(JSON.parse(known.cfg))?.mode === cfg.mode ? 1 : 0;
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
