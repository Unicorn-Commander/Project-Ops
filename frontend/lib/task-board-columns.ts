/**
 * Kanban column order. Backlog is filed work and sits before Pending.
 * Cancelled stays off the board, as before.
 */
export const TASK_BOARD_COLUMNS = [
  { id: 'BACKLOG', title: 'Backlog', color: 'slate' },
  { id: 'PENDING', title: 'Pending', color: 'blue' },
  { id: 'IN_PROGRESS', title: 'In Progress', color: 'yellow' },
  { id: 'WAITING_FOR_CLIENT', title: 'Waiting for Client', color: 'purple' },
  { id: 'COMPLETED', title: 'Completed', color: 'green' },
] as const;
