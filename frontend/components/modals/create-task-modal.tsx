"use client";

import { useState, useEffect } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/components/ui/use-toast";
import {
  createTask,
  TaskType,
  TaskPriority,
  TaskStatus,
} from "@/lib/tasks-api";
import { TASK_TYPES } from "@/lib/task-types";
import {
  createTaskSchema,
  createTaskSubmitDisabled,
  caseFieldMessage,
  type CreateTaskFormData,
  type ProjectsLoadState,
} from "@/lib/task-validation";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import api from "@/lib/api";
import { CustomFieldInputs } from "@/components/custom-fields/custom-field-inputs";
import { RecurrencePicker } from "@/components/custom-fields/recurrence-picker";
import {
  CustomFieldEntity,
  type CustomFieldValueMap,
} from "@/lib/custom-fields-api";
import { FieldHint, HelpHint } from "@/components/guidance";
import { businessDateToday } from "@/lib/date-only";
import { logSafeError } from '@/lib/log-safe-error';

interface CreateTaskModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  preselectedProjectId?: string;
  /**
   * When set (e.g. from a kanban column's "Add task"), the new task is created
   * directly in this status instead of the backend default (PENDING).
   */
  defaultStatus?: TaskStatus;
}

interface User {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: string;
}

interface Project {
  id: string;
  projectNumber: string;
  title: string;
  clientName: string;
}

const PRIORITY_LEVELS = [
  {
    value: TaskPriority.LOW,
    label: "Low",
    color: "text-zinc-500 dark:text-zinc-400",
  },
  {
    value: TaskPriority.MEDIUM,
    label: "Medium",
    color: "text-blue-600 dark:text-blue-400",
  },
  {
    value: TaskPriority.HIGH,
    label: "High",
    color: "text-orange-600 dark:text-orange-400",
  },
  {
    value: TaskPriority.URGENT,
    label: "Urgent",
    color: "text-rose-600 dark:text-rose-400",
  },
];

