# Agents

The Agents screen shows what your AI agents have been doing and what that
work costs. Open it from the sidebar entry "Agents" in the "Time & Billing"
group. It is shown to admins and managers.
<!-- source: backend/src/agents/agents.controller.ts:40-42 -->

## What you see

The page is titled "Agents". The subtitle explains it tracks the work your
AI agents did and what it cost. The help icon next to the title notes that
agent activity includes assistant calls, MCP tool work, API-token actions,
and system automation events.
<!-- source: frontend/app/dashboard/agents/page.tsx:173 -->
<!-- source: frontend/components/agents/agents-summary.tsx:35,46-48 -->

Four summary cards sit at the top: "Active agents", "Agent events", "Total
tokens", and "Total cost".
<!-- source: frontend/components/agents/agents-summary.tsx:100-113 -->

Below them, the "Agent roster" section lists each agent with its kind and
source badges, when it was last active, and its events, tokens, cost,
billable cost, and number of projects touched.
<!-- source: frontend/components/agents/agent-roster.tsx:36-39,48-72 -->

Charts follow: "Agent events over time", "Cost over time", and a
"Per-agent breakdown".
<!-- source: frontend/components/agents/agents-charts.tsx:66,80,92 -->

At the bottom, the "Activity feed" lists individual events, newest first,
25 per page.
<!-- source: frontend/components/agents/agent-activity-feed.tsx:93-94 -->
<!-- source: frontend/app/dashboard/agents/page.tsx:22 -->

## Main actions

- Pick a date range with the "Start date" and "End date" pickers (the last
  30 days by default) or press "Refresh" to reload.
  <!-- source: frontend/components/agents/agents-summary.tsx:55,64,70-72 -->
  <!-- source: frontend/app/dashboard/agents/page.tsx:48-51 -->
- Click a row in the roster to open that agent's detail page, which shows its
  activity, projects, and cost.
  <!-- source: frontend/components/agents/agent-roster.tsx:43-45 -->
  <!-- source: frontend/app/dashboard/agents/[actorKey]/page.tsx:149-151 -->
- Narrow the feed with the "All agents" and "All sources" dropdowns and the
  "Project ID" box, and page with the previous and next buttons.
  <!-- source: frontend/components/agents/agent-activity-feed.tsx:115-151,277,286 -->
- For a feed row with a positive cost, flip the "Billable" switch to mark that
  event billable or not. Rows with zero or missing cost do not show a switch;
  cost-bearing rows show a success notice after the update.
  <!-- source: frontend/components/agents/agent-activity-feed.tsx:199-213 -->
  <!-- source: frontend/components/agents/agent-activity-feed.tsx:213-254 -->
  <!-- source: frontend/components/agents/agent-activity-feed.tsx:72-77 -->

## Empty states

With no data you see "No agents yet" in the roster and "No activity found"
in the feed; charts show "No usage yet". If loading fails you see "Couldn't
load agent activity" with a "Try again" button.
<!-- source: frontend/components/agents/agent-roster.tsx:28-29 -->
<!-- source: frontend/components/agents/agent-activity-feed.tsx:168-172 -->
<!-- source: frontend/components/agents/agents-charts.tsx:165-166 -->
<!-- source: frontend/app/dashboard/agents/page.tsx:150-155 -->

## Tip

Use the "Billable" switch per cost-bearing event to sort client work from
internal work; the "Total cost" card and each roster row then separate
billable cost from total cost.
<!-- source: frontend/app/dashboard/agents/page.tsx:85-92,180 -->

Related: [Deep links](deep-links.md) explains how links into these screens
work, and [My tasks](my-tasks.md) covers the task view agents act on.
