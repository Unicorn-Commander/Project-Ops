// PO-FREE-WALK-1 R3-1: the schemas live in the pure create-task-schema.ts
// module (this file used to import ./tasks-api, which cannot load under
// `node --experimental-strip-types --test`); re-exported so every existing
// `from "@/lib/task-validation"` import keeps working unchanged.
export {
  createTaskSchema,
  updateTaskSchema,
  taskCommentSchema,
  createTaskSubmitDisabled,
  caseFieldMessage,
  type ProjectsLoadState,
} from './create-task-schema';
export type {
  CreateTaskFormData,
  UpdateTaskFormData,
  TaskCommentFormData,
} from './create-task-schema';
