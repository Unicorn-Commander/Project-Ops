# Schedule

Schedule is the timeline screen. It shows every project as a bar on one
Gantt-style grid, so you can see what is due when and how the portfolio
overlaps. Open it from "Schedule" in the sidebar, under Workspace.
<!-- source: frontend/components/dashboard-layout.tsx:72 -->
<!-- source: frontend/app/dashboard/schedule/page.tsx:87-88 -->

The page is titled "Master Schedule". Its own summary: every project on
one timeline, grouped by customer, product, owner, or status, with bars
that carry live progress and diamonds that mark due dates.
<!-- source: frontend/app/dashboard/schedule/page.tsx:81 -->
<!-- source: frontend/app/dashboard/schedule/page.tsx:92-94 -->

## What you see

- A ribbon of counts across the current view: "Active", "Overdue",
  "Due this week", and "Avg progress".
  <!-- source: frontend/components/schedule/gantt.tsx:895-917 -->
- One row per project (or per group), each with a bar whose fill shows
  progress and a diamond marking the due date.
  <!-- source: frontend/components/schedule/gantt.tsx:954-955 -->
- A dashed vertical "Today" line across the grid.
  <!-- source: frontend/components/schedule/gantt.tsx:17 -->
- Controls above the grid: month arrows, a "Today" button, a Group
  picker, a zoom picker, and a "Filters" button.
  <!-- source: frontend/components/schedule/gantt.tsx:589-616 -->
  <!-- source: frontend/components/schedule/gantt.tsx:645-663 -->

If nothing matches, you get an empty state that says "No projects fit
the current window or filters." and tells you to move the timeline or
clear the filters.
<!-- source: frontend/components/schedule/gantt.tsx:745-748 -->

## Main actions

- Move through time with the previous/next month arrows, or press
  "Today" to jump back to the current month.
  <!-- source: frontend/components/schedule/gantt.tsx:595-611 -->
- Group the rows with the Group picker: "Customer / Org", "Product",
  "Owner", "Status", or "Flat". It starts on "Customer / Org" and your
  choice is remembered between visits.
  <!-- source: frontend/components/schedule/gantt.tsx:150-154 -->
  <!-- source: frontend/components/schedule/gantt.tsx:206 -->
  <!-- source: frontend/components/schedule/gantt.tsx:157 -->
- Zoom the window to "3 months", "6 months" (the default), "Year", or
  "18 months".
  <!-- source: frontend/components/schedule/gantt.tsx:135-138 -->
  <!-- source: frontend/components/schedule/gantt.tsx:201 -->
- Press "Filters" to narrow by status, priority, or organization.
  <!-- source: frontend/components/schedule/gantt.tsx:658-663 -->
  <!-- source: frontend/components/schedule/gantt.tsx:672-701 -->
- Drag a bar to a new date to reschedule the project. The bar moves at
  once, the due date is saved, and you get a "Project rescheduled"
  confirmation. If the server rejects the change the bar snaps back and
  you are told "Couldn't save new due date".
  <!-- source: frontend/app/dashboard/schedule/page.tsx:44-58 -->
  <!-- source: frontend/app/dashboard/schedule/page.tsx:66-69 -->

## Tip

If the grid looks empty, the projects are probably just outside the
visible window. Press "Today" or widen the zoom before assuming a
project has no dates.
<!-- source: frontend/components/schedule/gantt.tsx:748 -->

## Related

Links to any screen, including Schedule, sign you in first and then
take you where you asked, so you can share a direct link to a view.
See [Deep links](deep-links.md).
