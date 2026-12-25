// 갭 자동매매 — 지금은 모의 매매만 합니다(실제 주문 없음). 1분마다 크론에서 돌고, 결과를 D1에 남기고 휴대폰으로 알립니다.
// 진입만 자동입니다. 청산·손절은 사용자가 직접 하고(모의에서는 패널의 '지금 청산'), 평소로 돌아오면 청산하라고 한 번 알립니다.
// 규칙은 ../lib/trade.ts에 있습니다. 화면(갭 차트의 '자동매매' 패널)은 /api/trade/* 로 상태를 보고 설정을 바꿉니다.
// 그로스 모드(HIP-3 수수료 할인)는 한 시간마다 확인해, 바뀌면 알리고 모의 수수료에 반영합니다.
import { latestGapZ } from "../lib/gap.ts";
import { DEFAULT_CFG, TRADE_IV_MS, TRADE_PAIRS, closePnl, decide, legs, openPos, parseTradeCfg, type Mark, type PairId, type Pos, type TradeCfg } from "../lib/trade.ts";
import { candles } from "./gap-alert.ts";
import { sendPush, validEndpoint, type PushMessage } from "./push.ts";

const COINS = ["xyz:SMSN", "xyz:SKHX", "xyz:MU"] as const;
const NAMES: Record<string, string> = { "xyz:SMSN": "삼성", "xyz:SKHX": "하이닉스", "xyz:MU": "마이크론" };
const tk = (c: string) => c.split(":").pop()!;
const GROWTH_EVERY = 3600e3; // 그로스 모드 확인 간격

let ready = false;
async function ensure(db: D1Database) {
  if (ready) return;
  await db.batch([
    // key: cfg(설정), pos(열린 포지션), lastExit(마지막 청산 시각), growth(그로스 모드 확인 결과), mark(마지막 확인 값)
    db.prepare("CREATE TABLE IF NOT EXISTS trade_kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS trade_log (id INTEGER PRIMARY KEY AUTOINCREMENT, mode TEXT NOT NULL, pair TEXT NOT NULL, dir TEXT NOT NULL, n REAL NOT NULL, t_in INTEGER NOT NULL, v_in REAL NOT NULL, lo_in REAL NOT NULL, hi_in REAL NOT NULL, t_out INTEGER NOT NULL, v_out REAL NOT NULL, lo_out REAL NOT NULL, hi_out REAL NOT NULL, fees REAL NOT NULL, pnl REAL NOT NULL, reason TEXT NOT NULL)",
    ),
    // 매매 알림을 받을 기기(갭 신호 알림 구독과 따로)
    db.prepare("CREATE TABLE IF NOT EXISTS trade_notify (endpoint TEXT PRIMARY KEY NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL)"),
  ]);
  ready = true;
}

async function kvGet<T>(db: D1Database, key: string): Promise<T | null> {
  const r = await db.prepare("SELECT value FROM trade_kv WHERE key=?").bind(key).first<{ value: string }>();
  return r ? (JSON.parse(r.value) as T) : null;
}
const kvSet = (db: D1Database, key: string, v: unknown) =>
  db.prepare("INSERT INTO trade_kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(key, JSON.stringify(v));

export const loadCfg = async (db: D1Database) => parseTradeCfg((await kvGet(db, "cfg")) ?? DEFAULT_CFG);

/** 그로스 모드 확인 결과. on: 종목별 켜짐 여부(모르면 키 없음) */
interface Growth {
  t: number;
  on: Record<string, boolean>;
}

/** xyz 시장의 종목별 그로스 모드. metaAndAssetCtxs(dex: xyz)의 universe[].growthMode === "enabled" */
async function fetchGrowth(): Promise<Record<string, boolean>> {
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs", dex: "xyz" }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`growth HTTP ${res.status}`);
  const [meta] = (await res.json()) as [{ universe: { name: string; growthMode?: string }[] }];
  const on: Record<string, boolean> = {};
  for (const u of meta.universe) {
    const name = u.name.includes(":") ? u.name : `xyz:${u.name}`;
    if ((COINS as readonly string[]).includes(name)) on[name] = u.growthMode === "enabled";
  }
  return on;
}

const feeOf = (cfg: TradeCfg, g: Growth | null) => (coin: string) => (g?.on[coin] === false ? cfg.feeNormal : g?.on[coin] === true ? cfg.feeGrowth : cfg.feeNormal);

export async function notifyAll(db: D1Database, msg: PushMessage) {
  const { results } = await db.prepare("SELECT endpoint,p256dh,auth FROM trade_notify").all<{ endpoint: string; p256dh: string; auth: string }>();
  for (const row of results) {
    const r = await sendPush(db, row, msg);
    if (r === "gone") await db.prepare("DELETE FROM trade_notify WHERE endpoint=?").bind(row.endpoint).run();
  }
}

const money = (v: number) => (v >= 0 ? "+" : "−") + "$" + Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 0 });
const pct = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
const side = (p: { pair: PairId; dir: "hs" | "sh" }) => {
  const l = legs(p);
  return `${tk(l.short)} 숏 · ${tk(l.long)} 롱`;
};

