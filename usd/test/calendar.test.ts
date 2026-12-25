import { test } from "node:test";
import assert from "node:assert/strict";
import { pickEvents, translateTitle, type CalendarEvent } from "../src/worker/calendar.ts";
import { marketState } from "../src/lib/holidays.ts";

const NOW = Date.parse("2026-12-25T08:47:00+09:00");
const H = 3600_000;
const ev = (hours: number, title: string, actual = "", forecast = "", previous = ""): CalendarEvent => ({
  time: NOW + hours * H, country: "USD", countryKo: "미국", title, titleKo: null, impact: "High", forecast, previous, actual, surprise: null,
});

test("값이 나온 최근 발표 시각 3번과 앞으로의 일정만 남긴다", () => {
  const list = [ev(5, "next", "", "1"), ev(-90, "old", "1"), ev(-60, "c", "1"), ev(-30, "b", "1"), ev(-30, "b2", "", "", "2"), ev(-2.5, "a", "1")];
  assert.deepEqual(pickEvents(list, NOW).map((e) => e.title), ["c", "b", "b2", "a", "next"]);
});

test("발표 직후 값이 아직 없으면 2시간, 발언은 30분 동안 일정에 남긴다", () => {
  const list = [ev(-1, "waiting", "", "1"), ev(-3, "stale", "", "1"), ev(-0.25, "speech"), ev(-1, "old speech")];
  assert.deepEqual(pickEvents(list, NOW).map((e) => e.title), ["waiting", "speech"]);
});

test("같은 시각의 비슷한 지표를 서로 다른 이름으로 옮긴다", () => {
  assert.notEqual(translateTitle("Tokyo Consumer Price Index (YoY)"), translateTitle("Tokyo CPI ex Food, Energy (YoY)"));
  assert.equal(translateTitle("New Home Sales Change (MoM)"), "신규주택 판매(전월비)");
  assert.equal(translateTitle("Personal Consumption Expenditures - Price Index (MoM)"), "PCE 물가(전월비)");
});

test("장 상태는 주말·휴장일·시간대를 구분한다", () => {
  const at = (s: string) => marketState(Date.parse(`${s}+09:00`));
  assert.equal(at("2026-12-25T10:00:00"), "휴장 · 성탄절");
  assert.equal(at("2026-12-26T10:00:00"), "주말");
  assert.equal(at("2026-12-28T08:44:00"), "개장 전");
  assert.equal(at("2026-12-28T08:45:00"), "주간장 중");
  assert.equal(at("2026-12-28T15:45:00"), "주간장 마감");
});
