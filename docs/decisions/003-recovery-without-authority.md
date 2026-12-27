# 003 Recovering after authority is gone

**Context.** An action was sent, its outcome is unknown, and a link in its chain has been revoked or has expired.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Every resend needs current authority; look up or void; else hold | 5 | 5 | 5 | 4 | 3 | 5 | **69** |
| B. Same-key resend under the original authority | 3 | 3 | 2 | 2 | 4 | 5 | 46 |
| C. Freeze everything for a person | 3 | 2 | 5 | 1 | 5 | 5 | 52 |
| D. Compensate automatically | 2 | 4 | 2 | 3 | 2 | 4 | 42 |

**A.** For: never causes an unauthorised effect. Against: key-only tools end up with a person.
**B.** For: finishes more work. Against: if the first request was lost, the resend causes the action after revocation.
**C.** For: safe. Against: asks people questions a lookup could answer.
**D.** For: can restore the state. Against: an undo is another action that needs authority, and may fail in the same way.

**Decision: A.** This follows *Permission to Retry* (arXiv 2610.31916).

**Would change it:** a rule that says an accepted order must be completed even after cancellation. Then B, stated openly.
