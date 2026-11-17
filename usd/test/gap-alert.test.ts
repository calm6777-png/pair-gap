import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCfg, ruleName } from "../src/worker/gap-alert.ts";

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
