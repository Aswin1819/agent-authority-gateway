# Agent authority gateway

**When an AI agent acts for a person through other agents, and any link in that chain is cut while nobody knows whether
the last action happened: what can still happen, and how do common designs compare?**

**In this laboratory:** seven designs met the same process kills, lost and late messages, and revocations, 216 actions each.

| Design | Damaged actions | Left for a person |
|---|---|---|
| shared account, plain retries | 180 | 0 |
| shared account, idempotency key | 138 | 0 |
| durable log, key, signed short-lived token | 138 | 0 |
| the same, plus lookup and a live check of its own token | 90 | 0 |
| the same, plus a check of the whole chain and no blind repeats | 15 | 75 |
| the same, plus settling times and voids | **0** | 75 |
| **this gateway** | **0** | 75 |

*Damaged* means done twice, sent after the revoke had returned, or reported wrongly.

So the recovery **rules** remove the damage, not the gateway as such: a workflow that follows the same rules does equally well.
Three things needed more than those rules:

- **Revoking during use.** With a check before each send, 89 of 100 revokes were followed by actions that the revoke
  had not reported, 324 in total. With the gateway's locks: none in 200 revokes, and its answer lists what may still land.
- **Agents that do not cooperate.** All 24 scripted attacks beyond the agent's authority failed; all 5 legitimate controls passed.
- **Explaining it later.** Every send can be checked again from signed messages. All 11 edits to sealed history or live tables were found.

```mermaid
flowchart LR
  P[Person] -- starts a task --> I[Token service]
  I -- signed grant --> A1[Agent] -- narrower grant --> A2[Sub-agent]
  A2 -- signed request --> G[Gateway x2]
  P -- approve, revoke --> G
  G <--> D[(PostgreSQL: grants, actions,<br/>budgets, events)]
  G -- only holder of the credentials --> T[Tools]
  D --> S[Sealer] --> W[Signed witness file]
```

## Quick start

Needs Node.js 24 or newer. PostgreSQL 18 comes with `npm ci`; no Docker, no accounts, no language model.

```bash
npm ci && npm run demo
```

The demo kills a gateway just before and just after money moves, cancels an agent in the middle of the chain, and compares
what the gateway says with the bank's ledger. It takes about 15 seconds. `npm test` runs the unit, integration and failure tests in about
two minutes and uses ports 4600-4679 on localhost.

## How it works

1. **Authority is an intersection.** The person and every grant from the root to the leaf must allow the action now. A child
   that asks for more gains nothing. Money and call budgets are shared by everything below a grant.
2. **One transaction commits to sending.** It locks the chain, checks it, reserves the budget and records the intent. A revoke
   needs the same locks, so each send comes either before it, and is on its receipt, or never.
3. **A retry is a new use of authority.** If the first request was lost, the retry is what causes the action. After a revoke
   the gateway looks up or voids; it never resends.
4. **The tool's abilities decide the recovery.** [One small function](src/decide.ts) picks the next step. A test walks
   every ordering of loss, delay, crash and revoke through it.
5. **The gateway remembers what the agent forgot.** A restarted agent that asks again gets the first action's result.
6. **An approval covers one exact action**, after names have been resolved to account numbers.
7. **History is sealed** in a hash chain with signed heads outside the database, and an auditor replays every rule.

More: [design](docs/design.md) · [interfaces](docs/interfaces.md) · [scored decisions](docs/decisions/README.md) · [study guide](LEARN.md)

## Evidence

Raw data and a page with charts are in [results](results); open [report.html](results/report.html) in a browser.

**Fault matrix.** 7 designs × 6 faults × 3 revocation cases × 4 tools × 3 runs = 1,512 actions. Every run gave the same counts. "Left for a
person" is the price of honesty: 15 emails with an unknown outcome, and all 60 email and key-only payments whose authority
was gone. The gateway leaves as many as the two careful workflows, not fewer.

**Revoking while the grant is in use**, through two gateways:

| How revocation is checked | Revokes | Followed by unreported actions | Longest use after the revoke | Revoke p50 / p99 |
|---|---|---|---|---|
| locks, 8 senders | 100 | **0** | none | 10 / 110 ms |
| locks, 32 senders | 100 | **0** | none | 38 / 145 ms |
| locks without the queue, 32 senders | 100 | 0 | none | 54 / 2,507 ms |
| check, then send | 100 | 89 | 15 ms | 12 / 88 ms |
| status cached for 1 s | 60 | 60 | 940 ms | 17 / 36 ms |
| 2 s token lifetime only | 20 | 20 | 1,991 ms | 17 / 29 ms |

