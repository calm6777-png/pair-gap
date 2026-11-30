// 하이퍼리퀴드 주문 서명(L1 action). 공식 파이썬 SDK(hyperliquid-python-sdk의 sign_l1_action)와 같은 방식입니다.
//   1) action을 msgpack으로 묶고, nonce(8바이트) + vault 없음(0x00)을 붙여 keccak256 → connectionId
//   2) {source: "a"(메인넷) | "b"(테스트넷), connectionId}를 EIP-712(도메인 Exchange, chainId 1337)로 서명
// 키는 이 파일 밖으로 나가지 않고, 어디에도 출력하지 않습니다.
import { encode } from "@msgpack/msgpack";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

const te = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (h: string) => {
  const s = h.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]*$/.test(s) || s.length % 2) throw new Error("16진수 형식이 아닙니다.");
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
};
const cat = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of a) out.set(x, o), (o += x.length);
  return out;
};
const u256 = (n: bigint) => unhex(n.toString(16).padStart(64, "0"));

/** 개인키 문자열 → 32바이트. 형식이 틀리면 키 내용을 보여 주지 않고 오류만 냅니다. */
export function keyBytes(k: string): Uint8Array {
  const b = unhex(k.trim());
  if (b.length !== 32) throw new Error("HL_AGENT_KEY 형식이 올바르지 않습니다(0x로 시작하는 64자리 16진수).");
  return b;
}

/** 개인키의 지갑 주소(0x 소문자) */
export function addressOf(key: Uint8Array): string {
  const pub = secp256k1.getPublicKey(key, false).slice(1);
  return "0x" + hex(keccak_256(pub).slice(-20));
}

/** 파이썬 SDK의 float_to_wire: 소수 8자리까지, 뒤의 0 제거 */
export function wire(x: number): string {
  if (!Number.isFinite(x)) throw new Error("숫자가 아닙니다.");
  let s = x.toFixed(8);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

/** 주문 가격 규칙: 유효숫자 5자리, 소수 자리 ≤ 6 − szDecimals(무기한). 정수 가격은 그대로 허용. */
export function roundPx(px: number, szDecimals: number): number {
  if (Number.isInteger(px)) return px;
  return Number(Number(px.toPrecision(5)).toFixed(Math.max(0, 6 - szDecimals)));
}

/** 주문 수량: szDecimals 자리에서 내림 */
export function floorSz(sz: number, szDecimals: number): number {
  const f = 10 ** szDecimals;
  return Math.floor(sz * f + 1e-9) / f;
}

export function actionHash(action: unknown, nonce: number): Uint8Array {
  const n = new Uint8Array(8);
  new DataView(n.buffer).setBigUint64(0, BigInt(nonce));
  return keccak_256(cat(encode(action, { ignoreUndefined: true }), n, new Uint8Array([0])));
}

const DOMAIN_TYPE = keccak_256(te.encode("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
const AGENT_TYPE = keccak_256(te.encode("Agent(string source,bytes32 connectionId)"));
const DOMAIN = keccak_256(cat(DOMAIN_TYPE, keccak_256(te.encode("Exchange")), keccak_256(te.encode("1")), u256(1337n), new Uint8Array(32)));

/** 서명할 최종 해시(EIP-712) */
export function agentDigest(connectionId: Uint8Array, mainnet: boolean): Uint8Array {
  const struct = keccak_256(cat(AGENT_TYPE, keccak_256(te.encode(mainnet ? "a" : "b")), connectionId));
  return keccak_256(cat(new Uint8Array([0x19, 0x01]), DOMAIN, struct));
}

export interface Sig {
  r: string;
  s: string;
  v: number;
}

export function signL1(key: Uint8Array, action: unknown, nonce: number, mainnet: boolean): Sig {
  const sig = secp256k1.sign(agentDigest(actionHash(action, nonce), mainnet), key);
  return { r: "0x" + sig.r.toString(16).padStart(64, "0"), s: "0x" + sig.s.toString(16).padStart(64, "0"), v: 27 + sig.recovery };
}

/** 서명에서 서명한 주소를 되찾습니다(테스트용) */
export function recoverL1(sig: Sig, action: unknown, nonce: number, mainnet: boolean): string {
  const s = new secp256k1.Signature(BigInt(sig.r), BigInt(sig.s)).addRecoveryBit(sig.v - 27);
  const pub = s.recoverPublicKey(agentDigest(actionHash(action, nonce), mainnet)).toRawBytes(false).slice(1);
  return "0x" + hex(keccak_256(pub).slice(-20));
}
