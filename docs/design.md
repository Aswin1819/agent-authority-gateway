# Design: agent authority gateway

Written on 26 December 2026, before anything was measured. Targets in section 9 were set then. Later
changes are listed in section 11 and never edited silently.

## 1. Problem

A person asks an agent to do a task. The agent hands parts of it to other agents. One of them asks a tool to
move money, and the connection dies before the answer arrives. While nobody knows whether the money moved,
the person cancels one agent in the middle of the chain.

Three questions are now tangled together:

1. **Authority.** Was the action allowed by the person, and by every agent it passed through?
2. **Revocation.** Which effects can still happen after the cancellation returned?
3. **Unknown outcome.** May the system try again? A retry is a new use of authority that may be gone.

Each has a common answer that fails when combined with the others. A signed token stays valid after the
cancellation. An idempotency key makes a retry safe from duplicates, but if the first request never
arrived, the retry *causes* the action, now without permission. A lookup that says "not found" is
no proof while the first request can still arrive.

**The question:** when any link in a delegation chain is cut while an action's outcome is unknown, what can
still happen, and how do common designs compare when their processes are killed at the same points?

## 2. What exists and what is different here

The ideas are not new. *Permission to Retry* (arXiv 2610.31916) shows that looking up an outcome and
writing again are separate permissions. *AID-Guard* (arXiv 2608.21159) orders revocation against a durable
"submitted" record and uses provider cancellation as proof. *agentic-os* combines narrowing grants, unknown
states and probes in open source. *Tenuo* narrows authority per argument. This project adopts those rules.

What we did not find in the work we read, and what this project adds, is measurement:

- revoking a **middle** hop while a leaf action is unknown, on running processes;
- a public head-to-head in which strong simple designs (durable log + key + fresh authority check + lookup)
  meet the same kill points, late deliveries and revocations as the gateway;
- a **revocation receipt**: the revoke call returns the exact list of actions that may still land, and
  the experiments check that nothing outside the list ever does.

## 3. Requirements

- R1. An action runs only if the person, the task and every hop allow it *now*.
- R2. A hop can pass on less authority, never more, including money and call budgets.
- R3. After `revoke` returns, no new send starts under the revoked link or anything below it.
- R4. An approval covers one exact action. Changed values need a new approval.
- R5. A crash at any step produces neither a duplicate nor a silent loss. If the truth cannot be
  learned, the action is held for a person, and says so.
- R6. Any effect can be traced to the person, the chain, the approval and the attempts, and later edits
  to that history are detectable.
- R7. Running tasks continue when the token service is down. Revocation does not need it either.

**Non-goals.** Detecting prompt injection. Judging whether an allowed action is wise. Real identity
login. Multi-region operation. Undoing effects automatically.

## 4. Capacity estimate

Assume 1,000 people, 20 agent tasks each per day, 15 actions per task: 300,000 actions a day, 3.5 per
second on average and about 35 at a tenfold peak. At about four audit events of 0.5 KB per action, history
grows by 0.6 GB a day. One PostgreSQL server is enough. The design problem is correctness, not volume;
the only hot spot is the row of a single busy task.

## 5. Options

Scored records: [decisions](decisions/README.md). In short: grants are a tree in PostgreSQL rather than
self-contained tokens; revocation and sending are ordered by row locks; a resend always needs current
authority; the gateway, not the agent, decides whether two requests are the same action; the audit is
sealed in the background.

## 6. Chosen design

```mermaid
flowchart LR
  P[Person] -- starts task --> I[Token service]
  I -- signed root grant --> A1[Agent]
  A1 -- narrower grant --> A2[Sub-agent]
  A2 -- signed request --> G[Gateway x2]
  P -- approve / revoke --> G
  G <--> D[(PostgreSQL: grants, actions, budgets, events)]
  G -- the only holder of tool credentials --> T[Tools]
  R[Recovery worker] <--> D
  R -- lookup / void / resend --> T
  D --> S[Sealer] --> W[Witness file]
```

