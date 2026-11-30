import { test } from "node:test";
import assert from "node:assert/strict";
import { addressOf, floorSz, keyBytes, recoverL1, roundPx, signL1, wire } from "../src/sign.ts";
import { stripComments } from "../src/config.ts";

test("wire: 파이썬 SDK float_to_wire와 같은 모양", () => {
  assert.equal(wire(145.17), "145.17");
  assert.equal(wire(100), "100");
  assert.equal(wire(0.0821), "0.0821");
  assert.equal(wire(-0), "0");
  assert.equal(wire(1.5e-7), "0.00000015");
});

test("roundPx: 유효숫자 5자리, 소수 ≤ 6 − szDecimals", () => {
  assert.equal(roundPx(934.5678, 3), 934.57);
  assert.equal(roundPx(145.16789, 3), 145.17);
  assert.equal(roundPx(697.123456, 3), 697.12);
  assert.equal(roundPx(1234567.8, 3), 1234600);
  assert.equal(roundPx(0.123456789, 3), 0.123);
});

test("floorSz: 수량은 내림", () => {
  assert.equal(floorSz(0.0129999, 3), 0.012);
  assert.equal(floorSz(5.3, 3), 5.3); // 부동소수 오차로 5.299가 되지 않음
});

test("서명: 서명에서 되찾은 주소 = 키 주소, 메인넷/테스트넷 서명은 다름", () => {
  const key = keyBytes("0x0123456789012345678901234567890123456789012345678901234567890123");
  const me = addressOf(key);
  assert.equal(me, "0x14791697260e4c9a71f18484c9f997b308e59325");
  const action = { type: "order", orders: [{ a: 110022, b: false, p: "931.2", s: "0.013", r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na" };
  const sm = signL1(key, action, 1796060000000, true), st = signL1(key, action, 1796060000000, false);
  assert.equal(recoverL1(sm, action, 1796060000000, true), me);
  assert.notEqual(sm.r, st.r);
});

test("keyBytes: 형식이 틀리면 키를 보여 주지 않고 오류", () => {
  assert.throws(() => keyBytes("0xabc"), (e: Error) => !e.message.includes("abc"));
});

test("stripComments: 주석·끝 쉼표 제거, 문자열 안의 // 는 유지", () => {
  const o = JSON.parse(stripComments('{\n // 설명\n "a": "https://x", // 뒤 주석\n "b": [1,2,],\n}'));
  assert.deepEqual(o, { a: "https://x", b: [1, 2] });
});
