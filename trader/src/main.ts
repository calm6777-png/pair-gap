// 실행: npm start(계속 돌기) · npm run status(지금 상태) · npm run test-order(아주 작은 실제 주문 한 번) · npm run check-sign(서명 확인, 돈 안 씀)
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { TRADE_PAIRS, isPairId, type PairId } from "../../usd/src/lib/trade.ts";
import { loadConfig, loadSecrets } from "./config.ts";
import { Engine, NAMES, pct, usd } from "./engine.ts";
import { account } from "./hl.ts";
import { clock, loadState, log, notify, readTrades, saveState, setNotifySecrets } from "./store.ts";

const cmd = process.argv[2] ?? "run";
const sec = loadSecrets();
setNotifySecrets(sec);
let cfg = loadConfig();
const eng = new Engine(cfg, sec);
const st = loadState();

const modeName = { off: "꺼짐(감시만)", paper: "모의 매매", live: "실제 주문" } as const;

async function ask(q: string) {
  const rl = createInterface({ input: stdin, output: stdout });
  const a = await rl.question(q);
  rl.close();
  return a.trim().toLowerCase();
}

async function status() {
  await eng.refreshAssets(st, true);
  console.log(`\n■ 설정  ${modeName[cfg.mode]} · 쌍 ${cfg.trade.pairs.join(",")} · ${cfg.trade.iv} 최근 ${cfg.trade.W}개 · 진입 ±${cfg.trade.E}% · 청산알림 ±${cfg.trade.X}% · 다리당 $${cfg.trade.N} · ${cfg.leverage}배 · 슬리피지 한도 ${cfg.maxSlipPct}%`);
  console.log("■ 종목(실제 API)");
  for (const c of Object.keys(NAMES)) {
    const a = eng.assets!.get(c);
    if (a) console.log(`  ${NAMES[c].padEnd(5)} ${c.padEnd(9)} 자산번호 ${a.asset} · ${a.isolatedOnly ? "격리 전용" : "교차 가능"} → ${eng.isCross(a) ? "교차" : "격리"} · 최대 ${a.maxLeverage}배 · 수량 소수 ${a.szDecimals}자리 · 그로스 ${a.growth ? "켜짐" : "꺼짐"} · 지금 ${a.mid}`);
  }
  console.log(`■ 키  API 지갑 ${eng.trader ? eng.trader.agent : "없음(.env HL_AGENT_KEY)"} · 계정 ${sec.account ?? "없음(.env HL_ACCOUNT)"} · 휴대폰 알림 ${sec.tradeToken ? "켜짐" : "꺼짐"}`);
  if (eng.liveReady) {
    const ag = await eng.checkAgent(st, true);
    console.log(ag?.found ? `  API 지갑 '${ag.name}' 만료 ${new Date(ag.validUntil + 9 * 3600e3).toISOString().slice(0, 10)} (${Math.floor(ag.days)}일 남음)` : "  ⚠ 이 API 지갑이 계정 승인 목록에 없어요");
    const acc = await account(sec.account!);
    console.log(`■ xyz 계정  가치 $${acc.value.toFixed(2)} · 쓸 수 있는 돈 $${acc.withdrawable.toFixed(2)} · 증거금 사용 $${acc.used.toFixed(2)}`);
    for (const [c, p] of acc.pos) console.log(`  ${NAMES[c] ?? c} ${p.szi > 0 ? "롱" : "숏"} ${Math.abs(p.szi)} @ ${p.entryPx} · 미실현 ${usd(p.upnl)}${p.lev ? ` · ${p.lev}` : ""}`);
  }
  const m = await eng.marks(["sh", "hm", "sm"]);
  console.log(`■ 지금  ${(["sh", "hm", "sm"] as PairId[]).map((p) => `${TRADE_PAIRS[p].label} ${m[p] ? pct(m[p]!.v) : "–"}`).join(" · ")}`);
  console.log(`■ 포지션  ${st.pos ? `${st.pos.mode === "live" ? "실제" : "모의"}${st.pos.test ? "(시험)" : ""} ${TRADE_PAIRS[st.pos.pair].label} 진입 ${pct(st.pos.v)} · lo ${st.pos.lo} / hi ${st.pos.hi}` : "없음"}${st.lastExit ? ` · 마지막 청산 ${clock(st.lastExit)}` : ""}`);
  const tr = readTrades(5);
  if (tr.length) console.log("■ 최근 거래(data/trades.csv)\n  " + tr.join("\n  "));
  saveState(st);
}

