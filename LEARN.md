# Study guide

Read the [README](README.md) first and run `npm run demo`. Then work through this page with the code open.

## 1. The problem from first principles

**Delegation.** Alice asks a planning agent to handle her invoices. The planner asks a buying agent, which asks a
paying agent. The payer calls the bank. The bank sees one caller. If all agents share one account with every
permission, the bank cannot tell whether Alice wanted this, and one confused agent can use everything.

The first idea is to give each agent a signed note: "may pay acme, up to 50". That limits what it can do. It leaves
two holes. A signed note stays valid after Alice changes her mind, because the reader of the note does not ask her. And
nothing stops an agent from writing a more generous note for the next one, unless every reader checks the whole chain.

**Unknown outcomes.** The payer sends "transfer 700" and the connection dies. There are two possible worlds: the
request was lost, or the answer was lost. From the sender's side they look the same. No amount of clever waiting
changes that; it is a property of messages between two computers. So the system must hold a third state next to "done" and
"failed": *unknown*. Then it can ask for evidence.

**Where they collide.** Common advice says: send an idempotency key and retry. The bank ignores the second copy, so
the retry is harmless. Harmless *if the first copy arrived*. In the other world the retry is the first copy that
arrives, so the retry is what moves the money. Now suppose Alice cancelled in between. The retry has just done something
she had forbidden.

> **A retry is a new use of authority.** This sentence explains most of the design. The idea is not ours; see
> *Permission to Retry* (arXiv 2610.31916).

Without a retry, how do we learn the truth? It depends on what the tool offers:

- **Void:** "make sure reference 42 never happens". The answer is "too late, it happened" or "it never will". Both are certain.
- **Look up:** "did reference 42 happen?" *Yes* is certain. *No* only means "not yet", because the request may still be
  on its way. After the longest possible delay, *no* becomes *never*. That delay is an assumption about the tool.
- **Key only:** a repeat is safe but is also an action. Without authority, there is no safe way to ask.
- **Nothing:** no program can find out. A person must.

**Revocation.** "Revoked" can mean "written down" or "nothing more can happen". Between the two lie requests that have
already left. A system cannot call them back, but it can know exactly which they are. That is what the receipt is.

## 2. The code, in reading order

| Step | File | What to look for |
|---|---|---|
| 1 | [src/authority.ts](src/authority.ts) | `permitted`: every layer must say yes. Nothing compares a child with its parent, because an intersection cannot grow |
| 2 | [src/decide.ts](src/decide.ts) | the recovery table as one pure function of about 15 lines |
| 3 | [src/explore.ts](src/explore.ts) | walks every ordering of loss, delay, crash and revoke through the real `decide` |
| 4 | [src/manifest.ts](src/manifest.ts) | what the gateway believes about each tool; `material` defines "the same action" |
| 5 | [src/gateway/schema.sql](src/gateway/schema.sql) | the grant tree with its `path`, the unique key on actions, `events` |
| 6 | [src/gateway/core.ts](src/gateway/core.ts) | read `#authority`, `act`, `#commitSend`, `#deliver`, `#record`, `revoke`, `#recover` in this order |
| 7 | [src/gateway/audit.ts](src/gateway/audit.ts) | the sealer, and a check that rebuilds every permission from signed messages alone |
| 8 | [src/tools.ts](src/tools.ts) | the simulated services and their faults; `effects` is the truth |
| 9 | [src/baselines/worker.ts](src/baselines/worker.ts) | the six competing designs, as a table of switches |
| 10 | [src/lab/episode.ts](src/lab/episode.ts) | how a kill, a revoke and a restart are placed exactly, and how results are judged |

**One payment, step by step.** The payer signs the whole request with its own key. The gateway checks the signature,
time and nonce. It resolves "acme" to an account number. In one transaction it locks Alice's row and the grants from
the root to the payer, checks them, inserts the action (or finds the earlier one), reserves the budget, marks it `sent`
and writes an event. It commits. Only then does it call the bank. The answer is recorded in a second transaction.

**Why the lock matters.** `revoke` updates one of the rows that the first transaction holds. PostgreSQL makes one wait
for the other. If the revoke wins, the payment sees `revoked_at` and stops. If the payment wins, the revoke waits until
the payment's record is committed, so its next query, the receipt, must see it. There is no third case. A second, queued lock keeps a busy agent from
overtaking a waiting revoke again and again.

## 3. Decisions and what was rejected

Each has a [scored record](docs/decisions/README.md).

1. **A grant tree in the database, not self-contained tokens.** Tokens that can be narrowed offline (macaroons,
   Biscuit) are elegant. Here every action needs the database for revocation, budgets and the action record, so being
   offline buys little. Each edge is still signed by its parent, so the audit does not have to trust the database.
2. **Row locks, not a check followed by a send.** The check leaves a gap of a few milliseconds. The gap is small, but
   nobody can say what fell into it.
