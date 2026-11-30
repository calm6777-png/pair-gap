// 매매 엔진: 확인 한 번(tick)마다 시세 → 판단 → (모의/실제) 진입, 들고 있는 포지션 감시, API 지갑 만료 확인.
// 판단 규칙은 서버 모의 매매와 같은 usd/src/lib/trade.ts 를 그대로 씁니다. 진입만 자동이고 청산은 사용자가 직접 합니다.
import { latestGapZ } from "../../usd/src/lib/gap.ts";
import { TRADE_IV_MS, TRADE_PAIRS, closePnl, decide, legs, openPos, type Dir, type Mark, type PairId } from "../../usd/src/lib/trade.ts";
import type { Config, Secrets } from "./config.ts";
import { account, agents, candles, fillsSince, loadAssets, mids, Trader, type Asset } from "./hl.ts";
import { log, logTrade, notify, type OpenPos, type State } from "./store.ts";

export const NAMES: Record<string, string> = { "xyz:SMSN": "삼성", "xyz:SKHX": "하이닉스", "xyz:MU": "마이크론" };
const nm = (c: string) => NAMES[c] ?? c;
export const pct = (v: number) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(2) + "%";
export const usd = (v: number) => (v >= 0 ? "+" : "−") + "$" + Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 2 });
const sideText = (p: { pair: PairId; dir: Dir }) => {
  const l = legs(p);
  return `${nm(l.short)} 숏 · ${nm(l.long)} 롱`;
};

const HOUR = 3600e3;

export class Engine {
  assets: Map<string, Asset> | null = null;
  private assetsAt = 0;
  private agentAt = 0;
  readonly trader: Trader | null;

  cfg: Config;
  sec: Secrets;
  constructor(cfg: Config, sec: Secrets) {
    this.cfg = cfg;
    this.sec = sec;
    this.trader = sec.agentKey ? new Trader(sec.agentKey) : null;
  }

  get liveReady() {
    return !!(this.trader && this.sec.account);
  }

  /** 종목 정보(자산 번호·마진 방식·레버리지 한도·그로스 모드): 한 시간마다. 그로스 모드가 바뀌면 알림 */
  async refreshAssets(st: State, force = false) {
    if (!force && this.assets && Date.now() - this.assetsAt < HOUR) return;
    this.assets = await loadAssets();
    this.assetsAt = Date.now();
    const on: Record<string, boolean> = {};
    for (const c of Object.keys(NAMES)) {
      const a = this.assets.get(c);
      if (a) on[c] = a.growth;
    }
    const changed = st.growth ? Object.keys(on).filter((c) => c in st.growth! && st.growth![c] !== on[c]) : [];
    st.growth = on;
    if (changed.length)
      await notify(
        `그로스 모드 변경: ${changed.map((c) => `${nm(c)} ${on[c] ? "켜짐" : "꺼짐"}`).join(", ")}`,
        changed.some((c) => !on[c]) ? `수수료가 크게 오를 수 있어요.${this.cfg.trade.pauseNoGrowth ? " 그 종목이 낀 쌍은 새로 진입하지 않아요." : ""}` : "수수료 할인이 다시 적용돼요.",
      );
  }

  asset(coin: string): Asset {
    const a = this.assets?.get(coin);
    if (!a) throw new Error(`${coin} 종목 정보를 찾지 못했어요.`);
    return a;
  }

  /** 이 종목에 쓸 마진 방식: 격리 전용 종목은 늘 격리 */
  isCross(a: Asset) {
    return this.cfg.margin !== "isolated" && !a.isolatedOnly;
  }