**Cost.** At 50 actions per second the gateway adds about 7.7 ms to the median action (1.8 ms direct, 9.5 ms through it). Its p99 was
15 ms. The p99 of direct calls was 42 ms in the same test, so tails here mostly show the laptop. When all actions belonged to one task with a
budget, they queued: one of three runs reached a p99 of 2.3 s, the other two stayed at 16 and 20 ms.

**Parts going down.** With the token service gone for 20 s, 317 of 317 actions in running tasks succeeded, as did all 40 delegations and
all 40 revokes; no new task could start. With the database gone, almost nothing was accepted. Afterwards all 530 effects had a
matching record, without duplicates.

**A wrong assumption.** The ticket tool can only be looked up, and the gateway assumes that nothing lands later than 3.8 s after
its intent. Requests up to 3.5 s late did no harm. At 4 s, 4 of 6 tickets were duplicated or misreported; at 5 s, all 6. A second look
later caught the 5 misreported ones, but not the duplicates. The tool that can void was unaffected.

**Removing safeguards.** Taking away any one of eight safeguards broke its invariant in every experiment; with them in place, none broke.

**Targets set before measuring**

| Target | Result |
|---|---|
| 0 duplicates, 0 sends after a revoke, 0 wrong final answers | met |
| 0 effects missing from a revoke's receipt | met |
| revoke p99 at most 100 ms | **missed**: 110 ms with 8 senders, 145 ms with 32 |
| added p50 at most 10 ms, p99 at most 40 ms | met for ordinary tasks; **p99 missed** for one busy task with a budget |
| all out-of-scope attacks blocked, all controls pass | met: 24 of 24, 5 of 5 |
| at least 99.9% of actions succeed without the token service | met |
| every edit after sealing found; sealing p99 at most 1 s | met: 11 of 11; 138 ms |

Measured on 26 December 2026 on one Windows 11 laptop (16 logical cores, 13.7 GB, Node 24.15), often short of memory. Node processes sometimes crash by
themselves on it (exit code 3221226505). Such episodes were recorded as spoiled and repeated, not counted: 5 of 378 in the fault matrix, and one start of the revocation test.
To repeat everything: `npm run experiment:<name>` for each script in [package.json](package.json), then `npm run report`. That takes about 15 minutes.

## Limits

- **Tools, people and network faults are simulated.** Kills are real. The results show what each design does if a fault occurs, not
  how often faults occur. Everything ran on one laptop.
- **An injected agent can still misuse what its grant allows.** In the tests it emailed a stranger, because the task allowed any
  recipient. The gateway limits damage; it does not judge intent.
- **Not exactly-once.** For tools that can only be looked up, safety rests on an assumed longest delay. When requests were
  slower than assumed, duplicates appeared. Tools with neither key nor lookup need a person after every unknown outcome,
  and that person should not answer too soon: the request may still be on its way.
- **After a revoke, key-only tools also need a person.** That is the price of never resending without authority.
- **PostgreSQL is a single point of failure.** When it is down, nothing is sent.
- **The agent must not reach tools another way**, and the witness file and sealing key belong on a machine that the database
  administrator cannot reach. Here they are on the same one.
- An event can be edited unnoticed until it is sealed.
- Not a security audit, and not meant for production use.

## Prior work

The ideas are not new; the contribution is the combination, the public harness and the comparison.
[Permission to Retry](https://arxiv.org/abs/2610.31916) separates looking up an outcome from writing again.
[AID-Guard](https://arxiv.org/abs/2608.21159) orders revocation against a durable record and uses provider cancellation.
[agentic-os](https://github.com/redevops-io/agentic-os) combines narrowing grants, unknown states and probes.
[Tenuo](https://github.com/tenuo-ai/tenuo) narrows authority per argument. Also useful:
[Uber on agent identity](https://www.uber.com/blog/solving-the-agent-identity-crisis/),
[RFC 8693](https://www.rfc-editor.org/rfc/rfc8693), [Stripe on idempotent requests](https://docs.stripe.com/api/idempotent_requests).
No code was copied from them. In the work we read we did not find an experiment that revokes a middle hop
while a leaf action is unknown; the field moves fast, and we may have missed one.

Built with AI assistance (Claude Code). MIT licence.
