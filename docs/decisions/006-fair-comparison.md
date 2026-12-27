# 006 What to compare with, and how real

**Context.** The result depends on how strong the alternatives are and how real the faults are.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Own baseline workers as real processes, killed at the same points, against simulated tools | 5 | 4 | 4 | 4 | 4 | 5 | **65** |
| B. Real workflow engine and payment sandbox | 5 | 4 | 5 | 4 | 1 | 1 | 54 |
| C. Pure simulation | 2 | 3 | 2 | 2 | 5 | 5 | 45 |

**A.** For: same faults for all; anyone can run it. Against: I wrote the baselines, so their code must be easy to inspect.
**B.** For: most convincing. Against: needs accounts and more memory than this machine has.
**C.** For: fast and complete. Against: says nothing about real processes.

**Decision: A,** plus an exhaustive search of the recovery function for the orderings that kills cannot reach.

**Would change it:** access to a larger machine and a sandbox account. Then B for the main case.
