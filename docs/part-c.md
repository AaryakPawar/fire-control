# FireControl Part C local implementation

```mermaid
classDiagram
    class OperatorConsole {
      <<view>>
      React
    }
    class OperatorServer {
      <<HTTP adapter>>
      createOperatorServer()
      operations
    }
    class FireControl {
      <<application service>>
      save()
      validate()
      approve()
      start()
      tick()
    }
    class SituationEvaluator {
      <<domain rules>>
      commandIssue()
      evaluateSituation()
    }
    class DemoFireWatch {
      <<adapter>>
      nextSnapshot()
    }
    class DemoFireSim {
      <<adapter>>
      submitCommand()
      poll()
    }
    class Checkpoint {
      <<persistence adapter>>
      read()
      write()
    }
    OperatorConsole --> OperatorServer : JSON
    OperatorServer --> FireControl : workflows
    FireControl --> SituationEvaluator : evaluates
    FireControl --> DemoFireWatch : reads snapshots
    FireControl --> DemoFireSim : dispatches and reconciles
    FireControl --> Checkpoint : plan and submission intent
    DemoFireSim --> Checkpoint : mock status ledger
```

*Figure 1. Implemented console, application service, evaluation rules, and mock adapter dependencies. SituationEvaluator represents the rule functions in situation.mjs.*

FireControl owns a single incident and response plan per local process. Each save creates
a numbered revision. Validation checks resource availability, zone membership, and survey
capability. Approval records the operator name and revision. Starting requires that
revision to be approved and still valid against current conditions. Validation and approval bind to a canonical digest of the ordered command fields. FireControl rechecks that digest immediately before each submission.

FireControl polls FireWatch every second, with a separate gate for FireSim operations.
Each snapshot is evaluated even while a submission or lookup awaits its response. A
change in incident severity, loss of an assigned resource, removal of a zone referenced
by an active or queued command, or a feed failure can interrupt execution. Interruption
holds queued work and keeps checking in-flight work. Completed work stays in history
and is excluded from the initial replan draft. The new revision requires its own approval.

FireControl validates FireSim requests and responses against the shared schemas. It writes the request ID and immutable command payload to its checkpoint
before calling FireSim. The mock FireSim stores its own status ledger. An unanswered
submission reaches the acknowledgment deadline and pauses dispatch in Reconciling.
Reconciliation polls by request ID. A confirmed outcome resumes the current approved
revision when FireWatch still supports its pending commands. After three unsuccessful
status checks, FireControl escalates to the operator, changes the plan to Interrupted,
and holds queued work. A late result still updates the command record. Replanning
stays blocked while a command is unresolved. When the server restarts, the active
revision is interrupted, queued work
is held, and any in-flight request is checked using its saved ID. Checkpoint write
failure pauses dispatch and surfaces a storage error in the console.

### Timing and recovery targets

| Target for the local mock | Evidence |
| --- | --- |
| A new FireWatch check starts on each one-second polling interval when the previous intake has finished. An unsafe snapshot holds queued commands in the same intake cycle. | The delayed-ack test injects drone loss and asserts that the queued survey is held while the acknowledgment is still unresolved. |
| An unresponsive FireWatch, FireSim submission, or FireSim status call reaches its deadline after 750 ms, 2 s, or 1.5 s respectively under normal event-loop scheduling. | Tests use shorter configured deadlines with deliberately unanswered calls and assert feed failure, acknowledgment uncertainty, or status uncertainty. |
| A process restart preserves the approval, audit, and request ID before any further reconciliation. Dispatch remains paused until the operator approves a new revision. | Restart tests reopen the on-disk checkpoints at the submission and uncertainty stages and assert one submit for the recovered ID. |

## Verification

Node's built-in test runner and strict assertions exercise the contracts, adapters and workflow.
The Part C tests drive the coordinator with a deterministic mock clock and test the HTTP router
with request and response streams. The browser demo separately exercises the real loopback HTTP service.

