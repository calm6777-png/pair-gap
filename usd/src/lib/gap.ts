// 삼성·하이닉스 갭 점수와 알림 규칙. 갭 차트 화면(../index.html의 compute())과 같은 계산입니다.

export interface Bar {
  t: number; // 캔들 시작 시각(ms)
  c: number; // 종가
}

export interface GapPoint {
  t: number;
  z: number; // 갭 점수: 최근 W개 캔들의 log(하이닉스/삼성) 대비 표준점수. +면 하이닉스가 비쌈
  p: number; // 평소 대비 가격 차이(%): (log(하이닉스/삼성) - 최근 W개 평균) × 100. 같은 금액 페어 손익과 같은 단위
  s: number; // 삼성 종가
  h: number; // 하이닉스 종가
}

/** 두 종목 캔들을 같은 시각끼리 맞춘 뒤 마지막 캔들(만들어지는 중인 캔들 포함)의 갭 점수. 캔들이 W개보다 적으면 null. */
export function latestGapZ(sam: Bar[], hyn: Bar[], W: number): GapPoint | null {
  const hc = new Map(hyn.map((b) => [b.t, b.c]));
  const rows = sam.filter((b) => hc.has(b.t)).sort((a, b) => a.t - b.t);
  if (rows.length < W || W < 2) return null;
  const lr = rows.slice(-W).map((b) => Math.log(hc.get(b.t)! / b.c));
  let m = 0;
  for (const v of lr) m += v;
  m /= W;
  let sd = 0;
  for (const v of lr) sd += (v - m) ** 2;
  sd = Math.sqrt(sd / (W - 1));
  const last = rows[rows.length - 1];
  return { t: last.t, s: last.c, h: hc.get(last.t)!, z: sd > 0 ? (lr[W - 1] - m) / sd : 0, p: (lr[W - 1] - m) * 100 };
}

/**
 * 여러 간격(예: 15분봉·1시간봉)이 같은 쪽으로 함께 벗어난 정도: 가장 덜 벗어난 값. 방향이 하나라도 다르면 0.
 * 이 값이 ±E를 넘는다는 것은 모든 간격이 ±E를 넘었다는 뜻이라, nextAlert에 그대로 넣어 '동시' 알림을 판단합니다.
 */
export function agreeZ(zs: number[]): number {
  if (zs.length && zs.every((z) => z > 0)) return Math.min(...zs);
  if (zs.length && zs.every((z) => z < 0)) return Math.max(...zs);
  return 0;
}

export type Side = "h" | "s" | null; // 마지막으로 알린 쪽: h = 하이닉스 비쌈, s = 삼성 비쌈

/**
 * 갭 점수가 ±E를 넘으면 그쪽을 한 번 알리고, 평소 수준(±X 안)으로 돌아와야 같은 쪽을 다시 알립니다.
 * 기준선 근처에서 오르내릴 때 알림이 쏟아지지 않게 하려는 것입니다. 반대쪽으로 넘어가면 바로 알립니다.
 * gap: 재알림 기준과 알림 기준 사이에 둘 최소 간격(갭 점수는 0.5, 가격 차이 %는 알림 기준의 1/4).
 */
export function nextAlert(side: Side, z: number, E: number, X: number, gap = 0.5): { side: Side; alert: Side } {
  const x = Math.max(0, Math.min(X, E - gap)); // 청산 기준이 진입 기준에 너무 가까우면 매번 다시 알리게 되므로 간격을 둠
  let s = side;
  if (s === "h" && z <= x) s = null;
  if (s === "s" && z >= -x) s = null;
  if (!s) {
    if (z >= E) return { side: "h", alert: "h" };
    if (z <= -E) return { side: "s", alert: "s" };
  }
  return { side: s, alert: null };
}

/** 단계 알림 상태: 마지막으로 알린 쪽(s)과 그쪽으로 몇 번째 단계까지 알렸는지(k, 1부터) */
export interface Ladder {
  s: Side;
  k: number;
}

/**
 * 단계 알림. 기준을 여러 개(예: 1.5·2·2.5·3%) 두고, 같은 쪽으로 새 단계를 넘을 때마다 한 번씩 알립니다.
 * 한 번에 여러 단계를 건너뛰면 가장 높은 단계 하나만 알립니다.
 * 바로 아래 단계 밑으로 내려오면 그 위 단계를 다시 알릴 수 있고(예: 2%를 알린 뒤 1.5% 밑으로 내려왔다가 다시 2%),
 * 재알림 기준(±X) 안으로 돌아오면 처음부터 다시 셉니다. 반대쪽으로 넘어가면 바로 그쪽 단계를 알립니다.
 * lv: 0보다 큰 기준들(작은 것부터). gap은 nextAlert와 같은 뜻(첫 단계와 재알림 기준 사이 최소 간격).
 */
export function nextLadder(st: Ladder, z: number, lv: number[], X: number, gap = 0.5): { st: Ladder; alert: { side: "h" | "s"; level: number; k: number } | null } {
  const x = Math.max(0, Math.min(X, lv[0] - gap));
  let { s, k } = st;
  if ((s === "h" && z <= x) || (s === "s" && z >= -x) || !s) (s = null), (k = 0);
  const side: "h" | "s" = s ?? (z >= 0 ? "h" : "s");
  const a = side === "h" ? z : -z;
  while (k > 1 && a < lv[k - 2]) k--; // 아래 단계 밑으로 내려오면 그 위 단계를 다시 알릴 수 있게
  const c = lv.filter((v) => a >= v).length;
  if (c > k) return { st: { s: side, k: c }, alert: { side, level: lv[c - 1], k: c } };
  return { st: { s, k }, alert: null };
}
