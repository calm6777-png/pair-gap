import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { KRX_CLOSED } from "../src/lib/holidays.ts";

// 갭 화면은 빌드 없이 파일 하나로 두므로 휴장일 표를 따로 갖고 있습니다. 두 표가 어긋나지 않게 확인합니다.
test("갭 화면의 휴장일 표가 달러 화면과 같다", () => {
  const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const m = html.match(/const KRX_CLOSED=(\{[^}]*\});/);
  assert.ok(m);
  assert.deepEqual(JSON.parse(m[1]!), KRX_CLOSED);
});
