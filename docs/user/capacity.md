<!--
  Reader: a Project-Ops user on the Capacity screen.
  Citations are HTML comments in the form file.tsx:LINE so a maintainer can
  re-check each claim against the page component.
-->

# Capacity

Capacity is the resource-planning screen. It compares the hours each person
has committed (the estimates on the tasks assigned to them) against the hours
they have available, so you can spot who is over-committed and who has
headroom.
<!-- frontend/app/dashboard/capacity/page.tsx:453 -->
<!-- frontend/app/dashboard/capacity/page.tsx:456-460 -->

Open it from "Capacity" in the Time & Billing group of the sidebar. The link
is shown to admins and managers.
<!-- frontend/components/dashboard-layout.tsx:80 -->

Committed hours come from task estimates, and capacity is each person's weekly
hours pro-rated to the week you are viewing. Work with no estimate is flagged
rather than left out silently.
<!-- frontend/app/dashboard/capacity/page.tsx:459-460 -->

## What you see

Admins and managers see a team view. Across the top are four tiles: "Team
capacity", "Committed", "Overall utilization", and "Over-allocated".
<!-- frontend/app/dashboard/capacity/page.tsx:309 -->
<!-- frontend/app/dashboard/capacity/page.tsx:315 -->
<!-- frontend/app/dashboard/capacity/page.tsx:335 -->
<!-- frontend/app/dashboard/capacity/page.tsx:347 -->

Below the tiles is a "Committed vs capacity" chart, one pair of bars per
person.
<!-- frontend/components/capacity/capacity-chart.tsx:82 -->

The main board is headed "Team workload" and lists one row per person, sorted
by utilization, most-loaded first.
<!-- frontend/app/dashboard/capacity/page.tsx:371 -->
<!-- frontend/app/dashboard/capacity/page.tsx:377 -->

Each row shows the person's name and task count, a load bar, a percentage
chip, their committed hours over their capacity, and an "Over" flag when they
are past capacity.
<!-- frontend/components/capacity/workload-row.tsx:63-67 -->
<!-- frontend/components/capacity/workload-row.tsx:92-97 -->
<!-- frontend/components/capacity/workload-row.tsx:100-104 -->

If a person has assigned tasks with no estimate, the row shows an "N
unestimated" badge, because that hidden work means the real load could be
higher than it looks.
<!-- frontend/components/capacity/workload-row.tsx:107-116 -->

The load bar is read by colour: green is under 85%, amber is 85 to 100%, and
red is past 100%.
<!-- frontend/app/dashboard/capacity/page.tsx:600-602 -->
<!-- frontend/components/capacity/load-bar.tsx:5-8 -->

If you are not an admin or manager, you see a personal view instead: tiles for
"Your capacity", "Committed", "Utilization", and "Unestimated", plus a "Your
workload" board for just you.
<!-- frontend/app/dashboard/capacity/page.tsx:557-576 -->
<!-- frontend/app/dashboard/capacity/page.tsx:371 -->

## Main actions

- Move through weeks with the previous and next arrows, or press "This week"
  to return to the current one.
  <!-- frontend/app/dashboard/capacity/page.tsx:470 -->
  <!-- frontend/app/dashboard/capacity/page.tsx:482 -->
  <!-- frontend/app/dashboard/capacity/page.tsx:487-494 -->
- Admins and managers can set a member's weekly hours. Hover a row and press
  the edit pencil to open "Edit weekly capacity", enter a whole number from 0
  through 168, and press "Save capacity". The dialog previews what that
  weekly number comes to across the current window.
  <!-- backend/src/capacity/capacity.controller.ts:65-76 -->
  <!-- backend/src/capacity/dto/set-capacity.dto.ts:5-20 -->
  <!-- frontend/components/capacity/workload-row.tsx:119-129 -->
  <!-- frontend/components/capacity/edit-capacity-dialog.tsx:126 -->
  <!-- frontend/components/capacity/edit-capacity-dialog.tsx:41-42 -->
  <!-- frontend/components/capacity/edit-capacity-dialog.tsx:161-168 -->
  <!-- frontend/components/capacity/edit-capacity-dialog.tsx:186-188 -->

When there is nothing to show, the board says "No active members yet" (team)
or "No workload this week" (personal). If a load fails, you get "Couldn't load
capacity" with a "Try again" button.
<!-- frontend/app/dashboard/capacity/page.tsx:403-408 -->
<!-- frontend/app/dashboard/capacity/page.tsx:276-281 -->

## Tip

If someone looks under-loaded but has an "unestimated" badge, the picture is
incomplete. Add an estimate to those tasks and their committed hours, and the
bar will rise to the truth.

## Related

Capacity plans ahead from estimates; to record the hours you actually worked,
use [Time entries](time-entries.md). For the tasks behind those estimates, see
[My tasks](my-tasks.md). To share a direct link to a view, see
[Deep links](deep-links.md).