  /** API 지갑 만료: 한 시간마다 확인, 만료 N일 전부터 하루 한 번 알림 */
  async checkAgent(st: State, force = false) {
    if (!this.trader || !this.sec.account) return null;
    if (!force && Date.now() - this.agentAt < HOUR) return null;
    this.agentAt = Date.now();
    const list = await agents(this.sec.account);
    const me = list.find((a) => a.address.toLowerCase() === this.trader!.agent);
    const today = new Date(Date.now() + 9 * HOUR).toISOString().slice(0, 10); // 한국 날짜
    if (!me) {
      if (st.agentWarnDay !== today) {
        st.agentWarnDay = today;
        await notify("API 지갑을 계정에서 찾지 못했어요", `만료됐거나 HL_ACCOUNT·HL_AGENT_KEY가 서로 맞지 않아요. 지갑 주소 ${this.trader.agent}`);
      }
      return { found: false as const };
    }
    const days = (me.validUntil - Date.now()) / 86400e3;
    if (days <= this.cfg.agentWarnDays && st.agentWarnDay !== today) {
      st.agentWarnDay = today;
      await notify(`API 지갑 만료 ${Math.max(0, Math.ceil(days))}일 전`, `'${me.name}' 지갑이 ${new Date(me.validUntil + 9 * HOUR).toISOString().slice(0, 10)}에 만료돼요. 하이퍼리퀴드 앱 → More → API에서 새로 만들어 .env의 HL_AGENT_KEY를 바꿔 주세요.`);
    }
    return { found: true as const, name: me.name, validUntil: me.validUntil, days };
  }

  /** 세 쌍의 지금 값(평소 대비 %). 종목마다 캔들을 한 번만 받습니다. 거래가 멈춘(오래된) 캔들이면 그 쌍은 뺍니다. */
  async marks(pairs: PairId[]): Promise<Partial<Record<PairId, Mark | null>>> {
    const t = this.cfg.trade;
    const count = t.W + Math.max(10, 86400e3 / TRADE_IV_MS[t.iv]);
    const need = [...new Set(pairs.flatMap((p) => [TRADE_PAIRS[p].lo, TRADE_PAIRS[p].hi]))];
    const bars = new Map(
      await Promise.all(need.map(async (c) => [c, await candles(c, t.iv, count).catch((e) => (log(`캔들 실패 ${c} ${e instanceof Error ? e.message : e}`), null))] as const)),
    );
    const out: Partial<Record<PairId, Mark | null>> = {};
    for (const pair of pairs) {
      const { lo, hi } = TRADE_PAIRS[pair];
      const a = bars.get(lo), b = bars.get(hi);
      const g = a && b ? latestGapZ(a, b, t.W) : null;
      out[pair] = g && Date.now() - g.t <= TRADE_IV_MS[t.iv] + 3 * HOUR ? { t: Date.now(), v: g.p, lo: g.s, hi: g.h } : null;
    }
    return out;
  }

  feeOf(st: State) {
    const t = this.cfg.trade;
    return (coin: string) => (st.growth?.[coin] === true ? t.feeGrowth : t.feeNormal);
  }

  blocked(st: State): Partial<Record<PairId, string>> {
    const b: Partial<Record<PairId, string>> = {};
    if (this.cfg.trade.pauseNoGrowth && st.growth)
      for (const p of this.cfg.trade.pairs) if ([TRADE_PAIRS[p].lo, TRADE_PAIRS[p].hi].some((c) => st.growth![c] === false)) b[p] = "그로스 모드 아님";
    return b;
  }

