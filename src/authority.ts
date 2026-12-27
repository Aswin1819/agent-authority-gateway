// What a chain of grants allows. Pure functions; no database, no clock.
import { canonical, type Json } from './crypto.ts';

export interface Rule { eq?: Json; in?: Json[]; max?: number }
export interface Cap { tool: string; where?: Record<string, Rule> }
/** Belongs to the person, so no agent can drop the approval rule. */
export interface Entitlement extends Cap { approveAbove?: number }
export interface Limits { caps: Cap[]; exp: number; calls?: number; amount?: number }
export type Args = Record<string, Json>;

const same = (a: Json, b: Json) => canonical(a) === canonical(b);

function holds(rule: Rule, value: Json | undefined): boolean {
  if (value === undefined) return false;
  // A rule this version does not understand must refuse, not pass.
  if (Object.keys(rule).some((k) => k !== 'eq' && k !== 'in' && k !== 'max')) return false;
  if (rule.eq !== undefined && !same(rule.eq, value)) return false;
  if (rule.in !== undefined && !rule.in.some((x) => same(x, value))) return false;
  if (rule.max !== undefined && !(typeof value === 'number' && value <= rule.max)) return false;
  return true;
}

export const capAllows = (cap: Cap, tool: string, args: Args): boolean =>
  cap.tool === tool && Object.entries(cap.where ?? {}).every(([f, r]) => holds(r, Object.hasOwn(args, f) ? args[f] : undefined));

export const anyAllows = (caps: Cap[], tool: string, args: Args): boolean => caps.some((c) => capAllows(c, tool, args));

/** Every layer must say yes. A child that asks for more than its parent therefore gains nothing. */
export function permitted(person: Entitlement[], chain: Limits[], tool: string, args: Args): { ok: true } | { ok: false; why: string } {
  if (!anyAllows(person, tool, args)) return { ok: false, why: 'person_not_entitled' };
  const i = chain.findIndex((g) => !anyAllows(g.caps, tool, args));
  return i < 0 ? { ok: true } : { ok: false, why: `not_granted_at_hop_${i}` };
}

export function needsApproval(person: Entitlement[], tool: string, args: Args, amount: number): boolean {
  const fits = person.filter((c) => capAllows(c, tool, args));
  return fits.every((c) => c.approveAbove !== undefined && amount > c.approveAbove);
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** An empty rule would allow everything while looking like a restriction. */
const validRule = (r: unknown): boolean => isPlain(r) && Object.keys(r).length > 0
  && Object.entries(r).every(([k, v]) => k === 'eq' || (k === 'in' && Array.isArray(v)) || (k === 'max' && typeof v === 'number' && Number.isFinite(v)));

export function validLimits(l: unknown): l is Limits {
  if (typeof l !== 'object' || l === null) return false;
  const { caps, exp, calls, amount, ...rest } = l as Record<string, unknown>;
  const count = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && (n as number) >= 0);
  return Object.keys(rest).length === 0 && Number.isSafeInteger(exp) && Math.abs(exp as number) < 1e14 && count(calls) && count(amount) && Array.isArray(caps) && caps.length <= 50
    && caps.every((c: unknown) => {
      if (typeof c !== 'object' || c === null) return false;
      const { tool, where, ...more } = c as Record<string, unknown>;
      return typeof tool === 'string' && Object.keys(more).length === 0
        && (where === undefined || (isPlain(where) && Object.values(where).every(validRule)));
    });
}