/** 지금 세 쌍의 값. 종목마다 캔들을 한 번만 받습니다. 오래된(거래가 멈춘) 캔들이면 그 쌍은 빼고 봅니다. */
async function marksNow(cfg: TradeCfg): Promise<Partial<Record<PairId, Mark | null>>> {
  const count = cfg.W + Math.max(10, 86400e3 / TRADE_IV_MS[cfg.iv]);
  const need = [...new Set(cfg.pairs.flatMap((p) => [TRADE_PAIRS[p].lo, TRADE_PAIRS[p].hi]))];
  const bars = new Map(await Promise.all(need.map(async (c) => [c, await candles(c, cfg.iv, count).catch(() => null)] as const)));
  const out: Partial<Record<PairId, Mark | null>> = {};
  for (const pair of cfg.pairs) {
    const { lo, hi } = TRADE_PAIRS[pair];
    const a = bars.get(lo), b = bars.get(hi);
    const g = a && b ? latestGapZ(a, b, cfg.W) : null;
    out[pair] = g && Date.now() - g.t <= TRADE_IV_MS[cfg.iv] + 3 * 3600e3 ? { t: Date.now(), v: g.p, lo: g.s, hi: g.h } : null;
  }
  return out;
}

/** 포지션을 닫고 기록합니다. 크론과 '지금 청산'이 동시에 닫지 않도록, 저장된 포지션이 그대로일 때만 지웁니다. */
async function closeAndLog(db: D1Database, cfg: TradeCfg, pos: Pos, m: Mark, reason: string, g: Growth | null) {
  const del = await db.prepare("DELETE FROM trade_kv WHERE key='pos' AND value=?").bind(JSON.stringify(pos)).run();
  if (!del.meta.changes) return null; // 다른 쪽이 먼저 닫음
  const r = closePnl(pos, m.lo, m.hi, cfg.slip, feeOf(cfg, g));
  await db.batch([
    db
      .prepare("INSERT INTO trade_log (mode,pair,dir,n,t_in,v_in,lo_in,hi_in,t_out,v_out,lo_out,hi_out,fees,pnl,reason) VALUES ('paper',?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(pos.pair, pos.dir, pos.N, pos.t, pos.v, pos.lo, pos.hi, m.t, m.v, r.lo, r.hi, r.fees, r.pnl, reason),
    kvSet(db, "lastExit", m.t),
  ]);
  return r;
}

/** 크론에서 1분마다. 결과 요약을 돌려줍니다(로그용). */
export async function runTrader(db: D1Database): Promise<string> {
  await ensure(db);
  const cfg = await loadCfg(db);
  let growth = await kvGet<Growth>(db, "growth");
  const pos = await kvGet<Pos>(db, "pos");
  if (cfg.mode === "off" && !pos) return "off";

  // 1) 그로스 모드: 한 시간마다 확인하고, 바뀐 종목이 있으면 알림
  if (!growth || Date.now() - growth.t >= GROWTH_EVERY) {
    const on = await fetchGrowth().catch((e) => (console.error("growth", e), null));
    if (on) {
      const changed = growth ? Object.keys(on).filter((c) => c in growth!.on && growth!.on[c] !== on[c]) : [];
      growth = { t: Date.now(), on };
      await kvSet(db, "growth", growth).run();
      if (changed.length)
        await notifyAll(db, {
          title: `그로스 모드 변경: ${changed.map((c) => `${NAMES[c] ?? tk(c)} ${on[c] ? "켜짐" : "꺼짐"}`).join(", ")}`,
          body: changed.some((c) => !on[c])
            ? `수수료가 크게 오를 수 있어요.${cfg.pauseNoGrowth ? " 그로스 모드가 아닌 종목이 낀 쌍은 새로 진입하지 않아요." : ""}`
            : "수수료 할인이 다시 적용돼요.",
          tag: "trade-growth",
          url: "./",
        });
    }
  }

  // 2) 지금 값 → 판단
  const marks = await marksNow(pos && !cfg.pairs.includes(pos.pair) ? { ...cfg, pairs: [...cfg.pairs, pos.pair] } : cfg);
  const blocked: Partial<Record<PairId, string>> = {};
  if (cfg.pauseNoGrowth && growth)
    for (const p of cfg.pairs) if ([TRADE_PAIRS[p].lo, TRADE_PAIRS[p].hi].some((c) => growth!.on[c] === false)) blocked[p] = "그로스 모드 아님";
  const lastExit = await kvGet<number>(db, "lastExit");
  const d = decide(cfg, pos, marks, Date.now(), lastExit, blocked);
  await kvSet(db, "mark", { t: Date.now(), marks, blocked }).run();

  if (d.action === "enter") {
    const p = openPos(cfg, d.pair, d.dir, d.mark, feeOf(cfg, growth));
    // 이미 다른 포지션이 있으면 넣지 않음(동시에 두 번 돈 경우 대비)
    const ins = await db.prepare("INSERT OR IGNORE INTO trade_kv (key,value) VALUES ('pos',?)").bind(JSON.stringify(p)).run();
    if (!ins.meta.changes) return "already open";
    await notifyAll(db, {
      title: `[모의] 진입 · ${TRADE_PAIRS[p.pair].label} ${pct(p.v)}`,
      body: `${side(p)} · 다리당 $${p.N.toLocaleString("en-US")}\n${tk(TRADE_PAIRS[p.pair].lo)} $${p.lo.toFixed(2)} · ${tk(TRADE_PAIRS[p.pair].hi)} $${p.hi.toFixed(2)}`,
      tag: "trade",
      url: `./?pair=${p.pair}&iv=${cfg.iv}`,
    });
    return `enter ${p.pair} ${p.dir}`;
  }
  if (d.action === "alert" && pos) {
    // 청산은 직접 합니다. 평소로 돌아왔다고 한 번만 알리고 표시해 둡니다(그 사이 직접 청산했으면 건너뜀).
    const upd = await db.prepare("UPDATE trade_kv SET value=? WHERE key='pos' AND value=?").bind(JSON.stringify({ ...pos, alerted: true }), JSON.stringify(pos)).run();
    if (!upd.meta.changes) return "already closed";
    const now = closePnl(pos, d.mark.lo, d.mark.hi, cfg.slip, feeOf(cfg, growth)).pnl;
    await notifyAll(db, {
      title: `[모의] 청산할 때예요 · ${TRADE_PAIRS[pos.pair].label} ${pct(d.mark.v)}`,
      body: `평소 대비 ±${cfg.X}% 안으로 돌아왔어요. 지금 청산하면 ${money(now)} (수수료 포함)\n${side(pos)} · 진입 ${pct(pos.v)}`,
      tag: "trade",
      url: `./?pair=${pos.pair}&iv=${cfg.iv}`,
    });
    return `alert ${pos.pair} ${now.toFixed(2)}`;
  }
  return d.action === "hold" ? (d.why ?? "hold") : "hold";
}

/** 화면에 보여 줄 상태: 설정, 포지션과 지금 손익, 마지막 확인 값, 그로스 모드, 최근 거래, 합계 */
export async function tradeStatus(db: D1Database, endpoint: unknown) {
  await ensure(db);
  const cfg = await loadCfg(db);
  const [pos, mark, growth, lastExit] = await Promise.all([
    kvGet<Pos>(db, "pos"),
    kvGet<{ t: number; marks: Partial<Record<PairId, Mark | null>>; blocked: Partial<Record<PairId, string>> }>(db, "mark"),
    kvGet<Growth>(db, "growth"),
    kvGet<number>(db, "lastExit"),
  ]);
  const m = pos && mark?.marks[pos.pair];
  const open = pos && { ...pos, now: m ?? null, upnl: m ? closePnl(pos, m.lo, m.hi, cfg.slip, feeOf(cfg, growth)).pnl : null };
  const { results: trades } = await db.prepare("SELECT * FROM trade_log ORDER BY id DESC LIMIT 50").all();
  const sum = await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(pnl),0) AS pnl, COALESCE(SUM(fees),0) AS fees, COALESCE(SUM(pnl>0),0) AS wins FROM trade_log").first();
  const notify = validEndpoint(endpoint) ? !!(await db.prepare("SELECT 1 FROM trade_notify WHERE endpoint=?").bind(endpoint).first()) : false;
  return { cfg, open, mark, growth, lastExit, trades, sum, notify };
}

