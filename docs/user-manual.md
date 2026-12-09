# FireControl operator manual

**Operator story.** As a wildfire response operator, I want to review current
conditions, approve a response plan, and see when execution needs my attention
so that I can revise the remaining work with a record of what already happened.

**Evaluator story.** As a project evaluator, I want to run the same local
simulation and reproduce a normal response, a recoverable acknowledgment
loss, and an escalation so that I can verify the operator workflow.

[Approval story](https://github.com/AaryakPawar/fire-control/issues/19) · [Demo story](https://github.com/AaryakPawar/fire-control/issues/25)

## Start the simulation

Install Node.js 22 with npm. Clone the repository and start the local server.

```sh
git clone https://github.com/AaryakPawar/fire-control.git
cd fire-control
npm ci
npm start
```

Open [the operator console](http://127.0.0.1:4173). Wait for **FireWatch live** and an incident snapshot with an observation time. The top bar shows **Local simulation**. FireWatch and FireSim run as local mocks.

To use the prebuilt demo, download the `firecontrol-local` artifact, unzip it, and extract `firecontrol-local.tgz` into an empty directory. Run `npm ci --omit=dev` and `npm run start:server` from that directory. Open the same console address. [Passing build and demo artifact](https://github.com/AaryakPawar/fire-control/actions/runs/48228676727)

The default `.firecontrol/` directory retains demo plans and audit history
across server restarts. Use a new directory for a clean session, for example
`FIRECONTROL_STATE_DIR=.firecontrol/manual-demo PORT=4174 npm start`.
Open [the alternate console](http://127.0.0.1:4174). Use one server per
state directory.

## Review, approve, and execute a plan

1. Review incident severity, zones, weather, and resources. Select **Refresh snapshot** to request an immediate update. If the feed becomes unavailable, review the last displayed snapshot and retry the refresh to resume planning.
2. Select **Create plan**. For the sample response, use **Deploy resource** with **Engine 01**, **Zone 01**, and **High** priority. Follow it with **Survey zone** using **Drone 01**, **Zone 02**, and **Normal** priority. Use **Add command** or **Remove** to change the command list.
3. Select **Save draft**, then **Validate**. The revision shows **Validated** and the commands remain **Queued**. If validation reports an error, use **Edit commands** to fix the affected row, save the revision, and validate it again. A survey assigned to an engine is an example of an invalid row.

   ![Validated two-command plan with operator name and the Approve revision button](media/plan-validation.jpg)

   *Figure 1. The validated plan lists both queued commands and the operator approval control before execution.*

4. Enter the operator name and select **Approve revision 1** for the first revision. Confirm the plan shows **Approved**.
5. Choose **Normal operation** under **Demo controls**, then select **Execute revision**. Watch each command move through **Accepted**, **Running**, and **Completed**.
   Expand **Request ID** to match submitted commands to the events in **History & audit**.

## Observe recovery and escalation

Choose **Lost acknowledgment · recoverable** before execution. A command becomes
**Unknown** while the plan is **Reconciling**. When the original request is
confirmed and the situation still supports the plan, dispatch continues under the
same approval. The audit records **Execution resumed**.

![Completed revision after acknowledgment recovery](media/acknowledgment-recovery.jpg)

*Figure 2. Revision 1 completed after FireControl confirmed the original requests and continued under its existing approval.*

Choose **Delivery unknown · no status** to see an unresolved submission. After three
unsuccessful lookups, the console displays **Operator action required**. The original
request remains **Unknown** and the later commands become **Held**. Inspect the
request ID and audit history. The simulation keeps checking status and only makes
a revised draft available after the original request reaches a known terminal state.

![Operator escalation with an unknown request and held survey](media/operator-escalation.jpg)

*Figure 3. Revision 2 escalated with the engine request Unknown and the drone survey Held.*

## Interrupt and replan

While the engine is **Accepted** or **Running**, select **Take drone offline**.
Verify that the plan is **Interrupted** and the queued survey is **Held**. Wait for
the engine’s status to settle. Select **Create revised plan** and replace the survey
with **Deploy resource** using **Engine 01** in **Zone 02**. Save, validate, approve,
and execute the new revision. Expand
the prior revision in **History & audit** to compare approvals and command outcomes.

## Restart a demo in progress

Stop and restart the server with the same state directory. The console restores
the approval, audit and submission IDs. Queued commands from an active revision
stay **Held**. FireControl checks any in-flight request by its original ID. The saved
plan and audit remain available while FireControl waits for a usable snapshot.

[FireControl repository and setup instructions](https://github.com/AaryakPawar/fire-control#readme) · [Part C implementation](https://github.com/AaryakPawar/fire-control/pull/33)
