// 하이퍼리퀴드 API: 읽기(info)와 주문(exchange). xyz(HIP-3) 시장의 자산 번호·마진 방식·레버리지 한도는 실제 API에서 읽습니다.
import { addressOf, floorSz, keyBytes, roundPx, signL1, wire } from "./sign.ts";

const API = "https://api.hyperliquid.xyz";
export const DEX = "xyz";

export async function info<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${API}/info`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`info ${body.type} HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** 종목 정보. asset = 100000 + dex 번호 × 10000 + 종목 순서(HIP-3 자산 번호 규칙) */
export interface Asset {
  name: string; // "xyz:MU"
  asset: number;
  szDecimals: number;
  maxLeverage: number;
  isolatedOnly: boolean; // onlyIsolated 또는 marginMode noCross/strictIsolated
  growth: boolean;
  mid: number | null;
}

export async function loadAssets(): Promise<Map<string, Asset>> {
  const dexs = await info<({ name: string } | null)[]>({ type: "perpDexs" });
  const di = dexs.findIndex((d) => d?.name === DEX);
  if (di < 1) throw new Error("xyz 시장을 찾지 못했어요.");
  const [meta, ctxs] = await info<[{ universe: { name: string; szDecimals: number; maxLeverage: number; onlyIsolated?: boolean; marginMode?: string; growthMode?: string; isDelisted?: boolean }[] }, { midPx?: string | null; markPx?: string }[]]>({ type: "metaAndAssetCtxs", dex: DEX });
  const out = new Map<string, Asset>();
  meta.universe.forEach((u, i) => {
    if (u.isDelisted) return;
    const name = u.name.includes(":") ? u.name : `${DEX}:${u.name}`;
    const mid = Number(ctxs[i]?.midPx ?? ctxs[i]?.markPx);
    out.set(name, {
      name,
      asset: 100000 + di * 10000 + i,
      szDecimals: u.szDecimals,
      maxLeverage: u.maxLeverage,
      isolatedOnly: !!u.onlyIsolated || u.marginMode === "noCross" || u.marginMode === "strictIsolated",
      growth: u.growthMode === "enabled",
      mid: Number.isFinite(mid) && mid > 0 ? mid : null,
    });
  });
  return out;
}

export async function mids(): Promise<Record<string, number>> {
  const m = await info<Record<string, string>>({ type: "allMids", dex: DEX });
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k.includes(":") ? k : `${DEX}:${k}`, Number(v)]));
}

export interface Bar {
  t: number;
  c: number;
}
const IV_MS = { "5m": 300e3, "15m": 900e3, "1h": 3600e3, "4h": 14400e3 } as const;
export async function candles(coin: string, iv: keyof typeof IV_MS, count: number): Promise<Bar[]> {
  const end = Date.now();
  const data = await info<{ t: number; c: string }[]>({ type: "candleSnapshot", req: { coin, interval: iv, startTime: end - count * IV_MS[iv], endTime: end } });
  if (!Array.isArray(data) || !data.length) throw new Error(`${coin} 캔들 없음`);
  return data.map((k) => ({ t: k.t, c: +k.c }));
}

/** xyz 시장의 내 포지션(종목 → 부호 있는 수량)과 잔고 */
export async function account(user: string) {
  const s = await info<{
    marginSummary: { accountValue: string; totalMarginUsed: string };
    withdrawable: string;
    assetPositions: { position: { coin: string; szi: string; entryPx: string; unrealizedPnl: string; leverage?: { type: string; value: number } } }[];
  }>({ type: "clearinghouseState", user, dex: DEX });
  const pos = new Map<string, { szi: number; entryPx: number; upnl: number; lev?: string }>();
  for (const { position: p } of s.assetPositions) {
    const coin = p.coin.includes(":") ? p.coin : `${DEX}:${p.coin}`;
    pos.set(coin, { szi: +p.szi, entryPx: +p.entryPx, upnl: +p.unrealizedPnl, lev: p.leverage ? `${p.leverage.type === "isolated" ? "격리" : "교차"} ${p.leverage.value}배` : undefined });
  }
  return { value: +s.marginSummary.accountValue, used: +s.marginSummary.totalMarginUsed, withdrawable: +s.withdrawable, pos };
}

