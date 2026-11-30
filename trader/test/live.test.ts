// 실제 주문 흐름을 가짜 하이퍼리퀴드(fetch 바꿔치기)로 시험합니다. 실제 돈·실제 API는 쓰지 않습니다.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "trader-test-"));
process.env.TRADER_DATA = dir;
const { Engine } = await import("../src/engine.ts");
const { DEFAULT_CFG } = await import("../../usd/src/lib/trade.ts");
type State = import("../src/store.ts").State;

// ── 가짜 거래소 ──
const U = ["SMSN", "SKHX", "MU"]; // xyz 종목 순서 → 자산 번호 110000 + i
const BASE: Record<string, number> = { "xyz:SMSN": 145, "xyz:SKHX": 930, "xyz:MU": 700 };
const PX = { ...BASE }; // 지금가(마지막 캔들). 지난 캔들은 BASE 근처
let positions: Map<string, number>;
let fills: { coin: string; px: string; sz: string; side: string; time: number; dir: string; closedPnl: string; fee: string; oid: number }[];
let orderPlan: ("fill" | "fail")[]; // 이번 주문 요청의 다리별 결과
let sent: { type: string; orders?: { a: number; b: boolean; p: string; s: string; r: boolean }[]; asset?: number; isCross?: boolean; leverage?: number }[];
let oid = 1;

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
globalThis.fetch = (async (url: string, init: { body: string }) => {
  const b = JSON.parse(init.body);
  if (String(url).endsWith("/info")) {
    switch (b.type) {
      case "perpDexs":
        return json([null, { name: "xyz" }]);
      case "metaAndAssetCtxs":
        return json([
          { universe: U.map((n) => ({ name: `xyz:${n}`, szDecimals: 3, maxLeverage: 10, growthMode: "enabled", ...(n === "SMSN" ? { onlyIsolated: true, marginMode: "noCross" } : {}) })) },
          U.map((n) => ({ midPx: String(PX[`xyz:${n}`]) })),
        ]);
      case "allMids":
        return json(Object.fromEntries(Object.entries(PX).map(([k, v]) => [k, String(v)])));
      case "clearinghouseState":
        return json({ marginSummary: { accountValue: "1000", totalMarginUsed: "0" }, withdrawable: "1000", assetPositions: [...positions].filter(([, q]) => q).map(([coin, szi]) => ({ position: { coin, szi: String(szi), entryPx: String(PX[coin]), unrealizedPnl: "0" } })) });
      case "userFillsByTime":
        return json(fills);
      case "extraAgents":
        return json([]);
      case "candleSnapshot": {
        const now = Date.now();
        return json(Array.from({ length: 120 }, (_, i) => ({ t: now - (120 - i) * 900e3, c: String(i === 119 ? PX[b.req.coin] : BASE[b.req.coin] * (1 + (i % 2) * 0.001)) })));
      }
    }
  }
  if (String(url).endsWith("/exchange")) {
    const a = b.action;
    sent.push(a);
    if (a.type === "updateLeverage") return json({ status: "ok", response: { type: "default" } });
    if (a.type === "order") {
      const statuses = a.orders.map((o: { a: number; b: boolean; p: string; s: string; r: boolean }, i: number) => {
        const coin = `xyz:${U[o.a - 110000]}`;
        if (!o.r && orderPlan[i] === "fail") return { error: "Order could not immediately match against any resting orders." };
        const q = +o.s * (o.b ? 1 : -1);
        positions.set(coin, +((positions.get(coin) ?? 0) + q).toFixed(6));
        const id = oid++;
        fills.push({ coin, px: String(PX[coin]), sz: o.s, side: o.b ? "B" : "A", time: Date.now(), dir: o.r ? (o.b ? "Close Short" : "Close Long") : o.b ? "Open Long" : "Open Short", closedPnl: "0", fee: "0.01", oid: id });
        return { filled: { totalSz: o.s, avgPx: String(PX[coin]), oid: id } };
      });
      return json({ status: "ok", response: { type: "order", data: { statuses } } });
    }
  }
  throw new Error("가짜 거래소: 모르는 요청 " + url);
}) as typeof fetch;

const cfg = { mode: "live" as const, trade: { ...DEFAULT_CFG, N: 50 }, leverage: 3, margin: "auto" as const, maxSlipPct: 0.3, checkEverySec: 30, testOrderUsd: 12, agentWarnDays: 14 };
const KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";
const newEngine = () => new Engine(cfg, { agentKey: KEY, account: "0x1111111111111111111111111111111111111111" });
const fresh = (): State => ({ pos: null, lastExit: null, growth: null });
const mark = { t: Date.now(), v: 2.1, lo: 145, hi: 930 };

beforeEach(() => {
  positions = new Map();
  fills = [];
  orderPlan = ["fill", "fill"];
  sent = [];
});