| Use case | Expected outcome |
| --- | --- |
| Successful multi-command response | The second submission waits for the first to complete. Both complete with distinct request IDs. |
| Stale approval and concurrent edit | Saving generates a new draft. Stale mutation and execution requests return conflicts. |
| Invalid command data | An unavailable resource, incompatible action, or invalid zone prevents validation. |
| Drone lost during execution | New snapshots interrupt execution. The engine request continues to be tracked and the survey remains Held without a request ID. A freshly approved revision can finish. |
| Missing acknowledgment | One submission and repeated status lookups use the same request ID. A confirmed safe result lets the same approved revision proceed. |
| Unresolved delivery | Three unsuccessful lookups produce one escalation. The command stays Unknown and queued work stays Held. A late confirmation updates history without resuming the interrupted revision. |
| Material change during reconciliation | Drone loss interrupts the revision even if FireSim later confirms the original request. |
| Rejection or execution failure | FireSim's terminal status is recorded and later commands are held. |
| Snapshot changes after approval | Start refuses the now-invalid approval and makes zero FireSim submissions. |

[Workflow tests](../src/part-c/control.test.mjs) · [Recovery and deadline tests](../src/part-c/recovery.test.mjs) · [Run and demo instructions](../README.md) · [API reference](api/index.html)

The local verification run on Node 22.21.1 passed 76 tests, including 49 baseline
tests and 27 Part C tests. Production backend modules had 96.72% line coverage
and 91.58% branch coverage. Test files and the React bundle are outside these figures.
In the browser, a recoverable lost acknowledgment let revision 1 finish under its
original approval. Revision 2 escalated after three unsuccessful lookups and held its
survey. A separate loopback test stopped the Node process while the first command
was Submitting and reopened the same state directory.
The recovered plan showed the original command Completed, the survey Held, and a single
submission event for the original request ID.

The packaged app also passed the two scenarios raised in peer review: drone loss
held the survey while the engine retained its in-flight status, and a replacement
plan completed after fresh approval. A lost FireSim acknowledgment was reconciled
using the original request ID, with one submission. When delivery stayed unknown,
FireControl escalated and held the queued work.

## Scope

The mock deployment supports one server process per state directory and restores durable
checkpoints after process restart. Operator names are recorded as approval labels in the
local simulation. GitHub Actions builds and packages the simulation, runs tests
with coverage, and checks that the API reference regenerates reproducibly.

## Original story audit

This audit compares the live issue criteria read on December 6, 2026 with
the tested local copy. GitHub showed #11–#13 closed and #14–#25 open. The
local implementation builds on Part B commit `6649391`. The hosted main
branch was at `a90bae3`, which includes the subsequent Part B traceability PR.