3. **No resend without current authority.** The price is that a key-only tool ends in `held` after a revoke.
4. **The gateway decides what "the same action" is.** A restarted agent has forgotten its idempotency key. The gateway has not.
5. **Seal the history in the background.** Sealing inside each transaction would make all tasks wait for one row. The
   price is a short window in which an event can be edited unnoticed. We measure it.
6. **Real processes against simulated tools.** Real enough to be killed, simple enough to be judged exactly.

## 4. Exercises

Predict first, then run. Answers are in section 5.

1. **Believe a "no" too early.** In `src/decide.ts`, delete the line that returns `'wait'`. Which unit test fails, and what
   story does its trace tell? Print `explore(...).violations` to read it.
2. **Remove the locks.** Start the gateways with `MODE=check` (see `tests/integration/gateway.test.ts`). Predict which of the integration tests fail. Run
   them several times. Then run `npm run experiment:race`. What does that say about tests for races?
3. **Give the email tool a lookup.** Change its entry in `src/manifest.ts` and allow it in `src/tools.ts`. How does the number
   of actions left for a person change in `npm run experiment:faults`? What did it cost the tool's owner?
4. **Make two payments one.** Add `note` to the `material` list of `pay`. A restarted agent words its note slightly
   differently. What happens?
5. **Lie about the tool.** Run the tools with `SETTLE_MS=500`, so that the gateway believes that requests land faster
   than they do. Which tool suffers, and does the system notice?
6. **Rewrite history.** With the laboratory running, change an amount in `events` and run the audit. Then also recompute
   all hashes. What still gives you away? What would you need to steal to succeed?
7. **Harder: design it.** The database is now replicated to a second region that can take over. Which invariant breaks
   first if replication is asynchronous, and what would you change?

## 5. Answers

1. `explore.test.ts`, "every ordering is safe for a tool with: lookup". The trace reads: send, time passes, lookup says
   absent, resend, first request arrives, second arrives. One ticket has become two.
2. The test "nothing outside the receipt lands" fails, usually but not in every single try, because the gap lasts only
   milliseconds. The race experiment tries many times. A passing test
   does not show that a race is absent. The argument about locks does; the experiment checks that the argument was applied.
3. Email actions with an unknown outcome are settled by lookup and no longer wait for a person. The tool's owner must store
   a reference with every message, make it searchable, and be honest about the longest delay.
4. The gateway sees two different payments and makes both. A fingerprint is only as good as its list of material fields.
5. The ticket tool gets duplicates, or a ticket after `stopped`. The second case is found later: the gateway looks once more
   after three settling times and records a `contradiction`. A duplicate is not found this way, because both copies
   have the same reference and a lookup returns one. The transfer tool does not suffer, because a void needs no assumption about time.
6. After a simple edit the chain breaks at that event. After recomputing, the signed heads in the witness file no longer
   match. To succeed you must also change the witness file *and* hold the sealing key. This is why both must live
   somewhere that the database administrator cannot reach. In this repository they are on the same computer.
7. I2 and I3. A revoke or a `sent` record that was confirmed but not yet copied is lost in the takeover. The new primary
   would allow the revoked grant, or send again. Either confirm only after the second region has the record, which costs
   a round trip per action, or treat every action from the last seconds before the takeover as `unknown` and ask people to repeat recent revokes.

## 6. Interview questions

**1. Explain the project in one sentence.**
A gateway that lets an agent act only while the person and every agent above it still allow it, and that finds out
what happened after a crash without ever repeating an action it no longer has permission for.

**2. Why is an idempotency key not enough?**
It stops duplicates. It does not stop a retry from being the first copy to arrive. If permission was withdrawn in between, the
retry does something forbidden. Keys also expire, and they live in the memory of the party that crashed.

**3. Is this exactly-once?**
No. For tools that can void, the outcome is always learned. For lookup-only tools it rests on an assumed longest delay.
For tools with nothing, we send at most once and ask a person. No protocol on our side alone can do better.

**4. How fast is revocation?**
Two answers. After the call returns, no new send starts: that is a property of the locks, not a speed. Requests that already
left may still land, and the call returns their list. The time for the call itself is measured in the README.

**5. Why not just use tokens that live for one minute?**
Then a revoke takes up to a minute, and every agent needs the token service every minute, so it becomes a part whose
failure stops everything. Short life is a good second line. Grants here expire too.

**6. A hostile one: your database is a single point of failure.**
Yes. When it is down nothing is sent. For actions that move money, stopping is the right failure. The alternative is to
act without a record, which is how duplicates and unexplained effects appear. High availability would come from
synchronous replication, with the cost discussed in exercise 7.

**7. How does a child grant that asks for too much get stopped?**
It is not rejected; it is useless. The gateway asks every grant from the root down, and the parent says no. Comparing two rule
sets to decide which is narrower is hard to get right. Evaluating both is easy.

**8. Why does the gateway not read the `act` claim of RFC 8693?**
The RFC says that nested actors are informational and must not be used for access decisions. The chain is therefore a
record of its own, in which each link is signed by the holder of the previous one.

