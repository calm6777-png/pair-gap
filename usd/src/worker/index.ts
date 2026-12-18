// Worker: 시세·일정·뉴스를 대신 받아 캐시해 두는 얇은 중계 서버입니다.
// 무거운 계산은 브라우저에서 합니다(무료 플랜 CPU 10ms 한도 안에 들도록 응답을 해석하지 않고 이어 붙이기만 함).
import { ALL_SYMBOLS } from "../lib/outlook.ts";
import { fetchCalendar } from "./calendar.ts";
import { fetchNews } from "./news.ts";
import { checkGapAlerts, myAlerts, sendTest, subscribe, unsubscribe } from "./gap-alert.ts";
import { vapidKeys } from "./push.ts";
import { closeNow, notifyAll, runTrader, saveCfg, setNotify, tradeStatus } from "./trader.ts";

interface Env {
  DB: D1Database; // 갭 신호 알림 구독(push_meta, gap_alerts), 자동매매 기록(trade_*)
  TRADE_TOKEN?: string; // 자동매매 패널 비밀번호. Cloudflare 대시보드의 Secret으로만 넣습니다(저장소에 두지 않음)
}

const PLANS = {
  hist: { range: "1y", interval: "60m", ttl: 1800 },
  live: { range: "5d", interval: "15m", ttl: 45 },
} as const;
type Plan = keyof typeof PLANS;

const HOSTS = ["https://query1.finance.yahoo.com", "https://query2.finance.yahoo.com"];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36";

interface Entry {
  at: number;
  value: unknown;
}

// 같은 Worker 인스턴스 안에서 재사용하는 메모리 캐시. 갱신에 실패하면 마지막 값을 대신 씁니다.
// 받아 둔 값만 요청끼리 나눠 씁니다. 진행 중인 fetch(Promise)를 다른 요청이 같이 기다리게 하면,
// 처음 요청이 끊길 때(예: 새로고침) 나머지 요청이 영원히 응답하지 못하므로 그렇게 하지 않습니다.
const memo = new Map<string, Entry>();

async function cached<T>(key: string, ttlSec: number, load: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlSec * 1000) return hit.value as T;
  try {
    const value = await load();
    memo.set(key, { at: Date.now(), value });
    return value;
  } catch (error) {
    if (hit) return hit.value as T;
    throw error;
  }
}

async function yahoo(sym: string, plan: Plan): Promise<string> {
  const { range, interval, ttl } = PLANS[plan];
  let last: unknown;
  for (const host of HOSTS) {
    try {
      const url = `${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=false`;
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "application/json" },
        cf: { cacheTtl: ttl, cacheEverything: true },
        signal: AbortSignal.timeout(8000),
      });
      const text = await res.text();
      if (!res.ok || !text.startsWith('{"chart":{"result":[')) throw new Error(`${sym} HTTP ${res.status}`);
      return text;
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

// {"KRW=X":{"chart":...},"DX-Y.NYB":null,...} 형태로, Yahoo 응답을 해석하지 않고 그대로 이어 붙입니다.
async function marketBundle(plan: Plan): Promise<string> {
  const parts = await Promise.all(
    ALL_SYMBOLS.map(async (sym) => {
      const body = await cached(`${plan}:${sym}`, PLANS[plan].ttl, () => yahoo(sym, plan)).catch(() => "null");
      return `${JSON.stringify(sym)}:${body}`;
    }),
  );
  return `{${parts.join(",")}}`;
}

// GitHub Pages(calm6777-png.github.io/pair-gap/)에 올린 화면이 이 Worker의 /api/* 를 부를 수 있게 허용합니다.
// Worker 주소에서 직접 연 화면은 같은 출처라 따로 허용할 필요가 없습니다.
const ALLOWED_ORIGINS = new Set(["https://calm6777-png.github.io"]);

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  };
}

// 알림 구독 변경(POST)은 이 화면들에서 온 요청만 받습니다.
function fromOurPage(request: Request, url: URL) {
  const origin = request.headers.get("Origin");
  return origin === url.origin || (origin != null && ALLOWED_ORIGINS.has(origin));
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (text.length > 4000) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

async function pushRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const route = url.pathname.slice("/api/push/".length);
  // units: 이 Worker가 알아듣는 알림 단위, rules: 알림 여러 줄·단계 알림을 아는지. 화면은 이 값으로 Worker가 새 버전인지 압니다.
  if (route === "key" && request.method === "GET") return respond(request, JSON.stringify({ key: (await vapidKeys(env.DB)).publicKey, units: ["z", "pct"], rules: true }), 0);
  if (request.method !== "POST") return respond(request, JSON.stringify({ error: "없는 경로입니다." }), 0, 404);
  if (!fromOurPage(request, url)) return respond(request, JSON.stringify({ error: "허용되지 않은 출처입니다." }), 0, 403);
  const body = await readBody(request);
  if (!body) return respond(request, JSON.stringify({ error: "요청 형식이 올바르지 않습니다." }), 0, 400);
  let error: string | null;
  switch (route) {
    case "sub":
      error = await subscribe(env.DB, body.sub, body.cfg);
      break;
    case "unsub":
      await unsubscribe(env.DB, body.endpoint, body.pair);
      error = null;
      break;
    case "test":
      error = await sendTest(env.DB, body.endpoint, body.pair);
      break;
    case "mine": // 이 기기에서 알림을 켠 종목 쌍들
      return respond(request, JSON.stringify({ alerts: await myAlerts(env.DB, body.endpoint) }), 0);
    default:
      return respond(request, JSON.stringify({ error: "없는 경로입니다." }), 0, 404);
  }
  return respond(request, JSON.stringify(error ? { error } : { ok: true }), 0, error ? 400 : 200);
}

