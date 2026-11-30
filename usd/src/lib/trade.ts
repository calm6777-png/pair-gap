// 갭 자동매매(지금은 모의 매매)의 판단 규칙. 서버(크론)와 테스트가 함께 씁니다.
// 신호 값은 '평소 대비 가격 차이 %'(gap.ts의 p)입니다. 갭 차트 화면의 기본 단위와 같습니다.

/** 화면의 ?pair= 값과 같은 종목 쌍 이름. lo는 비율의 분모, hi는 분자(값이 +면 hi가 비쌈). */
export const TRADE_PAIRS = {
  sh: { lo: "xyz:SMSN", hi: "xyz:SKHX", label: "삼성·하이닉스" },
  hm: { lo: "xyz:MU", hi: "xyz:SKHX", label: "하이닉스·마이크론" },
  sm: { lo: "xyz:MU", hi: "xyz:SMSN", label: "삼성·마이크론" },
} as const;
export type PairId = keyof typeof TRADE_PAIRS;
export const isPairId = (v: unknown): v is PairId => typeof v === "string" && Object.hasOwn(TRADE_PAIRS, v);

export type TradeIv = "5m" | "15m" | "1h" | "4h";
export const TRADE_IV_MS: Record<TradeIv, number> = { "5m": 300e3, "15m": 900e3, "1h": 3600e3, "4h": 14400e3 };

/** 'hs' = 높은 쪽(hi) 숏·낮은 쪽(lo) 롱(값이 +로 벌어졌을 때), 'sh' = 반대 */
export type Dir = "hs" | "sh";

export interface TradeCfg {
  mode: "off" | "paper"; // 실제 주문('live')은 다음 단계에서 추가
  pairs: PairId[]; // 지켜볼 쌍. 이 중 가장 많이 벌어진 쌍에 들어갑니다
  iv: TradeIv; // 신호를 계산할 캔들 간격
  W: number; // 평소 기준 길이(캔들 수)
  E: number; // 진입: 평소 대비 ±E% 이상 벌어지면
  X: number; // 청산: ±X% 안으로 돌아오면
  S: number; // 손절: ±S% 이상 더 벌어지면. 이미 이만큼 벌어진 쌍에는 새로 들어가지 않습니다
  N: number; // 다리당 금액($). 롱·숏 각각 이 금액
  cooldownMin: number; // 청산 뒤 이만큼(분)은 새로 들어가지 않음
  feeGrowth: number; // 그로스 모드 종목의 다리당 수수료(%)
  feeNormal: number; // 그로스 모드가 아닌 종목의 다리당 수수료(%)
  slip: number; // 모의 체결에서 시장가가 불리하게 밀린다고 보는 폭(%)
  pauseNoGrowth: boolean; // 쌍의 종목 중 하나라도 그로스 모드가 아니면 새 진입을 멈춤
}

export const DEFAULT_CFG: TradeCfg = {
  mode: "paper",
  pairs: ["sh", "hm", "sm"],
  iv: "15m",
  W: 96,
  E: 1.5,
  X: 0.3,
  S: 4,
  N: 5000,
  cooldownMin: 15,
  feeGrowth: 0.01,
  feeNormal: 0.09,
  slip: 0.03,
  pauseNoGrowth: true,
};

const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : d);

/** 화면이 보낸 값(또는 저장된 값)을 범위 안으로 맞춥니다. 모르는 값은 기본값으로. */
export function parseTradeCfg(v: unknown): TradeCfg {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const d = DEFAULT_CFG;
  const pairs = Array.isArray(o.pairs) ? [...new Set(o.pairs.filter(isPairId))] : d.pairs;
  const E = num(o.E, 0.1, 20, d.E);
  const X = Math.min(num(o.X, 0, 10, d.X), E * 0.9); // 청산 기준은 진입 기준보다 안쪽이어야 함
  const S = Math.max(num(o.S, 0.2, 50, d.S), E + 0.1); // 손절 기준은 진입 기준보다 바깥이어야 함
  return {
    mode: o.mode === "off" ? "off" : o.mode === "paper" ? "paper" : d.mode,
    pairs: pairs.length ? pairs : d.pairs,
    iv: typeof o.iv === "string" && Object.hasOwn(TRADE_IV_MS, o.iv) ? (o.iv as TradeIv) : d.iv,
    W: Math.round(num(o.W, 20, 1000, d.W)),
    E,
    X,
    S,
    N: num(o.N, 10, 10_000_000, d.N),
    cooldownMin: num(o.cooldownMin, 0, 1440, d.cooldownMin),
    feeGrowth: num(o.feeGrowth, 0, 1, d.feeGrowth),
    feeNormal: num(o.feeNormal, 0, 1, d.feeNormal),
    slip: num(o.slip, 0, 5, d.slip),
    pauseNoGrowth: typeof o.pauseNoGrowth === "boolean" ? o.pauseNoGrowth : d.pauseNoGrowth,
  };
}

/** 쌍의 지금 값: v = 평소 대비 가격 차이(%), lo·hi = 두 종목 마지막 가격 */
export interface Mark {
  t: number;
  v: number;
  lo: number;
  hi: number;
}

