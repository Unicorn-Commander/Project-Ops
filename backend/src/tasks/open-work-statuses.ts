import { TaskStatus } from '@prisma/client';

/**
 * Statuses left out of agent open-work reads and overdue reminders.
 * COMPLETED and CANCELLED were already excluded. BACKLOG is filed work
 * ("do not start") and must not be claimed or reminded about.
 * PENDING, IN_PROGRESS, and WAITING_FOR_CLIENT stay in those queries.
 */
export const EXCLUDED_FROM_OPEN_WORK: TaskStatus[] = [
  TaskStatus.COMPLETED,
  TaskStatus.CANCELLED,
  TaskStatus.BACKLOG,
];