// 자동매매 패널: 모든 요청에 비밀번호(Authorization: Bearer <TRADE_TOKEN>)가 있어야 합니다.
async function tokenOk(request: Request, env: Env) {
  const want = env.TRADE_TOKEN;
  const got = (request.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  if (!want || want.length < 12 || got.length !== want.length) return false;
  const enc = new TextEncoder();
  return crypto.subtle.timingSafeEqual(enc.encode(got), enc.encode(want));
}

async function tradeRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const json = (v: unknown, status = 200) => respond(request, JSON.stringify(v), 0, status);
  if (!env.TRADE_TOKEN || env.TRADE_TOKEN.length < 12)
    return json({ error: "서버에 자동매매 비밀번호(TRADE_TOKEN, 12자 이상)가 아직 없어요. Cloudflare에서 Secret으로 넣어 주세요.", setup: true }, 503);
  if (request.method !== "POST" || !fromOurPage(request, url)) return json({ error: "허용되지 않은 요청입니다." }, 403);
  if (!(await tokenOk(request, env))) return json({ error: "비밀번호가 맞지 않아요." }, 401);
  const body = (await readBody(request)) ?? {};
  switch (url.pathname.slice("/api/trade/".length)) {
    case "status":
      return json(await tradeStatus(env.DB, body.endpoint));
    case "cfg":
      return json({ cfg: await saveCfg(env.DB, body.cfg) });
    case "close": {
      const error = await closeNow(env.DB);
      return json(error ? { error } : { ok: true }, error ? 400 : 200);
    }
    case "notify": {
      const error = await setNotify(env.DB, body.sub, body.on);
      return json(error ? { error } : { ok: true }, error ? 400 : 200);
    }
    case "push": {
      // PC 자동매매 프로그램(../trader)이 보내는 알림을 매매 알림 켠 기기로 전달
      if (typeof body.title !== "string" || !body.title || body.title.length > 200 || (body.body != null && (typeof body.body !== "string" || body.body.length > 1000)))
        return json({ error: "알림 형식이 올바르지 않습니다." }, 400);
      await notifyAll(env.DB, { title: body.title, body: (body.body as string | undefined) ?? "", tag: `trade-pc-${Date.now()}`, url: "./" });
      return json({ ok: true });
    }
    default:
      return json({ error: "없는 경로입니다." }, 404);
  }
}

function respond(request: Request, body: string, maxAge: number, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": status === 200 ? `public, max-age=${maxAge}` : "no-store",
      ...corsHeaders(request),
    },
  });
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
    try {
      if (url.pathname.startsWith("/api/push/")) return await pushRoute(request, url, env);
      if (url.pathname.startsWith("/api/trade/")) return await tradeRoute(request, url, env);
      switch (url.pathname) {
        case "/api/market": {
          const plan: Plan = url.searchParams.get("p") === "hist" ? "hist" : "live";
          const body = await marketBundle(plan);
          if (body.includes(`${JSON.stringify(ALL_SYMBOLS[0])}:null`)) throw new Error("달러/원 시세 응답 없음");
          return respond(request, body, plan === "hist" ? 900 : 30);
        }
        case "/api/calendar":
          return respond(request, JSON.stringify(await cached("calendar", 3600, () => fetchCalendar())), 600);
        case "/api/news":
          return respond(request, JSON.stringify(await cached("news", 600, () => fetchNews())), 300);
        default:
          return respond(request, JSON.stringify({ error: "없는 경로입니다." }), 0, 404);
      }
    } catch (e) {
      return respond(request, JSON.stringify({ error: message(e) }), 0, 502);
    }
  },

  // 1분마다 갭 신호를 확인하고(wrangler.jsonc의 triggers.crons), 자동매매(모의)를 한 번 돌립니다.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      checkGapAlerts(env.DB)
        .then((r) => r.sent && console.log("gap alerts sent", r))
        .catch((e) => console.error("gap alerts", e)),
    );
    ctx.waitUntil(
      runTrader(env.DB)
        .then((r) => r !== "off" && r !== "hold" && console.log("trader", r))
        .catch((e) => console.error("trader", e)),
    );
  },
} satisfies ExportedHandler<Env>;
