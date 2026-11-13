# Triage

Triage is the inbox for action items the agent proposed from your conversations.
Nothing here becomes a real task until you approve it. Use it to say yes, no, or
"put this somewhere else" before work is created.

<!-- source: frontend/app/dashboard/triage/page.tsx:724 -->
<!-- source: frontend/app/dashboard/triage/page.tsx:726 -->

## What you see

The page header shows the title "Triage" and a one-line note that nothing
becomes a task until you approve it, plus a "Refresh" button to reload the list.

<!-- source: frontend/app/dashboard/triage/page.tsx:724 -->
<!-- source: frontend/app/dashboard/triage/page.tsx:731 -->

When there is nothing to review you see "Inbox zero" with a note that new
suggestions will land here.

<!-- source: frontend/app/dashboard/triage/page.tsx:381 -->
<!-- source: frontend/app/dashboard/triage/page.tsx:382 -->

When there are proposals, they are grouped into four sections, each with a count:

1. "Needs a project": real items the agent could not confidently route.
   <!-- source: frontend/app/dashboard/triage/page.tsx:448 -->
   <!-- source: frontend/app/dashboard/triage/page.tsx:451 -->
2. "Routed to a project": items matched to an existing project.
   <!-- source: frontend/app/dashboard/triage/page.tsx:539 -->
   <!-- source: frontend/app/dashboard/triage/page.tsx:542 -->
3. "Possible duplicates": items that look already tracked. This section starts
   collapsed; click its header to open it.
   <!-- source: frontend/app/dashboard/triage/page.tsx:601 -->
   <!-- source: frontend/app/dashboard/triage/page.tsx:579 -->
4. "Agent set aside": items the agent judged as logistics or chit-chat, not
   tasks. This section also starts collapsed.
   <!-- source: frontend/app/dashboard/triage/page.tsx:665 -->
   <!-- source: frontend/app/dashboard/triage/page.tsx:644 -->

## Main actions

On each card:

- "Approve" turns the item into a task. For a routed item it goes into the
  matched project; for the other groups you pick a project first.
  <!-- source: frontend/components/triage/proposal-card.tsx:423 -->
  <!-- source: frontend/components/triage/proposal-card.tsx:483 -->
- "Change project" (routed items only) lets you override the matched project,
  then "Approve here" confirms the new target.
  <!-- source: frontend/components/triage/proposal-card.tsx:432 -->
  <!-- source: frontend/components/triage/proposal-card.tsx:450 -->
- "Reject" dismisses the item. You can add an optional reason, then "Confirm
  reject". On duplicates and set-aside items the button reads "Reject (dismiss)".
  <!-- source: frontend/components/triage/proposal-card.tsx:496 -->
  <!-- source: frontend/components/triage/proposal-card.tsx:370 -->
  <!-- source: frontend/components/triage/proposal-card.tsx:388 -->

To work in bulk, tick "Select all pending" (or select items one by one) to
reveal the bulk bar. There you can "Approve selected" into one project, or
"Reject selected" with a reason preset such as Stale, Duplicate, or Too vague.

<!-- source: frontend/app/dashboard/triage/page.tsx:403 -->
<!-- source: frontend/components/triage/bulk-action-bar.tsx:121 -->
<!-- source: frontend/components/triage/bulk-action-bar.tsx:199 -->
<!-- source: frontend/components/triage/bulk-action-bar.tsx:24 -->

To turn several "Needs a project" items into a brand new project at once, select
them and click "Create project from selected", then name the project.

<!-- source: frontend/app/dashboard/triage/page.tsx:502 -->
<!-- source: frontend/components/triage/create-project-from-proposals-modal.tsx:129 -->

## Tip

Clear the "Needs a project" group first. Those are the items with no obvious
home, so deciding where they go is where your judgment matters most; the routed
items usually just need a quick "Approve".

## Related

- [Deep links sign you in once](deep-links.md)
