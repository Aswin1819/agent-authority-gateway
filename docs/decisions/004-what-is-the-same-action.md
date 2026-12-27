# 004 When two requests are the same action

**Context.** A restarted agent plans again and asks for the same payment with a new request id.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Gateway fingerprint per task, with an explicit occurrence number | 5 | 4 | 4 | 4 | 4 | 5 | **65** |
| B. Key chosen by the client | 3 | 2 | 3 | 1 | 5 | 5 | 46 |
| C. Similar requests within a time window | 3 | 3 | 2 | 3 | 3 | 5 | 46 |

**A.** For: works when the agent has forgotten everything. Against: each tool must name its material fields; a wrong list hides or allows repeats.
**B.** For: standard. Against: depends on the memory of the party that crashed.
**C.** For: no tool manifest needed. Against: wrong in both directions, silently.

**Decision: A.**

**Would change it:** tasks in which identical actions are normal and frequent.