export async function saveCfg(db: D1Database, v: unknown) {
  await ensure(db);
  const cfg = parseTradeCfg(v);
  await kvSet(db, "cfg", cfg).run();
  return cfg;
}

/** '지금 청산': 마지막 확인 값(1분 이내)으로 모의 청산합니다. */
export async function closeNow(db: D1Database): Promise<string | null> {
  await ensure(db);
  const cfg = await loadCfg(db);
  const pos = await kvGet<Pos>(db, "pos");
  if (!pos) return "열린 포지션이 없어요.";
  const marks = await marksNow({ ...cfg, pairs: [pos.pair] });
  const m = marks[pos.pair];
  if (!m) return "지금 시세를 받지 못했어요. 잠시 뒤 다시 눌러 주세요.";
  const r = await closeAndLog(db, cfg, pos, m, "manual", await kvGet<Growth>(db, "growth"));
  if (!r) return null; // 이미 닫힘
  await notifyAll(db, { title: `[모의] 직접 청산 · ${TRADE_PAIRS[pos.pair].label} ${money(r.pnl)}`, body: `${side(pos)} · ${pct(pos.v)} → ${pct(m.v)}`, tag: "trade", url: "./" });
  return null;
}

export async function setNotify(db: D1Database, sub: unknown, on: unknown): Promise<string | null> {
  await ensure(db);
  const s = sub as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!s || !validEndpoint(s.endpoint)) return "알림 구독 정보가 올바르지 않습니다.";
  if (on === false) {
    await db.prepare("DELETE FROM trade_notify WHERE endpoint=?").bind(s.endpoint).run();
    return null;
  }
  const p256dh = s.keys?.p256dh, auth = s.keys?.auth;
  if (typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100) return "알림 구독 정보가 올바르지 않습니다.";
  const n = await db.prepare("SELECT COUNT(*) AS n FROM trade_notify").first<{ n: number }>();
  if ((n?.n ?? 0) >= 5) return "매매 알림은 기기 5대까지 받을 수 있어요.";
  await db.prepare("INSERT INTO trade_notify (endpoint,p256dh,auth) VALUES (?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth").bind(s.endpoint, p256dh, auth).run();
  await sendPush(db, { endpoint: s.endpoint, p256dh, auth }, { title: "매매 알림을 켰어요", body: "모의 진입·청산과 그로스 모드 변경을 이 기기로 알려 드려요.", tag: "trade-test", url: "./" });
  return null;
}