async function testOrder() {
  if (!eng.liveReady) return console.log("❌ .env에 HL_AGENT_KEY와 HL_ACCOUNT를 먼저 넣어 주세요.");
  if (st.pos) return console.log("❌ 이미 열린 포지션이 있어요. 정리된 뒤에 시험하세요.");
  await eng.refreshAssets(st, true);
  const ag = await eng.checkAgent(st, true);
  if (!ag?.found) return console.log("❌ 이 API 지갑이 계정에 승인돼 있지 않아요. 하이퍼리퀴드 앱 → More → API 를 확인하세요.");
  const want = process.argv[3];
  const pairs = isPairId(want) ? [want] : cfg.trade.pairs;
  const m = await eng.marks(pairs);
  const pick = pairs.filter((p) => m[p]).sort((a, b) => Math.abs(m[b]!.v) - Math.abs(m[a]!.v))[0];
  if (!pick) return console.log("❌ 시세를 받지 못했어요.");
  const mk = m[pick]!, dir = mk.v > 0 ? "hs" : "sh";
  const { lo, hi } = TRADE_PAIRS[pick];
  const [L, S] = dir === "hs" ? [lo, hi] : [hi, lo];
  const N = cfg.testOrderUsd;
  console.log(`\n실제 시험 주문: ${TRADE_PAIRS[pick].label}(지금 ${pct(mk.v)}) · ${NAMES[S]} 숏 $${N} + ${NAMES[L]} 롱 $${N}`);
  console.log(`  시장가(IOC, 슬리피지 한도 ${cfg.maxSlipPct}%) · ${cfg.leverage}배 · ${[lo, hi].map((c) => `${NAMES[c]} ${eng.isCross(eng.asset(c)) ? "교차" : "격리"}`).join(", ")}`);
  console.log("  체결되면 기록하고 알립니다. 청산은 하이퍼리퀴드 앱에서 직접 하세요 — npm start 가 돌고 있으면 청산을 감지해 기록합니다.");
  if ((await ask("진행하려면 yes 를 입력하세요: ")) !== "yes") return console.log("취소했어요.");
  const err = await eng.enterLive(st, pick, dir, mk, N, true);
  saveState(st);
  console.log(err ? `결과: ${err}` : "✅ 두 다리 모두 체결. 위 알림의 체결가·수량을 앱과 비교해 보세요. data/state.json 에 포지션이 기록됐어요.");
}

/** 서명 확인: 버리는 임시 키로 테스트넷에 주문을 보내, 서버가 알아본 서명자 주소가 우리 주소와 같은지 봅니다(계정이 없어 주문은 안 됨). */
async function checkSign() {
  const { secp256k1 } = await import("@noble/curves/secp256k1");
  const { Trader } = await import("./hl.ts");
  const key = "0x" + Buffer.from(secp256k1.utils.randomPrivateKey()).toString("hex");
  const t = new Trader(key, false);
  const fake = { name: "BTC", asset: 0, szDecimals: 5, maxLeverage: 40, isolatedOnly: false, growth: false, mid: 1000 };
  const [r] = await t.marketOrders([{ a: fake, buy: true, sz: 0.001, ref: 1000, slipPct: 0 }]);
  const msg = r.ok ? "" : r.error;
  console.log(`임시 주소 ${t.agent}\n서버 응답 ${msg}`);
  console.log(msg.toLowerCase().includes(t.agent) ? "✅ 서명 정상(서버가 같은 주소로 알아봄)" : "❌ 서명 확인 실패");
}

async function run() {
  console.log(`\n=== 갭 자동매매 (${modeName[cfg.mode]}) ===`);
  console.log(`쌍 ${cfg.trade.pairs.join(",")} · ${cfg.trade.iv} · 진입 ±${cfg.trade.E}% · 다리당 $${cfg.trade.N} · ${cfg.checkEverySec}초마다 · 설정은 config.jsonc (고치면 바로 적용)`);
  if (cfg.mode === "live") console.log(eng.liveReady ? `실제 주문 켜짐 · API 지갑 ${eng.trader!.agent}` : "⚠ live 모드인데 .env에 키가 없어 진입하지 않습니다.");
  console.log("키: q = 끝내기, s = 상태 보기, c = 모의 포지션 청산\n");
  log(`시작 mode=${cfg.mode}`);
  let errors = 0, busy = false, stop = false;

  const loop = async () => {
    if (busy || stop) return;
    busy = true;
    try {
      try {
        const next = loadConfig();
        if (JSON.stringify(next) !== JSON.stringify(cfg)) {
          if (next.mode !== cfg.mode) await notify(`모드 변경: ${modeName[cfg.mode]} → ${modeName[next.mode]}`);
          cfg = next;
          eng.cfg = next;
          console.log(`${clock()} 설정을 다시 읽었어요.`);
        }
      } catch (e) {
        console.log(`${clock()} ⚠ config.jsonc 형식 오류 — 이전 설정으로 계속: ${e instanceof Error ? e.message : e}`);
      }
      const line = await eng.tick(st);
      saveState(st);
      console.log(`${clock()} ${line}`);
      errors = 0;
    } catch (e) {
      errors++;
      const msg = e instanceof Error ? e.message : String(e);
      console.log(`${clock()} ⚠ ${msg}`);
      log(`오류 ${msg}`);
      if (errors === 5) await notify("자동매매 확인이 계속 실패해요", msg);
      saveState(st);
    } finally {
      busy = false;
    }
  };
  await loop();
  const timer = () => setTimeout(async () => (await loop(), !stop && timer()), cfg.checkEverySec * 1000);
  timer();

  if (stdin.isTTY) {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", async (b) => {
      const k = b.toString();
      if (k === "q" || k === "\u0003") {
        stop = true;
        log("끝냄");
        console.log("끝냈어요. 열린 포지션은 그대로 있고, 다시 켜면 이어서 감시합니다.");
        process.exit(0);
      }
      if (k === "s" && !busy) (busy = true), await status().catch((e) => console.log(e.message)), (busy = false);
      if (k === "c" && !busy) {
        busy = true;
        console.log((await eng.closePaper(st)) ?? "모의 포지션을 청산했어요.");
        saveState(st);
        busy = false;
      }
    });
  }
}

const main = { run, status, "test-order": testOrder, "check-sign": checkSign }[cmd];
if (!main) console.log("명령: npm start | npm run status | npm run test-order [sh|hm|sm] | npm run check-sign");
else
  await main().catch((e) => {
    console.error("❌", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });

