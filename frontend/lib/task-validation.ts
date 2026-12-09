import * as z from 'zod';
import { TaskType, TaskPriority, TaskStatus } from './tasks-api';
import { businessDateToday } from './date-only';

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
  // PO-FREE-WALK-1 F-3: the red asterisk on "Case" was a lie — the label
  // claimed the field was required, the UI greyed it out when there was no
  // case context, and the task saved anyway. The backend still requires a
  // real project row (CreateTaskDto.projectId, resolved in
  // tasks.service.ts create()), so the client now treats the field as
  // optional and lets the API 404 surface through the toast instead of the
  // form pretending to enforce a rule it never did.
  projectId: z.string().optional().or(z.literal('')),
  assignedToId: z.string().optional().or(z.literal('')),
});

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
