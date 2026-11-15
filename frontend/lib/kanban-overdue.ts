import { isDateOnlyBeforeToday } from "./date-only.ts";

export interface OverdueTask {
  dueDate: string | Date | null;
  status: string;
}

/** Completed, cancelled, and backlog work is not overdue open work. */
export function isTaskOverdue(task: OverdueTask, now: Date = new Date()): boolean {
  return (
    task.dueDate !== null &&
    task.status !== "COMPLETED" &&
    task.status !== "CANCELLED" &&
    task.status !== "BACKLOG" &&
    isDateOnlyBeforeToday(task.dueDate, now)
  );
}
