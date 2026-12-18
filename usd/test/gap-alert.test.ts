import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCfg, readStates, ruleName, ruleSig, rulesText, signalMessage } from "../src/worker/gap-alert.ts";

// 예전 문구 테스트용: 그 구독의 첫 줄·첫 단계를 넘은 알림
const sig1 = (side: "h" | "s", r: Parameters<typeof signalMessage>[1], c: NonNullable<ReturnType<typeof parseCfg>>) =>
  signalMessage({ side, level: c.rules[0].lv[0], k: 1 }, r, { ...c, rules: [{ ...c.rules[0], ivs: c.ivs }] }, { ...c.rules[0], ivs: c.ivs });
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
  const a = sig1("h", { z: 2.2, pts: [{ iv: "15m", p: pt(2.2) }] }, hm);
  assert.equal(a.title, "하이닉스가 마이크론 대비 평소보다 비쌈 · 15분봉 점수 2 넘음");
  assert.match(a.body, /SKHX 숏 · MU 롱/);
  assert.match(a.body, /마이크론 \$700\.00 · 하이닉스 \$840\.00/);
  assert.equal(a.url, "./?iv=15m&pair=hm");
  const b = sig1("s", { z: -2.2, pts: [{ iv: "15m", p: pt(-2.2) }] }, hm);
  assert.equal(b.title, "마이크론이 하이닉스 대비 평소보다 비쌈 · 15분봉 점수 2 넘음");
  const sh = parseCfg({ ...base, ivs: ["1h"] })!;
  assert.equal(sig1("s", { z: -4, pts: [{ iv: "1h", p: pt(-4) }] }, sh).title, "삼성이 하이닉스 대비 비정상적으로 비쌈 · 1시간봉 점수 2 넘음");
  const odd = parseCfg({ ...base, coinS: "xyz:WDC", coinH: "xyz:SNDK", ivs: ["1h"] })!;
  assert.equal(sig1("h", { z: 2.5, pts: [{ iv: "1h", p: pt(2.5) }] }, odd).url, "./?iv=1h");
  assert.equal(sig1("h", { z: 2.5, pts: [{ iv: "1h", p: pt(2.5) }] }, odd).title, "SNDK이(가) WDC 대비 평소보다 비쌈 · 1시간봉 점수 2 넘음");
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
  const m = sig1("h", { z: 1.6, pts: [{ iv: "15m", p: pt(3.1, 1.6) }, { iv: "1h", p: pt(1.2, 1.9) }] }, c);
  assert.equal(m.title, "하이닉스가 삼성 대비 평소보다 비쌈 · 15분·1시간 동시 1.5% 넘음");
  assert.match(m.body, /평소 대비 15분 \+1\.60% · 1시간 \+1\.90% \(기준 ±1\.5%\) · SKHX 숏 · SMSN 롱/);
  const x = sig1("s", { z: -4.2, pts: [{ iv: "15m", p: pt(-2, -4.2) }] }, { ...c, ivs: ["15m"] });
  assert.match(x.title, /비정상적으로/); // 갭 점수는 -2여도 %가 손절 기준 ±4%를 넘음
  assert.match(x.body, /손절 기준 ±4%도 넘음/);
});

test("알림 여러 줄·단계: 예전 구독은 한 줄 한 단계, 새 구독은 줄마다 단계를 정리", () => {
  const old = parseCfg({ ...base, unit: "pct", Ep: 1.5, Xp: 0.3, Sp: 4, ivs: ["15m"] })!;
  assert.deepEqual(old.rules, [{ ivs: ["15m"], lv: [1.5] }]);
  const pct = { ...base, unit: "pct", Ep: 1.5, Xp: 0.3, Sp: 4, ivs: ["15m"] };
  const c = parseCfg({ ...pct, rules: [{ ivs: ["15m"], lv: [3, 1.5, 2, 2.5, 2] }, { ivs: ["1h"], lv: [1.5, 2, 2.5, 3] }] })!;
  assert.deepEqual(c.rules, [{ ivs: ["15m"], lv: [1.5, 2, 2.5, 3] }, { ivs: ["1h"], lv: [1.5, 2, 2.5, 3] }]);
  assert.equal(rulesText(c), "15분봉 ±1.5·2·2.5·3%, 1시간봉 ±1.5·2·2.5·3%");
  assert.equal(parseCfg({ ...pct, rules: [{ ivs: ["15m"], lv: [1.5] }, { ivs: ["15m"], lv: [2] }] }), null); // 같은 간격 줄 두 개
  assert.equal(parseCfg({ ...pct, rules: [{ ivs: ["15m"], lv: [25] }] }), null); // 범위 밖
  assert.equal(parseCfg({ ...pct, rules: [{ ivs: ["15m"], lv: [] }] }), null);
  assert.equal(parseCfg({ ...pct, rules: [] }), null);
  assert.equal(parseCfg({ ...pct, rules: Array.from({ length: 7 }, (_, i) => ({ ivs: [["5m", "15m", "1h", "4h", "1d"][i % 5]], lv: [1 + i] })) }), null);
  assert.equal(parseCfg({ ...base, rules: [{ ivs: ["1h"], lv: [1.5] }] })!.rules[0].lv[0], 1.5); // 갭 점수 0.5~4
  assert.equal(parseCfg({ ...base, rules: [{ ivs: ["1h"], lv: [0.3] }] }), null);
});

test("단계 알림 문구: 단계와 기준, 단계마다 다른 태그", () => {
  const pt = (p: number) => ({ t: 0, z: 2, p, s: 80, h: 560 });
  const c = parseCfg({ ...base, unit: "pct", Ep: 1.5, Xp: 0.3, Sp: 4, ivs: ["15m"], rules: [{ ivs: ["1h"], lv: [1.5, 2, 2.5, 3] }] })!;
  const m = signalMessage({ side: "s", level: 2, k: 2 }, { z: -2.1, pts: [{ iv: "1h", p: pt(-2.1) }] }, c, c.rules[0]);
  assert.equal(m.title, "삼성이 하이닉스 대비 평소보다 비쌈 · 1시간봉 2% 넘음");
  assert.match(m.body, /평소 대비 -2\.10% \(기준 ±2% · 2\/4단계\) · SMSN 숏 · SKHX 롱/);
  assert.equal(m.url, "./?iv=1h&pair=sh");
  const n = signalMessage({ side: "s", level: 2.5, k: 3 }, { z: -2.6, pts: [{ iv: "1h", p: pt(-2.6) }] }, c, c.rules[0]);
  assert.notEqual(m.tag, n.tag);
});

test("알림 상태: 예전 'h'·'s'는 첫 줄 첫 단계로, 깨진 값은 빈 상태로", () => {
  const c = parseCfg({ ...base, unit: "pct", Ep: 1.5, Xp: 0.3, Sp: 4, ivs: ["15m"] })!;
  assert.deepEqual(readStates("h", c), { [ruleSig(c, c.rules[0])]: ["h", 1] });
  assert.deepEqual(readStates(null, c), {});
  assert.deepEqual(readStates("{bad", c), {});
  assert.deepEqual(readStates('{"x":["s",2]}', c), { x: ["s", 2] });
});