  /** 확인 한 번. 화면에 찍을 한 줄을 돌려줍니다. */
  async tick(st: State): Promise<string> {
    await this.refreshAssets(st);
    await this.checkAgent(st).catch((e) => log(`API 지갑 확인 실패 ${e instanceof Error ? e.message : e}`));
    if (st.pos?.mode === "live") await this.watchLive(st);

    const pairs = st.pos && !this.cfg.trade.pairs.includes(st.pos.pair) ? [...this.cfg.trade.pairs, st.pos.pair] : this.cfg.trade.pairs;
    const marks = await this.marks(pairs);
    const line = this.cfg.trade.pairs.map((p) => `${p} ${marks[p] ? pct(marks[p]!.v) : "–"}`).join(" · ");
    const d = decide(this.cfg.trade, st.pos, marks, Date.now(), st.lastExit, this.blocked(st));

    if (d.action === "enter") {
      if (this.cfg.mode === "live") {
        if (!this.liveReady) {
          if (st.blockWarned !== "keys") (st.blockWarned = "keys"), await notify("실제 주문을 못 넣었어요", ".env에 HL_AGENT_KEY와 HL_ACCOUNT를 넣어 주세요.");
          return `${line} | 진입 신호지만 키 없음`;
        }
        await this.enterLive(st, d.pair, d.dir, d.mark, this.cfg.trade.N);
      } else this.enterPaper(st, d.pair, d.dir, d.mark);
    } else if (d.action === "alert" && st.pos) {
      st.pos.alerted = true;
      let now = "";
      if (st.pos.mode === "paper") now = `지금 청산하면 ${usd(closePnl(st.pos, d.mark.lo, d.mark.hi, this.cfg.trade.slip, this.feeOf(st)).pnl)} (수수료 포함)`;
      else if (this.sec.account) {
        const acc = await account(this.sec.account).catch(() => null);
        const { lo, hi } = TRADE_PAIRS[st.pos.pair];
        if (acc) now = `미실현 손익 ${usd((acc.pos.get(lo)?.upnl ?? 0) + (acc.pos.get(hi)?.upnl ?? 0))} (청산 수수료 전)`;
      }
      await notify(`${st.pos.mode === "paper" ? "[모의] " : ""}청산할 때예요 · ${TRADE_PAIRS[st.pos.pair].label} ${pct(d.mark.v)}`, `평소 대비 ±${this.cfg.trade.X}% 안으로 돌아왔어요. ${now}\n${sideText(st.pos)} · 진입 ${pct(st.pos.v)}`);
    }
    const holding = st.pos ? `${st.pos.mode === "live" ? "실제" : "모의"} 보유 ${st.pos.pair} ${sideText(st.pos)}` : d.action === "hold" ? (d.why ?? "대기") : "";
    return `${line} | ${holding || "대기"}`;
  }

  enterPaper(st: State, pair: PairId, dir: Dir, m: Mark) {
    const p = openPos(this.cfg.trade, pair, dir, m, this.feeOf(st));
    st.pos = { ...p, mode: "paper" };
    log(`모의 진입 ${pair} ${dir} ${JSON.stringify(p)}`);
    void notify(`[모의] 진입 · ${TRADE_PAIRS[pair].label} ${pct(m.v)}`, `${sideText(p)} · 다리당 $${p.N}\n${TRADE_PAIRS[pair].lo} ${p.lo.toFixed(2)} · ${TRADE_PAIRS[pair].hi} ${p.hi.toFixed(2)}`);
  }

  /** 모의 포지션 지금 청산(npm start 중 'c' 키 또는 npm run close) */
  async closePaper(st: State) {
    if (!st.pos || st.pos.mode !== "paper") return "열린 모의 포지션이 없어요.";
    const m = (await this.marks([st.pos.pair]))[st.pos.pair];
    if (!m) return "지금 시세를 받지 못했어요.";
    const p = st.pos;
    const r = closePnl(p, m.lo, m.hi, this.cfg.trade.slip, this.feeOf(st));
    logTrade({ mode: "paper", pair: p.pair, dir: p.dir, legUsd: p.N, tIn: p.t, vIn: p.v, loIn: p.lo, hiIn: p.hi, tOut: m.t, vOut: m.v, loOut: r.lo, hiOut: r.hi, fees: r.fees, pnl: r.pnl, reason: "직접 청산" });
    st.pos = null;
    st.lastExit = Date.now();
    await notify(`[모의] 청산 · ${TRADE_PAIRS[p.pair].label} ${usd(r.pnl)}`, `${pct(p.v)} → ${pct(m.v)}`);
    return null;
  }

