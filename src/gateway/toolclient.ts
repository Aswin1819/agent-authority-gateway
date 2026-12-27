// Calls tools and says honestly what each answer proves.
import { call } from '../http.ts';
import { armedAt, failpoint } from '../failpoints.ts';
import type { Args } from '../authority.ts';

export type Outcome =
  | { proof: 'happened'; result: unknown }
  | { proof: 'did_not'; result: unknown }        // the tool answered: refused, and it remembers that under the reference
  | { proof: 'not_delivered'; reason: string }   // nobody was listening, or we never sent it: this attempt did not arrive
  | { proof: 'none' };

export class ToolClient {
  readonly #url: string; readonly #headers: Record<string, string>; readonly #timeoutMs: number;
  constructor(url: string, credential: string, timeoutMs: number) { this.#url = url; this.#headers = { 'x-tool-key': credential }; this.#timeoutMs = timeoutMs; }

  async send(tool: string, ref: string, args: Args): Promise<Outcome> {
    let handedOver = () => undefined as void;
    const sent = new Promise<void>((ok) => { handedOver = ok; });
    const answer = call('POST', `${this.#url}/call/${tool}`, args, { headers: { ...this.#headers, 'x-ref': ref }, timeoutMs: this.#timeoutMs, sent: handedOver })
      .then((r): Outcome => r.status === 200 ? { proof: 'happened', result: r.body } : r.status === 422 ? { proof: 'did_not', result: r.body } : { proof: 'none' })
      .catch((e: { code?: string }): Outcome => (e.code === 'ECONNREFUSED' ? { proof: 'not_delivered', reason: 'tool_unreachable' } : { proof: 'none' }));
    if (armedAt('after-send', args['note'])) { await sent; await new Promise((r) => setTimeout(r, 100)); await failpoint('after-send', args['note']); }
    return answer;
  }
  async lookup(tool: string, ref: string): Promise<Outcome | 'absent'> {
    const r = await call('GET', `${this.#url}/lookup/${tool}/${encodeURIComponent(ref)}`, undefined, { headers: this.#headers, timeoutMs: this.#timeoutMs }).catch(() => null);
    return r?.status === 200 ? { proof: 'happened', result: r.body } : r?.status === 404 && r.body?.error === 'no_such_ref' ? 'absent' : { proof: 'none' };
  }
  async void(tool: string, ref: string): Promise<Outcome> {
    const r = await call('POST', `${this.#url}/void/${tool}/${encodeURIComponent(ref)}`, {}, { headers: this.#headers, timeoutMs: this.#timeoutMs }).catch(() => null);
    return r?.status === 200 ? { proof: 'did_not', result: r.body } : r?.status === 409 ? { proof: 'happened', result: r.body } : { proof: 'none' };
  }
}
