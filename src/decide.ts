// The next step for an action whose outcome is unknown. Pure, so that a test can walk every ordering of
// crash, late delivery, revocation and recovery (tests/unit/explore.test.ts).
import type { Abilities } from './manifest.ts';

export interface Situation {
  /** Is the action allowed now, by the person and the whole chain? */
  authorized: boolean;
  sinceFirstSentMs: number;
  /** Measured when the lookup below started, or now if there was none. */
  sinceLastSentMs: number;
  /** Result of a lookup made in this round. */
  lookup?: 'absent';
}
export type Step = 'resend' | 'void' | 'lookup' | 'wait' | 'stop' | 'hold';
/** How long one resend may take to arrive; the key must still be remembered by then. */
export const KEY_MARGIN_MS = 2000;

export function decide(can: Abilities, s: Situation, unsafe: ReadonlySet<string> = new Set()): Step {
  const authorized = s.authorized || unsafe.has('resend-without-authority');
  // A void gives certainty whatever is still in flight. The key makes a resend harmless.
  if (can.void && can.key) return authorized ? 'resend' : 'void';
  if (can.lookup && can.settleMs !== undefined) {
    if (s.lookup !== 'absent') return 'lookup';
    if (s.sinceLastSentMs < can.settleMs && !unsafe.has('no-settling')) return 'wait';
    return authorized ? 'resend' : 'stop';
  }
  // The first request may never have arrived. Then a resend is what causes the action, so it needs authority.
  if (can.key && authorized && s.sinceFirstSentMs + KEY_MARGIN_MS < (can.keyWindowMs ?? Infinity)) return 'resend';
  return 'hold';
}
