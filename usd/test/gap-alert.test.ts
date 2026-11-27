import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCfg, ruleName, signalMessage } from "../src/worker/gap-alert.ts";

const base = { W: 96, E: 2, X: 0.5, S: 3.5, coinS: "xyz:SMSN", coinH: "xyz:SKHX" };

test("알림 조건: 간격을 짧은 순으로 정리하고, 예전 구독(mode)도 읽는다", () => {
  assert.deepEqual(parseCfg({ ...base, ivs: ["1h", "15m", "1h"] })?.ivs, ["15m", "1h"]);
  assert.deepEqual(parseCfg({ ...base, ivs: ["1d"] })?.ivs, ["1d"]);
  assert.deepEqual(parseCfg(base)?.ivs, ["1h"]); // 방식 선택 이전 구독
  assert.deepEqual(parseCfg({ ...base, mode: "both" })?.ivs, ["15m", "1h"]);
  assert.equal(parseCfg({ ...base, ivs: [] }), null);
  assert.equal(parseCfg({ ...base, ivs: ["1m"] }), null);
  assert.equal(parseCfg({ ...base, ivs: "15m" }), null);
});

test("알림 이름", () => {
  assert.equal(ruleName(["15m"]), "15분봉");
  assert.equal(ruleName(["1d"]), "일봉");
  assert.equal(ruleName(["15m", "1h", "4h"]), "15분·1시간·4시간 동시");
});

test("알림 문구: 쌍에 맞는 이름·조사·매매 방향", () => {
  const pt = (z: number, p = 0) => ({ t: 0, z, p, s: 700, h: 840 });
  const hm = parseCfg({ ...base, coinS: "xyz:MU", coinH: "xyz:SKHX", ivs: ["15m"] })!;
  const a = signalMessage("h", { z: 2.2, pts: [{ iv: "15m", p: pt(2.2) }] }, hm);
  assert.equal(a.title, "하이닉스가 마이크론 대비 평소보다 비쌈 · 15분봉");
  assert.match(a.body, /SKHX 숏 · MU 롱/);
  assert.match(a.body, /마이크론 \$700\.00 · 하이닉스 \$840\.00/);
  assert.equal(a.url, "./?iv=15m&pair=hm");
  const b = signalMessage("s", { z: -2.2, pts: [{ iv: "15m", p: pt(-2.2) }] }, hm);
  assert.equal(b.title, "마이크론이 하이닉스 대비 평소보다 비쌈 · 15분봉");
  const sh = parseCfg({ ...base, ivs: ["1h"] })!;
  assert.equal(signalMessage("s", { z: -4, pts: [{ iv: "1h", p: pt(-4) }] }, sh).title, "삼성이 하이닉스 대비 비정상적으로 비쌈 · 1시간봉");
  const odd = parseCfg({ ...base, coinS: "xyz:WDC", coinH: "xyz:SNDK", ivs: ["1h"] })!;
  assert.equal(signalMessage("h", { z: 2.5, pts: [{ iv: "1h", p: pt(2.5) }] }, odd).url, "./?iv=1h");
  assert.equal(signalMessage("h", { z: 2.5, pts: [{ iv: "1h", p: pt(2.5) }] }, odd).title, "SNDK이(가) WDC 대비 평소보다 비쌈 · 1시간봉");
});

test("가격 차이 % 기준: 예전 구독은 갭 점수, pct는 %기준이 모두 있어야 함", () => {
  assert.equal(parseCfg(base)?.unit, "z");
  assert.equal(parseCfg({ ...base, unit: "pct" }), null); // %기준이 없으면 받지 않음
  assert.equal(parseCfg({ ...base, unit: "pct", Ep: 0.05, Xp: 0.3, Sp: 4 }), null); // 범위 밖
  const c = parseCfg({ ...base, unit: "pct", Ep: 1.5, Xp: 0.3, Sp: 4, ivs: ["15m"] })!;
  assert.deepEqual([c.unit, c.Ep, c.Xp, c.Sp, c.E], ["pct", 1.5, 0.3, 4, 2]);
});

test("가격 차이 % 알림 문구", () => {
  const pt = (z: number, p: number) => ({ t: 0, z, p, s: 80, h: 560 });
  const c = parseCfg({ ...base, unit: "pct", Ep: 1.5, Xp: 0.3, Sp: 4, ivs: ["15m", "1h"] })!;
  const m = signalMessage("h", { z: 1.6, pts: [{ iv: "15m", p: pt(3.1, 1.6) }, { iv: "1h", p: pt(1.2, 1.9) }] }, c);
  assert.equal(m.title, "하이닉스가 삼성 대비 평소보다 비쌈 · 15분·1시간 동시");
  assert.match(m.body, /평소 대비 15분 \+1\.60% · 1시간 \+1\.90% \(기준 ±1\.5%\) · SKHX 숏 · SMSN 롱/);
  const x = signalMessage("s", { z: -4.2, pts: [{ iv: "15m", p: pt(-2, -4.2) }] }, { ...c, ivs: ["15m"] });
  assert.match(x.title, /비정상적으로/); // 갭 점수는 -2여도 %가 손절 기준 ±4%를 넘음
  assert.match(x.body, /손절 기준 ±4%도 넘음/);
});
