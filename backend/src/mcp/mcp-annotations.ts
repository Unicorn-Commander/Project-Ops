export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * F3-PO-3a (F3-PO-4): MCP write tools that, on EVERY successful path, only
 * INSERT new rows / objects and never overwrite or delete existing data
 * (MCP: a non-read-only tool is destructive unless it only ADDS). Each entry
 * was read against its handler (mcp.tools.ts / the service it delegates to)
 * before being admitted:
 *   - create_* (create_project, create_task, create_organization,
 *     create_automation, create_custom_field): pure `create` on a new id;
 *     create_custom_field's (workspaceId, entity, key) uniqueness conflict
 *     fails the call, it never overwrites.
 *   - add_task_dependency: pure insert of a new dependency edge (a duplicate
 *     edge fails the call, P2002).
 *   - log_time: pure `timeEntry.create` (time-entry.service.ts).
 *   - clone_project (projects.service.ts `clone`): reads the source, creates a
 *     new project + new task rows in the target; source rows are only read.
 *   - record_internal_approval: append-only — InternalApprovalsService.record
 *     creates an immutable APPROVE/REJECT/DEFER row; different version hashes
 *     never supersede each other.
 *   - add_task_comment: `taskComment.create` on a new id (mcp.tools.ts
 *     addTaskComment) + the `task.comment.created` emit for @mention fan-out;
 *     it never updates or deletes a comment or the task.
 *   - upload_document: `document.create` + a MinIO object under a freshly
 *     generated server-chosen key (newDocumentKey); never rewrites an
 *     existing object or row.
 *   - request_approval: ApprovalsService.request creates a new PENDING
 *     approval row.
 *   - submit_candidate_action_items: triage.ingestCandidates INSERTS new
 *     TriageProposal rows (createMany, skipDuplicates on a unique
 *     (sourceType, sourceActionItemId) — a duplicate is SKIPPED, never
 *     overwritten); no proposal update happens in the ingest path.
 * NOT additive (destructiveHint stays true):
 *   - invite_member is NOT here (F3-PO-4): WorkspacesService.addMember
 *     RE-ACTIVATES an existing REVOKED membership with a replacement role via
 *     membership.updateMany (workspaces.service.ts reactivateRevoked), which
 *     overwrites existing data; an already-ACTIVE membership fails with 409,
 *     but the revoked path mutates the row.
 *   - update_time_entry is NOT here: its handler patches an existing entry.
 *   - start_timer is NOT here: TimerService.startTimer stops (finishes) any
 *     running timer before creating the new one (TIMER_START_STOPS_RUNNING,
 *     default true).
 */
export const ADDITIVE_WRITE_TOOLS: ReadonlySet<string> = new Set<string>([
  'create_project',
  'create_task',
  'create_organization',
  'create_automation',
  'create_custom_field',
  'add_task_comment',
  'add_task_dependency',
  'log_time',
  'clone_project',
  'record_internal_approval',
  'upload_document',
  'request_approval',
  'submit_candidate_action_items',
]);

/**
 * F3-PO-3b: MCP write tools that themselves send something to a party outside
 * the customer's workspace (a person by email, another app, an external
 * LLM/embedding service):
 *   - add_task_comment: emits `task.comment.created` and the notifications
 *     listener fans out @mentions to workspace members BY EMAIL
 *     (notification-email.listener.ts).
 *   - submit_candidate_action_items: triage.ingestCandidates runs the items
 *     through an embedding model, a reranker and an LLM to route them — all
 *     external model services.
 *   - create_billable_draft: with Accounting-Ops connected, stores the draft
 *     AS AN INVOICE in Accounting-Ops (ao.createInvoiceFromDraft) — a
 *     cross-app write.
 *   - issue_invoice: posts the journal + stages the email draft in
 *     Accounting-Ops (ao.issueInvoice).
 *   - sync_invoice_status: pulls invoice status FROM Accounting-Ops and
 *     mirrors it locally — a cross-app read.
 * Customer-configured webhooks alone do NOT make a tool open-world: a
 * webhook fires on events from tools NOT listed here (automation actions,
 * task/project updates) and its targets are the customer's own
 * configuration, not a party the tool itself addresses.
 */
export const OPEN_WORLD_TOOLS: ReadonlySet<string> = new Set<string>([
  'add_task_comment',
  'submit_candidate_action_items',
  'create_billable_draft',
  'issue_invoice',
  'sync_invoice_status',
]);

/**
 * F3-PO-3: MCP tool annotations (the "this tool is safe to auto-run" hints
 * that web ChatGPT / Claude read to decide whether a tool call needs a
 * confirmation click). Pure function: given the tool name and its EFFECTIVE
 * scope — exactly the scope the gate in mcp.service.ts uses, i.e.
 * `MCP_TOOL_SCOPE_MAP[name] ?? MCP_TOOL_SCOPE_OVERRIDES[name]` — returns:
 *   - read:*  -> { readOnlyHint: true,  destructiveHint: false,
 *                  openWorldHint: false }
 *   - write:* -> { readOnlyHint: false,
 *                  destructiveHint: true unless the tool is in
 *                  ADDITIVE_WRITE_TOOLS (a non-read-only tool is destructive
 *                  unless it only ADDS),
 *                  openWorldHint: true iff the tool is in OPEN_WORLD_TOOLS }
 *   - no scope (unknown tool, or a scope the gate does not recognize)
 *     -> undefined: NO annotations, no guessing.
 * The caller passes the scope in, so this file takes no dependency on the
 * scope tables.
 */
export function mcpAnnotationsFor(
  name: string,
  scope: string | undefined,
): McpToolAnnotations | undefined {
  if (!scope) return undefined;
  if (scope.startsWith('read:')) {
    return { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  }
  if (scope.startsWith('write:')) {
    return {
      readOnlyHint: false,
      destructiveHint: !ADDITIVE_WRITE_TOOLS.has(name),
      openWorldHint: OPEN_WORLD_TOOLS.has(name),
    };
  }
  return undefined;
}
