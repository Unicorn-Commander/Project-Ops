<!--
  Reader: a Project-Ops user on the Time entries screen.
  Citations are HTML comments in the form file.tsx:LINE so a maintainer can
  re-check each claim against the page component.
-->

# Time entries

Time entries is where you record and review the hours you work. It lists every
entry logged against your projects, so you can see what you did, for how long,
and whether it is billable.
<!-- frontend/app/dashboard/time/page.tsx:275-276 -->

You reach it from the "Time entries" link in the Time & Billing group of the
sidebar, which opens `/dashboard/time`.
<!-- frontend/components/dashboard-layout.tsx:75 -->
<!-- frontend/components/dashboard-layout.tsx:108 -->
If you arrive from a shared link, see [Deep links sign you in once](deep-links.md).
For the work you still owe, see [My tasks](my-tasks.md).

## What you see

Three summary cards sit at the top: Total hours, Billable hours, and Billable
value.
<!-- frontend/app/dashboard/time/page.tsx:341 -->
<!-- frontend/app/dashboard/time/page.tsx:352 -->
<!-- frontend/app/dashboard/time/page.tsx:363 -->

Below them is a table of entries with these columns: Date, Project / task,
Description, Hours, Rate, Amount, Billable, Status, and Actions.
<!-- frontend/app/dashboard/time/page.tsx:472-480 -->

Each row shows a Billable or Non-billable badge and a status badge (Draft,
Submitted, Approved, or Rejected). Approved rows that have been invoiced also
carry a Billed badge.
<!-- frontend/app/dashboard/time/page.tsx:531 -->
<!-- frontend/app/dashboard/time/page.tsx:52-56 -->
<!-- frontend/app/dashboard/time/page.tsx:542 -->

If you have a timer running, a green banner appears at the top naming the
project and start time, with a Stop & log button.
<!-- frontend/app/dashboard/time/page.tsx:302-332 -->

When there is nothing to show, the screen reads "No time entries yet" and tells
you to log time manually or start a timer from the top bar.
<!-- frontend/app/dashboard/time/page.tsx:443-449 -->

## Main actions

- Log time opens a form to add an entry by hand.
  <!-- frontend/app/dashboard/time/page.tsx:288-296 -->
- Export CSV downloads the entries currently shown as a spreadsheet.
  <!-- frontend/app/dashboard/time/page.tsx:279-285 -->
- Search and filters narrow the list. Search matches entry text; the filters are
  Status, Billable (Billable only or Non-billable), and Project.
  <!-- frontend/app/dashboard/time/page.tsx:397 -->
  <!-- frontend/app/dashboard/time/page.tsx:401-418 -->
  <!-- frontend/app/dashboard/time/page.tsx:60-62 -->
- Edit entry and Delete entry appear on each row you are allowed to change.
  <!-- frontend/app/dashboard/time/page.tsx:554 -->
  <!-- frontend/app/dashboard/time/page.tsx:566 -->

Managers and admins also see a My time / Everyone toggle to switch between
their own hours and the whole team's.
<!-- frontend/app/dashboard/time/page.tsx:84 -->
<!-- frontend/app/dashboard/time/page.tsx:376-390 -->

## Tip

Edit and delete only work while an entry is in Draft and not yet billed. Once
an entry is submitted or billed it locks, and the row shows "Locked" instead of
the action buttons.
<!-- frontend/app/dashboard/time/page.tsx:174-178 -->
<!-- frontend/app/dashboard/time/page.tsx:578 -->
<!-- frontend/app/dashboard/time/page.tsx:591-594 -->
