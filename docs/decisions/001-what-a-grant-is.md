# 001 What carries authority

**Context.** Each hop must hold less authority than the one before, and any hop must be revocable.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Self-made chain of signed blocks | 5 | 5 | 3 | 3 | 3 | 5 | 61 |
| B. Biscuit library | 5 | 3 | 5 | 2 | 3 | 4 | 57 |
| C. Grant tree in PostgreSQL, each edge signed by its parent | 5 | 3 | 5 | 2 | 5 | 5 | **63** |
| D. New signed token from the token service per hop | 3 | 4 | 3 | 2 | 4 | 5 | 52 |

**A.** For: narrowing works offline. Against: a home-made token format is a classic source of holes.
**B.** For: reviewed format, offline narrowing. Against: its rules live in another language; revocation still needs a database.
**C.** For: direct revocation of any ancestor; nothing secret travels. Against: delegation needs the gateway to be up.
**D.** For: familiar (RFC 8693). Against: tokens are not linked, so revoking a parent does not reach its children.

**Decision: C.** I expected A to win because it teaches more. The scores favoured C, and rightly: every action needs the database anyway, so narrowing offline buys little.

**Would change it:** agents that must delegate or act while cut off from the gateway. Then B.
