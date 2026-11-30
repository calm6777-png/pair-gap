import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CFG, closePnl, decide, openPos, parseTradeCfg, type Mark, type Pos } from "../src/lib/trade.ts";

const cfg = { ...DEFAULT_CFG, E: 1.5, X: 0.3, N: 10000, slip: 0, cooldownMin: 15 };
const m = (v: number, lo = 80, hi = 560): Mark => ({ t: 0, v, lo, hi });
const noFee = () => 0;

test("가장 많이 벌어진 쌍에 들어감(손절 기준 없음: 많이 벌어져도 들어감)", () => {
  const d = decide(cfg, null, { sh: m(1.6), hm: m(-2.2), sm: m(4.5) }, 0, null);
  assert.ok(d.action === "enter" && d.pair === "sm" && d.dir === "hs");
  const d2 = decide(cfg, null, { sh: m(1.6), hm: m(-2.2) }, 0, null);
  assert.ok(d2.action === "enter" && d2.pair === "hm" && d2.dir === "sh"); // -2.2%: lo가 비쌈 → lo 숏·hi 롱
});

test("기준 안이면 대기, 재진입 대기 중이면 대기, 막힌 쌍은 건너뜀", () => {
  assert.equal(decide(cfg, null, { sh: m(1.4) }, 0, null).action, "hold");
  assert.equal(decide(cfg, null, { sh: m(2) }, 10 * 60e3, 0).action, "hold"); // 청산 10분 뒤(대기 15분)
  assert.equal(decide(cfg, null, { sh: m(2) }, 16 * 60e3, 0).action, "enter");
  const d = decide(cfg, null, { sh: m(3), hm: m(2) }, 0, null, { sh: "그로스 모드 아님" });
  assert.ok(d.action === "enter" && d.pair === "hm");
  assert.equal(decide({ ...cfg, mode: "off" }, null, { sh: m(3) }, 0, null).action, "hold");
});

test("들고 있으면 자동 청산·손절 없이, 평소로 돌아왔을 때 한 번만 알림", () => {
  const hs: Pos = { pair: "sh", dir: "hs", N: 10000, t: 0, v: 2, lo: 80, hi: 560, fee: 0 };
  assert.equal(decide(cfg, hs, { sh: m(1) }, 0, null).action, "hold");
  assert.equal(decide(cfg, hs, { sh: m(9) }, 0, null).action, "hold"); // 크게 더 벌어져도 손절하지 않음
  assert.equal(decide(cfg, hs, { sh: m(1), hm: m(5) }, 0, null).action, "hold"); // 다른 쌍에 새로 들어가지 않음
  assert.deepEqual(decide(cfg, hs, { sh: m(0.3) }, 0, null), { action: "alert", mark: m(0.3) });
  assert.equal(decide(cfg, { ...hs, alerted: true }, { sh: m(0.1) }, 0, null).action, "hold"); // 이미 알림
  const sh: Pos = { ...hs, dir: "sh", v: -2 };
  assert.equal(decide(cfg, sh, { sh: m(-0.2) }, 0, null).action, "alert");
  assert.equal(decide(cfg, sh, { sh: m(0.5) }, 0, null).action, "alert"); // 반대쪽으로 넘어가도 알림
  assert.equal(decide(cfg, sh, { sh: m(-6) }, 0, null).action, "hold");
});

test("손익: 하이닉스 숏·삼성 롱에서 하이닉스만 1% 내리면 다리당 금액의 1%", () => {
  const pos = openPos(cfg, "sh", "hs", m(2, 80, 560), noFee);
  const r = closePnl(pos, 80, 560 * 0.99, 0, noFee);
  assert.ok(Math.abs(r.pnl - 100) < 1e-9);
  // 반대 방향(삼성 숏·하이닉스 롱)에서 삼성이 2% 오르면 -2%
  const p2 = openPos(cfg, "sh", "sh", m(-2, 80, 560), noFee);
  assert.ok(Math.abs(closePnl(p2, 80 * 1.02, 560, 0, noFee).pnl + 200) < 1e-9);
});

test("수수료와 슬리피지가 손익에서 빠짐", () => {
  const c = { ...cfg, slip: 0.03 };
  const fee = (coin: string) => (coin === "xyz:SKHX" ? 0.09 : 0.01);
  const pos = openPos(c, "sh", "hs", m(2, 80, 560), fee);
  assert.ok(Math.abs(pos.fee - 10) < 1e-9); // 10000×(0.01%+0.09%)
  assert.ok(Math.abs(pos.lo - 80 * 1.0003) < 1e-9 && Math.abs(pos.hi - 560 * 0.9997) < 1e-9);
  const r = closePnl(pos, 80, 560, c.slip, fee); // 가격 그대로 청산하면 비용만큼 손해
  // 슬리피지 4번(다리 2개 × 진입·청산) × $3 ≈ $12 + 수수료 진입 $10·청산 약 $10 ≈ -$32
  assert.ok(r.pnl < -31 && r.pnl > -33, String(r.pnl));
  assert.ok(Math.abs(r.fees - 20) < 0.05);
});

test("설정 값 범위", () => {
  assert.deepEqual(parseTradeCfg(null), DEFAULT_CFG);
  const c = parseTradeCfg({ mode: "live", pairs: ["sh", "zz"], E: 2, X: 5, iv: "1d", N: -5 });
  assert.equal(c.mode, "paper"); // 실제 주문은 아직 없음
  assert.deepEqual(c.pairs, ["sh"]);
  assert.equal(c.iv, "15m");
  assert.ok(c.X < c.E);
  assert.equal(c.N, DEFAULT_CFG.N);
});
