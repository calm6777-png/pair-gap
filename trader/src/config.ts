// 설정(config.jsonc)과 비밀값(.env) 읽기. 비밀값은 이 모듈 밖으로 꼭 필요한 곳에만 넘기고 출력하지 않습니다.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseTradeCfg, type TradeCfg } from "../../usd/src/lib/trade.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DATA = process.env.TRADER_DATA ?? join(ROOT, "data"); // 테스트는 임시 폴더를 씀

/** // 주석을 지운 JSON. 문자열 안의 // 는 그대로 둡니다. */
export function stripComments(s: string): string {
  let out = "", inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += s[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') (inStr = true), (out += c);
    else if (c === "/" && s[i + 1] === "/") while (i < s.length && s[i] !== "\n") i++, (out += s[i] === "\n" ? "\n" : "");
    else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1"); // 끝에 남은 쉼표 허용
}

export type Mode = "off" | "paper" | "live";

export interface Config {
  mode: Mode;
  trade: TradeCfg; // 판단 규칙(usd/src/lib/trade.ts)에 넘기는 값. 서버 모의 매매와 같은 규칙
  leverage: number;
  margin: "auto" | "isolated" | "cross";
  maxSlipPct: number;
  checkEverySec: number;
  testOrderUsd: number;
  agentWarnDays: number;
}

const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : d);

export function loadConfig(): Config {
  const raw = JSON.parse(stripComments(readFileSync(join(ROOT, "config.jsonc"), "utf8"))) as Record<string, unknown>;
  const mode: Mode = raw.mode === "live" ? "live" : raw.mode === "off" ? "off" : "paper";
  const trade = parseTradeCfg({
    mode: mode === "off" ? "off" : "paper", // 판단 규칙은 '진입 여부'만 봅니다. 실제 주문 여부는 여기 mode로 정함
    pairs: raw.pairs,
    iv: raw.interval,
    W: raw.window,
    E: raw.entryPct,
    X: raw.exitAlertPct,
    N: raw.legUsd,
    cooldownMin: raw.cooldownMin,
    feeGrowth: raw.paperFeeGrowthPct,
    feeNormal: raw.paperFeeNormalPct,
    slip: raw.paperSlipPct,
    pauseNoGrowth: raw.pauseNoGrowth,
  });
  return {
    mode,
    trade,
    leverage: Math.round(num(raw.leverage, 1, 10, 2)),
    margin: raw.margin === "isolated" || raw.margin === "cross" ? raw.margin : "auto",
    maxSlipPct: num(raw.maxSlipPct, 0.01, 5, 0.3),
    checkEverySec: num(raw.checkEverySec, 10, 3600, 30),
    testOrderUsd: num(raw.testOrderUsd, 10, 1000, 12),
    agentWarnDays: num(raw.agentWarnDays, 1, 90, 14),
  };
}

export interface Secrets {
  agentKey?: string;
  account?: string;
  tradeToken?: string;
  workerUrl?: string;
}

/** .env 읽기(KEY=값 한 줄씩). 없으면 빈 값. */
export function loadSecrets(): Secrets {
  const f = join(ROOT, ".env");
  const env: Record<string, string> = {};
  if (existsSync(f))
    for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (m && m[2]) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  const account = env.HL_ACCOUNT?.toLowerCase();
  return {
    agentKey: env.HL_AGENT_KEY || undefined,
    account: account && /^0x[0-9a-f]{40}$/.test(account) ? account : undefined,
    tradeToken: env.TRADE_TOKEN || undefined,
    workerUrl: env.WORKER_URL || undefined,
  };
}
