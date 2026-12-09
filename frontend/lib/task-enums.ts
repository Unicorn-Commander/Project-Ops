// Mirrors backend Prisma enums. Stale tax-domain values
// (DOCUMENT_REQUEST / IRS_CALL / FILING / QUESTION) carried over from the
// NorthbridgeTax CPA fork were wired into the kanban, modals, and task cards
// but no longer match the backend — every "filter by type" was returning
// zero hits. v1.6.13 brought these back in sync.
//
// PO-FREE-WALK-1 R3-1: extracted from tasks-api.ts (which imports ./api, so
// it cannot load under `node --experimental-strip-types --test`). These are
// const objects, not `export enum`s: strip-only mode does not support
// TypeScript enums, and the tests import this module directly.
// tasks-api.ts re-exports them (plus a union alias for each) so every
// existing `from "@/lib/tasks-api"` import keeps working unchanged.

export const TaskType = {
  TASK: 'TASK',
  MILESTONE: 'MILESTONE',
  DELIVERABLE: 'DELIVERABLE',
  REVIEW: 'REVIEW',
  MEETING: 'MEETING',
  RESEARCH: 'RESEARCH',
  OTHER: 'OTHER',
} as const;
export type TaskType = (typeof TaskType)[keyof typeof TaskType];

export const TaskPriority = {
  LOW: 'LOW',
  MEDIUM: 'MEDIUM',
  HIGH: 'HIGH',
  URGENT: 'URGENT',
} as const;
export type TaskPriority = (typeof TaskPriority)[keyof typeof TaskPriority];

export const TaskStatus = {
  BACKLOG: 'BACKLOG',
  PENDING: 'PENDING',
  IN_PROGRESS: 'IN_PROGRESS',
  WAITING_FOR_CLIENT: 'WAITING_FOR_CLIENT',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
} as const;
export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus];