export function CreateTaskModal({
  isOpen,
  onClose,
  onSuccess,
  preselectedProjectId,
  defaultStatus,
}: CreateTaskModalProps) {
  const [loading, setLoading] = useState(false);
  const [users, setUsers] = useState<User[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  // PO-SILENT-1 (S5): optional picker reads — the form still submits when a
  // picker failed, but the picker must hint it instead of looking empty.
  const [usersFailed, setUsersFailed] = useState(false);
  const [projectsFailed, setProjectsFailed] = useState(false);
  // New fields (not part of the zod schema — kept as plain state).
  const [customFields, setCustomFields] = useState<CustomFieldValueMap>({});
  // Hide the custom-fields heading (and its hint) when the workspace has no
  // TASK fields defined — mirrors the auto-hide CustomFieldsSection gave us.
  const [hasCustomFields, setHasCustomFields] = useState(false);
  const [recurrenceRule, setRecurrenceRule] = useState("");
  const [estimatedHours, setEstimatedHours] = useState("");
  const [fixedAmount, setFixedAmount] = useState("");
  const { toast } = useToast();

  const {
    register,
    handleSubmit,
    formState: { errors },
    setValue,
    watch,
    reset,
  } = useForm<CreateTaskFormData>({
    resolver: zodResolver(createTaskSchema),
    defaultValues: {
      title: "",
      description: "",
      type: TaskType.OTHER,
      priority: TaskPriority.MEDIUM,
      dueDate: "",
      projectId: preselectedProjectId || "",
      assignedToId: "",
    },
  });

  const taskType = watch("type");
  const priority = watch("priority");
  const description = watch("description");
  const projectId = watch("projectId");

  // PO-FREE-WALK-1 F-3 (R3-2, R4-1): the backend still requires a real project
  // row (CreateTaskDto.projectId @IsNotEmpty, resolved in
  // backend/src/tasks/tasks.service.ts create(), 404 when there is none), so
  // the picker stays REQUIRED in the form and the API. A workspace with no
  // projects (the Free one-person walk-through case) used to show a red
  // asterisk over a greyed-out blank select and then save the task anyway; it
  // now says "Create a project first." inline and disables Create Task.
  //
  // The message and the disabled state are gated on a LOADED state: while the
  // project list is still loading (or the fetch failed), a workspace that HAS
  // projects must never be told "Create a project first". `projectsLoadState`
  // is "ready" only after a successful fetch; "failed" reports its own line.
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const projectsLoadState: ProjectsLoadState = projectsFailed
    ? "failed"
    : projectsLoaded
      ? "ready"
      : preselectedProjectId
        ? "ready"
        : "loading";

  // PO-FREE-WALK-1 R4-1: the "Case" field's no-project line, from the pure
  // function the behaviour test drives (lib/create-task-schema.ts, re-exported
  // by lib/task-validation.ts): null -> the picker renders; "Loading
  // projects..." while the list fetches; and "Create a project first." only
  // once the list is loaded and empty (no preselected project). The
  // projectsFailed flag gates the "failed" state above, so the "Could not
  // load projects" hint the pure function returns is always driven by it.
  const caseMessage = caseFieldMessage({
    projectsLoadState,
    projectCount: projects.length,
    preselectedProjectId: preselectedProjectId ?? null,
  });

  // Fetch users and cases when modal opens
  useEffect(() => {
    if (isOpen) {
      fetchUsers();
      if (!preselectedProjectId) {
        setProjectsLoaded(false);
        fetchProjects();
      } else {
        // With a preselected project we skip the fetch entirely; the gate
        // must not wait for a load that will never happen.
        setProjectsLoaded(true);
      }
      // Reset the non-form fields each time the modal opens fresh.
      setCustomFields({});
      setRecurrenceRule("");
      setEstimatedHours("");
    }
  }, [isOpen, preselectedProjectId]);

  // Set preselected project if provided
  useEffect(() => {
    if (preselectedProjectId) {
      setValue("projectId", preselectedProjectId);
      // No fetch runs in this mode; make the gate act as if the list loaded.
      setProjectsLoaded(true);
    }
  }, [preselectedProjectId, setValue]);

  const fetchUsers = async () => {
    try {
      const response = await api.get("/users", {
        params: { limit: 100 },
      });
      // Filter to only ADMIN, MANAGER, STAFF on frontend
      const filteredUsers = (response.data.data || response.data).filter(
        (user: User) => ["ADMIN", "MANAGER", "STAFF"].includes(user.role),
      );
      setUsers(filteredUsers);
      setUsersFailed(false);
    } catch (error) {
      console.error("Error fetching users:", logSafeError(error));
      setUsersFailed(true);
    }
  };

  const fetchProjects = async () => {
    try {
      const response = await api.get("/projects", {
        params: { limit: 100 },
      });
      setProjects(response.data.data || response.data);
      setProjectsFailed(false);
      setProjectsLoaded(true);
    } catch (error) {
      console.error("Error fetching projects:", logSafeError(error));
      setProjectsFailed(true);
    }
  };

  const onSubmit = async (data: CreateTaskFormData) => {
    setLoading(true);
    try {
      await createTask({
        title: data.title,
        description: data.description,
        type: data.type,
        priority: data.priority,
        // When opened from a kanban column, drop the new task straight into
        // that column's status instead of the backend default (PENDING).
        status: defaultStatus,
        dueDate: data.dueDate || undefined,
        // PO-FREE-WALK-1 F-3: projectId stays required — the schema rejects an
        // empty pick and the no-projects state disables the submit button, so
        // by the time this runs the field always carries a real project id.
        projectId: data.projectId,
        assignedToId:
          data.assignedToId && data.assignedToId !== "UNASSIGNED"
            ? data.assignedToId
            : undefined,
        recurrenceRule: recurrenceRule || undefined,
        estimatedHours:
          estimatedHours.trim() !== "" ? Number(estimatedHours) : undefined,
        fixedAmount:
          fixedAmount.trim() !== "" ? Number(fixedAmount) : undefined,
        customFields: Object.keys(customFields).length
          ? customFields
          : undefined,
      });

      toast({
        title: "Success",
        description: "Task created successfully",
      });

      reset();
      onSuccess();
      onClose();
    } catch (error: any) {
      console.error("Error creating task:", logSafeError(error));
      toast({
        title: "Error",
        description:
          error.response?.data?.message ||
          "Failed to create task. Please try again.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        overlayClassName="bg-black/50 backdrop-blur-sm"
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto bg-card"
      >
        {/* Header */}
        <DialogHeader>
          <DialogTitle className="text-2xl font-bold">
            Create New Task
          </DialogTitle>
          <DialogDescription>
            Add a task to track work on a project
          </DialogDescription>
        </DialogHeader>

        {/* Form */}
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
          {/* Task Information */}
          <div>
            <h3 className="text-lg font-semibold text-foreground mb-4 border-b pb-2">
              Task Information
            </h3>
            <div className="space-y-4">
              {/* Title */}
              <div>
                <Label htmlFor="title">
                  Title <span className="text-red-500">*</span>
                </Label>
                <Input
                  id="title"
                  type="text"
                  placeholder="Enter task title"
                  {...register("title")}
                  className={errors.title ? "border-red-500" : ""}
                />
                {errors.title && (
                  <p className="text-sm text-red-500 mt-1">
                    {errors.title.message}
                  </p>
                )}
              </div>

              {/* Description */}
              <div>
                <Label htmlFor="description">
                  Description <span className="text-red-500">*</span>
                </Label>
                <Textarea
                  id="description"
                  placeholder="Provide detailed information about the task..."
                  rows={4}
                  {...register("description")}
                  className={errors.description ? "border-red-500" : ""}
                />
                <div className="flex justify-between items-center mt-1">
                  <div>
                    {errors.description && (
                      <p className="text-sm text-red-500">
                        {errors.description.message}
                      </p>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {description?.length || 0} / 2000 characters
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Task Type */}
                <div>
                  <Label htmlFor="type">
                    Task Type <span className="text-red-500">*</span>
                    <FieldHint
                      learnMore={{
                        category: "projects-tasks",
                        article: "tasks",
                      }}
                    >
                      What kind of work this is — Task, Milestone, Deliverable,
                      Review, Meeting, or Research — so boards and the schedule
                      can tell milestones apart from routine work.
                    </FieldHint>
                  </Label>
                  <Select
                    value={taskType}
                    onValueChange={(value) =>
                      setValue("type", value as TaskType)
                    }
                  >
                    <SelectTrigger
                      id="type"
                      className={errors.type ? "border-red-500" : ""}
                    >
                      <SelectValue placeholder="Select task type" />
                    </SelectTrigger>
                    <SelectContent>
                      {TASK_TYPES.map((type) => (
                        <SelectItem key={type.value} value={type.value}>
                          {type.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {errors.type && (
                    <p className="text-sm text-red-500 mt-1">
                      {errors.type.message}
                    </p>
                  )}
                </div>

                {/* Priority */}
                <div>
                  <Label htmlFor="priority">
                    Priority <span className="text-red-500">*</span>
                    <FieldHint
                      learnMore={{
                        category: "projects-tasks",
                        article: "tasks",
                      }}
                    >
                      How urgent this task is — Low, Medium, High, or Urgent.
                      It's colour-coded everywhere the task appears so the
                      urgent ones stand out at a glance.
                    </FieldHint>
                  </Label>
                  <Select
                    value={priority}
                    onValueChange={(value) =>
                      setValue("priority", value as TaskPriority)
                    }
                  >
                    <SelectTrigger
                      id="priority"
                      className={errors.priority ? "border-red-500" : ""}
                    >
                      <SelectValue placeholder="Select priority" />
                    </SelectTrigger>
                    <SelectContent>
                      {PRIORITY_LEVELS.map((level) => (
                        <SelectItem key={level.value} value={level.value}>
                          <span className={level.color}>{level.label}</span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {errors.priority && (
                    <p className="text-sm text-red-500 mt-1">
                      {errors.priority.message}
                    </p>
                  )}
                </div>
              </div>

              {/* Due Date */}
              <div>
                <Label htmlFor="dueDate">Due Date</Label>
                <Input
                  id="dueDate"
                  type="date"
                  min={businessDateToday()}
                  {...register("dueDate")}
                  className={errors.dueDate ? "border-red-500" : ""}
                />
                {errors.dueDate && (
                  <p className="text-sm text-red-500 mt-1">
                    {errors.dueDate.message}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Assignment */}
          <div>
            <h3 className="text-lg font-semibold text-foreground mb-4 border-b pb-2">
              Assignment
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Case — PO-FREE-WALK-1 F-3: the backend requires a real
                  project (CreateTaskDto.projectId), so the field stays
                  required. When the workspace has NO projects, the greyed
                  blank select with a red asterisk (which the task ignored on
                  save) is replaced by a plain inline line with a link to the
                  new-project page. */}
              <div>
                <Label htmlFor="projectId">
                  Case <span className="text-red-500">*</span>
                </Label>
                {caseMessage === null ? (
                  <>
                    <Select
                      value={projectId}
                      onValueChange={(value) => setValue("projectId", value)}
                      disabled={!!preselectedProjectId}
                    >
                      <SelectTrigger
                        id="projectId"
                        className={errors.projectId ? "border-red-500" : ""}
                      >
                        <SelectValue placeholder="Select project" />
                      </SelectTrigger>
                      <SelectContent>
                        {projects.map((projectItem) => (
                          <SelectItem key={projectItem.id} value={projectItem.id}>
                            <div className="flex flex-col">
                              <span className="font-medium">
                                {projectItem.projectNumber}
                              </span>
                              <span className="text-xs text-muted-foreground">
                                {projectItem.clientName}
                              </span>
                            </div>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {errors.projectId && (
                      <p className="text-sm text-red-500 mt-1">
                        {errors.projectId.message}
                      </p>
                    )}
                  </>
                ) : (
                  // caseMessage is driven by projectsLoadState, which the
                  // projectsFailed flag sets to "failed" (PO-SILENT-1 S5: the
                  // hint "Could not load projects" renders from that flag).
                  <p className="mt-1 text-sm text-muted-foreground">
                    {caseMessage === "Create a project first. New project" ? (
                      <>
                        Create a project first.{" "}
                        <Link
                          href="/dashboard/projects"
                          className="text-primary underline underline-offset-2"
                        >
                          New project
                        </Link>
                      </>
                    ) : (
                      caseMessage
                    )}
                  </p>
                )}
              </div>

              {/* Assign To */}
              <div>
                <Label htmlFor="assignedToId">Assign To</Label>
                <Select
                  value={watch("assignedToId")}
                  onValueChange={(value) => setValue("assignedToId", value)}
                >
                  <SelectTrigger id="assignedToId">
                    <SelectValue placeholder="Select assignee (optional)" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="UNASSIGNED">Unassigned</SelectItem>
                    {users.map((user) => (
                      <SelectItem key={user.id} value={user.id}>
                        {user.firstName && user.lastName
                          ? `${user.firstName} ${user.lastName}`
                          : user.email}{" "}
                        ({user.role})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {usersFailed && (
                  <p className="text-xs text-muted-foreground mt-1">
                    Could not load users
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Scheduling — estimate + recurrence */}
          <div>
            <h3 className="flex items-center gap-1.5 text-lg font-semibold text-foreground mb-4 border-b pb-2">
              Scheduling
              <HelpHint
                learnMore={{ category: "recurring", article: "repeats" }}
              >
                Set a “Repeats” rule and Project Ops materializes the next
                instance automatically — for work on a cadence like a weekly
                report or a monthly close.
              </HelpHint>
            </h3>
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="estimatedHours">
                    Estimated hours
                    <FieldHint
                      learnMore={{
                        category: "capacity",
                        article: "capacity-overview",
                      }}
                    >
                      Your best guess at the effort this task takes, in hours.
                      Estimates roll up into capacity planning to show who's
                      over- or under-committed.
                    </FieldHint>
                  </Label>
                  <Input
                    id="estimatedHours"
                    type="number"
                    min={0}
                    step="0.25"
                    placeholder="e.g. 4.5"
                    value={estimatedHours}
                    onChange={(e) => setEstimatedHours(e.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="fixedAmount">
                    Flat fee
                    <FieldHint
                      learnMore={{
                        category: "time-billing",
                        article: "billing",
                      }}
                    >
                      A fixed price for this task. Billed once, as quantity 1.
                      Leave it empty to bill the hours instead.
                    </FieldHint>
                  </Label>
                  <Input
                    id="fixedAmount"
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder="e.g. 2500.00"
                    value={fixedAmount}
                    onChange={(e) => setFixedAmount(e.target.value)}
                  />
                </div>
              </div>
              <RecurrencePicker
                value={recurrenceRule}
                onChange={setRecurrenceRule}
                idPrefix="create-task-recurrence"
              />
            </div>
          </div>

          {/* Custom fields — workspace-defined TASK attributes. Bare inputs +
              an owned heading so we can hang a hint on it; hidden when none. */}
          <div className={hasCustomFields ? "" : "hidden"}>
            {hasCustomFields && (
              <h3 className="flex items-center gap-1.5 text-lg font-semibold text-foreground mb-4 border-b pb-2">
                Custom fields
                <HelpHint
                  learnMore={{
                    category: "custom-fields",
                    article: "custom-fields-overview",
                  }}
                >
                  Workspace-specific attributes an admin added to tasks — a
                  client code, a billing category, a launch date. Fill in the
                  values as you work.
                </HelpHint>
              </h3>
            )}
            <CustomFieldInputs
              entity={CustomFieldEntity.TASK}
              values={customFields}
              onChange={setCustomFields}
              onDefinitionsLoaded={(defs) =>
                setHasCustomFields(defs.length > 0)
              }
            />
          </div>

          {/* Action Buttons */}
          <div className="flex justify-end gap-3 pt-4 border-t">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={loading}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="bg-primary hover:bg-primary/90"
              // PO-FREE-WALK-1 F-3 (R3-2): the backend requires a project
              // (CreateTaskDto.projectId); the gate is the real pure function
              // (createTaskSubmitDisabled) the behaviour test drives: it only
              // claims "no projects" once the list has LOADED, so a workspace
              // with projects is never locked out while they load.
              disabled={createTaskSubmitDisabled({
                loading,
                projectsLoadState,
                projectCount: projects.length,
                preselectedProjectId: preselectedProjectId ?? null,
              })}
            >
              {loading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Creating...
                </>
              ) : (
                "Create Task"
              )}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