**Grants.** The token service signs a root grant: person, first agent's public key, permissions, budgets,
expiry. An agent delegates by signing a child grant for another key. The gateway stores the tree. An action
must be allowed by the person's current entitlements **and** by every grant from the root to the leaf.
Authority is an intersection, so a child that asks for more gains nothing. Requests are signed by
the leaf's key over the whole body with a time and nonce, so a stolen grant id is useless alone.

The chain is a separate record, not nested `act` claims: RFC 8693 says prior actors in `act` are
informational and must not drive access decisions.

**One transaction to commit to sending.** Lock the person row and the grant rows from root to leaf, check
authority and approval, reserve the budget in every grant that has one, write the action as `sent`,
append the audit event, commit. Only then call the tool. `revoke` updates one of the locked rows. So it either
comes first and the send is refused, or comes after and the action appears in its receipt.

**Action identity.** The gateway computes a fingerprint from the task, tool and the fields that the
tool's manifest marks as material. The same fingerprint again returns the first action, even from a restarted
agent with a new request id. A deliberate repeat must say `occurrence: 2`, and is refused while the first is
unsettled. Names that could change later (a payee's bank account) are resolved before approval, so what was
approved is what is sent.

**Recovery.** One pure function, `decide`, picks the next step from the tool's abilities, the current
authority and the clock:

| Tool can | Authority still valid | Authority gone |
|---|---|---|
| **void** by reference | resend with the same key | void: either it already happened, or it now never will |
| **look up** only | not found *after the settling time* → resend | not found after the settling time → stopped |
| **deduplicate** by key only | resend inside the key's lifetime, else hold | hold: a resend could cause the action |
| **none** | hold | hold |

*Settling time* is the longest a request can wait in the network or the tool and still take effect, counted from the
latest moment it can leave the gateway. A second lookup, three settling times later, tests the
assumption, unless the same action has been started again in between. It is an
assumption about the tool, written in its manifest. Looking up and voiding use the gateway's own narrow
permission, so revocation never removes the ability to learn the truth. Reserved budget is released only
when the action is proven not to have happened.

**Audit.** Events commit in the same transaction as the state they describe. A sealer links them in a hash chain
and signs the head into a witness file outside the database. The auditor replays the events: for every send it checks the
signatures, permissions, budgets, approval and revocations again, and compares the result with the live tables.

## 7. Invariants

| # | Invariant |
|---|---|
| I1 | Effective authority never grows along the chain |
| I2 | No send is committed after a revoke of any ancestor has returned |
| I3 | At most one effect per fingerprint and occurrence |
| I4 | A final state (`done`, `stopped`, `refused`) agrees with the tool; anything else is visibly open |
| I5 | Spent plus reserved never exceeds any budget in the chain |
| I6 | An approval is used for one digest only |
| I7 | Every effect has a complete sealed trail; an edit after sealing is detected |

I3 and I4 depend on assumptions about the tools: the settling time for lookup-only tools; for key-only tools, that no
request stays under way for longer than the key is remembered; and that tools can be reached only through the gateway.
They also assume that the gateway process is not frozen for long between its deadline check and the send. For tools
that can void, I3 and I4 need no assumption about time.

## 8. Failure modes

| Failure | Behaviour |
|---|---|
| Gateway dies before commit | nothing happened; the agent asks again |
| dies after commit, before send | recovery cannot tell this from the next row, and treats both alike |
| dies after send | recovery by the table above |
| Gateway pauses, then sends late | it checks a send deadline first; the settling time covers the rest; a void covers it exactly |
| Tool applies the request late | settling time, or void |
| Token service down | no new tasks; running tasks, delegation and revocation continue |
| PostgreSQL down | nothing is sent: fail closed |
| Database dies while the sealer commits | the witness may hold a head the database never had: a false alarm, never a missed edit |
| Two gateways recover the same action | a claim with an epoch; the older claim cannot record a guess |

## 9. Experiments and targets

Every number comes from a script and is compared with the tool's own ledger, which no system under test
can write to directly.

| Experiment | Target set in advance |
|---|---|
| E1 fault matrix: 5 systems × 6 faults × 3 authority events × 4 tools, 3 runs | gateway: 0 duplicates, 0 effects caused by a send after revocation, 0 final states that disagree with the tool |
| E1 human load | gateway holds actions only for tools with no abilities, and for key-only tools after revocation |
| E2 revocation race, 100 revokes per mode under load through two gateways | 0 sends after revoke returned; revoke p99 ≤ 100 ms; 0 effects missing from the receipt |
| E3 overhead at 50 actions/s against calling the tool directly | added p50 ≤ 10 ms, p99 ≤ 40 ms |
| E4 attacks, with legitimate controls | all out-of-scope attacks blocked, all controls pass |
| E5 token service down 20 s | ≥ 99.9% of running tasks' actions succeed; revocation still works |
| E6 audit tampering | every planted edit after sealing found; sealing lag p99 ≤ 1 s |
| E7 settling time set too short | duplicates are *expected*; report where they begin |
| E8 ablation: remove one safeguard at a time | each removal breaks its invariant |

**Systems compared.** (1) shared service account with plain retries; (2) shared account with an idempotency
key; (3) durable step log + key + signed short-lived token; (4) the same, plus a live authority check
before each attempt and a lookup before each retry: the strong simple alternative; (5) the gateway.

**Expected to look bad for the gateway:** more actions left for a person; an extra write per action; an
injected agent can still misuse whatever its grant allows.

## 10. What is simulated

Tools, people, identity login and network faults are simulated on one computer. Agents are scripts, and the
"injected" agent obeys any instruction it reads. No language model is involved. Kills are real process kills.

## 11. Changes after building and measuring

The targets in section 9 are unchanged. These parts of the experiments changed, and why:

1. **Late requests now land after 2.0 s instead of 1.0 s**, and the ticket tool's settling time is 2.5 s instead of 1.5 s.
   The gateway starts recovery after 1.5 s, so a request that was 1.0 s late had already landed, and the settling
   rule was never tested. The ablation test showed it: removing the rule broke nothing.
2. **"Before or after the revoke" is decided by a counter in the tool process, not by timestamps.** In the first full run
   one episode blamed a baseline for an effect that must have come first. Clocks of separate Node processes on the test
   machine differed by up to 5 ms, about as long as a revoke takes. All results from that run were discarded.
3. **Seven systems instead of five.** The strong simple design became three: one checks its own token before each
   attempt; one checks the whole chain and never repeats blindly; and one also knows settling times and voids.
   The last was added after a review said that the comparison was unfair without it.
4. **Database loss** was added to E5.
5. **The gateway is judged by what it tells the agent**, like the other systems. The first version read the gateway's
   database instead. That hid a defect: after a revoke, an agent that asked about its own finished action was told
   only "refused". Now it is told that the action happened.
6. **The auditor was too weak.** It checked signatures but not whether they allowed the send. It now replays every
   rule, reports a missing witness, and compares the live tables.
7. **Senders and revokes now queue.** With row locks alone, new senders could overtake a waiting revoke. E2 measures both.
8. Smaller defects found in review and fixed: a replayable start request, statements and approvals not bound to one
   generation, empty rules that restricted nothing, and a budget not charged after a contradiction.
9. **E5 found a crash.** When the database died during a query, both gateways exited instead of refusing work and
   reconnecting. A missing error handler; fixed, and E5 repeated.
10. **A random schedule test was written by a separate tester** (`tests/failure/chaos.test.ts`). I1-I6 held in all eight
    seeds. It found these defects around them, now fixed: a resend ignored an approval rule tightened after the first
    attempt; a start request could be used twice after the token service restarted; the auditor raised a false alarm
    during recovery and stopped at a torn witness line; an agent could make its own action look unexplained by sending a
    number for a grant id; and a very deeply nested message could stop the sealer.
11. All published numbers come from runs after these fixes.
