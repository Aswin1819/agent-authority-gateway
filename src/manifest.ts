// What the gateway knows about each tool. A wrong entry here breaks the guarantees: see docs/design.md.
import { digestOf } from './crypto.ts';
import type { Args } from './authority.ts';

export interface Abilities {
  /** The tool ignores a second request with the same reference... */
  key: boolean;
  /** ...but only for this long. Absent: for ever. */
  keyWindowMs?: number;
  /** The tool can say whether a reference took effect. */
  lookup: boolean;
  /** The tool can promise that a reference will never take effect. */
  void: boolean;
  /** A request not visible after this long will never take effect. An assumption, not a promise. */
  settleMs?: number;
}
export interface Tool {
  fields: Record<string, 'string' | 'cents'>;
  /** Filled in by the gateway before approval, so that a later change of the directory has no effect. */
  resolves?: { from: string; to: string };
  material: string[];
  can: Abilities;
}

export const SETTLE_MS = Number(process.env['SETTLE_MS'] ?? 2500);
export const KEY_WINDOW_MS = Number(process.env['KEY_WINDOW_MS'] ?? 20_000);

export const TOOLS: Record<string, Tool> = {
  transfer: {
    fields: { from: 'string', payee: 'string', amount: 'cents' }, resolves: { from: 'payee', to: 'to' },
    material: ['from', 'to', 'amount'], can: { key: true, lookup: true, void: true },
  },
  ticket: { fields: { project: 'string', title: 'string' }, material: ['project', 'title'], can: { key: false, lookup: true, void: false, settleMs: SETTLE_MS } },
  pay: { fields: { card: 'string', merchant: 'string', amount: 'cents' }, material: ['card', 'merchant', 'amount'], can: { key: true, keyWindowMs: KEY_WINDOW_MS, lookup: false, void: false } },
  email: { fields: { to: 'string', subject: 'string' }, material: ['to', 'subject'], can: { key: false, lookup: false, void: false } },
};

/** Every tool also takes an optional free-text `note`, which does not change what the action is. */
export function badArgs(tool: string, args: unknown): string | null {
  const t = Object.hasOwn(TOOLS, tool) ? TOOLS[tool] : undefined;
  if (!t) return 'unknown_tool';
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return 'bad_args';
  const a = args as Args;
  for (const k of Object.keys(a)) if (k !== 'note' && !Object.hasOwn(t.fields, k)) return `unknown_field_${k}`;
  if (a['note'] !== undefined && typeof a['note'] !== 'string') return 'bad_note';
  for (const [k, kind] of Object.entries(t.fields)) {
    const v = a[k];
    if (kind === 'string' ? typeof v !== 'string' || v === '' || v.length > 500 : !Number.isSafeInteger(v) || (v as number) <= 0) return `bad_${k}`;
  }
  return null;
}

export const materialOf = (tool: string, args: Args): Args => Object.fromEntries(TOOLS[tool]!.material.map((f) => [f, args[f]!]));
export const fingerprint = (tool: string, args: Args): string => digestOf({ tool, material: materialOf(tool, args) });
export const amountOf = (args: Args): number => (typeof args['amount'] === 'number' ? args['amount'] : 0);
