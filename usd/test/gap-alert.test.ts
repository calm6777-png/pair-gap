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
  const pt = (z: number) => ({ t: 0, z, s: 700, h: 840 });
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
