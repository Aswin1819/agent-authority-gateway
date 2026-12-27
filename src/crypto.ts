// Signed messages: Ed25519 over canonical JSON with a purpose prefix.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
export type Purpose = 'start' | 'root' | 'delegate' | 'act' | 'approve' | 'revoke' | 'settle' | 'why' | 'seal';
export interface Signed<T = Json> { body: T; key: string; sig: string }

const MAX_NESTING = 64;
/** Messages may use half of it, so that whatever is accepted still fits once an event has wrapped it. */
const MESSAGE_STARTS_AT = 32;
function text(s: string): string {
  if (s.includes('\0') || !s.isWellFormed()) throw new Error('text that a database cannot store');
  return JSON.stringify(s);
}
/** One text form per value: sorted keys, no undefined, finite numbers, limited nesting (a later reader must cope too). */
export function canonical(v: unknown, depth = 0): string {
  if (depth > MAX_NESTING) throw new Error('nested too deeply');
  if (v === null || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'string') return text(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('number is not finite');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x, depth + 1)).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${text(k)}:${canonical(o[k], depth + 1)}`).join(',')}}`;
  }
  throw new Error(`cannot sign a ${typeof v}`);
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const digestOf = (v: unknown): string => sha256(canonical(v));

export interface Identity { key: string; secret: string }
const secrets = new Map<string, KeyObject>();
const publics = new Map<string, KeyObject>();

function cached(map: Map<string, KeyObject>, text: string, make: () => KeyObject): KeyObject {
  let k = map.get(text);
  if (!k) {
    if (map.size > 5000) map.clear();
    map.set(text, (k = make()));
  }
  return k;
}

export function newIdentity(): Identity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    secret: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  };
}

const bytes = (purpose: Purpose, body: unknown) => Buffer.from(`agent-authority/v1/${purpose}\n${canonical(body, MESSAGE_STARTS_AT)}`);

export function seal<T>(purpose: Purpose, who: Identity, body: T): Signed<T> {
  const key = cached(secrets, who.secret, () => createPrivateKey({ key: Buffer.from(who.secret, 'base64url'), format: 'der', type: 'pkcs8' }));
  return { body, key: who.key, sig: sign(null, bytes(purpose, body), key).toString('base64url') };
}

export function verified(purpose: Purpose, m: Signed<unknown>): boolean {
  try {
    const key = cached(publics, m.key, () => createPublicKey({ key: Buffer.from(m.key, 'base64url'), format: 'der', type: 'spki' }));
    return key.asymmetricKeyType === 'ed25519' && verify(null, bytes(purpose, m.body), key, Buffer.from(m.sig, 'base64url'));
  } catch { return false; }
}