  /**
   * 실제 진입. 두 다리를 한 요청에 함께 넣고(시장가 = 슬리피지 한도 있는 IOC), 실제 체결가·수량을 기록합니다.
   * 한쪽만 체결되면 바로 알리고 체결된 다리를 정리(반대 주문, reduce-only)합니다.
   */
  async enterLive(st: State, pair: PairId, dir: Dir, m: Mark, N: number, test = false): Promise<string | null> {
    if (!this.trader || !this.sec.account) return "키가 없어요.";
    const user = this.sec.account;
    const { lo, hi } = TRADE_PAIRS[pair];
    const aLo = this.asset(lo), aHi = this.asset(hi);

    // 이미 그 종목에 포지션이 있으면(앱에서 직접 연 것 등) 겹치지 않게 들어가지 않습니다.
    const acc = await account(user);
    const busy = [lo, hi].filter((c) => (acc.pos.get(c)?.szi ?? 0) !== 0);
    if (busy.length) {
      const k = `busy:${busy.join(",")}`;
      if (st.blockWarned !== k) (st.blockWarned = k), await notify("진입 신호를 건너뛰었어요", `${busy.map(nm).join("·")}에 이미 포지션이 있어요. 정리되면 다시 진입을 봅니다.`);
      return "이미 포지션 있음";
    }

    // 레버리지·마진 방식 맞추기(포지션이 없을 때만 바뀜)
    try {
      for (const a of [aLo, aHi]) await this.trader.setLeverage(a, this.cfg.leverage, this.isCross(a));
    } catch (e) {
      st.lastExit = Date.now(); // 같은 오류로 매번 시도하지 않게 대기 시간 적용
      await notify("진입 실패: 레버리지 설정", e instanceof Error ? e.message : String(e));
      return "레버리지 설정 실패";
    }

    const px = await mids();
    const l = legs({ pair, dir });
    const ref = (c: string) => px[c] ?? (c === lo ? m.lo : m.hi);
    const orders = [
      { a: this.asset(l.long), buy: true, sz: N / ref(l.long), ref: ref(l.long), slipPct: this.cfg.maxSlipPct },
      { a: this.asset(l.short), buy: false, sz: N / ref(l.short), ref: ref(l.short), slipPct: this.cfg.maxSlipPct },
    ];
    const small = orders.find((o) => Math.floor(o.sz * 10 ** o.a.szDecimals) / 10 ** o.a.szDecimals * o.ref < 10);
    if (small) return `${nm(small.a.name)} 주문 금액이 $10보다 작아요.`;

    const t0 = Date.now();
    log(`실제 진입 시도 ${pair} ${dir} N=${N} ref ${orders.map((o) => `${o.a.name}=${o.ref}`).join(" ")}`);
    const [rLong, rShort] = await this.trader.marketOrders(orders);
    log(`체결 결과 long=${JSON.stringify(rLong)} short=${JSON.stringify(rShort)}`);

    if (rLong.ok && rShort.ok) {
      const fees = await this.entryFees(user, t0, [rLong.oid, rShort.oid]);
      const pxOf = (c: string) => (c === l.long ? rLong.px : rShort.px);
      const szOf = (c: string) => (c === l.long ? rLong.sz : -rShort.sz);
      const pos: OpenPos = { mode: "live", pair, dir, N, t: t0, v: m.v, lo: pxOf(lo), hi: pxOf(hi), fee: fees, szLo: szOf(lo), szHi: szOf(hi), oids: [rLong.oid, rShort.oid], test };
      st.pos = pos;
      st.blockWarned = undefined;
      const slip = (r: { px: number }, o: (typeof orders)[number]) => (((r.px - o.ref) / o.ref) * 100 * (o.buy ? 1 : -1)).toFixed(3);
      const nLong = rLong.sz * rLong.px, nShort = rShort.sz * rShort.px;
      const uneven = Math.abs(nLong - nShort) / Math.max(nLong, nShort) > 0.1;
      await notify(
        `${test ? "[시험] " : ""}실제 진입 · ${TRADE_PAIRS[pair].label} ${pct(m.v)}`,
        `${nm(l.long)} 롱 ${rLong.sz} @ ${rLong.px} (밀림 ${slip(rLong, orders[0])}%) · ${nm(l.short)} 숏 ${rShort.sz} @ ${rShort.px} (밀림 ${slip(rShort, orders[1])}%)\n수수료 $${fees.toFixed(3)}${uneven ? `\n⚠ 두 다리 금액이 다름(일부만 체결): 롱 $${nLong.toFixed(0)} / 숏 $${nShort.toFixed(0)}` : ""}`,
      );
      return null;
    }

    st.lastExit = Date.now(); // 실패 뒤 대기 시간 동안 다시 시도하지 않음
    if (!rLong.ok && !rShort.ok) {
      await notify(`진입 실패 · ${TRADE_PAIRS[pair].label}`, `두 다리 모두 체결되지 않았어요(포지션 없음).\n${nm(l.long)} 롱: ${rLong.error}\n${nm(l.short)} 숏: ${rShort.error}`);
      return "두 다리 모두 체결 안 됨";
    }

    // 한쪽만 체결 → 바로 알리고 체결된 다리 정리
    const okLeg = rLong.ok ? { coin: l.long, r: rLong, buy: true } : { coin: l.short, r: rShort as Extract<typeof rShort, { ok: true }>, buy: false };
    const failErr = rLong.ok ? (rShort as { error: string }).error : (rLong as { error: string }).error;
    await notify(`⚠ 한쪽만 체결 · ${TRADE_PAIRS[pair].label}`, `${nm(okLeg.coin)} ${okLeg.buy ? "롱" : "숏"} ${okLeg.r.sz}만 체결, 다른 쪽 실패(${failErr}). 체결된 다리를 바로 정리합니다.`);
    const out = await this.flatten(okLeg.coin);
    const fees = await this.entryFees(user, t0, [okLeg.r.oid]);
    logTrade({ mode: "live", pair, dir, legUsd: N, tIn: t0, vIn: m.v, loIn: okLeg.coin === lo ? okLeg.r.px : 0, hiIn: okLeg.coin === hi ? okLeg.r.px : 0, tOut: Date.now(), vOut: null, loOut: null, hiOut: null, fees, pnl: null, reason: `한쪽만 체결 → 정리 ${out}` });
    await notify(out.startsWith("정리 완료") ? `한쪽 다리 정리 완료` : `⚠ 한쪽 다리 정리 실패 — 앱에서 직접 확인하세요`, `${nm(okLeg.coin)}: ${out}`);
    return "한쪽만 체결";
  }

