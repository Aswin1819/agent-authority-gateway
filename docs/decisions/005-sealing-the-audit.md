# 005 How the audit resists editing

**Context.** History must commit with the state it describes, and later edits must show.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Events in the same transaction, sealed in the background | 4 | 5 | 4 | 3 | 3 | 5 | **61** |
| B. Hash chain extended inside every transaction | 4 | 4 | 5 | 2 | 4 | 5 | **61** |
| C. Ordinary log table | 1 | 1 | 1 | 1 | 5 | 5 | 31 |

**A.** For: actions do not queue behind one another. Against: events are editable until sealed; the delay must be measured.
**B.** For: no unsealed window. Against: all actions in the system wait for one row until the disk confirms.
**C.** For: trivial. Against: an administrator can rewrite it.

**Decision: A.** A tie on points. I chose A because B would make one lock shared by every task, just where revocation needs short locks.

**Would change it:** a need to detect an edit made within the first second.
