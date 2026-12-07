# FireControl operator manual

**Operator story.** As a wildfire response operator, I want to review current
conditions, approve a response plan, and see when execution needs my attention
so that I can revise the remaining work with a record of what already happened.

**Evaluator story.** As a project evaluator, I want to run the same local
simulation and reproduce a normal response, a recoverable acknowledgment
loss, and an escalation so that I can verify the operator workflow.

[Approval story](https://github.com/AaryakPawar/fire-control/issues/19) · [Demo story](https://github.com/AaryakPawar/fire-control/issues/25)

## Start the simulation

Use Node.js 22. In the FireControl directory, run `npm ci` and `npm start`.
Open [the operator console](http://127.0.0.1:4173). The top bar identifies the
session as a local simulation.

The default `.firecontrol/` directory retains demo plans and audit history
across server restarts. Use a new directory for a clean session, for example
`FIRECONTROL_STATE_DIR=.firecontrol/manual-demo PORT=4174 npm start`.
Open [the alternate console](http://127.0.0.1:4174). Use one server per
state directory.

## Review and approve

1. Confirm **FireWatch live** and review incident severity, zones, weather,
   and resources. Select **Refresh snapshot** to request an update immediately.
2. Select **Create plan**. Add, edit, or remove command rows. Each row needs
   an action, zone, resource, and priority. The example starts with a deployment
   followed by a drone survey.
3. Select **Save draft**, then **Validate**. Fix any highlighted command or field
   errors and validate again.
4. Enter an operator name and select **Approve revision**. Review the FireSim
   scenario and select **Execute revision**.
5. Watch the commands move through **Accepted**, **Running**, and **Completed**.
   Expand **Request ID** to match submitted commands to the events in **History & audit**.

## Observe recovery and escalation

Choose **Lost acknowledgment · recoverable** before execution. A command becomes
**Unknown** while the plan is **Reconciling**. When the original request is
confirmed and the situation still supports the plan, dispatch continues under the
same approval. The audit records **Execution resumed**.

![Completed revision after acknowledgment recovery](media/acknowledgment-recovery.jpg)

*Figure 1. Revision 1 completed after FireControl confirmed the original requests and continued under its existing approval.*

Choose **Delivery unknown · no status** to see an unresolved submission. After three
unsuccessful lookups, the console displays **Operator action required**. The original
request remains **Unknown** and the later commands become **Held**. Inspect the
request ID and audit history. The simulation keeps checking status and only makes
a revised draft available after the original request reaches a known terminal state.

![Operator escalation with an unknown request and held survey](media/operator-escalation.jpg)

*Figure 2. Revision 2 escalated with the first request Unknown and the drone survey Held.*

## Interrupt and replan

While the engine is **Accepted** or **Running**, select **Take drone offline**.
Verify that the plan is **Interrupted** and the queued survey is **Held**. Wait for
the engine’s status to settle. Select **Create revised plan** and replace the survey
with a command that uses an available resource, or remove the survey and add a
replacement action. Save, validate, approve and execute the new revision. Expand
the prior revision in **History & audit** to compare approvals and command outcomes.

## Restart a demo in progress

Stop and restart the server with the same state directory. The console restores
the approval, audit and submission IDs. Queued commands from an active revision
stay Held. FireControl checks any in-flight request by its original ID.
