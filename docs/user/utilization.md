<!--
  Reader: a Project-Ops user on the Utilization screen.
  Citations are HTML comments in the form file.tsx:LINE so a maintainer can
  re-check each claim against the page component.
-->

# Utilization

Utilization answers one question: of the time your team logs, how much is
billable? It also shows realization (how much of that billable work you
actually invoice) and work in progress (approved billable time not yet billed).
<!-- frontend/app/dashboard/utilization/page.tsx:692-694 -->

The screen is read-only. Every number comes from your time entries, so there is
nothing to edit here. You log time elsewhere; this page just reports on it.
<!-- frontend/app/dashboard/utilization/page.tsx:7-10 -->

You reach it from the "Utilization" item in the Time & Billing section of the
sidebar.
<!-- frontend/components/dashboard-layout.tsx:77 -->

## What you see

A row of four headline cards sits at the top:

- Total hours: all time logged in the period.
  <!-- frontend/app/dashboard/utilization/page.tsx:358-363 -->
- Billable hours: the part of that time you can charge for.
  <!-- frontend/app/dashboard/utilization/page.tsx:364-369 -->
- Overall utilization: billable hours as a share of total hours.
  <!-- frontend/app/dashboard/utilization/page.tsx:370-375 -->
- Realization: how much of the billable value you invoice.
  <!-- frontend/app/dashboard/utilization/page.tsx:376-381 -->

Below the cards are three charts and one table:

- Billable vs non-billable: a donut splitting the period's hours two ways.
  <!-- frontend/app/dashboard/utilization/page.tsx:388-396 -->
- Utilization by user: a bar per person, ranked highest first.
  <!-- frontend/app/dashboard/utilization/page.tsx:454-461 -->
  <!-- frontend/app/dashboard/utilization/page.tsx:232-236 -->
- Hours by project: each project's hours stacked into billable and non-billable.
  <!-- frontend/app/dashboard/utilization/page.tsx:525-533 -->
- Work in progress: a table of approved, unbilled billable value by project,
  with Project, Hours, and Unbilled value columns.
  <!-- frontend/app/dashboard/utilization/page.tsx:617-635 -->

If a chart has nothing to draw yet, it shows a short note instead of a blank
box, for example "No hours yet" or "Nothing unbilled".
<!-- frontend/app/dashboard/utilization/page.tsx:425-431 -->
<!-- frontend/app/dashboard/utilization/page.tsx:667-672 -->

## What you can do

The main action is the period selector at the top right. Pick This week, This
month, Last 30 days, This quarter, Year to date, or All time, and the
period-based cards and charts update to that window. Work in progress is fetched
separately without the selected period, so this selector does not change its
table. It opens on This month.
<!-- frontend/app/dashboard/utilization/page.tsx:104-110 -->
<!-- frontend/app/dashboard/utilization/page.tsx:147 -->
<!-- frontend/app/dashboard/utilization/page.tsx:159-166 -->
<!-- frontend/app/dashboard/utilization/page.tsx:619-635 -->
<!-- frontend/app/dashboard/utilization/page.tsx:697-712 -->

If the reports fail to load (for example, a dropped connection), you get a
"Couldn't load utilization" message with a Try again button.
<!-- frontend/app/dashboard/utilization/page.tsx:330-339 -->

## Who sees what

The server scopes the entries by role. Admins and managers see workspace
entries. Staff see their own entries plus entries on projects they created or
are assigned to. Clients see entries on projects where they are linked
contacts.
<!-- backend/src/common/workspace/time-entry-visibility.ts:8-39 -->

## Tip

Utilization is only as good as the time behind it. If a number looks off, the
fix is upstream: make sure the time entries feeding it are logged and complete.
For the tasks and time behind those entries, see [My tasks](my-tasks.md), and
[Deep links sign you in once](deep-links.md) if you want to bookmark or share a
link straight to this screen.
