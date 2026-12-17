"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/use-toast";
import { CreateProjectModal } from "@/components/modals/create-project-modal";
import { TaskDetailsModal } from "@/components/modals/task-details-modal";
import { EditTaskModal } from "@/components/modals/edit-task-modal";
import { TopContactsWidget } from "@/components/dashboard/top-contacts-widget";
import {
  StaffOnboarding,
  GettingStartedButton,
} from "@/components/onboarding";
import { HelpHint } from "@/components/guidance";
import api from "@/lib/api";
import { getMyTasks, Task, TaskStatus } from "@/lib/tasks-api";
import { useAuthStore } from "@/lib/store";
import { useHydrated } from "@/lib/use-hydrated";
import {
  statusBadgeClass,
  priorityTextClass,
  iconWellClass,
} from "@/lib/badge-styles";
import { projectColorClasses } from "@/lib/project-colors";
import { Skeleton, SkeletonText } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import {
  dateOnlyDaysFromToday,
  formatDateOnly,
  isDateOnlyBeforeToday,
} from "@/lib/date-only";
import {
  FileText,
  Users,
  Clock,
  TrendingUp,
  CheckCircle2,
  AlertCircle,
  Plus,
  DollarSign,
  Building2,
  UserCircle,
  CheckSquare,
  ArrowRight,
} from "lucide-react";
import { logSafeError } from '@/lib/log-safe-error';

// Charts render client-only: Recharts 3's ResponsiveContainer can't measure its
// box during SSR/hydration under React 19 (blank series + a #418 hydration error),
// so we skip SSR for the chart bundle and let it mount + measure on the client.
const ProjectCharts = dynamic(
  () => import("@/components/dashboard/project-charts").then((m) => m.ProjectCharts),
  { ssr: false },
);

interface DashboardStats {
  totalProjects: number;
  activeProjects: number;
  completedProjects: number;
  upcomingDeadlines: number;
}

interface RecentProject {
  id: string;
  projectNumber: string;
  title: string;
  clientName: string;
  status: string;
  priority: string;
  dueDate: string | null;
}

const ACTIVE_PROJECT_STATUSES = new Set(["NEW", "IN_PROGRESS", "UNDER_REVIEW"]);

function statsFromProjects(projects: RecentProject[]): DashboardStats {
  return {
    totalProjects: projects.length,
    activeProjects: projects.filter((project) => ACTIVE_PROJECT_STATUSES.has(project.status)).length,
    completedProjects: projects.filter((project) => project.status === "COMPLETED").length,
    upcomingDeadlines: projects.filter((project) => {
      if (!project.dueDate || project.status === "COMPLETED") return false;
      const daysFromToday = dateOnlyDaysFromToday(project.dueDate);
      return daysFromToday >= 0 && daysFromToday <= 7;
    }).length,
  };
}