**9. What does prompt injection still achieve?**
Everything the grant allows. In our tests an injected agent sends an email to a stranger, because the task allowed email to
anyone. The gateway limits the damage; it does not judge intent. The remedy is a tighter grant or an approval rule.

**10. What exactly does a person approve?**
A digest of the task, tool, all values and the occurrence number, after names have been resolved to account numbers. The person's
app recomputes it from what it shows. Changing the payee's account later has no effect.

**11. Could an attacker split a payment to stay under the approval limit?**
Yes, if the grant has no budget. A total budget is what stops it, and budgets are shared by the whole subtree. The
approval limit alone is not a control on totals.

**12. Two gateways recover the same action. What prevents a double resend?**
A claim with `for update skip locked` raises the action's epoch. Before a resend the row is locked again and the epoch
compared. The slower one finds a different epoch and leaves. Proof from the tool is accepted from either, because it is a fact.

**13. A gateway freezes after its commit and wakes up a minute later. Does it send?**
It checks how long ago it committed and refuses after 500 ms. A freeze between that check and the send is still
possible. For lookup tools the settling time must cover it. For a void it does not matter.

**14. How do you know your tests can fail?**
There is a switch for removing each safeguard. With it removed, the matching invariant breaks, in the tests and in a published
table. That exercise found a real hole: my first "late request" was not late enough to test the settling rule. A review
then found another: I judged the gateway by its database and the others by their answers.

**15. Hostile: you wrote the baselines, so of course you win.**
The best baseline ties with the gateway in the fault matrix, 0 of 216 each, and the table says so. It follows the same recovery rules. What it
cannot do is close the race between check and send, produce a receipt, or restrain an agent that does not follow its workflow. The race is
measured separately, on the gateway with its locks switched off, not on that workflow itself.

**16. Hostile: your tools are fake.**
Yes. The faults are chosen, not observed, so the results say what each design does *if* a fault occurs. They say nothing about how
often it occurs. The kills are real.

**17. What about undoing an action after a revoke?**
An undo is another action, needs its own authority and can have an unknown outcome too. The gateway does not do it by itself.

**18. What is the first thing to break at 100 times the load?**
A single busy task with a budget, since its actions queue on one row while the transaction reaches the disk. Next, the
sealer. Splitting the budget into parts per gateway would trade exact limits for speed.

**19. What would you build next?**
A real payment sandbox with cancellation, and per-tool settling times taken from measurements instead of a constant.

**20. What did you get wrong along the way?**
Several things, all in [section 11 of the design](docs/design.md). The three that taught me most: I ordered events by clocks of
different processes, which disagreed by up to 5 ms. The gateway told an agent "refused" about a payment that had happened, and my own scoring hid it.
And recovery resent a payment although the person had tightened the approval rule in between.

## 7. The two-minute explanation

"Companies are letting AI agents act for people, and agents pass work to other agents. I asked a narrow question. Suppose someone in the
middle of that chain is cancelled at the moment when a payment was sent but no answer came back. What can still happen?

The usual answer is to retry with an idempotency key. That prevents duplicates. But if the first request was lost, the retry is what makes the
payment, and now nobody has authorised it. So a retry is a new use of authority. That idea comes from recent papers. I built a gateway around it and,
more importantly, a fair test.

I took seven designs, from a shared account to a careful durable workflow, killed their processes at the same steps, and revoked the same grants.
A durable workflow with keys and signed tokens damaged 138 of 216 actions. My gateway damaged none. But a workflow that follows the same recovery rules
also damaged none, and I say so, because it means the rules matter more than my product.

The gateway earns its place elsewhere. It records each send in the same transaction that locks the permission, so a revoke returns the
exact list of actions that may still land. With an ordinary check before sending, 89 of 100 revokes were followed by actions nobody had reported. With the
locks, none in 200.

It has a price: about 8 milliseconds per action, a database that must be up, and some cases that only a person can close. I missed my target for the slowest
revokes: 110 milliseconds instead of 100. And the tools are simulated, so it shows what happens if a fault occurs, not how often."

## 8. Resume bullets

- Personal project: designed and built an authority gateway for AI agents (TypeScript, PostgreSQL) in which delegation only narrows, a retry needs current
  authority, and each revoke returns the actions that may still land; no unreported action in 200 revokes under load, against 89 of 100 for a check before sending.
- Compared seven designs under identical process kills, late messages and revocations (1,512 actions): the gateway damaged 0 of 216, a durable workflow with
  idempotency keys and signed tokens 138 of 216; also published that a workflow using the same recovery rules matched it.
- Tested the guarantees with an exhaustive search of the recovery logic, random crash schedules, 24 scripted attacks and the removal of each of eight safeguards; median cost 7.7 ms per action.

**Before you use them:** be ready to say "simulated tools, one laptop, built with AI assistance", and to explain why the matching workflow does not make the project pointless (question 15).