  /** 한 종목 포지션을 시장가(reduce-only IOC)로 정리. 슬리피지 한도를 넓혀 가며 최대 3번 */
  async flatten(coin: string): Promise<string> {
    const a = this.asset(coin);
    for (let i = 0; i < 3; i++) {
      const acc = await account(this.sec.account!);
      const q = acc.pos.get(coin)?.szi ?? 0;
      if (q === 0) return i ? "정리 완료" : "정리 완료(남은 수량 없음)";
      const ref = (await mids())[coin] ?? a.mid!;
      const [r] = await this.trader!.marketOrders([{ a, buy: q < 0, sz: Math.abs(q), ref, slipPct: Math.max(1, this.cfg.maxSlipPct * 3) * (i + 1), reduceOnly: true }]);
      log(`정리 시도 ${coin} ${q} → ${JSON.stringify(r)}`);
      if (r.ok && Math.abs(r.sz - Math.abs(q)) < 1e-9) return `정리 완료 @ ${r.px}`;
      await new Promise((res) => setTimeout(res, 1500));
    }
    const left = (await account(this.sec.account!)).pos.get(coin)?.szi ?? 0;
    return left === 0 ? "정리 완료" : `정리 실패, 남은 수량 ${left}`;
  }

  /** 진입 주문 번호의 실제 수수료 합($). 체결 기록이 늦게 잡힐 수 있어 잠시 기다렸다 봅니다. */
  async entryFees(user: string, t0: number, oids: number[]): Promise<number> {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const f = (await fillsSince(user, t0 - 5000).catch(() => [])).filter((x) => oids.includes(x.oid));
      if (f.length) return f.reduce((s, x) => s + +x.fee, 0);
    }
    return 0;
  }

  /**
   * 실제 포지션 감시: 청산은 사용자가 앱에서 직접 합니다. clearinghouseState(dex xyz)에서
   * 두 다리가 모두 없어지면 청산으로 기록하고 재진입 대기를 시작, 한쪽만 남으면 알립니다.
   */
  async watchLive(st: State) {
    const p = st.pos!;
    if (!this.sec.account) return;
    const acc = await account(this.sec.account);
    const { lo, hi } = TRADE_PAIRS[p.pair];
    const has = (c: string, sz?: number) => {
      const q = acc.pos.get(c)?.szi ?? 0;
      return q !== 0 && Math.sign(q) === Math.sign(sz ?? 0);
    };
    const loIn = has(lo, p.szLo), hiIn = has(hi, p.szHi);
    if (loIn && hiIn) return;
    if (loIn !== hiIn) {
      if (!p.oneLegWarned) {
        p.oneLegWarned = true;
        const left = loIn ? lo : hi;
        await notify(`⚠ 한쪽 다리만 남았어요 · ${TRADE_PAIRS[p.pair].label}`, `${nm(left)} 포지션만 남아 있어요(헤지 안 됨). 앱에서 확인해 주세요.`);
      }
      return;
    }
    // 두 다리 모두 없어짐 → 청산 기록
    const fills = await fillsSince(this.sec.account, p.t - 1000);
    const leg = (c: string) => {
      const f = fills.filter((x) => x.coin === c && x.time >= p.t && !p.oids?.includes(x.oid) && !/^Open/.test(x.dir));
      const sz = f.reduce((s, x) => s + +x.sz, 0);
      return { n: f.length, px: sz ? f.reduce((s, x) => s + +x.px * +x.sz, 0) / sz : null, fee: f.reduce((s, x) => s + +x.fee, 0), pnl: f.reduce((s, x) => s + +x.closedPnl, 0), how: [...new Set(f.map((x) => x.dir))].join("/") };
    };
    const L = leg(lo), H = leg(hi);
    const m = (await this.marks([p.pair]))[p.pair];
    const fees = p.fee + L.fee + H.fee;
    const pnl = L.n && H.n ? L.pnl + H.pnl - fees : null;
    const how = [L.how, H.how].filter(Boolean).join(", ");
    logTrade({ mode: p.test ? "live-test" : "live", pair: p.pair, dir: p.dir, legUsd: p.N, tIn: p.t, vIn: p.v, loIn: p.lo, hiIn: p.hi, tOut: Date.now(), vOut: m?.v ?? null, loOut: L.px, hiOut: H.px, fees, pnl, reason: `청산 감지${how ? ` (${how})` : ""}` });
    st.pos = null;
    st.lastExit = Date.now();
    await notify(
      `청산 감지 · ${TRADE_PAIRS[p.pair].label}${pnl != null ? ` ${usd(pnl)}` : ""}`,
      `${sideText(p)} · 진입 ${pct(p.v)}${m ? ` → 지금 ${pct(m.v)}` : ""}\n${pnl != null ? `수수료 $${fees.toFixed(2)} 포함(펀딩비 제외)` : "체결 기록을 찾지 못해 손익은 비워 뒀어요."}\n${this.cfg.trade.cooldownMin}분 뒤부터 다시 진입을 봅니다.`,
    );
  }
}