test("두 다리 모두 체결: 한 요청에 롱·숏을 함께 넣고 실제 체결가·수량·수수료를 기록, 레버리지·마진 방식을 맞춤", async () => {
  const e = newEngine(), st = fresh();
  await e.refreshAssets(st, true);
  assert.equal(await e.enterLive(st, "sh", "hs", mark, 50), null);
  const lev = sent.filter((a) => a.type === "updateLeverage");
  assert.deepEqual(lev.map((a) => [a.asset, a.isCross, a.leverage]), [[110000, false, 3], [110001, true, 3]]); // 삼성 격리 전용, 하이닉스 교차
  const orders = sent.filter((a) => a.type === "order");
  assert.equal(orders.length, 1);
  assert.equal(orders[0].orders!.length, 2);
  const [long, short] = orders[0].orders!;
  assert.equal(long.a, 110000); // hs: 삼성(lo) 롱
  assert.equal(long.b, true);
  assert.equal(long.p, "145.43"); // 145 × 1.003
  assert.equal(short.a, 110001);
  assert.equal(short.p, "927.21"); // 930 × 0.997
  assert.equal(st.pos?.mode, "live");
  assert.equal(st.pos?.szLo, 0.344); // $50 / 145 내림
  assert.equal(st.pos?.szHi, -0.053);
  assert.equal(st.pos?.fee, 0.02);
});

test("청산 감지: 앱에서 두 다리를 모두 닫으면 손익을 기록하고 재진입 대기 시작", async () => {
  const e = newEngine(), st = fresh();
  await e.refreshAssets(st, true);
  await e.enterLive(st, "sh", "hs", mark, 50);
  await e.watchLive(st);
  assert.ok(st.pos, "두 다리가 있으면 그대로");
  // 사용자가 앱에서 청산
  positions.clear();
  const t = Date.now() + 1;
  fills.push({ coin: "xyz:SMSN", px: "146", sz: "0.344", side: "A", time: t, dir: "Close Long", closedPnl: "0.344", fee: "0.01", oid: 900 });
  fills.push({ coin: "xyz:SKHX", px: "925", sz: "0.053", side: "B", time: t, dir: "Close Short", closedPnl: "0.265", fee: "0.01", oid: 901 });
  await e.watchLive(st);
  assert.equal(st.pos, null);
  assert.ok(st.lastExit);
  const csv = readFileSync(join(dir, "trades.csv"), "utf8").trim().split("\n").pop()!;
  assert.match(csv, /,live,sh,hs,50,/);
  assert.match(csv, /,146,925,0\.04,0\.57,/); // 청산가, 수수료(진입 0.02 + 청산 0.02), 손익 0.609 − 0.04
});

test("한쪽 다리만 남으면 한 번만 알림", async () => {
  const e = newEngine(), st = fresh();
  await e.refreshAssets(st, true);
  await e.enterLive(st, "sh", "hs", mark, 50);
  positions.set("xyz:SKHX", 0);
  await e.watchLive(st);
  assert.equal(st.pos?.oneLegWarned, true);
  assert.ok(st.pos, "포지션 기록은 유지");
});

test("한쪽만 체결: 바로 체결된 다리를 reduce-only로 정리하고 기록", async () => {
  const e = newEngine(), st = fresh();
  await e.refreshAssets(st, true);
  orderPlan = ["fill", "fail"];
  assert.equal(await e.enterLive(st, "sh", "hs", mark, 50), "한쪽만 체결");
  assert.equal(st.pos, null);
  assert.equal(positions.get("xyz:SMSN"), 0);
  const reduce = sent.filter((a) => a.type === "order").at(-1)!.orders![0];
  assert.equal(reduce.r, true);
  assert.equal(reduce.b, false); // 롱 다리를 팔아 정리
  assert.ok(st.lastExit, "실패 뒤 대기 시간 적용");
  assert.match(readFileSync(join(dir, "trades.csv"), "utf8"), /한쪽만 체결 → 정리 정리 완료/);
});

test("두 다리 모두 실패하면 포지션 없이 대기", async () => {
  const e = newEngine(), st = fresh();
  await e.refreshAssets(st, true);
  orderPlan = ["fail", "fail"];
  assert.equal(await e.enterLive(st, "sh", "hs", mark, 50), "두 다리 모두 체결 안 됨");
  assert.equal(st.pos, null);
  assert.equal(positions.size, 0);
});

test("그 종목에 이미 포지션이 있으면 진입하지 않음", async () => {
  const e = newEngine(), st = fresh();
  await e.refreshAssets(st, true);
  positions.set("xyz:SKHX", 1);
  assert.equal(await e.enterLive(st, "sh", "hs", mark, 50), "이미 포지션 있음");
  assert.equal(sent.length, 0);
});

test("tick: live 모드에서 진입 기준을 넘으면 실제 진입까지 이어짐", async () => {
  const e = newEngine(), st = fresh();
  PX["xyz:SKHX"] = 930 * 1.03; // 하이닉스가 3% 튐 → sh·hm 모두 +3% 근처
  try {
    const line = await e.tick(st);
    assert.ok(st.pos && ["sh", "hm"].includes(st.pos.pair), "하이닉스가 낀 쌍 중 더 벌어진 쪽");
    assert.equal(st.pos?.dir, "hs");
    assert.match(line, /실제 보유 (sh|hm) 하이닉스 숏/);
  } finally {
    PX["xyz:SKHX"] = 930;
  }
  assert.ok(existsSync(join(dir, "trader.log")));
});
