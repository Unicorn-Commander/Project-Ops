import * as z from 'zod';
import { TaskType, TaskPriority, TaskStatus } from './task-enums.ts';
import { businessDateToday } from './date-only.ts';

// Create task validation schema
export const createTaskSchema = z.object({
  title: z
    .string()
    .min(3, 'Title must be at least 3 characters')
    .max(200, 'Title must not exceed 200 characters'),
  description: z
    .string()
    .min(10, 'Description must be at least 10 characters')
    .max(2000, 'Description must not exceed 2000 characters'),
  type: z.nativeEnum(TaskType),
  priority: z.nativeEnum(TaskPriority),
  dueDate: z
    .string()
    .optional()
    .refine(
      (date) => {
        if (!date) return true;
        return date > businessDateToday();
      },
      { message: 'Due date must be in the future' }
    ),
  // PO-FREE-WALK-1 F-3: the backend requires a real project row
  // (CreateTaskDto.projectId @IsNotEmpty, resolved in tasks.service.ts
  // create(), 404 when there is none), so the client schema keeps it
  // required. A workspace with no projects shows an inline "Create a project
  // first" line and disables the submit button instead of letting the task
  // save against a greyed-out blank pick.
  projectId: z.string().min(1, 'Case is required'),
  assignedToId: z.string().optional().or(z.literal('')),
});

// PO-FREE-WALK-1 R3-2: the Add Task submit gate, as one pure function used by
// the modal AND the behaviour test (not a copy in the test). The backend
// requires a real project, so Save is only meaningful once we KNOW the
// workspace's project list: while it loads we do not claim it is empty, and a
// failed fetch is reported separately by the modal.
//
//   preselected project        -> enabled (the id is known, payload carries it)
//   loaded, projects present   -> enabled (the picker can fill a real id)
//   loaded, no projects        -> disabled (there is no valid id to send)
//   still loading / fetch failed -> disabled (no valid id can be guaranteed)
export type ProjectsLoadState = 'loading' | 'ready' | 'failed';

export function createTaskSubmitDisabled(input: {
  loading?: boolean;
  projectsLoadState?: ProjectsLoadState;
  projectCount?: number;
  preselectedProjectId?: string | null;
}): boolean {
  const {
    loading = false,
    projectsLoadState = 'ready',
    projectCount = 0,
    preselectedProjectId,
  } = input;
  if (loading) return true;
  if (preselectedProjectId) return false;
  if (projectsLoadState !== 'ready') return true;
  return projectCount <= 0;
}

// Update task validation schema
export const updateTaskSchema = z.object({
  title: z
    .string()
    .min(3, 'Title must be at least 3 characters')
    .max(200, 'Title must not exceed 200 characters')
    .optional(),
  description: z
    .string()
    .min(10, 'Description must be at least 10 characters')
    .max(2000, 'Description must not exceed 2000 characters')
    .optional(),
  type: z.nativeEnum(TaskType).optional(),
  priority: z.nativeEnum(TaskPriority).optional(),
  status: z.nativeEnum(TaskStatus).optional(),
  dueDate: z
    .string()
    .optional()
    .refine(
      (date) => {
        if (!date) return true;
        return date > businessDateToday();
      },
      { message: 'Due date must be in the future' }
    ),
  assignedToId: z.string().optional().or(z.literal('')),
});

// Task comment validation schema
export const taskCommentSchema = z.object({
  content: z
    .string()
    .min(1, 'Comment cannot be empty')
    .max(1000, 'Comment must not exceed 1000 characters'),
});

export type CreateTaskFormData = z.infer<typeof createTaskSchema>;
export type UpdateTaskFormData = z.infer<typeof updateTaskSchema>;
export type TaskCommentFormData = z.infer<typeof taskCommentSchema>;
