# Release note: approving a triage proposal fires task.created (PO-TRIAGE-CTX-7 / R8)

From the day this ships, existing `task.created` automations and webhooks fire
for tasks created by approving a triage proposal. A bulk approve can approve up
to 200 proposals at once, so up to 200 `task.created` events can fire in one
call. Nothing is backfilled: tasks that triage created before this release do
not fire anything retroactively. This is not behind any flag.

Also: group-into-new-project applies each proposal inside a savepoint, so a
failed item cannot abort the batch, and events go out only for committed tasks.
