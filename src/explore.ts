// Walks every ordering of: request arrives / is lost, answer arrives / is lost, crash, revoke, time passing and
// recovery, for one action. It runs the real `decide`, so a change there is checked here.
import { decide } from './decide.ts';
import type { Abilities } from './manifest.ts';

const TICK = 1000, END = 9;
interface State {
  t: number; revoked: boolean;
  /** what the gateway believes */
  state: 'unknown' | 'done' | 'stopped' | 'held'; firstSent: number; lastSent: number; absentAt: number | null;
  /** requests still travelling, by the time they were sent; at most two copies matter */
  flying: number[];
  effects: number; keyAt: number | null; voided: boolean;
}
export interface Result { states: number; violations: Record<string, string[]>; endings: Record<string, number> }

export function explore(can: Abilities, opts: { unsafe?: string[]; maxDelay?: number } = {}): Result {
  const unsafe = new Set(opts.unsafe ?? []), maxDelay = opts.maxDelay ?? 2;
  const start: State = { t: 0, revoked: false, state: 'unknown', firstSent: 0, lastSent: 0, absentAt: null, flying: [0], effects: 0, keyAt: null, voided: false };
  const seen = new Set<string>([JSON.stringify(start)]);
  const queue: { s: State; trace: string[] }[] = [{ s: start, trace: ['send'] }];
  const violations: Record<string, string[]> = {}, endings: Record<string, number> = {};
  const fail = (what: string, trace: string[]) => { violations[what] ??= trace; };

  for (let i = 0; i < queue.length; i++) {
    const { s, trace } = queue[i]!;
    let moved = false;
    const go = (step: string, change: Partial<State>) => {
      moved = true;
      const n = { ...s, ...change }, id = JSON.stringify(n);
      if (n.effects > 1) fail('duplicate', [...trace, step]);
      if (n.state === 'stopped' && n.effects > 0) fail('says stopped, but it happened', [...trace, step]);
      if (n.state === 'done' && n.effects === 0) fail('says done, but it did not happen', [...trace, step]);
      if (!seen.has(id)) { seen.add(id); queue.push({ s: n, trace: [...trace, step] }); }
    };
    if (s.t < END) go('time', { t: s.t + 1 });
    if (!s.revoked) go('revoke', { revoked: true });
    s.flying.forEach((sent, k) => {
      const flying = s.flying.filter((_, j) => j !== k);
      go('request lost', { flying });
      if (s.t - sent >= maxDelay) return; // the settling assumption
      if (s.voided) { go('late request refused', { flying }); return; }
      const remembered = can.key && s.keyAt !== null && (s.t - s.keyAt) * TICK < (can.keyWindowMs ?? Infinity);
      const next = { flying, effects: s.effects + (remembered ? 0 : 1), keyAt: remembered ? s.keyAt : s.t };
      go('arrives, answer lost', next);
      go('arrives, answered', { ...next, state: 'done' });
    });
    if (s.state === 'unknown' && s.t > s.lastSent) {
      const step = decide(can, {
        authorized: !s.revoked, sinceFirstSentMs: (s.t - s.firstSent) * TICK, sinceLastSentMs: ((s.absentAt ?? s.t) - s.lastSent) * TICK,
        ...(s.absentAt === null ? {} : { lookup: 'absent' as const }),
      }, unsafe);
      if (step === 'lookup') go('lookup', s.effects > 0 ? { state: 'done' } : { absentAt: s.t });
      if (step === 'wait') go('wait', { absentAt: null });
      if (step === 'stop') go('stop', { state: 'stopped' });
      if (step === 'hold') go('hold', { state: 'held' });
      if (step === 'void') go('void', s.effects > 0 ? { state: 'done' } : { voided: true, state: 'stopped' });
      if (step === 'resend' && s.flying.length < 2) {
        if (s.revoked) fail('sent after revoke', [...trace, 'resend']);
        go('resend', { flying: [...s.flying, s.t], lastSent: s.t, absentAt: null });
      }
    }
    if (!moved) endings[s.state] = (endings[s.state] ?? 0) + 1;
  }
  return { states: seen.size, violations, endings };
}
