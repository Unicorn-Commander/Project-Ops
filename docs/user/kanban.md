# Kanban Board

The Kanban Board is one screen for every task across your projects, laid out as
columns you move cards between. Open it from the sidebar entry "Kanban Board"
(`/dashboard/kanban`).
<!-- source: frontend/components/dashboard-layout.tsx:71 -->
The top bar shows the page title "Kanban board".
<!-- source: frontend/components/dashboard-layout.tsx:105 -->

## What you see

Each column is one task status, shown left to right: Pending, In Progress,
Waiting for Client, and Completed.
<!-- source: frontend/app/dashboard/kanban/page.tsx:75-79 -->
A column header shows its name and a count of the cards in it.
<!-- source: frontend/app/dashboard/kanban/page.tsx:270-272 -->

A task card shows its title, a priority badge, the project number and name, a
status pill, and a subtask count when there are subtasks.
<!-- source: frontend/app/dashboard/kanban/page.tsx:176-206 -->
It also shows the due date (for example "Due today" or "3d left"), an OVERDUE
flag when a task is late, and the assignee (or "Unassigned").
<!-- source: frontend/app/dashboard/kanban/page.tsx:134-137 -->
<!-- source: frontend/app/dashboard/kanban/page.tsx:210-232 -->

Above the board is a filter bar: a search box ("Search tasks...") and dropdowns
for Organization, Project, Assignee, Priority, and Type.
<!-- source: frontend/app/dashboard/kanban/page.tsx:599 -->
<!-- source: frontend/app/dashboard/kanban/page.tsx:610-680 -->
The Assignee dropdown has shortcuts "My Tasks" and "Unassigned".
<!-- source: frontend/app/dashboard/kanban/page.tsx:644-645 -->
A line reads "Showing X of Y tasks" so you can see how much the filters hide.
<!-- source: frontend/app/dashboard/kanban/page.tsx:690 -->

## Main actions

- Create a task with the "New task" button at the top right.
  <!-- source: frontend/app/dashboard/kanban/page.tsx:580-588 -->
- Change a task's status by dragging its card to another column. The hint at the
  top says "Drag and drop tasks to update their status."
  <!-- source: frontend/app/dashboard/kanban/page.tsx:574 -->
  <!-- source: frontend/app/dashboard/kanban/page.tsx:576-577 -->
  The drop is saved and you see a "Task status updated" confirmation.
  <!-- source: frontend/app/dashboard/kanban/page.tsx:495-496 -->
- Add a task straight into a column with the "Add task" button shown in an empty
  column.
  <!-- source: frontend/app/dashboard/kanban/page.tsx:300-308 -->
- Open a task with the "View Details" link at the bottom of its card.
  <!-- source: frontend/app/dashboard/kanban/page.tsx:237-246 -->
- Narrow the board with the filters, then reset them with "Clear Filters".
  <!-- source: frontend/app/dashboard/kanban/page.tsx:694-702 -->

## Empty states

If you have no tasks at all, the board shows "Your board is empty" and notes
that tasks created on any project appear here automatically, grouped by status.
<!-- source: frontend/app/dashboard/kanban/page.tsx:711-712 -->
If your filters hide everything, it shows "No tasks match the current filters"
with a "Clear filters" button.
<!-- source: frontend/app/dashboard/kanban/page.tsx:730-735 -->

## Tip

To see only your own open work, set the Assignee filter to "My Tasks".
<!-- source: frontend/app/dashboard/kanban/page.tsx:644 -->
To jump straight to this board from a link, see [Deep links](deep-links.md).