export default function DashboardPage() {
  const router = useRouter();
  const [stats, setStats] = useState<DashboardStats>({
    totalProjects: 0,
    activeProjects: 0,
    completedProjects: 0,
    upcomingDeadlines: 0,
  });
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>([]);
  const [allProjects, setAllProjects] = useState<RecentProject[]>([]);
  const [myTasks, setMyTasks] = useState<Task[]>([]);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [loading, setLoading] = useState(true);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isTaskDetailsModalOpen, setIsTaskDetailsModalOpen] = useState(false);
  const [isEditTaskModalOpen, setIsEditTaskModalOpen] = useState(false);
  const { toast } = useToast();
  const { user } = useAuthStore();
  // The auth store is populated from localStorage after mount, so `user` (and
  // anything it drives, like the greeting) differs between the server render
  // and the first client render. Gate that text on `useHydrated()` so both
  // renders show the neutral "Welcome back" and the personalized greeting
  // paints once hydrated — no #418 mismatch even if this paints pre-loading.
  const hydrated = useHydrated();

  useEffect(() => {
    fetchDashboardData();
  }, []);

  const fetchDashboardData = async () => {
    // Marker a failed part returns from its own catch so Promise.all still
    // resolves; checked with `in` below. No API payload carries `failed`.
    const LOAD_FAILED = { failed: true } as const;
    try {
      // Fetch real dashboard data from API. The full-list pull (`limit=1000`)
      // backs the Project Status + Priority charts — `recentProjects` is the
      // first 5 of the same set, used for the Recent Projects panel. Keep the
      // KPI tiles on this same workspace-scoped response so they cannot disagree
      // with the charts while the first-run onboarding surface is open.
      // Each call is independently caught so one failing widget can't blank
      // the whole dashboard. A failed part is marked with LOAD_FAILED and
      // reported through the error toast below, never rendered as empty
      // (PO-SILENT-1).
      // (sort is the backend's split sortBy/sortDir contract — the legacy
      // `sort=field:dir` param is rejected by the strict validator.)
      const [projectsResult, tasksResult] = await Promise.all([
        api
          .get("/projects?page=1&limit=1000&sortBy=createdAt&sortDir=desc")
          .catch(() => LOAD_FAILED),
        getMyTasks({ take: 5, status: TaskStatus.PENDING }).catch(() => LOAD_FAILED),
      ]);

      const failedParts: string[] = [];

      if ("failed" in projectsResult) {
        failedParts.push("Couldn't load your projects.");
      } else {
        const allProjects = projectsResult.data.data || [];
        setStats(statsFromProjects(allProjects));
        setAllProjects(allProjects);
        setRecentProjects(allProjects.slice(0, 5));
      }

      // Handle both response formats: array directly or { data: [...] }
      if ("failed" in tasksResult) {
        failedParts.push("Couldn't load your tasks.");
      } else {
        const tasksData = Array.isArray(tasksResult) ? tasksResult : (tasksResult.data || []);
        setMyTasks(tasksData);
      }

      if (failedParts.length > 0) {
        toast({
          title: "Error",
          description: failedParts.join(" "),
          variant: "destructive",
        });
      }
      setLoading(false);
    } catch (error) {
      console.error("Error fetching dashboard data:", logSafeError(error));
      toast({
        title: "Error",
        description: "Failed to load dashboard data",
        variant: "destructive",
      });
      setLoading(false);
    }
  };

  const handleTaskClick = (task: Task) => {
    setSelectedTask(task);
    setIsTaskDetailsModalOpen(true);
  };

  const handleEditTaskClick = () => {
    setIsTaskDetailsModalOpen(false);
    setIsEditTaskModalOpen(true);
  };

  const handleTaskUpdate = () => {
    fetchDashboardData();
  };

  // Status pill / priority text colours come from lib/badge-styles so the
  // same treatment applies everywhere and renders correctly in both themes.
  const getStatusColor = statusBadgeClass;
  const getPriorityColor = priorityTextClass;

  const formatDueDate = (iso: string) => {
    const diffDays = dateOnlyDaysFromToday(iso);
    if (isDateOnlyBeforeToday(iso)) return `overdue · ${formatDateOnly(iso, { month: "short", day: "numeric" })}`;
    const relative = diffDays === 0 ? "today" : `in ${diffDays} day${diffDays === 1 ? "" : "s"}`;
    return `${relative} · ${formatDateOnly(iso, { month: "short", day: "numeric" })}`;
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="space-y-2">
          <Skeleton className="h-7 w-64" />
          <Skeleton className="h-4 w-96" />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <Card key={i} className="p-5">
              <div className="flex items-start justify-between">
                <div className="space-y-2">
                  <Skeleton className="h-3 w-24" />
                  <Skeleton className="h-8 w-12" />
                </div>
                <Skeleton className="h-10 w-10 rounded-lg" />
              </div>
            </Card>
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {[1, 2].map((i) => (
            <Card key={i} className="p-6 space-y-4">
              <div className="flex items-center justify-between">
                <Skeleton className="h-5 w-32" />
                <Skeleton className="h-7 w-16" />
              </div>
              <SkeletonText lines={4} />
            </Card>
          ))}
        </div>
      </div>
    );
  }

  return (
    <>
      <CreateProjectModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        onSuccess={fetchDashboardData}
      />

      <TaskDetailsModal
        isOpen={isTaskDetailsModalOpen}
        onClose={() => {
          setIsTaskDetailsModalOpen(false);
          setSelectedTask(null);
        }}
        task={selectedTask}
        onEdit={handleEditTaskClick}
        onUpdate={handleTaskUpdate}
      />

      <EditTaskModal
        isOpen={isEditTaskModalOpen}
        onClose={() => {
          setIsEditTaskModalOpen(false);
          setSelectedTask(null);
        }}
        onSuccess={() => {
          handleTaskUpdate();
          setSelectedTask(null);
        }}
        task={selectedTask}
      />

      <div className="po-page-enter space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight text-foreground">
              {hydrated && user?.firstName ? `Welcome back, ${user.firstName}` : "Welcome back"}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Here's what's happening across your projects today.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {/* Re-opens the first-run checklist after it's been dismissed.
                Lives on the page (not the nav) per the onboarding brief; it
                self-hides until the checklist has been completed/dismissed. */}
            <GettingStartedButton />
            <Button onClick={() => setIsCreateModalOpen(true)}>
              <Plus className="mr-2 h-4 w-4" />
              New project
            </Button>
          </div>
        </div>

        {/* First-run onboarding — auto-start welcome tour + a dismissible
            checklist. Real "done" signals come from data already loaded above:
            has-projects from the project list, has-tasks from My Tasks. */}
        <StaffOnboarding
          hasProjects={allProjects.length > 0}
          hasTasks={myTasks.length > 0}
          onCreateProject={() => setIsCreateModalOpen(true)}
        />

      <div>
        {/* Stats Grid — each card carries its tone via a 4px left stripe + a
            faint wash so the dashboard reads like a multicolour HUD instead of
            four neutral white cards. Colours match the kanban project palette. */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
          {([
            { label: "Total projects", value: stats.totalProjects,      icon: FileText,    tone: "primary" as const, href: "/dashboard/projects",
              stripe: "border-l-foreground/40 dark:border-l-foreground/40", wash: "bg-foreground/[0.03] dark:bg-foreground/[0.04]",
              hint: "Every project in this workspace — active, completed, and archived.",
              learnMore: { category: "projects-tasks", article: "projects" } },
            { label: "Active",         value: stats.activeProjects,     icon: Clock,       tone: "amber" as const,   href: "/dashboard/projects",
              stripe: "border-l-amber-500 dark:border-l-amber-400",   wash: "bg-amber-500/10 dark:bg-amber-400/10",
              hint: "Projects currently in progress — not yet completed or archived.",
              learnMore: { category: "projects-tasks", article: "projects" } },
            { label: "Completed",      value: stats.completedProjects,  icon: CheckCircle2,tone: "emerald" as const, href: "/dashboard/projects",
              stripe: "border-l-emerald-500 dark:border-l-emerald-400", wash: "bg-emerald-500/10 dark:bg-emerald-400/10",
              hint: "Projects marked Completed. They stay here until archived.",
              learnMore: { category: "projects-tasks", article: "projects" } },
            { label: "Due this week",  value: stats.upcomingDeadlines,  icon: AlertCircle, tone: "rose" as const,    href: "/dashboard/my-tasks",
              stripe: "border-l-rose-500 dark:border-l-rose-400",     wash: "bg-rose-500/10 dark:bg-rose-400/10",
              hint: "Tasks assigned to you with a due date in the next seven days.",
              learnMore: { category: "projects-tasks", article: "tasks" } },
          ]).map(({ label, value, icon: Icon, tone, href, stripe, wash, hint, learnMore }) => (
            <Card
              key={label}
              onClick={() => router.push(href)}
              aria-label={`${label}: ${value}. View details.`}
              className={`group relative cursor-pointer overflow-hidden p-5 transition-all hover:-translate-y-0.5 hover:shadow-md border-l-4 ${stripe} ${wash}`}
            >
              <div className="flex items-start justify-between">
                <div className="space-y-1.5">
                  <p className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
                    {label}
                    {/* Stop card navigation when the user reaches for the hint. */}
                    <span onClick={(e) => e.stopPropagation()}>
                      <HelpHint side="top" learnMore={learnMore} size={12}>
                        {hint}
                      </HelpHint>
                    </span>
                  </p>
                  <p className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
                    {value}
                  </p>
                </div>
                <div className={`inline-flex h-10 w-10 items-center justify-center rounded-lg transition-transform group-hover:scale-105 ${iconWellClass(tone)}`}>
                  <Icon className="h-5 w-5" strokeWidth={1.75} />
                </div>
              </div>
            </Card>
          ))}
        </div>

        {/* Project distribution charts — donut by status, bar by priority */}
        {allProjects.length > 0 && (
          <ProjectCharts projects={allProjects} />
        )}

        {/* My Tasks + Top Contacts on top row; Recent Projects spans full width below */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* My Tasks */}
          <Card className="p-6">
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-2">
                <CheckSquare className="h-5 w-5 text-primary" />
                <h2 className="text-xl font-bold text-foreground">My Tasks</h2>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => router.push("/dashboard/my-tasks")}
              >
                View All
              </Button>
            </div>

            <div className="space-y-3">
              {myTasks.length === 0 ? (
                <EmptyState
                  icon={CheckSquare}
                  iconTone="emerald"
                  title="Inbox zero"
                  body="Tasks appear here when someone assigns them to you. Create a task from any project, or ask a teammate to assign you your first one."
                  action={
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => router.push("/dashboard/my-tasks")}
                    >
                      Go to My Tasks
                    </Button>
                  }
                />
              ) : (
                myTasks.slice(0, 5).map((task) => {
                  const pc = projectColorClasses(task.projectId);
                  return (
                  <div
                    key={task.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`Task: ${task.title}. Open details.`}
                    onClick={() => handleTaskClick(task)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleTaskClick(task);
                      }
                    }}
                    className={`group p-3 border rounded-lg cursor-pointer transition-all duration-150 hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-sm hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background border-l-4 ${pc.borderLeft} ${pc.cardWash}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex-1 min-w-0">
                        <h3 className="font-semibold text-foreground mb-1 truncate">
                          {task.title}
                        </h3>
                        <p className="text-sm text-muted-foreground mb-2 line-clamp-1">
                          {task.description}
                        </p>
                        {task.project && (
                          <div className="flex items-center gap-1.5 text-xs text-muted-foreground flex-wrap">
                            <span className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 font-mono text-[11px] font-medium ${pc.badgeBg} ${pc.badgeText}`}>
                              <span className={`inline-block h-1.5 w-1.5 rounded-full ${pc.dot}`} />
                              {task.project.projectNumber}
                            </span>
                            <span className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${statusBadgeClass(task.status)}`}>
                              {task.status.replace(/_/g, ' ')}
                            </span>
                            <span className="truncate">{task.project.title}</span>
                          </div>
                        )}
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <span className={`text-xs font-semibold ${getPriorityColor(task.priority)}`}>
                          {task.priority}
                        </span>
                        {task.dueDate && (
                          <span className="text-xs text-muted-foreground tabular-nums">
                            {formatDueDate(task.dueDate)}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  );
                })
              )}
            </div>

            {myTasks.length > 0 && (
              <Button
                variant="ghost"
                className="w-full mt-4"
                onClick={() => router.push("/dashboard/my-tasks")}
              >
                View All Tasks
                <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            )}
          </Card>

          {/* Top Contacts Widget */}
          <TopContactsWidget />
        </div>

        {/* Recent Projects — full width below */}
        <Card className="p-6 mt-6">
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-xl font-bold text-foreground">Recent Projects</h2>
            <Button
              variant="outline"
              size="sm"
              onClick={() => router.push("/dashboard/projects")}
            >
              View All
            </Button>
          </div>

          {recentProjects.length === 0 ? (
            <EmptyState
              icon={FileText}
              iconTone="blue"
              title="No projects yet"
              body="Create one to get started. The kanban, calendar, and AI assistant kick in as soon as you do."
              action={
                <Button onClick={() => setIsCreateModalOpen(true)}>
                  <Plus className="mr-2 h-4 w-4" />
                  New project
                </Button>
              }
            />
          ) : (
            <div className="space-y-3">
              {recentProjects.map((projectItem) => {
                const pc = projectColorClasses(projectItem.id);
                return (
                <div
                  key={projectItem.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`Project ${projectItem.projectNumber}: ${projectItem.title}. Open project.`}
                  onClick={() => router.push(`/dashboard/projects/${projectItem.id}`)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      router.push(`/dashboard/projects/${projectItem.id}`);
                    }
                  }}
                  className={`group flex items-center justify-between gap-4 p-4 border rounded-lg cursor-pointer transition-all duration-150 hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-md hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background border-l-4 ${pc.borderLeft} ${pc.cardWash}`}
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-3 mb-1.5">
                      <span className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-mono text-[11px] font-medium ${pc.badgeBg} ${pc.badgeText}`}>
                        <span className={`inline-block h-1.5 w-1.5 rounded-full ${pc.dot}`} />
                        {projectItem.projectNumber}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${getStatusColor(
                          projectItem.status
                        )}`}
                      >
                        {projectItem.status.replace("_", " ")}
                      </span>
                    </div>
                    <h3 className="font-semibold text-foreground truncate">
                      {projectItem.title}
                    </h3>
                    <p className="text-sm text-muted-foreground truncate">
                      {projectItem.clientName}
                    </p>
                  </div>

                  <div className="flex items-center gap-6 shrink-0">
                    <div className="text-right">
                      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                        Priority
                      </p>
                      <p className={`text-sm font-semibold ${getPriorityColor(projectItem.priority)}`}>
                        {projectItem.priority}
                      </p>
                    </div>
                    {projectItem.dueDate && (
                      <div className="text-right">
                        <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                          Due
                        </p>
                        <p className="text-sm font-semibold text-foreground tabular-nums">
                          {formatDateOnly(projectItem.dueDate)}
                        </p>
                      </div>
                    )}
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </Card>
      </div>
    </div>
    </>
  );
}
