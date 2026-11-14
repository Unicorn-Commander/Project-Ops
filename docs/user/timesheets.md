<!--
  Reader: a Project-Ops user on the Timesheets screen.
  Citations are HTML comments in the form file.tsx:LINE so a maintainer can
  re-check each claim against the page component.
-->

# Timesheets

Timesheets is where you review your tracked hours for one week at a time,
fix any gaps, and send the week off for approval. The subtitle on the page
says it plainly: "Review your week, adjust hours, and submit for approval."
<!-- frontend/app/dashboard/timesheets/page.tsx:122 -->

Hours land here from the Time entries page or the timer in the top bar; this
screen does not replace logging, it reviews and submits what you logged.
<!-- frontend/app/dashboard/timesheets/page.tsx:617 -->

If you are looking for your task list instead, that is a different screen:
see [My tasks](my-tasks.md).

## What you see

- A week navigator: arrows for "Previous week" and "Next week", a
  "This week" button, and the date range of the week you are looking at
  (for example Jun 16 to Jun 22, 2026). Weeks run Monday to Sunday.
  <!-- frontend/app/dashboard/timesheets/page.tsx:509-531 -->
  <!-- frontend/app/dashboard/timesheets/page.tsx:73 -->
- A status banner with your total ("X.XX h this week") and small chips that
  split those hours by status: Draft, Submitted, Approved, and Rejected
  when there are any.
  <!-- frontend/app/dashboard/timesheets/page.tsx:572-587 -->
- A grid: one row per project, one column per day, plus a Total column on
  the right and a Total row at the bottom.
  <!-- frontend/app/dashboard/timesheets/page.tsx:627-640 -->
  <!-- frontend/app/dashboard/timesheets/page.tsx:660 -->
- If the week has no hours yet you see "No time logged this week" with a
  pointer to log time or start the timer.
  <!-- frontend/app/dashboard/timesheets/page.tsx:616-617 -->

## Main actions

1. Move between weeks with the arrows or jump back with "This week".
   <!-- frontend/app/dashboard/timesheets/page.tsx:509-527 -->
2. Click a cell to open the "Adjust hours" editor. Enter the hours (steps of
   0.25) and choose "Save hours", or "Cancel" to leave it alone. A cell that
   already holds more than one entry is read-only here.
   <!-- frontend/app/dashboard/timesheets/page.tsx:235 -->
   <!-- frontend/app/dashboard/timesheets/page.tsx:749-804 -->
   <!-- frontend/app/dashboard/timesheets/page.tsx:428 -->
3. Press "Submit week" when the numbers look right. The button is disabled
   unless the week has draft hours and is still editable, which means every
   entry is still a draft and nothing is locked.
   <!-- frontend/app/dashboard/timesheets/page.tsx:533-543 -->
   <!-- frontend/app/dashboard/timesheets/page.tsx:369-372 -->

Once submitted, the banner changes to "Submitted - awaiting approval" and
the week is locked while it is under review.
<!-- frontend/app/dashboard/timesheets/page.tsx:573-578 -->

Managers and admins also get an "Approvals" tab. It lists submitted weeks
with "Approve" and "Reject" buttons; a rejection asks for a reason. When
nobody has submitted anything you see "No timesheets awaiting approval".
<!-- frontend/app/dashboard/timesheets/page.tsx:128-129 -->
<!-- frontend/app/dashboard/timesheets/page.tsx:1088-1101 -->
<!-- frontend/app/dashboard/timesheets/page.tsx:1155 -->
<!-- frontend/app/dashboard/timesheets/page.tsx:1023-1024 -->

Client accounts see "No timesheet to fill in" because time is logged by the
team, not by clients.
<!-- frontend/app/dashboard/timesheets/page.tsx:153-157 -->

## Tip

Fill a missing day with the cell editor: an empty cell creates a new entry
at 9:00 AM on that day, so you can backfill a forgotten hour without
leaving this screen.
<!-- frontend/app/dashboard/timesheets/page.tsx:789 -->