| Story | Local implementation and evidence |
| --- | --- |
| [#11 FireWatch snapshot contract](https://github.com/AaryakPawar/fire-control/issues/11) | Schema fixtures and runtime validation cover missing and malformed snapshots. |
| [#12 FireSim request and status contracts](https://github.com/AaryakPawar/fire-control/issues/12) | Request and status schemas, contract fixtures, and identifier correlation tests. |
| [#13 Mock integrations](https://github.com/AaryakPawar/fire-control/issues/13) | Mock adapters run independently. The existing adapter factory supports injection. The packaged Part C launcher uses local mocks. |
| [#14 Review incident](https://github.com/AaryakPawar/fire-control/issues/14) | Live incident, timestamps, zones, weather and resources, with a manual refresh control. |
| [#15 Invalid or unavailable intake](https://github.com/AaryakPawar/fire-control/issues/15) | Invalid data and communication failures have distinct messages. The console retains the last usable snapshot, disables planning, and re-enables planning after a successful refresh. |
| [#16 Create plan](https://github.com/AaryakPawar/fire-control/issues/16) | Persistent draft ID and snapshot provenance, multiple editable commands, no dispatch before approval. |
| [#17 Edit and review](https://github.com/AaryakPawar/fire-control/issues/17) | Revisioned edits and removal, preserved original snapshot linkage, stale edit rejection. |
| [#18 Validate](https://github.com/AaryakPawar/fire-control/issues/18) | Backend identifies invalid fields by command, checks zones and resources, and preserves the saved draft on edit failure. |
| [#19 Approve](https://github.com/AaryakPawar/fire-control/issues/19) | Operator name, timestamp and explicit revision approval, with invalid and stale approval tests. The story expressly excludes automatic approval. |
| [#20 Submit commands](https://github.com/AaryakPawar/fire-control/issues/20) | Approved serial dispatch, persisted request payload, stable request ID, distinct acceptance and completion. |
| [#21 Acknowledgment and failures](https://github.com/AaryakPawar/fire-control/issues/21) | Deadline, same-ID reconciliation, safe continuation or escalation, and a newly approved retry after explicit rejection. |
| [#22 Monitor status](https://github.com/AaryakPawar/fire-control/issues/22) | Correlated state, confirmed timestamp and message, and stale/regressive state rejection. Saved command status remains visible during a FireWatch outage. |
| [#23 Audit history](https://github.com/AaryakPawar/fire-control/issues/23) | Persistent event, revision and command identifiers, source attribution, timestamps and approvals. The console displays saved evidence while it waits for a FireWatch snapshot. |
| [#24 Verify workflow](https://github.com/AaryakPawar/fire-control/issues/24) | 76 tests passed. The [merged implementation’s CI run](https://github.com/AaryakPawar/fire-control/actions/runs/48223826427) passed packaging, tests with coverage, and the generated API check. |
| [#25 Demonstrate MVP](https://github.com/AaryakPawar/fire-control/issues/25) | Reproducible browser demo and fault scenarios. The [operator manual](user-manual.md) includes setup, recovery steps, and screenshots. |

## Hosted submission evidence

- Jamal Akinlabi submitted a Comment review on `d2235a5`, then merged [PR #33](https://github.com/AaryakPawar/fire-control/pull/33) into `main` as [`d100765`](https://github.com/AaryakPawar/fire-control/commit/d1007658751b7c2b503fac1874f4072e08865f5e). [Peer review](https://github.com/AaryakPawar/fire-control/pull/33#pullrequestreview-6253809569)
- The [Part C build and tests](https://github.com/AaryakPawar/fire-control/actions/runs/48223826427) passed on `d100765` and produced the downloadable `firecontrol-local` package. The PR revision also passed the [FireWatch](https://github.com/AaryakPawar/fire-control/actions/runs/48182588347) and [FireSim](https://github.com/AaryakPawar/fire-control/actions/runs/48182588257) contract checks. [Generated API reference](api/index.html)
- Use the [Scrumboard](https://github.com/users/AaryakPawar/projects/1/views/1) for current acceptance status and the [sprint milestones](https://github.com/AaryakPawar/fire-control/milestones) for issue assignments. Native GitHub sub-issues track parent epic progress. The two [Part C implementation commits](https://github.com/AaryakPawar/fire-control/pull/33/commits) were recorded in December. Confirm individual contributions and delivery timing with the team when completing the course report.
- The [repository operator manual](user-manual.md) includes setup instructions and both demo screenshots. The Part C course report also requires the published GitHub Wiki manual.

## Parent epic acceptance evidence

| Epic | Verification evidence |
| --- | --- |
| [#1 Interface contracts and mock services](https://github.com/AaryakPawar/fire-control/issues/1) | The launcher uses the local simulation. The same workflow supports explicitly injected adapters for the normalized ports and rejects a missing adapter pair. FireWatch and FireSim runtime boundaries enforce their schemas. The course demo uses mocks under the professor's integration guidance. No live upstream operation was verified. |
| [#2 Incident and situation intake](https://github.com/AaryakPawar/fire-control/issues/2) | The incident screen supports continuous observation and manual refresh. Invalid fields and unavailable intake are distinct. A console check verified that a failed refresh disables planning until usable data arrives. |
| [#3 Response plan builder](https://github.com/AaryakPawar/fire-control/issues/3) | Drafts carry snapshot provenance, ordered commands and a numbered revision. Edits are saved without authorizing dispatch. |
| [#4 Plan validation and approval](https://github.com/AaryakPawar/fire-control/issues/4) | The backend reports field errors, records explicit approval and binds it to the exact validated command payload. Tests cover stale revisions and changes after validation. |
| [#5 Command submission](https://github.com/AaryakPawar/fire-control/issues/5) | Tests verify the final payload gate, schema validation, durable send intent, same-ID reconciliation, and escalation or safe continuation. |
| [#6 Command status and audit history](https://github.com/AaryakPawar/fire-control/issues/6) | Confirmed status includes a timestamp and correlated ID. Invalid or regressive status cannot erase the last confirmed result. A console check verified that stored status and audit events remain visible after opening the console during a FireWatch outage. |
| [#7 Quality, deployment and demo readiness](https://github.com/AaryakPawar/fire-control/issues/7) | The CI package, test suite, demo fixtures, generated API reference, and operator manual support an independent demonstration. |

Part D is reserved for UI presentation and visual polish. Functional acceptance is reviewed with the Part C implementation.
