// 상태(data/state.json), 거래 기록(data/trades.csv), 실행 기록(data/trader.log), 알림(화면 + 휴대폰).
// data 폴더는 GitHub에 올라가지 않습니다. 비밀값은 어디에도 쓰지 않습니다.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Dir, PairId, Pos } from "../../usd/src/lib/trade.ts";
import { DATA, type Secrets } from "./config.ts";

/** 열린 포지션. 실제 주문이면 두 다리의 실제 체결 수량(부호: + 롱, − 숏)과 주문 번호를 함께 둡니다. */
export interface OpenPos extends Pos {
  mode: "paper" | "live";
  szLo?: number;
  szHi?: number;
  oids?: number[];
  test?: boolean; // npm run test-order 로 넣은 시험 주문
  oneLegWarned?: boolean;
}

export interface State {
  pos: OpenPos | null;
  lastExit: number | null;
  growth: Record<string, boolean> | null;
  agentWarnDay?: string; // API 지갑 만료 알림을 마지막으로 보낸 날(하루 한 번)
  blockWarned?: string; // 같은 경고를 반복하지 않도록
}

const STATE = join(DATA, "state.json");
const TRADES = join(DATA, "trades.csv");
const LOG = join(DATA, "trader.log");

export function loadState(): State {
  mkdirSync(DATA, { recursive: true });
  if (!existsSync(STATE)) return { pos: null, lastExit: null, growth: null };
  return JSON.parse(readFileSync(STATE, "utf8")) as State;
}

/** 중간에 꺼져도 파일이 깨지지 않게 임시 파일에 쓴 뒤 바꿉니다. */
export function saveState(s: State) {
  mkdirSync(DATA, { recursive: true });
  writeFileSync(STATE + ".tmp", JSON.stringify(s, null, 2));
  renameSync(STATE + ".tmp", STATE);
}

const kst = (t: number) => new Date(t + 9 * 3600e3).toISOString().replace("T", " ").slice(0, 19);
export const clock = (t = Date.now()) => kst(t).slice(11);

export interface TradeRow {
  mode: string;
  pair: PairId;
  dir: Dir;
  legUsd: number;
  tIn: number;
  vIn: number;
  loIn: number;
  hiIn: number;
  tOut: number;
  vOut: number | null;
  loOut: number | null;
  hiOut: number | null;
  fees: number;
  pnl: number | null;
  reason: string;
}

/** 거래 기록 한 줄(엑셀에서 열 수 있게 BOM 포함 CSV, 시각은 한국 시간) */
export function logTrade(r: TradeRow) {
  mkdirSync(DATA, { recursive: true });
  if (!existsSync(TRADES)) writeFileSync(TRADES, "﻿진입시각,청산시각,모드,쌍,방향,다리당$,진입%,청산%,lo진입가,hi진입가,lo청산가,hi청산가,수수료$,손익$,사유\n");
  const f = (v: number | null, d = 4) => (v == null ? "" : String(+v.toFixed(d)));
  appendFileSync(TRADES, [kst(r.tIn), kst(r.tOut), r.mode, r.pair, r.dir, r.legUsd, f(r.vIn, 3), f(r.vOut, 3), f(r.loIn), f(r.hiIn), f(r.loOut), f(r.hiOut), f(r.fees, 2), f(r.pnl, 2), `"${r.reason.replace(/"/g, "'")}"`].join(",") + "\n");
}

export function readTrades(n = 10): string[] {
  if (!existsSync(TRADES)) return [];
  return readFileSync(TRADES, "utf8").replace(/^﻿/, "").trim().split("\n").slice(1).slice(-n);
}

export function log(line: string) {
  mkdirSync(DATA, { recursive: true });
  appendFileSync(LOG, `${kst(Date.now())} ${line}\n`);
}

let secrets: Secrets = {};
export const setNotifySecrets = (s: Secrets) => (secrets = s);

/** 알림: 화면에 크게 찍고, 기록에 남기고, 설정돼 있으면 휴대폰(매매 알림 켠 기기)으로 보냅니다. */
export async function notify(title: string, body = "") {
  console.log(`\n🔔 ${clock()} ${title}${body ? "\n   " + body.replace(/\n/g, "\n   ") : ""}\n`);
  log(`알림 ${title} | ${body.replace(/\n/g, " / ")}`);
  if (!secrets.tradeToken || !secrets.workerUrl) return;
  try {
    const origin = new URL(secrets.workerUrl).origin;
    const res = await fetch(`${origin}/api/trade/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secrets.tradeToken}`, Origin: origin },
      body: JSON.stringify({ title: `[PC] ${title}`.slice(0, 200), body: body.slice(0, 1000) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) log(`휴대폰 알림 실패 HTTP ${res.status}`);
  } catch (e) {
    log(`휴대폰 알림 실패 ${e instanceof Error ? e.message : e}`);
  }
}
