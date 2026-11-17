/**
 * The MCP tools a workspace GUEST may call (task ed38db55). Default deny: a
 * tool that is not listed here is refused for a guest, including every tool
 * added later, until someone lists it.
 *
 * Every listed tool reads through `ProjectOpsTools.projectWhere`, which gives
 * a guest the `project_members` clause instead of the tools' own filter, and
 * every listed write tool calls `assertGuestTaskWrite` (contributor or
 * manager on the task's project).
 *
 * Not listed on purpose: the member roster, invitations, organizations,
 * reports, capacity, utilization, time entries, billing, automations, custom
 * fields, internal approvals, client approvals, triage, recent activity,
 * project create, clone, update and archive, task delete, task dependencies,
 * and document upload, update and delete.
 */
export const GUEST_MCP_READ_TOOLS: ReadonlySet<string> = new Set([
  'list_my_projects',
  'get_project',
  'search_projects',
  'list_my_tasks',
  'get_task',
  'list_project_tasks',
  'get_project_open_tasks',
  'list_task_subtasks',
  'list_task_comments',
  'list_project_documents',
  'get_document_content',
]);

export const GUEST_MCP_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'create_task',
  'update_task',
  'update_task_status',
  'add_task_comment',
  'update_task_comment',
]);

export function guestMcpToolAllowed(name: string): boolean {
  return GUEST_MCP_READ_TOOLS.has(name) || GUEST_MCP_WRITE_TOOLS.has(name);
}
