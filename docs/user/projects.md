# Projects screen

The Projects screen (`/dashboard/projects`) lists every project you can
see, newest first. A project groups the tasks, documents, time, and
billing for one engagement, each with an auto-assigned number and an
optional client.
<!-- source: frontend/app/dashboard/projects/page.tsx:517-520 -->

## What you see

- Status cards across the top (New, In progress, Under review, Completed,
  On hold, Cancelled). Click one to filter the list to that status.
  <!-- source: frontend/app/dashboard/projects/page.tsx:106-113,573-592 -->
- A search box ("Search by project number, title, or client...") with
  Status, Priority, Assignee and Created filters, and a sort control
  (Date created, Title, Status, Priority, Due date).
  <!-- source: frontend/app/dashboard/projects/page.tsx:601-651,128-134 -->
- One card per project showing its number badge, status, priority,
  payment status, title, client, due date and billing amount, with
  View, Edit and Delete buttons.
  <!-- source: frontend/app/dashboard/projects/page.tsx:762-875 -->
- A count line, e.g. "12 of 40 projects match", plus a note when only
  the first page of results is shown.
  <!-- source: frontend/app/dashboard/projects/page.tsx:683-686 -->

## Main actions

- New project: top-right button that opens a create form. It only
  appears when you can write in the workspace.
  <!-- source: frontend/app/dashboard/projects/page.tsx:566-569 -->
- Open a project: click its title or its View button.
  <!-- source: frontend/app/dashboard/projects/page.tsx:806,842 -->
- Edit or Delete a project from its card; Delete asks for confirmation
  in a "Delete Project" dialog.
  <!-- source: frontend/app/dashboard/projects/page.tsx:855,875,942 -->
- Export CSV: exports the projects currently in view.
  <!-- source: frontend/app/dashboard/projects/page.tsx:524 -->
- Bulk edit: tick project checkboxes (or "Select all in view"), then
  use "Set status" or Delete in the bar that appears.
  <!-- source: frontend/app/dashboard/projects/page.tsx:701,974,1011 -->

## When the list is empty

- "No projects yet" is the first-run state, with a Create project
  button. If you can only read, it says "Projects shared with you will
  appear here."
  <!-- source: frontend/app/dashboard/projects/page.tsx:906-911 -->
- "No projects match your filters" means projects exist but your
  search or filters hide them; use "Clear filters" to reset.
  <!-- source: frontend/app/dashboard/projects/page.tsx:893-897 -->

## Tip

Star a project with the star icon on its card. Starred projects are a
personal favorite (they stay on your machine) and also show up in the
Cmd+K command palette.
<!-- source: frontend/app/dashboard/projects/page.tsx:737-746 -->

Related: [Deep links](deep-links.md) explains how a link to a screen
signs you in first; `/dashboard/projects?new=1` even opens the New
project form for you.
<!-- source: frontend/app/dashboard/projects/page.tsx:179-184 -->