export interface Fill {
  coin: string;
  px: string;
  sz: string;
  side: string;
  time: number;
  dir: string;
  closedPnl: string;
  fee: string;
  oid: number;
}
export async function fillsSince(user: string, startTime: number): Promise<Fill[]> {
  const f = await info<Fill[]>({ type: "userFillsByTime", user, startTime, aggregateByTime: false });
  return f.map((x) => ({ ...x, coin: x.coin.includes(":") ? x.coin : `${DEX}:${x.coin}` }));
}

/** 계정에 승인된 API 지갑들 */
export const agents = (user: string) => info<{ name: string; address: string; validUntil: number }[]>({ type: "extraAgents", user });

// ───────── 주문 ─────────

export type OrderResult = { ok: true; sz: number; px: number; oid: number } | { ok: false; error: string };

export class Trader {
  private key: Uint8Array;
  readonly agent: string;
  private lastNonce = 0;
  private mainnet: boolean;
  constructor(agentKey: string, mainnet = true) {
    this.mainnet = mainnet;
    this.key = keyBytes(agentKey);
    this.agent = addressOf(this.key);
  }

  private nonce() {
    this.lastNonce = Math.max(Date.now(), this.lastNonce + 1);
    return this.lastNonce;
  }

  private async exchange(action: Record<string, unknown>) {
    const nonce = this.nonce();
    const signature = signL1(this.key, action, nonce, this.mainnet);
    const res = await fetch(`${this.mainnet ? API : "https://api.hyperliquid-testnet.xyz"}/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, nonce, signature, vaultAddress: null }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let j: { status: string; response: unknown };
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error(`exchange HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (j.status !== "ok") throw new Error(typeof j.response === "string" ? j.response : JSON.stringify(j.response).slice(0, 300));
    return j.response as { type: string; data?: { statuses: unknown[] } };
  }

  /** 레버리지와 마진 방식 맞추기(포지션이 없을 때) */
  async setLeverage(a: Asset, leverage: number, isCross: boolean) {
    await this.exchange({ type: "updateLeverage", asset: a.asset, isCross, leverage: Math.min(leverage, a.maxLeverage) });
  }

  /**
   * 시장가 주문 여러 개를 한 번에(같은 요청) 넣습니다. IOC 지정가 = 지금가 ± 슬리피지 한도라, 한도보다 나쁜 가격에는 체결되지 않습니다.
   * 결과는 넣은 순서대로.
   */
  async marketOrders(orders: { a: Asset; buy: boolean; sz: number; ref: number; slipPct: number; reduceOnly?: boolean }[]): Promise<OrderResult[]> {
    const wires = orders.map((o) => ({
      a: o.a.asset,
      b: o.buy,
      p: wire(roundPx(o.ref * (1 + ((o.buy ? 1 : -1) * o.slipPct) / 100), o.a.szDecimals)),
      s: wire(floorSz(o.sz, o.a.szDecimals)),
      r: !!o.reduceOnly,
      t: { limit: { tif: "Ioc" } },
    }));
    let resp;
    try {
      resp = await this.exchange({ type: "order", orders: wires, grouping: "na" });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return orders.map(() => ({ ok: false, error }));
    }
    const st = resp.data?.statuses ?? [];
    return orders.map((_, i) => {
      const s = st[i] as { filled?: { totalSz: string; avgPx: string; oid: number }; error?: string; resting?: unknown } | undefined;
      if (s?.filled && +s.filled.totalSz > 0) return { ok: true, sz: +s.filled.totalSz, px: +s.filled.avgPx, oid: s.filled.oid };
      return { ok: false, error: s?.error ?? (s?.resting ? "체결되지 않고 남음" : "응답 없음") };
    });
  }
}
