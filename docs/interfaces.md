# Interfaces

The contract between the parts. Ports are on 127.0.0.1 only. A second laboratory on the same machine adds 20 to each.

| Process | Port | Holds |
|---|---|---|
| PostgreSQL | 4600 | databases `gateway`, `tools`, `baseline` |
| Token service | 4601 | the private key that signs root grants |
| Gateway 1, 2 | 4610, 4611 | the tool credential, the audit sealing key |
| Tools | 4612 | the ledger of real effects: the experiments' source of truth |

## Authority

```ts
type Cap = { tool: string; where?: Record<string, { eq?: Json; in?: Json[]; max?: number }> };
type Limits = { caps: Cap[]; exp: number; calls?: number; amount?: number };
```

A grant allows an action if at least one `Cap` names the tool and **every** field rule in it holds; a rule on a
missing field fails. The person's entitlements are a list of `Cap` too. An action needs a yes from the person and from
every grant. `calls` and `amount` are budgets shared by everything below the grant. `approval` rules belong to the
person's entitlement, not to the agent's grant, so an agent cannot drop them.

## Signed messages

`{ body, key, sig }`, Ed25519 over a canonical JSON form (sorted keys, no undefined, finite numbers) with a purpose
prefix, so that a signature made for one use is never valid for another.

| Purpose | Signed by | Body |
|---|---|---|
| `start` | person | person, first agent's key, limits, time, nonce |
| `root` | token service | id, person, holder key, limits |
| `delegate` | parent's holder | id, parent, holder key, limits |
| `act` | leaf's holder | grant, tool, args, occurrence, time, nonce |
| `approve` | person | action id, generation, digest, time, nonce |
| `revoke` | person, or the holder of an ancestor | grant id, time, nonce |
| `settle` | person | action id, generation, digest, what happened, time, nonce |

## Gateway

| Call | Answer |
|---|---|
| `POST /grants` | stores a root or delegated grant after checking its signature and parent |
| `POST /act` | `done`, `failed`, `refused`, `stopped`, `needs_approval`, `unknown` or `held`, with the action id. After a revoke, an agent that asks about its own earlier action learns that action's state |
| `POST /approve` | dispatches the action if the digest matches the stored one |
| `POST /revoke` | receipt: revoked at, plus every action below the grant whose outcome is still open |
| `POST /settle` | a person closes a held action |
| `POST /why` | to the person: chain, approval, attempts, seal positions |

## Tools

| Tool | Abilities | Settling time |
|---|---|---|
| `transfer` | key, lookup, void | not needed |
| `ticket` | lookup | 2.5 s |
| `pay` | key, remembered for 20 s here | must be shorter than the key's lifetime |
| `email` | none | unknown |

`POST /call/:tool` with `x-ref`; `GET /lookup/:tool/:ref`; `POST /void/:tool/:ref`. Every effect adds one ledger row:
tool, material fields, reference, arrival time, effect time. Faults are requested by the experiment, never by a system under test.

## Kill points

Named the same in every system: `before-intent`, `after-intent` (recorded, not sent), `after-send` (request handed over, no
answer yet), `after-effect` (answer received, not recorded), `after-record` (recorded, caller not told). A process
reaching the chosen point reports it and waits to be killed.

## Action states

```mermaid
stateDiagram-v2
  [*] --> needs_approval
  [*] --> refused
  [*] --> sent
  needs_approval --> sent: approved, still allowed
  needs_approval --> refused
  sent --> done
  sent --> failed: tool said no
  sent --> unknown: no answer, or the gateway died
  unknown --> sent: allowed, and repeat is safe
  unknown --> done: lookup or void found it
  unknown --> stopped: voided, or not found after the settling time
  stopped --> done: a second look found it (contradiction)
  unknown --> held: cannot be learned
  held --> done: person says so
  held --> stopped: person says so
  stopped --> sent: asked again, next generation
  failed --> sent: asked again, next generation
```