/** 열린 (모의) 포지션. 롱·숏 다리의 체결가와 수량을 그대로 둡니다. */
export interface Pos {
  pair: PairId;
  dir: Dir;
  N: number;
  t: number; // 진입 시각
  v: number; // 진입 때 값(%)
  lo: number; // lo 종목 체결가
  hi: number; // hi 종목 체결가
  fee: number; // 진입 때 낸 수수료($)
}

export type Decision =
  | { action: "hold"; why?: string }
  | { action: "enter"; pair: PairId; dir: Dir; mark: Mark }
  | { action: "exit"; reason: "target" | "stop"; mark: Mark };

/**
 * 1분마다 한 번 부릅니다. 포지션은 한 번에 하나만 듭니다.
 * - 들고 있으면: 그 쌍이 청산 기준 안으로 돌아오면 청산, 손절 기준을 넘으면 손절.
 * - 없으면: 진입 기준(±E) 이상·손절 기준(±S) 미만으로 벌어진 쌍 중 가장 많이 벌어진 쌍에 들어갑니다.
 *   blocked: 새 진입을 막을 쌍(그로스 모드가 꺼진 종목이 낀 쌍 등)과 이유.
 */
export function decide(cfg: TradeCfg, pos: Pos | null, marks: Partial<Record<PairId, Mark | null>>, now: number, lastExit: number | null, blocked: Partial<Record<PairId, string>> = {}): Decision {
  if (pos) {
    const m = marks[pos.pair];
    if (!m) return { action: "hold", why: "시세 없음" };
    const v = pos.dir === "hs" ? m.v : -m.v; // 내 포지션 쪽으로 벌어진 정도(+면 아직 벌어져 있음)
    if (v >= cfg.S) return { action: "exit", reason: "stop", mark: m };
    if (v <= cfg.X) return { action: "exit", reason: "target", mark: m };
    return { action: "hold" };
  }
  if (cfg.mode === "off") return { action: "hold", why: "꺼짐" };
  if (lastExit != null && now - lastExit < cfg.cooldownMin * 60e3) return { action: "hold", why: "재진입 대기" };
  let best: { pair: PairId; m: Mark } | null = null;
  for (const pair of cfg.pairs) {
    const m = marks[pair];
    if (!m || blocked[pair]) continue;
    const a = Math.abs(m.v);
    if (a < cfg.E || a >= cfg.S) continue;
    if (!best || a > Math.abs(best.m.v)) best = { pair, m };
  }
  if (!best) return { action: "hold" };
  return { action: "enter", pair: best.pair, dir: best.m.v > 0 ? "hs" : "sh", mark: best.m };
}

/** 롱 다리 종목과 숏 다리 종목 */
export const legs = (pos: { pair: PairId; dir: Dir }) => {
  const p = TRADE_PAIRS[pos.pair];
  return pos.dir === "hs" ? { long: p.lo, short: p.hi } : { long: p.hi, short: p.lo };
};

/** 모의 시장가 체결: 살 때는 slip%만큼 비싸게, 팔 때는 싸게 체결됐다고 봅니다. */
export const fill = (price: number, buy: boolean, slip: number) => price * (1 + ((buy ? 1 : -1) * slip) / 100);

/** 진입: 롱 다리는 사고 숏 다리는 팝니다(같은 금액 N). fees: 종목별 다리당 수수료(%) */
export function openPos(cfg: TradeCfg, pair: PairId, dir: Dir, m: Mark, feeOf: (coin: string) => number): Pos {
  const longLo = dir === "hs"; // hs면 lo 종목이 롱
  const lo = fill(m.lo, longLo, cfg.slip), hi = fill(m.hi, !longLo, cfg.slip);
  const p = TRADE_PAIRS[pair];
  const fee = (cfg.N * (feeOf(p.lo) + feeOf(p.hi))) / 100;
  return { pair, dir, N: cfg.N, t: m.t, v: m.v, lo, hi, fee };
}

/** 지금 가격(lo1·hi1)에 청산하면 남는 손익. 진입·청산 수수료와 슬리피지를 뺀 값($) */
export function closePnl(pos: Pos, lo1: number, hi1: number, slip: number, feeOf: (coin: string) => number) {
  const longLo = pos.dir === "hs";
  const loOut = fill(lo1, !longLo, slip), hiOut = fill(hi1, longLo, slip); // 롱은 팔고 숏은 되삼
  const qLo = pos.N / pos.lo, qHi = pos.N / pos.hi;
  const gross = longLo ? qLo * (loOut - pos.lo) + qHi * (pos.hi - hiOut) : qHi * (hiOut - pos.hi) + qLo * (pos.lo - loOut);
  const p = TRADE_PAIRS[pos.pair];
  const feeOut = (qLo * loOut * feeOf(p.lo) + qHi * hiOut * feeOf(p.hi)) / 100;
  return { pnl: gross - pos.fee - feeOut, fees: pos.fee + feeOut, lo: loOut, hi: hiOut };
}
