<!--
  Reader: a Project-Ops user on the My tasks screen.
  Citations are HTML comments in the form file.tsx:LINE so a maintainer can
  re-check each claim against the page component.
-->

# My tasks

My tasks is your personal to-do list. It shows every task assigned to you
across all projects, sorted by due date so the soonest work is on top.
<!-- frontend/app/dashboard/my-tasks/page.tsx:442 -->

You reach it from the My tasks tile on Unicorn Commander Home (the "My Tasks"
section and its "View All" button).
<!-- frontend/app/dashboard/page.tsx:343-350 -->
That tile links to `/dashboard/my-tasks`, and the link works even when you are
signed out. See [Deep links sign you in once](deep-links.md).

## The four counters

Under the title are four cards that count your tasks:

- Pending: tasks not started yet.
  <!-- frontend/app/dashboard/my-tasks/page.tsx:489 -->
- In Progress: tasks you have started.
  <!-- frontend/app/dashboard/my-tasks/page.tsx:504 -->
- Completed: tasks you have finished.
  <!-- frontend/app/dashboard/my-tasks/page.tsx:519 -->
- Overdue: tasks past their due date. This number is highlighted in red.
  <!-- frontend/app/dashboard/my-tasks/page.tsx:534 -->

The first three count your loaded tasks by status; Overdue is counted from a
separate overdue list.
<!-- frontend/app/dashboard/my-tasks/page.tsx:369-373 -->
When you have at least one overdue task, a red banner also appears above the
list telling you how many are past due.
<!-- frontend/app/dashboard/my-tasks/page.tsx:547-556 -->

## Search and filters

One toolbar sits above the list.

Search matches the text you type against your tasks.
<!-- frontend/app/dashboard/my-tasks/page.tsx:565-568 -->

Filters narrow the list:

- Status (All, Pending, In progress, Waiting for client, Completed, Cancelled).
  <!-- frontend/app/dashboard/my-tasks/page.tsx:573-576 -->
- Priority (Urgent, High, Medium, Low).
  <!-- frontend/app/dashboard/my-tasks/page.tsx:580-583 -->
- Created (a date range such as Today, Last 7 days, Last 30 days).
  <!-- frontend/app/dashboard/my-tasks/page.tsx:595-598 -->
  <!-- frontend/lib/list-controls.ts:95-101 -->

Sort changes the order: Due soon, Newest first, Oldest first, Recently
updated, Priority (highest), or Title A to Z.
<!-- frontend/app/dashboard/my-tasks/page.tsx:601-604 -->
<!-- frontend/app/dashboard/my-tasks/page.tsx:71-78 -->

Saved views let you keep a combination of filters and sort and reopen it later.
Open the Views dropdown to apply one, or choose "Save current as view" to store
what you have on screen.
<!-- frontend/app/dashboard/my-tasks/page.tsx:606-622 -->
<!-- frontend/components/ui/list-toolbar.tsx:525 -->
<!-- frontend/components/ui/list-toolbar.tsx:587 -->

A line under the toolbar tells you how many tasks match, for example "12 of 40
tasks match".
<!-- frontend/app/dashboard/my-tasks/page.tsx:625-628 -->

## Export CSV and New task

Export CSV downloads the tasks currently shown as a spreadsheet file. The
columns are Title, Project, Status, Priority, Type, Due Date, and Created.
<!-- frontend/app/dashboard/my-tasks/page.tsx:449-465 -->
<!-- frontend/components/ui/export-csv-button.tsx:167 -->

New task opens a form to create a task.
<!-- frontend/app/dashboard/my-tasks/page.tsx:476-478 -->
If you have no tasks at all, the empty screen offers the same New task button.
<!-- frontend/app/dashboard/my-tasks/page.tsx:634-644 -->
