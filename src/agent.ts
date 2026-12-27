// What a person's app and an agent need in order to talk to the gateway.
import { randomUUID } from 'node:crypto';
import type { Args, Limits } from './authority.ts';
import { digestOf, newIdentity, seal, type Identity, type Signed } from './crypto.ts';
import { call } from './http.ts';
import type { Answer } from './gateway/core.ts';

const once = () => ({ at: Date.now(), nonce: randomUUID() });
export type Reply = Answer & { open?: { id: string; tool: string; args: Args; state: string }[] };
const post = async (url: string, path: string, body: unknown, timeoutMs = 10_000): Promise<Reply> => (await call('POST', `${url}/${path}`, body, { timeoutMs })).body;

export class Agent {
  readonly me: Identity; readonly grant: string; url: string;
  constructor(url: string, me: Identity, grant: string) { this.url = url; this.me = me; this.grant = grant; }

  request(tool: string, args: Args, occurrence = 1): Signed {
    return seal('act', this.me, { grant: this.grant, tool, args, occurrence, ...once() }) as Signed;
  }
  act(tool: string, args: Args, occurrence = 1): Promise<Reply> { return post(this.url, 'act', this.request(tool, args, occurrence)); }

  /** Hands part of this agent's authority to another. The gateway needs no permission from the token service. */
  async delegate(limits: Limits, child = newIdentity()): Promise<Agent> {
    const id = randomUUID();
    const r = await post(this.url, 'grants', seal('delegate', this.me, { id, parent: this.grant, holder: child.key, limits }));
    if (r.status !== 'ok') throw new Error(`delegation: ${r.reason}`);
    return new Agent(this.url, child, id);
  }
  revoke(grant: string): Promise<Reply> { return post(this.url, 'revoke', seal('revoke', this.me, { grant, ...once() })); }
}

export class Person {
  readonly id: string; readonly me: Identity; readonly issuer: string; url: string;
  constructor(id: string, me: Identity, issuer: string, url: string) { this.id = id; this.me = me; this.issuer = issuer; this.url = url; }

  async start(limits: Limits, agent = newIdentity()): Promise<Agent> {
    const r = await call('POST', `${this.issuer}/start`, seal('start', this.me, { person: this.id, holder: agent.key, limits, ...once() }));
    if (r.status !== 200) throw new Error(`token service: ${r.body?.error}`);
    const g = await post(this.url, 'grants', r.body);
    if (g.status !== 'ok') throw new Error(`gateway: ${g.reason}`);
    return new Agent(this.url, agent, r.body.body.id);
  }
  /** Signs exactly what was shown, after computing its digest again. */
  approve(shown: NonNullable<Answer['approve']>): Promise<Reply> {
    const { action, generation, digest, ...what } = shown;
    if (digestOf(what) !== digest) throw new Error('what is shown is not what would be approved');
    return post(this.url, 'approve', seal('approve', this.me, { action, generation, digest, ...once() }));
  }
  revoke(grant: string): Promise<Reply> { return post(this.url, 'revoke', seal('revoke', this.me, { grant, ...once() })); }
  /** States what happened to one held attempt, as named in the gateway's answer. */
  settle(a: { action?: string; generation?: number; digest?: string }, happened: boolean): Promise<Reply> {
    return post(this.url, 'settle', seal('settle', this.me, { action: a.action, generation: a.generation, digest: a.digest, happened, ...once() } as never));
  }
  why(action: string): Promise<any> { return post(this.url, 'why', seal('why', this.me, { action, ...once() })); }
}
