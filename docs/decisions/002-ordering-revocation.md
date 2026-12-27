# 002 How revocation meets sending

**Context.** A check followed by a send leaves a gap in which a revocation can complete.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Row locks in the transaction that records the send | 5 | 5 | 5 | 3 | 4 | 5 | **69** |
| B. Short token lifetime | 2 | 3 | 2 | 1 | 5 | 5 | 43 |
| C. Cached status with pushed updates | 3 | 4 | 3 | 3 | 2 | 4 | 48 |
| D. Live check, then send | 4 | 2 | 3 | 1 | 5 | 5 | 49 |

**A.** For: revocation and send have one order, and in-flight actions can be listed. Against: one database round trip per action, and it must be up.
**B.** For: no shared state. Against: revocation takes as long as the lifetime.
**C.** For: fast. Against: a missed message is an unbounded delay.
**D.** For: simple; a small gap. Against: the gap is still there and nobody can say what fell into it.

**Decision: A.** B, C and D are measured too.

**Would change it:** a measured added latency far above the target, or tools reached from many regions.
