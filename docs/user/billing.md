<!--
  Reader: a Project-Ops user (manager or admin) on the Billing screen.
  Citations are HTML comments in the form file.tsx:LINE so a maintainer can
  re-check each claim against the page component.
-->

# Billing

Billing is where you turn approved, billable time into draft invoices and
track their status.
<!-- frontend/app/dashboard/billing/page.tsx:306-307 -->

You reach it from the "Billing" link in the Time & Billing group of the
sidebar, which opens `/dashboard/billing`.
<!-- frontend/components/dashboard-layout.tsx:81 -->
The link is manager-only. If you are not an admin or manager you see a
"Managers only" notice instead of the screen, and can ask a workspace admin
to update your role.
<!-- frontend/app/dashboard/billing/page.tsx:257-258 -->
For how time becomes billable in the first place, see
[Time entries](time-entries.md); for the projects behind the numbers, see
[Projects screen](projects.md).

## What you see

Three summary cards sit at the top: Billable entries, Billable hours, and
Billable value.
<!-- frontend/app/dashboard/billing/page.tsx:349 -->
<!-- frontend/app/dashboard/billing/page.tsx:364 -->
<!-- frontend/app/dashboard/billing/page.tsx:379 -->

Below them is the "Ready to bill" section: approved, billable,
not-yet-invoiced time grouped by project, with one row per project and the
columns Project, Entries, Hours, Value, and Action.
<!-- frontend/app/dashboard/billing/page.tsx:396 -->
<!-- frontend/app/dashboard/billing/page.tsx:398-399 -->
<!-- frontend/app/dashboard/billing/page.tsx:421-425 -->
If nothing qualifies yet, it says "Nothing ready to bill" and tells you to
approve some billable time first.
<!-- frontend/app/dashboard/billing/page.tsx:413-414 -->

At the bottom is "Invoices & drafts", a list of invoices and drafts created
during the current visit; a persistent invoice history is not available yet.
<!-- frontend/app/dashboard/billing/page.tsx:471-475 -->
With nothing created yet it shows "No invoices yet this session".
<!-- frontend/app/dashboard/billing/page.tsx:483 -->

## Main actions

- Create a draft invoice for one project with "Create draft invoice" on its
  rollup row, or "Create invoice" in the page header for any project.
  <!-- frontend/app/dashboard/billing/page.tsx:455 -->
  <!-- frontend/app/dashboard/billing/page.tsx:320 -->
  The modal asks for a project, an optional billing period, and how to group
  line items (by task, by role, by day, or one line).
  <!-- frontend/components/time-tracking/create-draft-modal.tsx:197 -->
  <!-- frontend/components/time-tracking/create-draft-modal.tsx:216 -->
  <!-- frontend/components/time-tracking/create-draft-modal.tsx:242 -->
  <!-- frontend/components/time-tracking/create-draft-modal.tsx:73-76 -->
  From there you can "Create draft" or "Issue invoice".
  <!-- frontend/components/time-tracking/create-draft-modal.tsx:455 -->
  <!-- frontend/components/time-tracking/create-draft-modal.tsx:465 -->
- "Sync invoice status" pulls the latest payment status for your invoices
  from Accounting-Ops.
  <!-- frontend/app/dashboard/billing/page.tsx:316 -->
  <!-- frontend/app/dashboard/billing/page.tsx:201-205 -->
- "Export CSV" downloads the underlying billable rows (date, user, project,
  task, hours, rate, amount) for your own review.
  <!-- frontend/app/dashboard/billing/page.tsx:404 -->
  <!-- frontend/app/dashboard/billing/page.tsx:221-230 -->
- From the "Invoices & drafts" list, open "View / download PDF" or
  "View draft PDF" for any item.
  <!-- frontend/app/dashboard/billing/page.tsx:567 -->

## Tip

Only approved, billable entries with a resolved bill rate make it onto an
invoice; entries with no rate are skipped.
<!-- frontend/components/time-tracking/create-draft-modal.tsx:262-263 -->
If an item stays a draft, the list tells you to connect Accounting-Ops to
issue it.
<!-- frontend/app/dashboard/billing/page.tsx:555 -->
So before invoicing a project, check that its time is approved
([Time entries](time-entries.md)) and its bill rates are set.
